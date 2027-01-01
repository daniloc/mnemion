// Kernel pattern pre-mutation rules
//
// Declarative hooks that validate and transform data before the generic
// INSERT/UPDATE/ARCHIVE logic in store.ts runs. Each kernel table's
// special behavior is visible in one place.
//
// @why Declarative pre-mutation hooks so each kernel table's special behavior
// lives in one visible place. IMMUTABLE / IMMUTABLE_AFTER_CREATE and the
// register-scope memberActive guard are defense-in-depth against specific
// attacks: an agent self-approving an invite (approved_at immutable),
// repointing a token's target after mint, or escalating an invite into
// owner-takeover. "Which patterns the system writes" and "which are valid
// ingress/upload targets" are intentionally NOT defined here — they derive from
// policy.ts so the boundary cannot drift between layers.
//
// Hooks for a FEATURE's own kernel pattern live in that feature's <dir>/hooks.ts
// (a feature owns its pattern's hooks, the same way it owns the pattern's schema +
// security). The EXPORTED ON_CREATE / ON_WRITE / IMMUTABLE here are
// mergeDisjoint(CORE_*, compose*(FEATURES)) — CORE infra hooks plus each feature's
// own, composed at module load. ENFORCEMENT does NOT move: applyKernelRules (this
// file, the one chokepoint every mutate runs through) reads the composed maps, so a
// feature hook fires byte-for-byte as a core one. The feature hooks.ts files import
// ONLY TYPES from this file, so the compose back-edge is type-only (no runtime
// cycle), and mergeDisjoint throws if a feature shadows a CORE pattern's hook.

import { isKernelPattern, isValidWriteTarget, consentPolicy } from "./policy";

/** The visibilities an exposure-gated pattern (outputs, documents, pages) may hold. */
const EXPOSURE_VISIBILITIES = ["private", "unlisted", "public"];
import { validateViewSpec, DEFAULT_VIEW_TYPE } from "../../shared/core/view-palette";
import { checkLinkWrite, revalidateLink, parseEntryRef, type RelationsContext } from "./relations";
import { computedNames } from "./computed";
import { FEATURES } from "../features";
import { composeOnCreate, composeOnWrite, composeImmutable } from "../features/compose";

export interface KernelContext {
  /** The member making this write (the owner sentinel for owner and internal writes). */
  actor: string;
  patternExists(name: string): boolean;
  facetMeta(pattern: string, facet: string): { type: string; options?: string[] } | null;
  /** A pattern's class — "dataset" (structured records) or "knowledge" (default).
   *  Used by the clipboards definition hook to require a dataset-class target. */
  patternClass(name: string): "knowledge" | "dataset";
  entryExists(pattern: string, id: number): boolean;
  /** An active, non-archived member with this label exists in the roster. */
  memberActive(label: string): boolean;
  /** The member already holds a passkey that still works (registered since they
   *  last became active). */
  hasLivePasskey(label: string): boolean;
  /** Read one column of one entry — used to resolve a row's existing values when
   *  a partial update doesn't carry them (e.g. a _views config edit that omits
   *  the target pattern). Returns null if the row/column is absent. */
  entryField(pattern: string, id: number, field: string): unknown;
  /** The relations registry's hands (db + existence probes). The `_links` hooks
   *  delegate every link check to relations.ts through it. */
  relations: RelationsContext;
}

export type HookResult = Record<string, unknown> | { error: true; message: string };
export type CreateHook = (data: Record<string, unknown>, ctx: KernelContext) => HookResult;

/** The shape of an IMMUTABLE / IMMUTABLE_AFTER_CREATE registry row. Exported so a
 *  feature can declare its pattern's immutable fields (in its own hooks.ts) against
 *  the same shape kernel.ts composes back in. */
export interface ImmutableRule { fields: string[]; message: string }

// Which patterns the system writes itself (caches/audit logs) and which are
// valid ingress/upload targets are derived from the write-class registry in
// policy.ts — see isInternalWriteProtected / isValidWriteTarget there.

// === Immutable fields — rejected on any operation ===

const CORE_IMMUTABLE: Record<string, ImmutableRule> = {
  _system_docs: {
    fields: ["default_content"],
    message: "default_content is immutable. It preserves the original seed for recovery.",
  },
  _access_tokens: {
    fields: ["approved_at", "consumed_at"],
    message: "approved_at and consumed_at are system-managed (passkey approval / single-use consumption) and cannot be set via mutate.",
  },
  _members: {
    fields: ["active_since"],
    message: "active_since is system-managed: it is set when a member becomes active, and every credential issued before it stops working.",
  },
};

// === Immutable-after-create fields — set once at create, frozen thereafter ===
//
// Distinct from IMMUTABLE (rejected on every op): these define a token's
// capability and are validated by the create hook, but must never be repointed
// by a later update/unarchive. Freezing scope/member/constraints/token closes the
// defense-in-depth gap where an update could repoint an existing token (e.g. to
// a different member) without re-passing the create-time validation.
export const IMMUTABLE_AFTER_CREATE: Record<string, ImmutableRule> = {
  _access_tokens: {
    fields: ["scope", "member", "constraints", "token"],
    message: "A token's scope, member, constraints, and value are fixed at creation. Archive it and mint a new one instead of editing them.",
  },
  _members: {
    // label is set at create (the invite names the member) and frozen after —
    // it's the stable handle passkeys, tokens, and attribution reference.
    // (Must NOT be in IMMUTABLE, which would reject it on create too.)
    fields: ["label"],
    message: "A member's label is immutable — it's the stable handle that passkeys, tokens, and attribution reference. Correct display_name instead, or re-invite under a new label.",
  },
  _inputs: {
    // target_pattern gates which pattern anonymous POSTs to /i can write. The
    // create hook confines it to a user pattern; freezing it after create stops
    // an update from repointing the endpoint at a kernel pattern (defense in
    // depth — processInput also re-validates at the write chokepoint).
    fields: ["target_pattern"],
    message: "An ingress endpoint's target_pattern is fixed at creation — it gates which pattern anonymous POSTs can write. Archive this endpoint and create a new one to retarget.",
  },
  _links: {
    // A link's endpoints and relation are what the create checks validated
    // (relations.ts checkLinkWrite). Freezing them means update/patch can never
    // repoint or relabel a link past those checks; `source`/`target` are the
    // shorthand spellings of the same endpoints. Unarchive re-validates (ON_WRITE).
    fields: ["source_pattern", "source_id", "target_pattern", "target_id", "label", "source", "target"],
    message: "A link's endpoints and relation are immutable once created. To move or relabel it, archive this link and create a new one.",
  },
};

// === Create hooks — validate + transform before INSERT ===

const CORE_ON_CREATE: Record<string, CreateHook> = {
  _access_tokens(data, ctx) {
    const scope = (data.scope as string) || "*";
    data.scope = scope;

    // Defense-in-depth: a token scope must use a recognized ROOT, so an agent can't
    // mint a weirdly-shaped scope string that scopeMatches' prefix rule might treat
    // more broadly than intended. (The consent gate also round-trips broad scopes;
    // this narrows the vocabulary the gate has to reason about.)
    if (!/^(\*|register|upload|document|marketplace|read|write)(:|$)/.test(scope))
      return { error: true, message: `Unrecognized token scope "${scope}". Use *, read[:…], write[:…], upload, document, marketplace, or register.` };

    // Token is BORN HASHED: hive.ts (mintSecrets) sets data.token to the system-
    // generated SHA-256 digest before this hook runs, so the raw preimage never
    // lands in the column/audit/broadcast. Accept ONLY that 64-hex digest — a
    // caller-supplied value was already overwritten, and a create path that
    // skipped minting (no digest) fails CLOSED here rather than minting a raw token.
    if (typeof data.token !== "string" || !/^[0-9a-f]{64}$/.test(data.token))
      return { error: true, message: "Access token value is system-generated and cannot be set." };

    // Member attribution is forgeable across EVERY scope, not just register:
    // resolveTokenActor trusts the token's `member` to stand in as that person.
    // An agent minting a `*`/`read`/etc. token could otherwise attribute it to
    // "owner" (or a member it isn't), forging attribution. A null/absent member
    // is fine (member-less → owner sentinel resolved downstream). If present, it
    // must be a real active roster member and never the owner sentinel. The
    // register branch keeps its own stricter rules (single-use, owner reject, …).
    if (data.member != null) {
      const member = data.member;
      if (typeof member !== "string" || member === "owner")
        return { error: true, message: 'A token\'s "member" cannot be "owner" — the owner sentinel is resolved automatically for member-less tokens and must never be token-attributable.' };
      if (!ctx.memberActive(member))
        return { error: true, message: `A token's "member" must be an active roster member; "${member}" is not in the roster.` };
    }
    // A token speaks for the member who minted it. Only the owner may mint a token
    // for someone else or a member-less one (which resolves to the owner), and
    // only the owner mints invites (who joins the hive, and whose passkey is bound
    // to whom, is the owner's decision). A member's own tokens are always theirs,
    // so a member can never make writes read as another person's.
    if (ctx.actor !== "owner") {
      if (scope === "register")
        return { error: true, message: "Only the owner can invite someone or bind a passkey to a member." };
      if (data.member == null) data.member = ctx.actor;
      else if (data.member !== ctx.actor)
        return { error: true, message: `A token you mint is attributed to you ("${ctx.actor}"); only the owner can mint a token for another member.` };
    }

    // Scope-specific validation
    if (scope === "upload" || scope.startsWith("upload:")) {
      let constraints = data.constraints;
      if (typeof constraints === "string") {
        try { constraints = JSON.parse(constraints); } catch {
          return { error: true, message: "constraints must be valid JSON" };
        }
      }
      if (!constraints || typeof constraints !== "object")
        return { error: true, message: "upload scope requires constraints: {target_pattern, target_id, target_facet}" };
      const c = constraints as Record<string, unknown>;
      if (!c.target_pattern || c.target_id == null || !c.target_facet)
        return { error: true, message: "upload constraints require target_pattern, target_id, and target_facet" };
      if (!isValidWriteTarget(c.target_pattern as string))
        return { error: true, message: `Upload tokens cannot target kernel pattern "${c.target_pattern}" — uploads write user patterns only.` };
      if (!ctx.patternExists(c.target_pattern as string))
        return { error: true, message: `Target pattern "${c.target_pattern}" does not exist` };
      if (!ctx.entryExists(c.target_pattern as string, c.target_id as number))
        return { error: true, message: `Target entry ${c.target_id} not found in "${c.target_pattern}"` };
      const meta = ctx.facetMeta(c.target_pattern as string, c.target_facet as string);
      if (!meta)
        return { error: true, message: `Facet "${c.target_facet}" does not exist on "${c.target_pattern}"` };
      if (meta.type !== "text")
        return { error: true, message: `Upload target facet must be text type, "${c.target_facet}" is ${meta.type}` };
      c.mode = c.mode || "replace";
      if (!["replace", "append"].includes(c.mode as string))
        return { error: true, message: `Invalid mode "${c.mode}". Use "replace" or "append".` };
      data.constraints = JSON.stringify(c);
      // Upload tokens: 15-min TTL, single-use
      // A ticket lives 15 minutes, whatever the caller asked for.
      data.expires_at = new Date(Date.now() + 15 * 60_000).toISOString();
      data.single_use = 1;
    }

    // Document-upload scope: binds a single-use token to a _documents entry.
    // Bytes go to R2 via POST /f/{token}; the entry records the result.
    if (scope === "document" || scope.startsWith("document:")) {
      let constraints = data.constraints;
      if (typeof constraints === "string") {
        try { constraints = JSON.parse(constraints); } catch {
          return { error: true, message: "constraints must be valid JSON" };
        }
      }
      if (!constraints || typeof constraints !== "object")
        return { error: true, message: "document scope requires constraints: {document_id}" };
      const c = constraints as Record<string, unknown>;
      if (c.document_id == null)
        return { error: true, message: "document constraints require document_id" };
      if (!ctx.entryExists("_documents", c.document_id as number))
        return { error: true, message: `Document ${c.document_id} not found` };
      // A document's bytes are written once (documents.ts refuses a second
      // upload too): no new ticket for a document that already has its file.
      if (ctx.entryField("_documents", c.document_id as number, "stored_at"))
        return { error: true, message: `Document ${c.document_id} already has its file. Create a new document to store another.` };
      data.constraints = JSON.stringify({ document_id: c.document_id });
      // A ticket lives 15 minutes, whatever the caller asked for.
      data.expires_at = new Date(Date.now() + 15 * 60_000).toISOString();
      data.single_use = 1;
    }

    // Register scope: a one-time passkey-registration link for inviting a
    // member. The holder of /setup?token=... registers a passkey bound to the
    // named member. Always single-use; short default TTL. The member is taken
    // from the token's `member` field (or constraints.member) and pinned into
    // constraints so the setup flow can read it.
    if (scope === "register") {
      let member = typeof data.member === "string" ? (data.member as string) : "";
      if (!member && data.constraints) {
        try {
          const c = typeof data.constraints === "string" ? JSON.parse(data.constraints) : data.constraints;
          if (c && typeof c.member === "string") member = c.member;
        } catch { /* validated below */ }
      }
      if (!member)
        return { error: true, message: "register scope requires member (the label of the member being invited)" };
      // The owner is NOT provisionable via an invite link — the owner's
      // bootstrap passkey is registered only through the master secret
      // (npm run setup). Allowing a register token to target "owner" would let
      // whoever opens the /setup URL register a passkey that authenticates as
      // the founder (full access). Reject it outright.
      if (member === "owner")
        return { error: true, message: 'register tokens cannot target the "owner" — the owner registers via the master secret. Invite a member with their own label.' };
      // The invitee must already exist as an active member (creating the member
      // is the consent-gated act; the token just attaches a credential to it).
      if (!ctx.memberActive(member))
        return { error: true, message: `register scope requires an existing active member; "${member}" is not in the roster. Create the member first, then mint the invite.` };
      // An invite only ever gives a passkey to a member who has none. A member
      // who already holds a working passkey can't be re-invited: that would let
      // whoever approves the invite register their own authenticator under
      // someone else's name. To reset a lost passkey, suspend the member and
      // re-activate them (which ends every old credential), then invite them.
      if (ctx.hasLivePasskey(member))
        return { error: true, message: `"${member}" already has a passkey. To reset it, suspend the member, set them active again (this ends all their old credentials), then mint a new invite.` };
      data.member = member;
      data.constraints = JSON.stringify({ member });
      data.single_use = 1;
      // An invite lives at most 7 days.
      const week = Date.now() + 7 * 24 * 60 * 60_000;
      const asked = typeof data.expires_at === "string" ? Date.parse(data.expires_at) : NaN;
      data.expires_at = new Date(Number.isFinite(asked) ? Math.min(asked, week) : week).toISOString();
    }

    // Default TTL for wildcard tokens (old auth code behavior)
    if (scope === "*" && !data.expires_at) {
      const ttl = typeof data.ttl_minutes === "number" ? data.ttl_minutes : 60;
      data.expires_at = new Date(Date.now() + ttl * 60_000).toISOString();
      delete data.ttl_minutes;
    }

    // Marketplace tokens: store plugin scope in constraints
    if (scope === "marketplace" || scope.startsWith("marketplace:")) {
      if (data.plugins) {
        data.constraints = JSON.stringify({ plugins: data.plugins });
        delete data.plugins;
      }
    }

    return data;
  },

  _members(data) {
    if (!data.label || typeof data.label !== "string")
      return { error: true, message: "label is required for _members (a stable handle, e.g. \"partner\")" };
    if ((data.label as string) === "owner")
      return { error: true, message: 'The "owner" member is reserved for the hive founder and already exists.' };
    const role = (data.role as string) || "member";
    if (!["owner", "member"].includes(role))
      return { error: true, message: `Invalid role "${role}". Use "member" (or "owner", reserved).` };
    if (role === "owner")
      return { error: true, message: 'Role "owner" is reserved for the founding member.' };
    data.role = role;
    const status = (data.status as string) || "active";
    if (!["active", "suspended"].includes(status))
      return { error: true, message: `Invalid status "${status}". Use "active" or "suspended".` };
    data.status = status;
    return data;
  },

  _outputs(data) {
    if (!data.path) return { error: true, message: "path is required for _outputs" };
    data.mime_type = data.mime_type || "text/plain";
    const vis = (data.visibility as string) || "private";
    if (!["public", "unlisted", "private"].includes(vis))
      return { error: true, message: `Invalid visibility "${vis}". Use "public", "unlisted", or "private".` };
    data.visibility = vis;
    return data;
  },

  _inputs(data, ctx) {
    if (!data.path) return { error: true, message: "path is required for _inputs" };
    if (!data.target_pattern) return { error: true, message: "target_pattern is required for _inputs" };
    if (!isValidWriteTarget(data.target_pattern as string))
      return { error: true, message: `Ingress cannot target kernel pattern "${data.target_pattern}" — inputs write user patterns only.` };
    if (!ctx.patternExists(data.target_pattern as string))
      return { error: true, message: `Target pattern "${data.target_pattern}" does not exist` };
    if (data.facet_mapping && typeof data.facet_mapping === "string") {
      try { JSON.parse(data.facet_mapping as string); } catch {
        return { error: true, message: "facet_mapping must be valid JSON" };
      }
    }
    if (data.body_facet && !ctx.facetMeta(data.target_pattern as string, data.body_facet as string))
      return { error: true, message: `Facet "${data.body_facet}" does not exist on "${data.target_pattern}"` };
    const vis = (data.visibility as string) || "private";
    if (!["public", "unlisted", "private"].includes(vis))
      return { error: true, message: `Invalid visibility "${vis}". Use "public", "unlisted", or "private".` };
    data.visibility = vis;
    return data;
  },

  _links(data, ctx) {
    // Accept the "pattern/id" shorthand (strict: one slash, integer id).
    for (const end of ["source", "target"] as const) {
      if (data[end] == null) continue;
      const parsed = parseEntryRef(data[end]);
      if (!parsed) return { error: true, message: `Invalid ${end} ${JSON.stringify(data[end])} — use "pattern/id" (e.g. "tasks/6").` };
      data[`${end}_pattern`] = parsed.pattern;
      data[`${end}_id`] = parsed.id;
      delete data[end];
    }

    if (!data.source_pattern || data.source_id == null) return { error: true, message: "source is required (e.g. source: \"tasks/6\")" };
    if (!data.target_pattern || data.target_id == null) return { error: true, message: "target is required (e.g. target: \"goals/9\")" };

    // Every link check — kernel endpoints, declared relation (inverse wording
    // swapped to canonical), existence, admitted patterns, uniqueness,
    // cardinality, acyclicity — lives in relations.ts, the one home of edge
    // vocabulary. The row is stored in canonical direction under the relation's name.
    const toInt = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v) as number;
    const check = checkLinkWrite(ctx.relations, {
      source_pattern: String(data.source_pattern), source_id: toInt(data.source_id),
      target_pattern: String(data.target_pattern), target_id: toInt(data.target_id),
    }, data.label);
    if ("error" in check) return check;
    return Object.assign(data, check);
  },

  _short_term_fragments(data) {
    if (!data.content) return { error: true, message: "content is required for _short_term_fragments" };
    return data;
  },

  _web_cache(data) {
    if (!data.url) return { error: true, message: "url is required for _web_cache" };
    if (!data.content) return { error: true, message: "content is required for _web_cache" };
    if (!data.source_adapter) return { error: true, message: "source_adapter is required for _web_cache" };
    if (!data.fetched_at) data.fetched_at = new Date().toISOString();
    return data;
  },

  _system_tasks(data) {
    if (!data.task) return { error: true, message: "task is required" };
    data.status = "pending";
    delete data.result;
    return data;
  },

  _federation_hosts(data) {
    if (!data.host || typeof data.host !== "string")
      return { error: true, message: "host is required for _federation_hosts (e.g. \"other.hive.dev\")" };
    const host = normalizeHost(data.host as string);
    if (!host) return { error: true, message: "host is required for _federation_hosts" };
    if (/\s/.test(host) || host.includes("/"))
      return { error: true, message: `Invalid federation host "${data.host}"` };
    if (!host.includes("."))
      return { error: true, message: `Federation host "${host}" must be a fully-qualified domain — federation is recognized by a dot in the host segment.` };
    if (isBlockedFederationHost(host))
      return { error: true, message: `Cannot add non-public host "${host}" to the federation allow-list (loopback/private/link-local/internal hosts are never federatable).` };
    data.host = host;
    return data;
  },

  _publications(data, ctx) {
    if (!data.path || typeof data.path !== "string" || !(data.path as string).trim())
      return { error: true, message: "path is required for _publications (served at GET /p/{path})" };
    data.path = (data.path as string).trim().replace(/^\/+/, "");
    if (!data.source_pattern || typeof data.source_pattern !== "string")
      return { error: true, message: "source_pattern is required for _publications" };
    if (isKernelPattern(data.source_pattern as string))
      return { error: true, message: `Kernel pattern "${data.source_pattern}" cannot be published — publications project user patterns only.` };
    if (!ctx.patternExists(data.source_pattern as string))
      return { error: true, message: `Pattern "${data.source_pattern}" does not exist` };
    if (!data.format || !["html", "rss", "json", "markdown"].includes(data.format as string))
      return { error: true, message: `format is required for _publications. Use "html", "rss", "json", or "markdown".` };
    if (data.filters != null) {
      try {
        const parsed = JSON.parse(data.filters as string);
        if (!Array.isArray(parsed) || parsed.some((f) => typeof f !== "string"))
          return { error: true, message: 'filters must be a JSON array of filter strings, e.g. ["status=done"]' };
      } catch {
        return { error: true, message: "filters must be valid JSON (an array of filter strings)" };
      }
    }
    if (data.limit != null && (typeof data.limit !== "number" || !(data.limit > 0)))
      return { error: true, message: "limit must be a positive number" };
    const vis = (data.visibility as string) || "public";
    if (!["public", "unlisted", "private"].includes(vis))
      return { error: true, message: `Invalid visibility "${vis}". Use "public", "unlisted", or "private".` };
    data.visibility = vis;
    return data;
  },

  _maintenance_passes(data) {
    if (!data.summary || typeof data.summary !== "string" || !(data.summary as string).trim())
      return { error: true, message: "summary is required — record what was reviewed and changed in this maintenance pass" };
    return data;
  },

  _shared(data, ctx) {
    if (!data.source_pattern) return { error: true, message: "source_pattern is required for _shared" };
    if (data.source_id == null) return { error: true, message: "source_id is required for _shared" };
    if (!ctx.patternExists(data.source_pattern as string))
      return { error: true, message: `Pattern "${data.source_pattern}" does not exist` };
    if (!ctx.entryExists(data.source_pattern as string, data.source_id as number))
      return { error: true, message: `Entry ${data.source_id} not found in "${data.source_pattern}"` };
    const vis = data.visibility || "public";
    if (!["public", "unlisted"].includes(vis as string))
      return { error: true, message: `Invalid visibility "${vis}". Use "public" or "unlisted".` };
    data.visibility = vis;
    return data;
  },
};

// === Write hooks — validate on create AND update (not just create) ===
//
// For kernel tables whose payload must stay valid through edits, not only at
// birth. _views is the case: an agent authors a view, then refines its config —
// both must validate against the view palette (the SSOT in view-palette.ts), so
// a malformed or facet-missing spec is refused at the mutate chokepoint rather
// than silently degrading in the renderer.
export type WriteHook = (data: Record<string, unknown>, operation: string, ctx: KernelContext) => HookResult;

const CORE_ON_WRITE: Record<string, WriteHook> = {
  // Endpoints and label are IMMUTABLE_AFTER_CREATE (refused before this runs), so
  // update/patch cannot repoint a link, and create was judged by ON_CREATE. Unarchive
  // revives a row the registry may no longer admit (retired relation, archived
  // endpoint, a cycle or duplicate formed meanwhile): it re-runs every create check.
  _links(data, operation, ctx) {
    if (operation !== "unarchive") return data;
    return revalidateLink(ctx.relations, data.id) ?? data;
  },

  // _members create-time validation (reserve "owner", enum status) is in ON_CREATE; this
  // ON_WRITE re-validates on UPDATE too — otherwise a trusted update could set role:"owner"
  // (the reservation is create-only) or an invalid status, bypassing the create checks.
  _members(data, operation, ctx) {
    if (data.role !== undefined) {
      if (!["owner", "member"].includes(data.role as string))
        return { error: true, message: `Invalid role "${data.role}". Use "member" ("owner" is reserved).` };
      if ((data.role as string) === "owner")
        return { error: true, message: 'Role "owner" is reserved for the founding member and cannot be assigned via mutate.' };
    }
    if (data.status !== undefined && !["active", "suspended"].includes(data.status as string))
      return { error: true, message: `Invalid status "${data.status}". Use "active" or "suspended".` };
    // Becoming active starts a fresh credential window: every passkey, token,
    // cookie, OAuth grant and socket issued before active_since stops working
    // (credentialLive in shared/Auth/credentials.ts). So re-activating a suspended
    // or archived member never revives their old credentials; they need a new invite.
    // The owner's own row is the root of the roster: it is never suspended.
    if (typeof data.id === "number" && ctx.entryField("_members", data.id as number, "label") === "owner"
        && data.status !== undefined && data.status !== "active")
      return { error: true, message: "The owner can't be suspended." };
    const stored = typeof data.id === "number" ? ctx.entryField("_members", data.id as number, "status") : null;
    const becomesActive =
      operation === "unarchive" ||
      (operation === "update" && data.status === "active" && stored !== "active");
    if (becomesActive) data.active_since = new Date().toISOString().replace("T", " ").slice(0, 19);
    return data;
  },

  _views(data, operation, ctx) {
    const isCreate = operation === "create";
    // A partial update carries only the changed fields; the rest stay on the
    // existing row. Resolve the EFFECTIVE pattern and view_type (payload ?? row)
    // so config roles + facet references can be checked even when the update
    // touches config alone.
    const fromRow = (field: string): string | null =>
      typeof data.id === "number" ? ((v) => (typeof v === "string" ? v : null))(ctx.entryField("_views", data.id as number, field)) : null;

    const target = typeof data.pattern === "string" ? (data.pattern as string) : (isCreate ? null : fromRow("pattern"));
    if (target && !ctx.patternExists(target)) {
      return { error: true, message: `View targets pattern "${target}", which does not exist.` };
    }
    // A view may name a computed facet (a table column, a total) as well as a stored one.
    const derived = target && ctx.relations?.db ? computedNames(ctx.relations.db, target) : [];
    const hasFacet = target ? (name: string) => ctx.facetMeta(target, name) != null || derived.includes(name) : null;

    const viewType = isCreate
      ? ((data.view_type as string) ?? DEFAULT_VIEW_TYPE)
      : (typeof data.view_type === "string" ? data.view_type : (fromRow("view_type") ?? undefined));

    const errors = validateViewSpec(viewType, data.config as string | null | undefined, hasFacet, { enforceRequired: isCreate });
    if (errors.length) {
      return { error: true, message: `Invalid view spec: ${errors.join(" ")}` };
    }
    return data;
  },
};

// === Effective hook registries — CORE infra hooks + each feature's own ===
//
// A feature owns the pre-mutation hooks for the kernel pattern(s) it owns, declared
// in its <dir>/hooks.ts (code, type-only kernel import) and folded in here. The
// EXPORTED maps below are what applyKernelRules reads — so moving a hook into a
// feature dir changes only WHERE it's declared; ENFORCEMENT stays at this kernel
// chokepoint, byte-for-byte. mergeDisjoint mirrors policy.ts: a feature that
// declares a hook for a CORE pattern is a bug and throws at module load (the
// composers already throw on feature↔feature collisions), so a feature can never
// silently override a core invariant — fail LOUD. A feature hook.ts that forgets to
// wire up is simply absent → the pattern falls through applyKernelRules' default
// (no transform), the same fail-closed behavior an unclassified pattern gets.
function mergeDisjoint<T>(core: Record<string, T>, feature: Record<string, T>, what: string): Record<string, T> {
  for (const k of Object.keys(feature))
    if (k in core) throw new Error(`feature ${what} collision: "${k}" is a CORE kernel pattern and cannot be redeclared by a feature`);
  return { ...core, ...feature };
}

export const ON_CREATE: Record<string, CreateHook> =
  mergeDisjoint(CORE_ON_CREATE, composeOnCreate(FEATURES), "on-create-hook");

export const ON_WRITE: Record<string, WriteHook> =
  mergeDisjoint(CORE_ON_WRITE, composeOnWrite(FEATURES), "on-write-hook");

export const IMMUTABLE: Record<string, ImmutableRule> =
  mergeDisjoint(CORE_IMMUTABLE, composeImmutable(FEATURES), "immutable-fields");

// === Mutate shortcuts — declared in the shortcuts.ts leaf, re-exported here ===

export { SHORTCUTS, expandShortcut, type Shortcut } from "./shortcuts";

// === Federation host validation ===

/** Normalize a federation host: lowercase, strip scheme and any path. */
export function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/\/.*$/, "");
}

/** True if an IPv4 address (by its high two octets) is in a non-public range. */
function isPrivateIPv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;   // this-network, private, loopback
  if (a === 169 && b === 254) return true;             // link-local incl. 169.254.169.254 metadata
  if (a === 172 && b >= 16 && b <= 31) return true;    // private
  if (a === 192 && b === 168) return true;             // private
  if (a === 100 && b >= 64 && b <= 127) return true;   // CGNAT
  return false;
}

/**
 * Parse an IPv4 literal in any inet_aton form (dotted 1-4 parts in decimal/octal/
 * hex, or a single integer) to its high two octets. Returns null when the string
 * is not an all-numeric IP literal (i.e. it is a hostname). WHATWG URL already
 * normalizes these to dotted-decimal, but we do not rely on that.
 */
function parseIPv4Literal(h: string): { a: number; b: number } | null {
  if (h.includes(":")) return null;
  const parts = h.split(".");
  if (parts.length === 0 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (p === "") return null;
    let n: number;
    if (/^0x[0-9a-f]+$/i.test(p)) n = parseInt(p, 16);
    else if (/^0[0-7]+$/.test(p)) n = parseInt(p, 8);
    else if (/^[0-9]+$/.test(p)) n = parseInt(p, 10);
    else return null; // not numeric -> hostname, not an IP literal
    if (!Number.isFinite(n) || n < 0) return null;
    nums.push(n);
  }
  let value: number;
  if (nums.length === 1) value = nums[0];
  else if (nums.length === 2) value = (nums[0] << 24) | (nums[1] & 0xffffff);
  else if (nums.length === 3) value = (nums[0] << 24) | ((nums[1] & 0xff) << 16) | (nums[2] & 0xffff);
  else value = (nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3];
  value = value >>> 0;
  return { a: (value >>> 24) & 0xff, b: (value >>> 16) & 0xff };
}

/**
 * Expand an IPv6 literal (brackets already stripped, optional zone id) to its 16
 * bytes, handling :: compression and a trailing embedded IPv4 (::ffff:1.2.3.4 /
 * ::1.2.3.4). Returns null for anything that is not a well-formed IPv6 literal.
 */
function parseIPv6Literal(str: string): number[] | null {
  let s = str.toLowerCase().split("%")[0]; // strip zone id (fe80::1%eth0)
  if (s.length === 0) return null;
  // Embedded IPv4 in the trailing 32 bits -> rewrite as two hextets.
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = tail.split(".");
    if (v4.length !== 4) return null;
    const o: number[] = [];
    for (const part of v4) {
      if (!/^\d{1,3}$/.test(part)) return null;
      const n = Number(part);
      if (n > 255) return null;
      o.push(n);
    }
    s = s.slice(0, lastColon + 1) +
      (((o[0] << 8) | o[1]).toString(16)) + ":" + (((o[2] << 8) | o[3]).toString(16));
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const hasGap = halves.length === 2;
  const back = hasGap ? (halves[1] ? halves[1].split(":") : []) : [];
  let hextets: string[];
  if (hasGap) {
    const missing = 8 - head.length - back.length;
    if (missing < 1) return null; // :: must stand for at least one zero group
    hextets = [...head, ...Array(missing).fill("0"), ...back];
  } else {
    hextets = head;
  }
  if (hextets.length !== 8) return null;
  const bytes: number[] = [];
  for (const h of hextets) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    const n = parseInt(h, 16);
    bytes.push((n >> 8) & 0xff, n & 0xff);
  }
  return bytes;
}

/** True if a 16-byte IPv6 address is loopback/unspecified/ULA/link-local, or an
 *  embedded (mapped/compatible/NAT64) private IPv4. */
function isBlockedIPv6Bytes(b: number[]): boolean {
  const firstZero = (n: number) => b.slice(0, n).every((x) => x === 0);
  if (firstZero(15) && (b[15] === 0 || b[15] === 1)) return true;        // :: and ::1
  if ((b[0] & 0xfe) === 0xfc) return true;                               // ULA fc00::/7
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true;              // link-local fe80::/10
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true;              // site-local fec0::/10 (deprecated)
  if (firstZero(10) && b[10] === 0xff && b[11] === 0xff)                 // IPv4-mapped ::ffff:0:0/96
    return isPrivateIPv4(b[12], b[13]);
  if (firstZero(12)) return isPrivateIPv4(b[12], b[13]);                 // IPv4-compatible ::/96 (deprecated)
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b &&   // NAT64 64:ff9b::/96
      b.slice(4, 12).every((x) => x === 0))
    return isPrivateIPv4(b[12], b[13]);
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateIPv4(b[2], b[3]);  // 6to4 2002::/16 wrapping a private v4
  return false;
}

/**
 * True if a federation target points at a loopback, private, link-local, or
 * internal-only host. Such hosts can never be added to the allow-list and are
 * refused at resolve time - defense against SSRF and against an agent acting on
 * prompt-injected content probing internal infrastructure or cloud metadata.
 *
 * The host is normalized through the same URL parser fetch() uses, so the check
 * operates on the exact host the network stack will contact (handles userinfo,
 * ports, IPv4 in any base, IPv6 brackets, case). Anything unparseable as a host
 * fails closed (blocked). A public hostname whose DNS resolves to a private IP
 * cannot be caught here (no DNS API on Workers); that residual is covered by the
 * federation consent allow-list and per-hop redirect re-validation.
 */
export function isBlockedFederationHost(host: string): boolean {
  // Normalize FIRST, exactly as the federation fetch does (normalizeHost strips a
  // leading scheme://). Otherwise this and the fetch derive DIFFERENT hosts: e.g.
  // "x://169.254.169.254" → new URL("https://x://…").hostname === "x" (unblocked!)
  // here, while the fetch's normalizeHost yields the metadata IP. Aligning the two
  // closes the fail-open: the check sees the same host the request will contact.
  host = normalizeHost(host);
  let hostname: string;
  try {
    hostname = new URL(`https://${host}`).hostname.toLowerCase();
  } catch {
    return true; // not a parseable host -> refuse
  }

  // Strip a single trailing dot — "localhost." / "box.local." are the FQDN-root
  // form and resolve identically to the dotless name.
  if (hostname.endsWith(".")) hostname = hostname.slice(0, -1);

  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname.endsWith(".local") || hostname.endsWith(".internal") || hostname.endsWith(".lan")) return true;

  // IPv6 literal - WHATWG keeps the brackets on .hostname
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const bytes = parseIPv6Literal(hostname.slice(1, -1));
    if (!bytes) return true; // malformed IPv6 literal -> refuse
    return isBlockedIPv6Bytes(bytes);
  }

  // IPv4 literal in any base
  const v4 = parseIPv4Literal(hostname);
  if (v4 && isPrivateIPv4(v4.a, v4.b)) return true;

  return false;
}

// === Scope matching ===

/** Check if tokenScope grants access for requiredScope. Hierarchical prefix match with : boundary. */
export function scopeMatches(tokenScope: string, requiredScope: string): boolean {
  if (tokenScope === "*") return true;
  if (tokenScope === requiredScope) return true;
  if (requiredScope.startsWith(tokenScope + ":")) return true;
  return false;
}

// === Public API ===

/**
 * The immutability error for editing a single named facet on an existing entry,
 * or null if the facet is freely editable. Covers both IMMUTABLE (rejected on
 * any op) and IMMUTABLE_AFTER_CREATE (frozen after create). Used by the patch
 * path, which edits one facet by name and so can't rely on applyKernelRules'
 * top-level-key scan.
 */
export function immutableFieldError(pattern: string, facet: string): string | null {
  const imm = IMMUTABLE[pattern];
  if (imm && imm.fields.includes(facet)) return imm.message;
  const post = IMMUTABLE_AFTER_CREATE[pattern];
  if (post && post.fields.includes(facet)) return post.message;
  return null;
}

export function applyKernelRules(
  pattern: string,
  operation: string,
  data: Record<string, unknown>,
  ctx: KernelContext,
): HookResult {
  const rule = IMMUTABLE[pattern];
  if (rule) {
    for (const field of rule.fields) {
      if (field in data) return { error: true, message: rule.message };
    }
  }

  if (operation !== "create") {
    const postRule = IMMUTABLE_AFTER_CREATE[pattern];
    if (postRule) {
      for (const field of postRule.fields) {
        if (field in data) return { error: true, message: postRule.message };
      }
    }
  }

  // On create, run ON_CREATE first, then fall through to ON_WRITE (if present)
  // chaining the transformed data. A pattern may legitimately declare BOTH — its
  // create-shape hook AND an every-write validation — and both must fire on a
  // create. The create hook can add/transform fields (e.g. _access_tokens sets
  // expires_at), so ON_WRITE must see the *post-create* data. If ON_CREATE errors,
  // short-circuit and never reach ON_WRITE.
  // Every pattern whose exposure is consent-gated speaks the same three
  // visibilities, on every write, so no value outside them can slip past the
  // gate (which only recognises "private" as not exposed) or the serve paths.
  if (consentPolicy(pattern)?.condition === "on_expose" && "visibility" in data) {
    if (!EXPOSURE_VISIBILITIES.includes(data.visibility as string))
      return { error: true, message: `Invalid visibility "${String(data.visibility)}". Use "private", "unlisted", or "public".` };
  }

  // The owner's roster row is never archived: it's what the owner sentinel and
  // every owner-only rule resolve against.
  if (pattern === "_members" && operation === "archive" && typeof data.id === "number"
      && ctx.entryField("_members", data.id as number, "label") === "owner")
    return { error: true, message: "The owner's roster entry can't be archived." };

  let working = data;
  if (operation === "create" && ON_CREATE[pattern]) {
    const created = ON_CREATE[pattern](working, ctx);
    if ('error' in created) return created;
    working = created;
  }

  if (operation !== "archive" && ON_WRITE[pattern]) {
    return ON_WRITE[pattern](working, operation, ctx);
  }

  return working;
}
