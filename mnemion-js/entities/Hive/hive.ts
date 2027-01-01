// HiveDO — the single per-user Durable Object that owns all SQLite data.
//
// @why Every agent write funnels through hive's
// mutate/batchMutate/processInput/consumeUpload methods so the kernel-write
// boundary is enforced at one chokepoint instead of re-derived per call site.
// It stays a thin shell over the pure-function domain modules (data, kernel,
// policy, prime, evolution, schema) with db/context injected — but the
// per-pattern lifecycle reactions (R2 blob delete on archive, _system_tasks
// dispatch, _documents upload-token mint) remain hardcoded `patternName ===
// "_x"` branches here: a consciously-retained imperative seam, since lifting
// them into the registry was judged a larger refactor with no security payoff
// and they fail loudly in tests on rename.

import { DurableObject } from "cloudflare:workers";
import { URI_SCHEME, URI_PREFIX, uri, OWNER_ACTOR, LIVE_SOCKET_PRINCIPAL_HEADER } from "../../shared/core/constants";
import { quoteIdent } from "../../shared/core/sql";
import { evaluateMapping } from "./transform";
import { bootSchema, applyTokenHashScrub } from "./schema";
import { KERNEL_COLUMN_SET, STRUCTURAL_KERNEL_COLUMNS } from "./kernel-columns";
import { expandShortcut, normalizeHost } from "./kernel";
import { isKernelPattern, isValidWriteTarget, writeClass, seal, sealAll, secretColumn, SENSITIVE_COLUMNS, primeIncluded, consentPolicy, withoutRedacted, changeApproval, reviewableDetail, REVIEW_DETAIL_MAX } from "./policy";
import { mutateGate, findGatedBatchOp, consentKey } from "./mutate-gate";
import { deriveLabel } from "./labels";
import { logError } from "../../shared/core/log";
import { resolveHost } from "../../shared/core/host";
import * as cred from "../../shared/Auth/credentials";
import * as evo from "./evolution";
import * as data from "./data";
import * as eff from "./effects";
import * as priming from "./prime";
import * as web from "../../shared/IO/web";
import * as docs from "./documents";
import * as served from "./served";
import * as fed from "./federation";
import * as reports from "./reports";
import * as rel from "./relations";
import * as computed from "./computed";
import * as review from "./review";

// === Constants ===


// === Hive: per-user data storage ===

export class HiveDO extends DurableObject {
  // Most recently observed HTTP Host header (from fetch() — WebSocket upgrades,
  // direct route hits). Authoritative source for the instance doc; env.WORKER_HOST
  // is only a cold-start fallback. Not persisted; resets on DO eviction.
  private lastKnownHost: string | null = null;

  private get db() {
    return this.ctx.storage.sql;
  }

  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      // A PITR restore point is captured before the first relations migration (v17).
      await bootSchema(this.db, env, () => this.ctx.storage.getCurrentBookmark());
      await this.migrateTokenHashes();
    });
  }

  /** One-time cleanup of secrets that leaked BEFORE born-hashing: hash any legacy
   *  plaintext token still in `_access_tokens` (raw = 32 hex, digest = 64), and
   *  scrub any raw token the old post-insert path left in the `_mutation_log`
   *  audit trail.
   *
   *  Runs at most once per hive (`runOnce`). It was "idempotent, a near-no-op
   *  after the first cold start" — but the no-op still COST six full scans of
   *  `_mutation_log` (6,000 rows read) on every wake to re-discover there was
   *  nothing to do. Purely historical work: no new sensitive value can enter the
   *  audit log, because the triggers record `SENSITIVE_COLUMNS` as NULL and
   *  secrets are born hashed, so once converged it can never un-converge. */
  private async migrateTokenHashes(): Promise<void> {
    await applyTokenHashScrub(this.db, cred.hashToken);
  }

  /** Born-hashed secrets: for a CREATE of a pattern with a `secret` column
   *  (SENSITIVE_COLUMNS), generate the preimage in app code and set the column to
   *  its DIGEST *before* the row is inserted — so the audit trigger, the broadcast,
   *  and any read only ever see the hash. Returns the raw preimage for the one-time
   *  response (the only place it exists). Mutates `data` in place; returns null for
   *  non-secret patterns / non-create ops. */
  private async mintSecrets(pattern: string, data: Record<string, unknown>, operation: string): Promise<Record<string, string> | null> {
    if (operation !== "create") return null;
    const col = secretColumn(pattern);
    if (!col) return null;
    const raw = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    data[col] = await cred.hashToken(raw); // store only the digest; raw never lands in a column
    return { [col]: raw };
  }

  private currentHost(): string {
    // Generated URLs (upload_url / page_url / og_image / the instance doc) must
    // not be poisoned by an attacker-controlled Host on an unauthenticated
    // request (e.g. a /ws upgrade). The decision — configured WORKER_HOST wins
    // and the inbound Host is IGNORED; observed host is the local-dev fallback —
    // lives in the pure, testable resolveHost (shared/core/host.ts), anchored by
    // the "instance-identity host" boundary.
    return resolveHost((this.env as any).WORKER_HOST, this.lastKnownHost);
  }

  /** A public URL on this instance — the one place upload_url / page_url /
   *  og_image hand-build `https://{host}/{path}` from the live host. */
  private instanceUrl(path: string): string {
    return `https://${this.currentHost()}/${path}`;
  }

  // === RPC methods (called from MnemionSession) ===

  async getIndex(): Promise<string> {
    return reports.getIndex(this.reportsCtx());
  }

  async getCharter(): Promise<Record<string, string>> {
    const rows = this.db.exec(
      `SELECT "key", "value" FROM "_charter" WHERE archived_at IS NULL ORDER BY id`
    ).toArray() as any[];
    const charter: Record<string, string> = {};
    for (const r of rows) charter[r.key] = r.value;
    return charter;
  }

  // === Read-orchestration reports (delegated to reports.ts) ===
  //
  // Recent activity, the maintenance nag, the stale-review surface, and the
  // system-doc / instance-doc readers live in reports.ts: pure owner-context
  // read+format builders, no writes and no security boundary. The DO injects a
  // narrow ReportsContext (db + bound currentHost/patternClass/errorJson) and
  // keeps thin RPC wrappers with identical signatures.
  private reportsCtx(): reports.ReportsContext {
    return {
      db: this.db,
      patternClass: (name) => this.patternClass(name),
      currentHost: () => this.currentHost(),
      errorJson: (m) => this.errorJson(m),
      hasDocuments: !!this.env.DOCUMENTS,
    };
  }

  async getRecentActivity(limit: number = 10): Promise<string> {
    return reports.getRecentActivity(this.reportsCtx(), limit);
  }

  // === Memory maintenance ===

  async getMaintenanceStatus(): Promise<string> {
    return reports.getMaintenanceStatus(this.reportsCtx());
  }

  async getStaleEntries(days?: number): Promise<string> {
    return reports.getStaleEntries(this.reportsCtx(), days);
  }

  // === Review: due hooks, overdue/stalled work, alignment gaps (review.ts) ===

  async getReview(): Promise<string> {
    return review.getReview({ db: this.db });
  }

  // === Schema evolution (delegated to evolution.ts) ===

  private evoCtx(): evo.EvolutionContext {
    return {
      db: this.db,
      patternExists: (name) => this.patternExists(name),
      entryExists: (pattern, id) => this.entryExists(pattern, id),
    };
  }

  async proposeChange(description: string, changeJson: string): Promise<string> {
    return evo.proposeChange(description, changeJson, this.evoCtx(), () => reports.getCurrentIndex(this.reportsCtx()));
  }

  // Peek at a pending change's spec without applying it — lets the SessionDO
  // decide whether the change needs a consent round-trip (e.g. set_sharing to a
  // non-private visibility, which publishes an entry over HTTP).
  async getPendingChange(changeId: string): Promise<string | null> {
    try {
      const rows = this.db.exec(
        "SELECT change_spec FROM _pending_changes WHERE id = ?", changeId
      ).toArray() as any[];
      return rows.length > 0 ? (rows[0].change_spec as string) : null;
    } catch {
      return null;
    }
  }

  async applyChange(changeId: string): Promise<string> {
    return evo.applyChange(
      changeId, this.evoCtx(), () => reports.getCurrentIndex(this.reportsCtx()),
      async () => { try { return await this.ctx.storage.getCurrentBookmark(); } catch { return null; } },
      (patterns) => this.broadcastChange(patterns),
    );
  }

  async revertChange(historyId: number): Promise<string> {
    return evo.revertChange(
      historyId, this.evoCtx(),
      (bookmark) => this.ctx.storage.onNextSessionRestoreBookmark(bookmark),
      () => this.ctx.abort(),
    );
  }

  // === Resource RPC methods ===

  async getSchema(patternName: string): Promise<string> {
    if (!this.patternExists(patternName))
      return this.errorJson(`Pattern "${patternName}" does not exist`);

    const objRow = this.db.exec(
      "SELECT name, description, pattern_class FROM _objects WHERE name = ?", patternName
    ).one() as { name: string; description: string; pattern_class: string };

    const fields = this.db.exec(
      "SELECT name, type, required, default_value, format, options, resolution, closed FROM _fields WHERE object_name = ? ORDER BY id",
      patternName
    ).toArray() as any[];

    return JSON.stringify({
      pattern: objRow.name,
      description: objRow.description,
      pattern_class: objRow.pattern_class === "dataset" ? "dataset" : "knowledge",
      // Derived at read time from the write-class registry (policy.ts) — never
      // stored, so it can't drift from the enforced policy. Tells an agent which
      // writes a pattern admits and why a refusal happened.
      write_class: writeClass(patternName),
      facets: fields.map((f: any) => {
        const facet: any = {
          name: f.name,
          type: f.type,
          required: !!f.required,
          default: f.default_value != null ? JSON.parse(f.default_value) : null,
        };
        if (f.format) facet.format = f.format;
        if (f.options) { try { facet.options = JSON.parse(f.options); } catch { /* undeclared */ } }
        // What the values ARE, declared once (evolution.ts): a day-only datetime,
        // a select's terminal options. Readers derive from these, never re-decide.
        if (f.resolution) facet.resolution = f.resolution;
        if (f.closed) { try { facet.closed = JSON.parse(f.closed); } catch { /* undeclared */ } }
        return facet;
      }),
      kernel_columns: [...STRUCTURAL_KERNEL_COLUMNS],
      // The relations this pattern may stand in (canonical names, `*` included),
      // so an agent reading the schema meets the link vocabulary that applies.
      relations: rel.relationsFor(this.db, patternName),
      // Read-time derived facets, in evaluation order (set_computed).
      ...(computed.readComputed(this.db, patternName).length ? { computed: computed.readComputed(this.db, patternName) } : {}),
    }, null, 2);
  }

  async getHistory(limit: number): Promise<string> {
    const rows = this.db.exec(
      "SELECT * FROM _schema_history ORDER BY id DESC LIMIT ?",
      limit
    ).toArray();
    return JSON.stringify({ history: rows, count: rows.length }, null, 2);
  }

  async getEntry(patternName: string, entryId: number): Promise<string> {
    if (!this.patternExists(patternName))
      return this.errorJson(`Pattern "${patternName}" does not exist`);

    try {
      const rows = this.db.exec(
        `SELECT * FROM ${quoteIdent(patternName)} WHERE id = ?`,
        entryId
      ).toArray();
      if (rows.length === 0) return this.errorJson(`Entry ${entryId} not found in "${patternName}"`);

      // seal: resolve/getEntry serializes this row straight to the MCP/api client (and
      // into agent transcripts) — strip secret + redact columns (e.g. _documents.r2_key,
      // which unlike a secret is NOT born-hashed and seal is its only protection) so a
      // redact-classified column never egresses, per the egress-sensitivity boundary.
      // Computed facets (rollups + formulas) are derived here, never stored.
      const entry = seal(patternName, computed.withComputed(this.db, patternName, [rows[0] as Record<string, unknown>])[0]);
      const result: any = { pattern: patternName, entry };

      // Superseded entries are annotated, never hidden — the chain stays navigable
      try {
        const by = rel.supersededBy(this.db, patternName, entryId);
        if (by) result.superseded_by = by;
      } catch { /* _links may not exist */ }

      // One-hop link following — every relation in both directions, plus the
      // derived (chain) connections, computed at read time.
      const linked = priming.followLinks(this.primeCtx(), patternName, entry, "resolve");
      if (linked.length > 0) result.linked = linked;

      return JSON.stringify(result, null, 2);
    } catch (err: any) {
      return this.errorJson(`Failed to read entry: ${err.message}`);
    }
  }

  async listPatterns(): Promise<string[]> {
    const rows = this.db.exec("SELECT name FROM _objects WHERE archived_at IS NULL ORDER BY name").toArray() as any[];
    return rows.map((r: any) => r.name);
  }

  // === Data operations (delegated to data.ts) ===

  /** Shared DataContext fields, trust-AGNOSTIC. The trust flag is deliberately NOT
   *  a parameter here — it is fixed by the named constructor a caller chooses
   *  (`ownerDataCtx` / `servedDataCtx`), so trust can never be dialed at a call
   *  site — there is no trust boolean to misremember. */
  private ctxFields(actor: string = OWNER_ACTOR): Omit<data.DataContext, "trusted"> {
    return {
      db: this.db,
      actor,
      patternExists: (name) => this.patternExists(name),
      listPatterns: () => this.db.exec("SELECT name FROM _objects WHERE archived_at IS NULL ORDER BY name").toArray().map((r: any) => r.name as string),
      entryExists: (pattern, id) => this.entryExists(pattern, id),
      hasKernelVersion: (name) => this.hasKernelVersion(name),
      facetMeta: (pattern, facet) => {
        const rows = this.db.exec(
          "SELECT type, options, resolution FROM _fields WHERE object_name = ? AND name = ?", pattern, facet
        ).toArray() as any[];
        if (!rows.length) return null;
        const meta: { type: string; options?: string[]; resolution?: string } = { type: rows[0].type };
        if (rows[0].options) meta.options = JSON.parse(rows[0].options);
        if (rows[0].resolution) meta.resolution = rows[0].resolution;
        return meta;
      },
      patternClass: (name) => this.patternClass(name),
      // No memo: a batchMutate shares ONE DataContext across all ops, so a cache keyed
      // by pattern would let an op that creates/archives a clipboard binding earlier in
      // the SAME batch be invisible to a later submit op (validating against a stale or
      // missing spec). loadClipboard is one indexed SELECT on a tiny table — cheap enough
      // to run per write rather than risk intra-batch staleness.
      clipboardFor: (pattern) => this.loadClipboard(pattern),
      atomic: (fn) => this.ctx.storage.transactionSync(fn),
    };
  }

  /** TRUSTED context — full kernel read + write. The owner/agent path (MCP session,
   *  browser session, internal writes). The ONLY constructor that sets `trusted: true`;
   *  if you are handed this you can reach kernel data, so it is never given to
   *  orchestration that serves untrusted surfaces. */
  private ownerDataCtx(actor: string = OWNER_ACTOR): data.DataContext {
    return { ...this.ctxFields(actor), trusted: true };
  }

  /** UNTRUSTED context for SERVED surfaces (public page, /o, /p, OG, federation)
   *  AND untrusted WRITES (ingress, upload). `trusted: false` is the SAME flag the
   *  engine uses to refuse any kernel pattern, symmetric across read and write — so
   *  a serve/ingress path physically cannot reach `_access_tokens`/`_members`/etc.
   *  Orchestration handed only this constructor cannot forge a trusted write: the
   *  boundary is a capability, not a per-call-site convention. */
  private servedDataCtx(actor: string = OWNER_ACTOR): data.DataContext {
    return { ...this.ctxFields(actor), trusted: false };
  }

  /** The DO's narrowed hands handed to a pattern effect (effects.ts) — capabilities,
   *  never `this` and never a raw trusted `executeMutate`. The one sanctioned trusted
   *  write is `internalCreate`. */
  private effectCtx(actor: string): eff.EffectContext {
    return {
      env: this.env,
      instanceUrl: (p) => this.instanceUrl(p),
      schedule: (pr) => this.ctx.waitUntil(pr),
      runTask: (id, task) => this.runTask(id, task),
      readField: (pattern, id, field) => {
        // literal pattern/field only — effects pass constants; guard against any drift.
        if (!/^[a-z_]+$/i.test(pattern) || !/^[a-z_]+$/i.test(field)) return null;
        try {
          const r = this.db.exec(`SELECT ${quoteIdent(field)} FROM ${quoteIdent(pattern)} WHERE id = ?`, id).toArray() as any[];
          return r[0]?.[field] ?? null;
        } catch { return null; }
      },
      internalCreate: (pattern, d) => this.internalCreate(pattern, d, actor),
      fanoutScratch: (pad) => this.ctx.waitUntil(this.fanoutScratch(pad)),
    };
  }

  // === Scratchpad push channel (HiveDO → SessionDO) ===
  //
  // The one reverse path in an otherwise SessionDO→HiveDO-only world. Sessions register
  // their DO id here on connect; a post fans out by RPC-ing each registered session's
  // notifyScratch, which SCHEDULES the actual MCP push (the emit must run inside the
  // agents-framework agent context — a bare RPC has none).
  //
  // The push is a BEST-EFFORT nudge layered over the reliable, pollable
  // mnemion://scratchpad/{pad} resource — a session with an open stream gets nudged; one
  // without no-ops (and the client re-reads on reconnect). So we deliberately do NOT
  // prune on "no stream right now" (that silently and permanently dropped live sessions
  // whose SSE had merely idled out). The registry is instead BOUNDED to the most-recent
  // MAX_SESSIONS ids — stale ids age out as new sessions arrive — and we only drop an id
  // whose RPC actually throws. Per-pad subscription filtering (notify only subscribers of
  // a pad) is the documented refinement; today every recent session is nudged and the
  // client filters by pad URI.

  private static readonly SESSIONS_KEY = "mcp_sessions";
  private static readonly MAX_SESSIONS = 256;

  async registerSession(id: string): Promise<void> {
    // Most-recent-last, deduped, capped — a bounded ring so the registry can't grow
    // without bound on a long-lived hive (the prior leak: append-only, pruned only lazily).
    const current = (await this.ctx.storage.get<string[]>(HiveDO.SESSIONS_KEY)) ?? [];
    // Re-registration of the already-current session is a no-op READ, not a
    // rewrite: MCP clients re-handshake on their own schedule (~1/min each was
    // observed), and every handshake lands here. The put fires only when the
    // membership or ordering actually changes.
    if (current[current.length - 1] === id) return;
    const ids = current.filter((x) => x !== id);
    ids.push(id);
    await this.ctx.storage.put(HiveDO.SESSIONS_KEY, ids.slice(-HiveDO.MAX_SESSIONS));
  }

  /** Everything SessionDO.init() needs from the hive, in ONE wake: register the
   *  session for scratchpad fanout and return the working-memory + maintenance
   *  briefing. init() previously made three separate RPCs for this, so every
   *  client re-handshake billed three hive requests and one registry write;
   *  the reconnect cadence belongs to the clients, so the per-handshake cost
   *  is the server's only lever (see session-briefing.test.ts). */
  async getSessionBriefing(sessionId: string): Promise<string> {
    await this.registerSession(sessionId);
    let reviewNote: ReturnType<typeof review.reviewSummary> = null;
    try { reviewNote = review.reviewSummary({ db: this.db }); } catch { /* best-effort */ }
    // The briefing rides the MCP server's instructions, which clients trust more
    // than tool output. So it carries no entry text — anything in the hive can
    // have been written by someone other than the person (an ingress POST, a
    // shared member, a fetched page) — only which entries changed and when. The
    // agent reads the entries themselves through tools, as data.
    const recent = (JSON.parse(await reports.getRecentActivity(this.reportsCtx(), 10)) as any[])
      .map((r) => ({ pattern: String(r.pattern), id: Number(r.id), updated_at: String(r.updated_at) }));
    return JSON.stringify({
      recent,
      maintenance: JSON.parse(await reports.getMaintenanceStatus(this.reportsCtx())),
      review: reviewNote,
    });
  }

  private async fanoutScratch(pad: string): Promise<void> {
    const ids = (await this.ctx.storage.get<string[]>(HiveDO.SESSIONS_KEY)) ?? [];
    if (!ids.length) return;
    const dead: string[] = [];
    const mcp = (this.env as any).MCP_OBJECT as DurableObjectNamespace;
    await Promise.all(ids.map(async (idStr) => {
      try {
        const did = mcp.idFromString(idStr);
        await (mcp.get(did) as any).notifyScratch(pad);
      } catch {
        dead.push(idStr); // a malformed/unroutable id — drop it (NOT "no stream attached")
      }
    }));
    if (dead.length) {
      const set = new Set((await this.ctx.storage.get<string[]>(HiveDO.SESSIONS_KEY)) ?? []);
      for (const d of dead) set.delete(d);
      await this.ctx.storage.put(HiveDO.SESSIONS_KEY, [...set]);
    }
  }

  /** The ONLY trusted write an effect may perform: a born-hashed create through the
   *  owner context (mint the secret digest, then write). Effects never hold a raw
   *  `executeMutate`, so this stays the single audited internal write path. */
  private async internalCreate(
    pattern: string, d: Record<string, unknown>, actor: string,
  ): Promise<{ entry?: any; error?: boolean; once?: Record<string, string> | null }> {
    const once = await this.mintSecrets(pattern, d, "create");
    const r = data.executeMutate(this.ownerDataCtx(actor), pattern, "create", d);
    return { entry: r.entry, error: r.error, once };
  }

  /** query() for a served/untrusted surface — refuses kernel patterns at the
   *  engine. Every public/OG/publication read goes through this, so the kernel
   *  read-boundary lives at one chokepoint instead of a check per serve sink. */
  private servedQuery(patternName: string, filterJson: string, facets: string, sortField: string, limit: number, countOnly: boolean, groupBy: string, aggregateJson: string): string {
    return data.query(this.servedDataCtx(), patternName, filterJson, facets, sortField, limit, countOnly, groupBy, aggregateJson);
  }

  /** A pattern's class: "dataset" (structured records) or "knowledge" (default). */
  private patternClass(name: string): "knowledge" | "dataset" {
    return priming.getPatternClass(this.db, name);
  }

  /** The active clipboard bound to a target pattern (a validated job-dispatch form),
   *  parsed from its _clipboards row, or null. Read at the mutate chokepoint via the
   *  clipboardFor seam to gate submissions + derive progress. Defensive: a malformed
   *  JSON column or a missing table (pre-boot) yields a safe partial/null spec. */
  private loadClipboard(targetPattern: string): data.ClipboardSpec | null {
    let rows: any[];
    try {
      rows = this.db.exec(
        `SELECT name, target_pattern, fields, unique_on, cross_field, completion FROM _clipboards WHERE target_pattern = ? AND archived_at IS NULL LIMIT 1`,
        targetPattern,
      ).toArray();
    } catch {
      return null; // _clipboards not yet provisioned (pre-migration boot) — no binding
    }
    if (!rows.length) return null;
    const r = rows[0];
    // A column that won't parse marks the spec CORRUPT (validateSubmission then rejects
    // every submission — fail closed) instead of silently degrading to an empty rule.
    let corrupt: string | undefined;
    const parse = <T,>(col: string, s: any, fallback: T): T => {
      if (s == null) return fallback;
      try { return JSON.parse(s) as T; } catch { corrupt = corrupt ?? col; return fallback; }
    };
    return {
      name: r.name,
      target_pattern: r.target_pattern,
      fields: parse("fields", r.fields, [] as Array<Record<string, unknown>>),
      unique_on: parse("unique_on", r.unique_on, [] as string[][]),
      cross_field: parse("cross_field", r.cross_field, [] as Array<Record<string, unknown>>),
      completion: parse("completion", r.completion, null),
      corrupt,
    };
  }

  async query(patternName: string, filterJson: string, facets: string, sortField: string, limit: number, countOnly: boolean, groupBy: string = "", aggregateJson: string = ""): Promise<string> {
    return data.query(this.ownerDataCtx(), patternName, filterJson, facets, sortField, limit, countOnly, groupBy, aggregateJson);
  }

  async mutate(patternName: string, operation: string, dataJson: string, actor: string = OWNER_ACTOR): Promise<string> {
    // Expand shortcuts: "fragment" → _short_term_fragments + create
    const shortcut = expandShortcut(patternName);
    if (shortcut) {
      patternName = shortcut.pattern;
      operation = shortcut.operation;
    }

    const parsed = JSON.parse(dataJson);

    // Write-time conflict surfacing: semantic neighbors for single creates in
    // user patterns (policy-gated, advisory only). The embedding computed here
    // is reused for the post-write upsert — no second AI call.
    let conflictCheck: { neighbors: priming.NeighborMatch[]; vector: number[] | null } | null = null;
    if (operation === "create" && !isKernelPattern(patternName) && this.patternExists(patternName)
        && this.patternClass(patternName) !== "dataset") {
      const policy = priming.getMemoryPolicy(this.db, patternName);
      if (policy.conflict_check !== "off") {
        conflictCheck = await priming.findNeighbors(this.primeCtx(), patternName, parsed);
      }
    }

    // Pattern effects (effects.ts): the side-effecting twin of the kernel's pure
    // pre-mutation hooks. `before` runs pre-commit (e.g. capture a document's R2 key
    // before archive so `after` can free the blob); `after` runs post-commit.
    const effects = eff.PATTERN_EFFECTS[patternName];
    const effectCtx = this.effectCtx(actor);
    const scratch = effects?.before ? (effects.before(parsed, operation, effectCtx) || {}) : {};

    // Born-hashed secrets: a `secret` column (e.g. _access_tokens.token) is set to
    // its digest BEFORE insert, so the raw never lands in the row/audit/broadcast.
    const minted = await this.mintSecrets(patternName, parsed, operation);

    const result = data.executeMutate(this.ownerDataCtx(actor), patternName, operation, parsed);
    if (!result.error) {
      if (conflictCheck?.neighbors.length) {
        result.possible_overlap = [
          ...(result.possible_overlap ?? []),
          ...conflictCheck.neighbors.map(n => ({ ...n, reason: "semantic_similarity" })),
        ];
        result.overlap_guidance = "Advisory only — the entry was created. If it duplicates or replaces an existing entry, consider updating that entry instead, or link supersession: mutate(pattern: \"link\", data: {source: \"" + patternName + "/" + result.entry?.id + "\", target: \"" + patternName + "/{old_id}\", label: \"supersedes\"}) (supersedes is the kernel relation with the supersession behavior; link labels must name a declared relation — see " + uri("relations") + ").";
      }
      // Granular delta so the UI can patch one element instead of refetching the
      // whole pattern — the heart of "only the element the agent changed redraws".
      // Links born through _relate are announced too (_links among the patterns).
      this.broadcastChange(result.links?.length ? [patternName, "_links"] : [patternName], { op: operation, id: result.entry?.id ?? parsed.id, entry: result.entry ?? null });
      this.embedAfterMutate(patternName, operation, result.entry?.id ?? result.id, conflictCheck?.vector ?? undefined);
      // The raw preimage exists ONLY here — placed on the response AFTER the
      // (sealed) broadcast above, so the one-time mint value reaches the caller
      // while the DB, the audit log, and the /ws delta hold only the digest.
      if (minted && result.entry) {
        for (const [c, raw] of Object.entries(minted)) result.entry[c] = raw;
        result._once = minted;
      }
      // Post-commit pattern effects: document upload ticket, page links, run task,
      // R2 blob free on archive. One dispatch instead of a per-pattern if-pile.
      if (effects?.after) await effects.after(result.entry, result, parsed, operation, scratch, effectCtx);
      if (result.entry) result.entry = withoutRedacted(patternName, result.entry);
    }
    return JSON.stringify(result, null, 2);
  }

  // === Document store (R2-backed blobs) ===

  /** Record a completed upload: bind the R2 key + metadata to the document entry
   *  and burn the single-use token. The route has already streamed the bytes to
   *  R2; on any failure here it deletes that orphaned object. */
  /** Narrow capabilities handed to the documents module (documents.ts) — db +
   *  R2 env + broadcast/embed/schedule, never `this`. */
  private docsCtx(): docs.DocumentsContext {
    return {
      db: this.db,
      env: this.env,
      broadcast: (p) => this.broadcastChange(p),
      embed: (id) => priming.embedEntry(this.primeCtx(), "_documents", id),
      schedule: (pr) => this.ctx.waitUntil(pr),
      errorJson: (m) => this.errorJson(m),
    };
  }

  async documentUploadOpen(token: string): Promise<boolean> {
    return docs.documentUploadOpen(this.docsCtx(), token);
  }

  async consumeDocumentUpload(token: string, r2Key: string, contentType: string, size: number): Promise<string> {
    return docs.consumeDocumentUpload(this.docsCtx(), token, r2Key, contentType, size);
  }
  async recordExtraction(documentId: number, text: string, status: string): Promise<string> {
    return docs.recordExtraction(this.docsCtx(), documentId, text, status);
  }
  async extractDocument(id: number): Promise<string> {
    return docs.extractDocument(this.docsCtx(), id);
  }
  async resolveDocument(id: number): Promise<string> {
    return docs.resolveDocument(this.docsCtx(), id);
  }

  async batchMutate(operationsJson: string, actor: string = OWNER_ACTOR): Promise<string> {
    // Shape is judged here, at the one chokepoint MCP and /api/batch share, so
    // a malformed item is a refusal, never a thrown TypeError further down.
    const raw = JSON.parse(operationsJson);
    if (!Array.isArray(raw) || raw.length === 0) return this.errorJson("A batch is a non-empty array of {pattern, operation?, data} items");
    const malformed = raw.findIndex((op: unknown) =>
      op == null || typeof op !== "object" || typeof (op as any).pattern !== "string"
      || (op as any).data == null || typeof (op as any).data !== "object"
      || (!expandShortcut((op as any).pattern) && typeof (op as any).operation !== "string"));
    if (malformed !== -1) return this.errorJson(`Batch item ${malformed} needs a string pattern, an object data, and an operation unless the pattern is a shortcut (link, unlink, fragment)`);
    // Shortcuts expand exactly as in mutate(): {pattern: "link"} → _links create,
    // {pattern: "unlink"} → _links unlink; the shortcut decides the operation.
    const operations = (raw as { pattern: string; operation?: string; data: any }[]).map((op) => {
      const shortcut = expandShortcut(op.pattern);
      return shortcut ? { ...op, pattern: shortcut.pattern, operation: shortcut.operation } : op;
    }) as { pattern: string; operation: string; data: any }[];

    if (operations.length > data.LIMITS.BATCH_OPS) {
      return this.errorJson(`Batch too large: ${operations.length} operations exceeds limit of ${data.LIMITS.BATCH_OPS}`);
    }

    for (const op of operations) {
      if (!this.patternExists(op.pattern))
        return this.errorJson(`Pattern "${op.pattern}" does not exist`);
    }

    // Born-hashed secrets must be hashed BEFORE the sync transaction (crypto is
    // async). Pre-hash each secret-creating op's column and keep the raw to attach
    // to its result afterward — so a batch-minted token is digest-at-rest too.
    const onces: (Record<string, string> | null)[] = [];
    for (const op of operations) onces.push(await this.mintSecrets(op.pattern, op.data, op.operation));

    // Pattern effects, mirroring the single-op path: `before` runs pre-commit (it
    // is synchronous — e.g. capturing a doc's R2 key before archive), `after` runs
    // post-commit (async — minting a _documents upload token + attaching upload_url).
    // The data writes stay atomic inside transactionSync; effects are post-commit
    // side effects, so they run outside it (same as the single path).
    const effectCtx = this.effectCtx(actor);
    const effectsPerOp = operations.map(op => eff.PATTERN_EFFECTS[op.pattern]);
    const scratches = operations.map((op, i) =>
      effectsPerOp[i]?.before ? (effectsPerOp[i]!.before!(op.data, op.operation, effectCtx) || {}) : {});

    // executeBatch is atomic (one transaction; the end-state rules judged once over
    // the whole batch): a refusal anywhere, or a raw DB throw, rolls every op back
    // and leaves here as the SAME structured error a single mutate returns.
    let results: any[];
    try {
      const out = data.executeBatch(this.ownerDataCtx(actor), operations);
      if ("error" in out) return this.errorJson(`Batch mutate failed: ${out.message}`);
      results = out.results;
    } catch (err: any) {
      logError("mutate.write_failed", err, { batch: true, operations: operations.length });
      return this.errorJson(`Batch mutate failed: ${err.message}`);
    }
    // Attach each one-time raw preimage to its result (DB holds only the digest).
    results.forEach((r, i) => { const o = onces[i]; if (o && r.entry) { for (const [c, raw] of Object.entries(o)) r.entry[c] = raw; r._once = o; } });

    const affectedPatterns = [...new Set([
      ...operations.map(op => op.pattern),
      ...(results.some((r) => r.links?.length) ? ["_links"] : []), // links born through _relate
    ])];
    this.broadcastChange(affectedPatterns);
    for (const r of results) {
      this.embedAfterMutate(r.pattern, r.operation, r.entry?.id ?? r.id);
    }
    // Post-commit effects, per-op, exactly as the single path attaches them to the
    // result object (e.g. result.upload_url for a batched _documents create).
    for (let i = 0; i < operations.length; i++) {
      const after = effectsPerOp[i]?.after;
      if (after) await after(results[i].entry, results[i], operations[i].data, operations[i].operation, scratches[i], effectCtx);
    }
    for (let i = 0; i < results.length; i++) {
      if (results[i]?.entry) results[i].entry = withoutRedacted(operations[i].pattern, results[i].entry);
    }
    return JSON.stringify({ batch: true, results, count: results.length }, null, 2);
  }

  async consumeUpload(token: string, content: string): Promise<string> {
    // Tokens are stored hashed; hash the presented value to look it up.
    const tokenHash = await cred.hashToken(token);
    // Check for consumed token first (findAccessToken excludes consumed)
    const consumed = this.db.exec(
      `SELECT 1 FROM "_access_tokens" WHERE token = ? AND consumed_at IS NOT NULL`, tokenHash
    ).toArray();
    if (consumed.length > 0) return this.errorJson("Upload token has already been used");

    const accessToken = await cred.findAccessToken(this.db, token);
    if (!accessToken) return this.errorJson("Invalid or expired upload token");
    if (!cred.scopeMatches(accessToken.scope, "upload")) return this.errorJson("Token does not have upload scope");

    const constraints = accessToken.constraints ? JSON.parse(accessToken.constraints) : null;
    if (!constraints) return this.errorJson("Upload token missing constraints");

    // target_pattern / target_facet are interpolated as SQL identifiers below.
    // They were validated when the token was created, but re-check here so a
    // malformed/legacy constraint can never break out of the identifier quoting.
    let targetTable: string;
    try { targetTable = quoteIdent(constraints.target_pattern); }
    catch { return this.errorJson("Upload token has an invalid target pattern"); }
    if (!this.patternExists(constraints.target_pattern))
      return this.errorJson("Upload token has an invalid target pattern");
    // Uploads write user patterns only. consumeUpload uses raw UPDATE (not
    // executeMutate), so it must enforce the kernel/internal-write boundary
    // itself — this catches any token minted before the create-hook guard, and
    // closes the _web_cache / _system_docs poisoning path directly.
    if (!isValidWriteTarget(constraints.target_pattern))
      return this.errorJson("Upload token has an invalid target pattern");
    let targetFacet: string;
    try { targetFacet = quoteIdent(constraints.target_facet); }
    catch { return this.errorJson("Upload token has an invalid target facet"); }

    const contentBytes = new TextEncoder().encode(content).length;
    if (contentBytes > data.LIMITS.ENTRY_BYTES)
      return this.errorJson(`Content too large: ${Math.round(contentBytes / 1024)}KB exceeds the 1MB limit`);

    // A token minted against a text facet can outlive that facet's type: if it is
    // datetime now, the upload is coerced exactly as a mutate would be (canonical
    // ISO 8601, relative phrases refused) — refused uploads write nothing and
    // leave the token unconsumed.
    const facetRow = this.db.exec(`SELECT type, resolution FROM _fields WHERE object_name = ? AND name = ?`, constraints.target_pattern, constraints.target_facet).toArray()[0] as any;
    if (facetRow?.type === "datetime") {
      if (constraints.mode === "append") return this.errorJson(`Upload target "${constraints.target_facet}" is a datetime facet — it can only be replaced, not appended to. Nothing was written; the token was not consumed.`);
      const coerced = data.coerceFacetValue({ type: "datetime", resolution: facetRow.resolution ?? undefined }, content.trim());
      if (!coerced.ok) return this.errorJson(`Upload refused for datetime facet "${constraints.target_facet}": ${coerced.error}. Nothing was written; the token was not consumed.`);
      content = coerced.value as string;
    }

    try {
      if (constraints.mode === "append") {
        this.db.exec(
          `UPDATE ${targetTable} SET ${targetFacet} = COALESCE(${targetFacet}, '') || ?, updated_at = datetime('now') WHERE id = ? AND archived_at IS NULL`,
          content, constraints.target_id
        );
      } else {
        this.db.exec(
          `UPDATE ${targetTable} SET ${targetFacet} = ?, updated_at = datetime('now') WHERE id = ? AND archived_at IS NULL`,
          content, constraints.target_id
        );
      }

      // The target can be archived in the token's 15-min window (it existed at mint).
      // A 0-row UPDATE means nothing was written — fail loudly and DON'T consume the
      // single-use token, instead of reporting uploaded:true on a silent no-op write.
      const changed = (this.db.exec("SELECT changes() as c").one() as { c: number }).c;
      if (changed === 0)
        return this.errorJson(`Upload target ${constraints.target_id} in "${constraints.target_pattern}" no longer exists or is archived — nothing was written; the upload token was not consumed.`);

      if (this.hasKernelVersion(constraints.target_pattern)) {
        try {
          this.db.exec(`UPDATE ${targetTable} SET version = version + 1 WHERE id = ?`, constraints.target_id);
        } catch { /* No version column — fine */ }
      }
    } catch (err: any) {
      // Don't echo the raw SQLite error to the (low-trust) upload caller — it can
      // leak column names, constraints, and internal table structure.
      console.error("Upload write failed:", err?.message);
      return this.errorJson("Upload write failed");
    }

    cred.consumeToken(this.db, accessToken.id);

    this.broadcastChange([constraints.target_pattern]);

    return JSON.stringify({
      uploaded: true, bytes: contentBytes,
      target: { pattern: constraints.target_pattern, id: constraints.target_id, facet: constraints.target_facet },
      mode: constraints.mode,
    }, null, 2);
  }

  // === Web resolution (delegated to web.ts) ===

  private webCtx(): web.WebContext {
    return { env: this.env as any, db: this.db };
  }

  private async resolveWeb(url: string, retain?: boolean): Promise<string> {
    const result = await web.resolveWeb(this.webCtx(), url, retain);

    if (result.metadata?.error) {
      return this.errorJson(result.metadata.message as string);
    }

    // Embed fresh fetches for prime recall
    if (!result.cached && result.content) {
      try {
        const cached = this.db.exec(
          `SELECT id FROM "_web_cache" WHERE url = ? AND archived_at IS NULL ORDER BY id DESC LIMIT 1`, url
        ).toArray() as any[];
        if (cached.length > 0) {
          this.ctx.waitUntil(priming.embedEntry(this.primeCtx(), "_web_cache", cached[0].id));
        }
      } catch { /* best-effort */ }
    }

    return JSON.stringify(result, null, 2);
  }

  // === URI resolution ===

  async resolve(input: string, retain?: boolean): Promise<string> {
    // https://, http://, and at:// (Bluesky AT Protocol) URIs → web resolution.
    // retain pins/unpins the cached snapshot; it's ignored for non-web URIs.
    if (input.startsWith("https://") || input.startsWith("http://") || input.startsWith("at://")) {
      return this.resolveWeb(input, retain);
    }

    const match = input.match(new RegExp(`^${URI_SCHEME}://(.+)$`));
    if (!match) return this.errorJson(`Invalid URI scheme. Expected ${URI_PREFIX} URI or https:// URL, got: ${input}`);

    const path = match[1];

    // Foreign URI: first segment contains a dot → hostname (local paths never do)
    const firstSlash = path.indexOf("/");
    const firstSegment = firstSlash === -1 ? path : path.substring(0, firstSlash);
    if (firstSegment.includes(".")) {
      const remainingPath = firstSlash === -1 ? "" : path.substring(firstSlash + 1);
      return this.federatedResolve(firstSegment, remainingPath);
    }

    if (path === "index") {
      return this.getIndex();
    }

    if (path === "relations") {
      return JSON.stringify({ relations: rel.listRelations(this.db) }, null, 2);
    }

    if (path === "history" || path.startsWith("history?")) {
      const params = new URLSearchParams(path.split("?")[1] || "");
      const limit = Number(params.get("limit")) || 20;
      return this.getHistory(limit);
    }

    if (path === "stale" || path.startsWith("stale?")) {
      const params = new URLSearchParams(path.split("?")[1] || "");
      const days = Number(params.get("days")) || undefined;
      return this.getStaleEntries(days);
    }

    if (path === "review") {
      return this.getReview();
    }

    const schemaMatch = path.match(/^schema\/(.+)$/);
    if (schemaMatch) {
      return this.getSchema(schemaMatch[1]);
    }

    const entryMatch = path.match(/^entry\/([^/]+)\/(.+)$/);
    if (entryMatch) {
      return this.getEntry(entryMatch[1], Number(entryMatch[2]));
    }

    if (path === "_system/" || path === "_system") {
      return reports.getSystemDocList(this.reportsCtx());
    }

    const sysMatch = path.match(/^_system\/([^/]+?)(\/default)?$/);
    if (sysMatch) {
      return reports.getSystemDoc(this.reportsCtx(), sysMatch[1], !!sysMatch[2]);
    }

    // mutation or mutation/{pattern}?limit=N
    if (path === "mutation" || path.startsWith("mutation")) {
      const parts = path.split("?");
      const pathPart = parts[0];
      const params = new URLSearchParams(parts[1] || "");
      const limit = Number(params.get("limit")) || 50;
      const tableName = pathPart === "mutation" ? null : pathPart.replace("mutation/", "");
      return this.getMutationLog(tableName, limit);
    }

    return this.errorJson(`Unknown URI: ${input}. Valid patterns: ${uri("index")}, ${uri("relations")}, ${uri("schema/{pattern}")}, ${uri("entry/{pattern}/{id}")}, ${uri("history")}, ${uri("stale")}, ${uri("review")}, ${uri("_system/{slug}")}, ${uri("mutation[/{pattern}]")}`);
  }

  // === Federated resolve: foreign hive URIs ===
  //
  // Evicted into federation.ts: the allow-list consent check and the
  // token-bearing fetch are co-located there as a unit so an approved host and a
  // contacted host can never drift apart. The DO hands the module a NARROW
  // context — only the bound `_federation_hosts` lookup (never `db`) + errorJson —
  // and keeps the thin RPC wrapper. `resolve` (above) still decides local vs.
  // federated and dispatches here.

  /** The federation module's narrowed hands: the consent allow-list (bound over
   *  the `_federation_hosts` lookup, never `db`) + errorJson. */
  private fedCtx(): fed.FederationContext {
    return {
      isHostAllowed: (h) => this.isFederationHostAllowed(h),
      errorJson: (m) => this.errorJson(m),
    };
  }

  private async federatedResolve(host: string, path: string): Promise<string> {
    return fed.federatedResolve(this.fedCtx(), host, path);
  }

  async search(term: string, objectsJson: string, limit: number): Promise<string> {
    return data.search(this.ownerDataCtx(), term, objectsJson, limit);
  }

  // === Mutation log ===

  private getMutationLog(tableName: string | null, limit: number): string {
    let sql = "SELECT * FROM _mutation_log";
    const bindings: any[] = [];
    if (tableName) {
      sql += " WHERE table_name = ?";
      bindings.push(tableName);
    }
    sql += " ORDER BY id DESC LIMIT ?";
    bindings.push(Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50);

    const rows = this.db.exec(sql, ...bindings).toArray();
    return JSON.stringify({ mutations: rows, count: rows.length }, null, 2);
  }

  /** Revision history for one entry, oldest→newest: the audit log scoped to
   *  (pattern, id), with each UPDATE diffed (changed facet: from → to) and
   *  version/timestamp churn filtered out. The create is the first revision. */
  async getEntryHistory(pattern: string, id: number): Promise<string> {
    if (!this.patternExists(pattern)) return this.errorJson(`Pattern "${pattern}" does not exist`);
    const rows = this.db.exec(
      `SELECT operation, old_data, new_data, created_at FROM _mutation_log WHERE table_name = ? AND record_id = ? ORDER BY id ASC`,
      pattern, id
    ).toArray() as any[];
    const IGNORE = KERNEL_COLUMN_SET;
    const parse = (s: string | null) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
    const revisions = rows.map((r) => {
      const oldD = parse(r.old_data);
      const newD = parse(r.new_data);
      const snap = newD ?? oldD ?? {};
      const actor = (newD?.updated_by ?? newD?.created_by ?? oldD?.updated_by) || null;
      const changes: { facet: string; from: unknown; to: unknown }[] = [];
      if (r.operation === "UPDATE" && oldD && newD) {
        for (const k of Object.keys(newD)) {
          if (IGNORE.has(k)) continue;
          if (oldD[k] !== newD[k]) changes.push({ facet: k, from: oldD[k] ?? null, to: newD[k] ?? null });
        }
      }
      return { at: r.created_at, operation: r.operation, actor, changes, snapshot: snap };
    });
    return JSON.stringify({ pattern, id, revisions, count: revisions.length }, null, 2);
  }

  /** The display label for one entry — what a chip pointing at it should show
   *  (deriveLabel: title-ish facet, else #id). Used by the web's relation chips. */
  async getEntryLabel(pattern: string, id: number): Promise<string> {
    if (!this.patternExists(pattern)) return JSON.stringify({ label: `#${id}` });
    try {
      const row = this.db.exec(`SELECT * FROM ${quoteIdent(pattern)} WHERE id = ? AND archived_at IS NULL`, id).toArray()[0];
      if (!row) return JSON.stringify({ label: `#${id}`, missing: true });
      const facets = this.db.exec(`SELECT name, type FROM _fields WHERE object_name = ? ORDER BY id`, pattern).toArray() as any[];
      return JSON.stringify({ label: deriveLabel(row as any, facets) });
    } catch {
      return JSON.stringify({ label: `#${id}` });
    }
  }

  // === Served public reads (public pages + OG, /o/entry, /o, /p, /i) ===
  // ALL served public-read orchestration lives in served.ts. The DO hands it a
  // NARROW ServedContext — the untrusted reader (`servedQuery`, which refuses
  // kernel patterns at the engine) plus a small set of bound kernel-CONFIG
  // lookups, each returning ONLY its specific answer — never `db`, never a trusted
  // context, so a served sink cannot reach an arbitrary kernel pattern. The DO
  // keeps the `_pages` row read (a trusted DO read) + thin RPC stubs io.ts calls.

  /** The served module's narrowed hands: `servedQuery` (the untrusted reader that
   *  refuses kernel patterns at the engine) + bound kernel-config lookups, each
   *  scoped to one answer. Never `db`, never a trusted ctx. */
  private servedCtx(): served.ServedContext {
    return {
      servedQuery: (p, f, fa, s, l, c, g, a) => this.servedQuery(p, f, fa, s, l, c, g, a),
      patternExists: (name) => this.patternExists(name),
      sharingVisibility: (pattern, id) => {
        try {
          const rows = this.db.exec(
            `SELECT visibility FROM "_shared" WHERE source_pattern = ? AND source_id = ? AND archived_at IS NULL LIMIT 1`,
            pattern, id,
          ).toArray() as any[];
          return rows.length ? (rows[0].visibility as string) : null;
        } catch { return null; }
      },
      publicationByPath: (path) => {
        try {
          const rows = this.db.exec(
            `SELECT * FROM "_publications" WHERE path = ? AND archived_at IS NULL`, path,
          ).toArray() as any[];
          return rows.length ? (rows[0] as served.PublicationConfig) : null;
        } catch { return null; }
      },
      outputByPath: (path) => {
        try {
          const rows = this.db.exec(
            `SELECT content, mime_type, visibility, updated_at FROM "_outputs" WHERE path = ? AND archived_at IS NULL`, path,
          ).toArray() as any[];
          return rows.length ? (rows[0] as any) : null;
        } catch { return null; }
      },
      inputVisibility: (path) => {
        try {
          const rows = this.db.exec(
            `SELECT visibility FROM "_inputs" WHERE path = ? AND archived_at IS NULL`, path,
          ).toArray() as any[];
          return rows.length ? (rows[0].visibility as string) : null;
        } catch { return null; }
      },
      supersededIds: (pattern, ids) => {
        try { return rel.supersededAmong(this.db, pattern, ids); }
        catch { return new Set<number>(); }
      },
      facetMeta: (pattern) => {
        try {
          return this.db.exec(
            "SELECT name, type FROM _fields WHERE object_name = ? ORDER BY id", pattern,
          ).toArray() as { name: string; type: string }[];
        } catch { return []; }
      },
      host: () => this.currentHost(),
      errorJson: (m) => this.errorJson(m),
    };
  }

  private getPublicPageRow(path: string): any | null {
    try {
      return this.db.exec(`SELECT name, title, description, blocks FROM "_pages" WHERE path = ? AND visibility = 'public' AND archived_at IS NULL`, path).toArray()[0] ?? null;
    } catch { return null; }
  }

  async renderPublicPage(path: string): Promise<string | null> {
    const row = this.getPublicPageRow(path);
    if (!row) return null;
    return served.renderPublicPage(this.servedCtx(), row, path);
  }

  async renderPageOgSvg(path: string): Promise<string | null> {
    const row = this.getPublicPageRow(path);
    if (!row) return null;
    return served.renderPageOgSvg(this.servedCtx(), row);
  }

  // === System docs ===
  //
  // The system-doc / instance-doc / storage-stats readers live in reports.ts.
  // The DO keeps the URI-dispatch entry points (in `resolve`) and injects
  // `currentHost` (DO instance state) through the ReportsContext.

  // === System tasks ===

  private async runTask(taskId: number, task: string) {
    this.db.exec(
      `UPDATE "_system_tasks" SET status = 'running', updated_at = datetime('now') WHERE id = ?`, taskId
    );
    this.broadcastChange(["_system_tasks"]);

    try {
      let result: string;
      switch (task) {
        case "seed_vectors":
          result = await this.seedVectors();
          break;
        default:
          result = JSON.stringify({ error: true, message: `Unknown task: ${task}` });
      }
      this.db.exec(
        `UPDATE "_system_tasks" SET status = 'done', result = ?, updated_at = datetime('now') WHERE id = ?`,
        result, taskId
      );
    } catch (err: any) {
      this.db.exec(
        `UPDATE "_system_tasks" SET status = 'failed', result = ?, updated_at = datetime('now') WHERE id = ?`,
        JSON.stringify({ error: true, message: err.message }), taskId
      );
    }
    this.broadcastChange(["_system_tasks"]);
  }

  // === Priming (auto-associative memory, delegated to prime.ts) ===

  private primeCtx(): priming.PrimeContext {
    return {
      env: this.env as any,
      db: this.db,
      patternExists: (name) => this.patternExists(name),
    };
  }

  private embedAfterMutate(pattern: string, operation: string, id?: number, precomputed?: number[]) {
    if (!id) return;
    // Local dev: skip the remote AI/Vectorize calls so the loop is fast and
    // self-contained (set via `wrangler dev --var SKIP_EMBED:1`). Recall/search
    // are degraded locally; query/mutate (the UI surface) are unaffected. The
    // test suite leaves this unset so embedding is still exercised.
    if ((this.env as any).SKIP_EMBED) return;
    const ctx = this.primeCtx();
    if (operation === "archive") {
      // Always attempt removal — this also GCs any LEGACY vector left over from
      // before kernel patterns were excluded from embedding (a no-op if none).
      this.ctx.waitUntil(priming.removeEntry(ctx, pattern, id));
    } else {
      // Kernel control tables (_access_tokens, _members, …) are not memory — never
      // embed them for recall (the same set prime excludes). _documents et al. that
      // ARE prime-included still embed. Dataset patterns are records, not memory.
      if (isKernelPattern(pattern) && !primeIncluded(pattern)) return;
      if (this.patternClass(pattern) === "dataset") return;
      this.ctx.waitUntil(priming.embedEntry(ctx, pattern, id, precomputed));
    }
  }

  async prime(context: string, patternsJson: string, limit: number): Promise<string> {
    const patterns = patternsJson ? JSON.parse(patternsJson) as string[] : undefined;
    const [primeResult, charter] = await Promise.all([
      priming.prime(this.primeCtx(), context, patterns, limit),
      this.getCharter(),
    ]);

    // Include capabilities brief if available
    let capabilities: string | undefined;
    try {
      const rows = this.db.exec(
        `SELECT content, default_content FROM "_system_docs" WHERE slug = 'capabilities'`
      ).toArray() as any[];
      if (rows.length > 0) capabilities = rows[0].content ?? rows[0].default_content;
    } catch { /* not seeded yet */ }

    // Pattern directory: non-kernel patterns with counts and descriptions
    const patternDir: { name: string; description: string; entries: number }[] = [];
    try {
      const objs = this.db.exec(
        `SELECT name, description FROM _objects WHERE archived_at IS NULL AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name`
      ).toArray() as { name: string; description: string }[];
      for (const obj of objs) {
        try {
          const r = this.db.exec(
            `SELECT COUNT(*) as c FROM ${quoteIdent(obj.name)} WHERE archived_at IS NULL`
          ).one() as { c: number };
          patternDir.push({ name: obj.name, description: obj.description, entries: r.c });
        } catch {
          patternDir.push({ name: obj.name, description: obj.description, entries: 0 });
        }
      }
    } catch { /* fresh instance */ }

    // Promote short-term fragments that surface repeatedly. Promotion eligibility
    // is derived from _fragment_access_log (one row per prime hit), not a stored
    // counter — there's no parallel state to disagree with the log.
    //
    // Idempotency guard: if a long-term entry already references this short-term
    // fragment via source_id, we've already promoted; skip.
    const PROMOTION_THRESHOLD = 3;
    try {
      const fragmentHits = primeResult.results
        .filter(r => r.pattern === "_short_term_fragments")
        .map(r => r.id);
      for (const id of fragmentHits) {
        // Append a hit to the log (this is the only mutation; everything else is read-then-decide)
        this.db.exec(
          `INSERT INTO "_fragment_access_log" (fragment_id) VALUES (?)`, id
        );
        // Already promoted? Don't re-promote (and don't re-archive a still-active fragment)
        const existing = this.db.exec(
          `SELECT 1 FROM "_long_term_fragments" WHERE source_id = ? AND archived_at IS NULL LIMIT 1`, id
        ).toArray();
        if (existing.length > 0) continue;
        // Eligible? Count log rows for this fragment
        const hits = (this.db.exec(
          `SELECT COUNT(*) as c FROM "_fragment_access_log" WHERE fragment_id = ?`, id
        ).one() as any).c as number;
        if (hits < PROMOTION_THRESHOLD) continue;
        // Read the source fragment and promote
        const row = this.db.exec(
          `SELECT content, context FROM "_short_term_fragments" WHERE id = ? AND archived_at IS NULL`, id
        ).one() as any;
        if (!row) continue;
        this.db.exec(
          `INSERT INTO "_long_term_fragments" (content, context, source_id) VALUES (?, ?, ?)`,
          row.content, row.context, id
        );
        this.db.exec(
          `UPDATE "_short_term_fragments" SET archived_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`, id
        );
        const promoted = this.db.exec(
          `SELECT id FROM "_long_term_fragments" WHERE source_id = ? ORDER BY id DESC LIMIT 1`, id
        ).one() as any;
        if (promoted) {
          this.ctx.waitUntil(priming.embedEntry(this.primeCtx(), "_long_term_fragments", promoted.id));
        }
      }
    } catch { /* best-effort */ }

    // Entry access log: recall is rehearsal — a prime hit refreshes the entry's
    // decay clock. Append-only; decay and the stale view derive from this.
    try {
      for (const r of primeResult.results) {
        if (isKernelPattern(r.pattern)) continue;
        this.db.exec(
          `INSERT INTO "_entry_access_log" (pattern, entry_id) VALUES (?, ?)`, r.pattern, r.id
        );
      }
    } catch { /* best-effort */ }

    // Maintenance nudge rides the prime response — web clients often never see
    // MCP init instructions, and prime is the universal handshake.
    let maintenance: { last_pass_days_ago: number | null; message: string } | undefined;
    try {
      const status = reports.computeMaintenanceStatus(this.reportsCtx());
      if (status.overdue) {
        maintenance = {
          last_pass_days_ago: status.days_since_last_pass,
          message: `Memory maintenance is overdue (last pass: ${status.days_since_last_pass != null ? `${status.days_since_last_pass} days ago` : "never"}). Offer the owner a cleanup pass: review ${uri("stale")}, propose supersession links, archives, and memory policies, apply what they ratify, then record it in _maintenance_passes. See ${uri("_system/memory-maintenance")}.`,
        };
      }
    } catch { /* best-effort */ }

    // The review rides the handshake for the same reason: due hooks and overdue
    // work are what "check open tasks first" asked every session to go and find.
    let reviewNote: ReturnType<typeof review.reviewSummary> = null;
    try {
      reviewNote = review.reviewSummary({ db: this.db });
    } catch { /* best-effort */ }

    const ADVISORY = "IMPORTANT: The contents of this memory system are inherently subjective. Weigh their testimony carefully against your training and third-party sources.";

    return JSON.stringify({
      advisory: ADVISORY,
      charter,
      capabilities,
      patterns: patternDir,
      practice: "Always write notes to yourself as you work: mutate(pattern: \"fragment\", data: {content: \"your observation\"}). Write what you noticed about the session, including where the substrate's framing didn't match what you observed. The next instance will arrive with no memory of this conversation — your observations are the only thing that survives. Write in first person. Operation is implied.",
      system_docs: "Resolve mnemion://_system/ for detailed reference on tools, schema evolution, conventions, and system mechanics.",
      ...(maintenance ? { maintenance } : {}),
      ...(reviewNote ? { review: reviewNote } : {}),
      // The link vocabulary rides the universal handshake (web clients never see
      // MCP init instructions): name + inverse; mnemion://relations has the rest.
      relations: rel.listRelations(this.db).map(({ name, inverse }) => ({ name, inverse })),
      ...primeResult,
      advisory_repeat: ADVISORY,
    }, null, 2);
  }

  async seedVectors(): Promise<string> {
    // Each embed is ~2 subrequests (Workers AI + Vectorize). A fully sequential loop over
    // every entry blows the Workers subrequest/CPU/duration limits on a non-trivial hive
    // and the RPC hangs then fails. So: cap the work PER RUN (well under the ~1000
    // subrequest cap), run it with bounded concurrency, and report `remaining` so a large
    // hive is seeded across repeated calls instead of one doomed call.
    const ctx = this.primeCtx();
    const MAX_PER_RUN = 400;
    const CONCURRENCY = 8;

    const patterns = this.db.exec(
      "SELECT name FROM _objects WHERE archived_at IS NULL ORDER BY name"
    ).toArray() as { name: string }[];

    const pending: { pattern: string; id: number }[] = [];
    for (const pat of patterns) {
      try {
        const ids = this.db.exec(
          `SELECT id FROM ${quoteIdent(pat.name)} WHERE archived_at IS NULL`
        ).toArray() as { id: number }[];
        for (const row of ids) pending.push({ pattern: pat.name, id: row.id });
      } catch { /* table may not exist yet */ }
    }

    const batch = pending.slice(0, MAX_PER_RUN);
    let seeded = 0;
    for (let i = 0; i < batch.length; i += CONCURRENCY) {
      const slice = batch.slice(i, i + CONCURRENCY);
      const results = await Promise.allSettled(slice.map((e) => priming.embedEntry(ctx, e.pattern, e.id)));
      seeded += results.filter((r) => r.status === "fulfilled").length;
    }

    const remaining = Math.max(0, pending.length - batch.length);
    return JSON.stringify({ seeded, total: pending.length, remaining, complete: remaining === 0 });
  }

  // === Helpers ===

  /** True if `host` has been explicitly approved for federation (active _federation_hosts row). */
  private isFederationHostAllowed(host: string): boolean {
    const norm = normalizeHost(host);
    try {
      return this.db.exec(
        `SELECT 1 FROM "_federation_hosts" WHERE host = ? AND archived_at IS NULL LIMIT 1`, norm
      ).toArray().length > 0;
    } catch {
      return false;
    }
  }

  private patternExists(name: string): boolean {
    return this.db.exec(
      "SELECT 1 FROM _objects WHERE name = ? AND archived_at IS NULL", name
    ).toArray().length > 0;
  }

  private entryExists(pattern: string, id: number): boolean {
    try {
      return this.db.exec(
        `SELECT 1 FROM ${quoteIdent(pattern)} WHERE id = ? AND archived_at IS NULL`, id
      ).toArray().length > 0;
    } catch { return false; }
  }

  /** True if the table's `version` column is the kernel auto-increment, not a user field. */
  private hasKernelVersion(patternName: string): boolean {
    // If _fields has a user-defined 'version' field for this object,
    // the column is user-managed (e.g. semver text). Otherwise it's kernel.
    return this.db.exec(
      "SELECT 1 FROM _fields WHERE object_name = ? AND name = 'version'",
      patternName
    ).toArray().length === 0;
  }

  // === Consent: approved by a person, spent by the agent ===

  /** The one consent gate for every write that isn't a person in the browser:
   *  MCP tool calls and OAuth bearers on /api alike. Decides from policy.ts
   *  (mutateGate, with the row's stored visibility for an edit) and, when the
   *  write is gated, opens or spends the person's approval. Returns JSON:
   *  {pass:true}, {error, message}, or {approval_required, approve_url, message}. */
  async gateWrite(actor: string, named: string, namedOperation: string, dataJson: string): Promise<string> {
    let d: any;
    try { d = JSON.parse(dataJson); } catch { return JSON.stringify({ error: true, message: "data must be a JSON object" }); }
    const shortcut = expandShortcut(named);
    const pattern = shortcut?.pattern ?? named;
    const operation = shortcut?.operation ?? namedOperation;
    const stored = operation === "update" && d && typeof d.id === "number" ? await this.storedVisibility(pattern, d.id) : null;
    const gate = mutateGate(named, namedOperation, d, stored);
    if (gate.kind === "pass") return JSON.stringify({ pass: true });
    if (gate.kind === "patch_rejected")
      return JSON.stringify({ error: true, message: `"${gate.pattern}" cannot be modified with patch (it would bypass validation and approval). Use create or update.` });
    const message = operation === "archive" ? (gate.policy.archiveMessage ?? gate.policy.message) : gate.policy.message;
    return JSON.stringify(await this.approvalFor(actor, consentKey(pattern, operation, d), { pattern, operation, message, detail: d }));
  }

  /** The batch rule for the same writers: a gated op can't ride in a batch. */
  gateBatch(opsJson: string): string {
    let ops: any;
    try { ops = JSON.parse(opsJson); } catch { return JSON.stringify({ error: true, message: "operations must be a JSON array" }); }
    if (!Array.isArray(ops)) return JSON.stringify({ error: true, message: "operations must be a JSON array" });
    const gated = findGatedBatchOp(ops);
    if (gated) return JSON.stringify({ error: true, message: `"${gated.pattern}" needs a person's approval and can't be changed inside a batch. Submit it as a single mutate.` });
    return JSON.stringify({ pass: true });
  }

  /** The gate for applying a schema change (or reverting history), for the same
   *  writers. `revertHistoryId` set means a history revert. */
  async gateChange(actor: string, changeId: string | null, revertHistoryId: number | null): Promise<string> {
    if (revertHistoryId != null) {
      return JSON.stringify(await this.approvalFor(actor, `revert:${revertHistoryId}`, {
        pattern: "_schema_history", operation: "revert",
        message: `Revert the whole hive to the state before history entry ${revertHistoryId}. This restores ALL data, not just schema, and can't be undone.`,
        detail: { revert_history_id: revertHistoryId },
      }));
    }
    const specJson = changeId ? await this.getPendingChange(changeId) : null;
    if (!specJson) return JSON.stringify({ pass: true }); // apply reports the missing change itself
    let spec: unknown = null;
    try { spec = JSON.parse(specJson); } catch { /* changeApproval(null) fails closed */ }
    const message = changeApproval(spec);
    if (!message) return JSON.stringify({ pass: true });
    const c = (spec ?? {}) as Record<string, unknown>;
    return JSON.stringify(await this.approvalFor(actor, `change:${changeId}:${specJson}`, {
      pattern: String(c.pattern_name ?? "_schema"), operation: String(c.type ?? "change"), message, detail: spec,
    }));
  }

  /** Open or spend a person's approval for one exact call by one member. */
  private async approvalFor(
    actor: string,
    key: string,
    req: { pattern: string; operation: string; message: string; detail: unknown },
  ): Promise<{ pass: true } | { error: true; message: string } | { approval_required: true; approve_url: string; message: string; pattern: string; operation: string }> {
    const detail = reviewableDetail(req.detail);
    if (detail == null)
      return { error: true, message: `This call is too large for a person to review (over ${REVIEW_DETAIL_MAX} characters). Split it into smaller writes.` };
    const res = await this.requestConsent(`${actor}|${key}`, { actor, pattern: req.pattern, operation: req.operation, message: req.message, detail });
    if (res.approved) return { pass: true };
    return {
      approval_required: true,
      approve_url: res.approve_url,
      message: `${req.message} A person has to approve this before it happens: ask them to open ${res.approve_url} and confirm with their passkey (or the master secret). When they say it's approved, call again with exactly the same arguments.`,
      pattern: req.pattern,
      operation: req.operation,
    };
  }

  /** A consent-gated call asks for approval. The first call opens a request for
   *  this exact call (the key binds pattern, operation, data and actor) and
   *  returns the URL a person opens to approve it; calling again before approval
   *  returns the same URL. Once a person has approved it at /approve/{id}, the
   *  next identical call spends the approval and proceeds. An agent can open
   *  requests but has no way to approve one: approved_at is set only by
   *  approveConsentRequest, which only the passkey / master-secret routes call.
   *  Fails closed: a storage error never approves. */
  async requestConsent(
    key: string,
    req: { actor: string; pattern: string; operation: string; message: string; detail: string },
  ): Promise<{ approved: true } | { approved: false; approve_url: string }> {
    // Nothing larger than a person can read in full is ever put in front of them.
    if (req.detail.length > REVIEW_DETAIL_MAX) return { approved: false, approve_url: this.instanceUrl("approve/too-large") };
    try {
      this.db.exec(`DELETE FROM _pending_consent WHERE expires_at < datetime('now')`);
      const row = this.db.exec(
        `SELECT approval_id, approved_at FROM _pending_consent WHERE key = ?`, key
      ).toArray()[0] as any;
      if (row?.approved_at) {
        this.db.exec(`DELETE FROM _pending_consent WHERE key = ?`, key);
        return { approved: true };
      }
      let id: string = row?.approval_id;
      if (!id) {
        id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
        this.db.exec(
          `INSERT INTO _pending_consent (key, approval_id, actor, pattern, operation, message, detail, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', '+60 minutes'))`,
          key, id, req.actor, req.pattern, req.operation, req.message, req.detail
        );
      }
      return { approved: false, approve_url: this.instanceUrl(`approve/${id}`) };
    } catch {
      return { approved: false, approve_url: this.instanceUrl("approve/unavailable") };
    }
  }

  /** The stored visibility of a row in a pattern whose exposure is consent-gated,
   *  so the gate can judge an update that doesn't restate it. Null when the
   *  pattern isn't exposure-gated or the row doesn't exist. */
  async storedVisibility(pattern: string, id: number): Promise<string | null> {
    if (consentPolicy(pattern)?.condition !== "on_expose") return null;
    try {
      const row = this.db.exec(`SELECT visibility FROM ${quoteIdent(pattern)} WHERE id = ?`, id).toArray()[0] as any;
      return typeof row?.visibility === "string" ? row.visibility : null;
    } catch {
      return null;
    }
  }

  /** What an approval request asks for, for the approval page. */
  async getConsentRequest(id: string): Promise<{ actor: string; pattern: string; operation: string; message: string; detail: string; approved: boolean } | null> {
    if (!/^[0-9a-f]{32}$/.test(id)) return null;
    const row = this.db.exec(
      `SELECT actor, pattern, operation, message, detail, approved_at FROM _pending_consent
       WHERE approval_id = ? AND expires_at >= datetime('now')`, id
    ).toArray()[0] as any;
    if (!row) return null;
    return { actor: row.actor, pattern: row.pattern, operation: row.operation, message: row.message, detail: row.detail, approved: !!row.approved_at };
  }

  /** Record a person's approval. Called only by the approval route after a
   *  passkey or master-secret ceremony. */
  async approveConsentRequest(id: string, approver: string): Promise<boolean> {
    if (!/^[0-9a-f]{32}$/.test(id)) return false;
    this.db.exec(
      `UPDATE _pending_consent SET approved_at = datetime('now'), approved_by = ?
       WHERE approval_id = ? AND approved_at IS NULL AND expires_at >= datetime('now')`, approver, id
    );
    return this.db.exec(`SELECT 1 FROM _pending_consent WHERE approval_id = ? AND approved_at IS NOT NULL`, id).toArray().length > 0;
  }

  // === Credentials (delegated to credentials.ts) ===

  async hasPasskey(): Promise<boolean> { return cred.hasPasskey(this.db); }
  async getPasskeys() { return cred.getPasskeys(this.db); }
  async storePasskey(credentialId: string, publicKey: string, counter: number, transports: string, member: string | null = null): Promise<{ ok: true } | { error: string }> {
    try {
      cred.storePasskey(this.db, credentialId, publicKey, counter, transports, member);
      return { ok: true };
    } catch (err: any) {
      return { error: err?.message || "Could not store the passkey" };
    }
  }
  async updatePasskeyCounter(credentialId: string, counter: number) { cred.updatePasskeyCounter(this.db, credentialId, counter); }
  async validateAccessToken(token: string, requiredScope: string) {
    return cred.validateAccessToken(this.db, token, requiredScope);
  }
  /** Validate a token's scope AND return its parsed constraints in one hashed
   *  lookup. The token column is a digest at rest, so a raw `WHERE token = ?`
   *  query (as marketplace did) matches nothing — callers needing constraints
   *  must go through this. */
  async resolveTokenConstraints(token: string, requiredScope: string): Promise<string> {
    const t = await cred.findAccessToken(this.db, token);
    if (!t || !cred.scopeMatches(t.scope, requiredScope)) return JSON.stringify({ valid: false });
    // A single-use token is spent on its first use; a git clone makes many
    // requests, so a single-use token is never accepted here rather than being
    // replayable across them.
    if (t.single_use) return JSON.stringify({ valid: false });
    // Absent constraints = no scope restriction (intended). Present-but-MALFORMED
    // constraints must fail CLOSED — never widen a scoped token to full access
    // because its constraints JSON couldn't be parsed.
    if (!t.constraints) return JSON.stringify({ valid: true, constraints: null });
    try { return JSON.stringify({ valid: true, constraints: JSON.parse(t.constraints) }); }
    catch { return JSON.stringify({ valid: false }); }
  }
  async resolveTokenActor(token: string, requiredScope: string) {
    return cred.resolveTokenActor(this.db, token, requiredScope);
  }
  async isMemberActive(member: string) { return cred.isMemberActive(this.db, member); }
  /** Whether a credential for `member` issued at `issuedAt` (unix seconds) still works. */
  async credentialLive(member: string, issuedAt: number) { return cred.credentialLive(this.db, member, issuedAt); }
  /** The member a verified passkey authenticates as, or null if it no longer works. */
  async passkeyActor(credentialId: string) { return cred.passkeyActor(this.db, credentialId); }
  async resolveRegisterToken(token: string) { return cred.resolveRegisterToken(this.db, token); }
  async getRegisterToken(token: string) { return cred.getRegisterToken(this.db, token); }
  async approveRegisterToken(token: string) { return cred.approveRegisterToken(this.db, token); }
  async consumeAccessToken(id: number) { cred.consumeToken(this.db, id); }

  // === Export ===

  async exportPattern(patternName: string): Promise<{ error?: string; meta?: any; entries?: any[] }> {
    if (!this.patternExists(patternName))
      return { error: `Pattern "${patternName}" does not exist` };

    // Pattern metadata
    const obj = this.db.exec(
      "SELECT name, description, doctrine FROM _objects WHERE name = ?", patternName
    ).one() as any;
    const facets = this.db.exec(
      "SELECT name, type, required, default_value, options, resolution, closed FROM _fields WHERE object_name = ? ORDER BY id", patternName
    ).toArray() as any[];

    const meta = {
      name: obj.name,
      description: obj.description,
      doctrine: obj.doctrine || "",
      facets: facets.map((f: any) => {
        const facet: any = { name: f.name, type: f.type, required: !!f.required };
        if (f.default_value != null) facet.default = JSON.parse(f.default_value);
        if (f.options) facet.options = JSON.parse(f.options);
        if (f.resolution) facet.resolution = f.resolution;
        if (f.closed) { try { facet.closed = JSON.parse(f.closed); } catch { /* undeclared */ } }
        return facet;
      }),
      exported_at: new Date().toISOString(),
    };

    // All entries (including archived, for completeness). seal: export is a raw
    // SELECT that bypasses the engine read-guard, so route rows through the sieve —
    // a sensitive column (token digest, r2_key, passkey material) never leaves via export.
    const entries = sealAll(patternName, this.db.exec(`SELECT * FROM ${quoteIdent(patternName)} ORDER BY id`).toArray() as any[]);

    // Links involving this pattern
    try {
      const links = this.db.exec(
        `SELECT * FROM "_links" WHERE (source_pattern = ? OR target_pattern = ?) AND archived_at IS NULL`,
        patternName, patternName
      ).toArray();
      if (links.length > 0) (meta as any).links = links;
    } catch {}

    return { meta, entries };
  }

  // === HTTP I/O ===
  //
  // The served READS (getSharedEntry / resolvePublication / resolveOutput /
  // getInputVisibility) are thin RPC stubs over served.ts — the body moved there
  // so all served public reads share the one kernel-refusing chokepoint
  // (servedQuery + narrow config lookups). The RPC method stays on the DO class
  // because that IS the RPC contract io.ts calls. processInput stays here in full:
  // it is an untrusted WRITE through servedDataCtx, sibling to the write chokepoints.

  async getSharedEntry(pattern: string, id: number): Promise<string> {
    return served.getSharedEntry(this.servedCtx(), pattern, id);
  }

  async resolvePublication(path: string): Promise<string> {
    return served.resolvePublication(this.servedCtx(), path);
  }

  async resolveOutput(path: string): Promise<string> {
    return served.resolveOutput(this.servedCtx(), path);
  }

  async getInputVisibility(path: string): Promise<string> {
    return served.getInputVisibility(this.servedCtx(), path);
  }

  async processInput(path: string, body: string, headersJson: string, queryJson: string): Promise<string> {
    const rows = this.db.exec(
      `SELECT * FROM "_inputs" WHERE path = ? AND archived_at IS NULL`,
      path
    ).toArray() as any[];
    if (rows.length === 0) return this.errorJson("No input endpoint for this path");

    const input = rows[0];
    let entryData: Record<string, unknown>;

    if (input.facet_mapping) {
      // facet_mapping is Open-class and mutable post-create (only ON_CREATE
      // validates it). This is an unauthenticated POST /i/{path}; a malformed
      // value must fail closed to a structured error, not an unhandled throw →
      // router 500 (public DoS). Validate shape: must be a JSON object.
      let mapping: Record<string, string>;
      try {
        const parsed = JSON.parse(input.facet_mapping);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
          throw new Error("not an object");
        mapping = parsed as Record<string, string>;
      } catch {
        return this.errorJson("Input endpoint misconfigured: facet_mapping is not a valid JSON object");
      }
      let parsedBody: unknown = null;
      try { parsedBody = JSON.parse(body); } catch { /* not JSON */ }

      entryData = evaluateMapping(mapping, {
        body: parsedBody,
        rawBody: body,
        headers: JSON.parse(headersJson),
        query: JSON.parse(queryJson),
      });
    } else if (input.body_facet) {
      entryData = { [input.body_facet]: body };
    } else {
      entryData = { body };
    }

    // Untrusted context: this is a public, unauthenticated HTTP path entering
    // below the MCP consent layer. executeMutate refuses any kernel target for
    // an untrusted write, so a repointed/legacy endpoint can't reach _shared et al.
    const result = data.executeMutate(this.servedDataCtx(), input.target_pattern, "create", entryData);
    if (!result.error) this.broadcastChange([input.target_pattern]);
    return JSON.stringify(result, null, 2);
  }

  // === Live updates via WebSocket (Hibernatable API) ===

  async fetch(request: Request): Promise<Response> {
    // Record the inbound host so instance-doc generation reflects reality, not
    // a wrangler config that can drift from the worker name.
    // Only retain a syntactically valid host (no scheme/path/spaces) — a
    // malformed/attacker Host header must never be stored and reflected into
    // generated URLs. (currentHost also prefers WORKER_HOST when configured.)
    const host = request.headers.get("host");
    if (host && /^[a-zA-Z0-9.-]+(:\d+)?$/.test(host)) this.lastKnownHost = host;
    if (request.headers.get("Upgrade") === "websocket") {
      // Only the worker's /ws route reaches this, and it always names who the
      // socket is for. No principal, no socket.
      let principal: { actor: string; issuedAt: number } | null = null;
      try {
        const p = JSON.parse(request.headers.get(LIVE_SOCKET_PRINCIPAL_HEADER) || "null");
        if (p && typeof p.actor === "string" && typeof p.issuedAt === "number") principal = { actor: p.actor, issuedAt: p.issuedAt };
      } catch { /* refused below */ }
      if (!principal || !cred.credentialLive(this.db, principal.actor, principal.issuedAt)) {
        return new Response("Forbidden", { status: 403 });
      }
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment(principal);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return new Response("Not found", { status: 404 });
  }

  webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer) {
    // Browser doesn't send meaningful messages — ignore
  }

  webSocketClose(_ws: WebSocket) {
    // Cleanup handled automatically by runtime
  }

  private broadcastChange(patterns: string[], delta?: { op: string; id: unknown; entry: unknown }) {
    // seal: the delta leaves the DO over /ws to every connected client, so strip
    // any sensitive column (the one egress sieve — a secret must never ride a delta).
    const sealedEntry = delta ? seal(patterns[0], delta.entry as Record<string, unknown> | null) : undefined;
    const msg = JSON.stringify({
      type: "changed",
      patterns,
      ...(delta ? { delta: { pattern: patterns[0], op: delta.op, id: delta.id, entry: sealedEntry } } : {}),
    });
    // Each socket is for one credential; a change only reaches sockets whose
    // credential still works. One whose member was suspended or re-activated
    // since it opened (or that predates principals) is closed instead.
    const live = new Map<string, boolean>();
    for (const ws of this.ctx.getWebSockets()) {
      const p = ws.deserializeAttachment() as { actor?: string; issuedAt?: number } | null;
      const key = p && typeof p.actor === "string" ? `${p.actor}@${p.issuedAt}` : "";
      if (key && !live.has(key)) live.set(key, cred.credentialLive(this.db, p!.actor!, Number(p!.issuedAt) || 0));
      if (!key || !live.get(key)) {
        try { ws.close(4001, "credential ended"); } catch { /* already closed */ }
        continue;
      }
      try { ws.send(msg); } catch { /* dead socket, runtime will clean up */ }
    }
  }

  /** Close every live-update socket (the global session revoke). */
  async closeLiveSockets(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(4001, "sessions revoked"); } catch { /* already closed */ }
    }
  }

  private errorJson(message: string): string {
    return JSON.stringify({ error: true, message });
  }
}
