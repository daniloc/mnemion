// Schema evolution engine
//
// Each change type is one row in CHANGE_TYPES: validate, preview, apply.
// The full evolution surface is visible by scanning this table.
// proposeChange and applyChange are generic dispatchers.
//
// @why Schema evolution is a declaration table (CHANGE_TYPES:
// validate/preview/apply per change type) so the full surface is scannable and
// adding a change type is one row, not a procedural chain. Changes are proposed
// then applied in two steps so the agent and the human can preview the index
// delta before committing; apply fires resource-update notifications.
// create_pattern reserves the `_` namespace here so a user pattern can never
// collide with the kernel namespace that isKernelPattern keys on.

import { PRODUCT_NAME, uri } from "../../shared/core/constants";
import { quoteIdent } from "../../shared/core/sql";
import { ensureAuditTriggers, dropColumn, isRebuildName, REBUILD_SUFFIX } from "./audit-triggers";
import { isKernelPattern } from "./policy";
import { FACET_RESERVED_COLUMNS, USER_OVERRIDABLE_KERNEL_COLUMNS } from "./kernel-columns";
import { isFormat, FORMAT_IDS } from "../../shared/core/format-palette";
import type { StoreIndex, IndexFacetEntry } from "./reports";
import { coerceFacetValue } from "./facet-values";
import * as rel from "./relations";
import { facetReferences, nonNullValues } from "./facet-references";
import { KERNEL_COLUMN_SET } from "./kernel-columns";
import { validateComputed } from "./computed";

// === Types ===

type DB = { exec: (sql: string, ...params: any[]) => { toArray: () => any[]; one: () => any } };

export interface EvolutionContext {
  db: DB;
  patternExists(name: string): boolean;
  entryExists(pattern: string, id: number): boolean;
}

// === Constants ===

const SQLITE_TYPE_MAP: Record<string, string> = {
  text: "TEXT", number: "REAL", integer: "INTEGER", boolean: "INTEGER", datetime: "TEXT", select: "TEXT",
};

const LIMITS = {
  NAME_MAX_LEN: 64,
  FACETS_PER_PATTERN: 64,
};

const PATTERN_CLASSES = new Set(["knowledge", "dataset"]);

function validateName(kind: string, name: string): string | null {
  if (!name || name.length > LIMITS.NAME_MAX_LEN)
    return `${kind} name must be 1–${LIMITS.NAME_MAX_LEN} characters, got ${name?.length ?? 0}`;
  try { quoteIdent(name); } catch {
    return `${kind} name must be lowercase, start with a letter, and contain only a-z, 0-9, hyphens, underscores. Got: "${name}"`;
  }
  return null;
}

// === Facet helpers ===

function validateFacets(
  facets: any[],
  ctx: EvolutionContext,
  existingFacets?: IndexFacetEntry[],
): string | null {
  for (const a of facets) {
    const nameErr = validateName("Facet", a.name);
    if (nameErr) return nameErr;
    if (!SQLITE_TYPE_MAP[a.type]) return `Unknown facet type: ${a.type}`;
    if (FACET_RESERVED_COLUMNS.has(a.name))
      return `Facet "${a.name}" is a kernel-provided column (auto-added to every pattern) and cannot be defined by the user`;
    if (existingFacets?.some((e) => e.name === a.name))
      return `Facet "${a.name}" already exists on the pattern`;
    // Reference facets are retired (Phase 3): a connection between entries is a
    // declared relation plus links, never a foreign-key column.
    if (a.links !== undefined)
      return `Facet "${a.name}" declares "links" — reference facets are retired. Connect entries with a relation instead: declare it with propose_change type "declare_relation" (or use a kernel default such as references or part-of), then link entries (or pass _relate on create).`;
    if (a.type === "select" && (!Array.isArray(a.options) || a.options.length === 0))
      return `Facet "${a.name}" is type select but has no options`;
    if (a.type !== "select" && a.options)
      return `Facet "${a.name}" has options but is not type select`;
    const declErr = validateFacetDeclarations(a.name, a.type, a.options, a.resolution, a.closed);
    if (declErr) return declErr;
    // A default is a value the engine writes on every create, so it goes through the
    // same chokepoint as a submitted one: a day-only datetime refuses a time of day
    // here as it does at write, and a select default must be one of its options.
    if (a.default_value != null) {
      const r = coerceFacetValue({ type: a.type, resolution: a.resolution }, a.default_value);
      if (!r.ok) return `Facet "${a.name}": default_value ${r.error}`;
      if (a.type === "select" && Array.isArray(a.options) && !a.options.includes(r.value))
        return `Facet "${a.name}": default_value must be one of its options`;
      a.default_value = r.value;
    }
  }
  return null;
}

/** What a facet's values ARE, declared once so no reader re-decides it:
 *  `resolution` on a datetime ("day" | "instant"), `closed` on a select (the
 *  subset of its options that end an item). */
const RESOLUTIONS = new Set(["day", "instant"]);

function validateFacetDeclarations(name: string, type: string, options: unknown, resolution: unknown, closed: unknown): string | null {
  if (resolution !== undefined && resolution !== null) {
    if (type !== "datetime") return `Facet "${name}" declares a resolution but is not type datetime`;
    if (typeof resolution !== "string" || !RESOLUTIONS.has(resolution))
      return `Facet "${name}": resolution must be "day" or "instant"`;
  }
  if (closed !== undefined && closed !== null) {
    if (type !== "select") return `Facet "${name}" declares closed values but is not type select`;
    if (!Array.isArray(closed) || closed.some((c) => typeof c !== "string"))
      return `Facet "${name}": closed must be an array of this facet's options`;
    const opts = Array.isArray(options) ? options : [];
    const stray = closed.filter((c) => !opts.includes(c));
    if (stray.length) return `Facet "${name}": closed values must be among its options; not options: ${stray.join(", ")}`;
    if (closed.length >= opts.length) return `Facet "${name}": at least one option must stay open`;
  }
  return null;
}

function facetToIndexEntry(a: any): IndexFacetEntry {
  const facet: IndexFacetEntry = {
    name: a.name, type: a.type, required: a.required ?? false,
    default: a.default_value ?? null,
  };
  if (a.options) facet.options = a.options;
  if (a.resolution) facet.resolution = a.resolution;
  if (a.closed) facet.closed = a.closed;
  return facet;
}

function facetToDDL(a: any): string {
  let col = `${quoteIdent(a.name)} ${SQLITE_TYPE_MAP[a.type]}`;
  if (a.required) col += " NOT NULL";
  if (a.default_value != null) {
    col += typeof a.default_value === "string"
      // Escape single quotes — default_value is owner-supplied and interpolated
      // into DDL (identifiers/literals can't be bound in CREATE/ALTER TABLE).
      ? ` DEFAULT '${a.default_value.replace(/'/g, "''")}'`
      : ` DEFAULT ${Number(a.default_value)}`;
  }
  return col;
}

function registerFacets(db: DB, patternName: string, facets: any[]): void {
  for (const a of facets) {
    db.exec(
      "INSERT INTO _fields (object_name, name, type, required, default_value, options, resolution, closed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      patternName, a.name, a.type, a.required ? 1 : 0,
      a.default_value != null ? JSON.stringify(a.default_value) : null,
      a.options ? JSON.stringify(a.options) : null,
      a.resolution ?? null,
      a.closed ? JSON.stringify(a.closed) : null,
    );
  }
}

// === Change type declarations ===

interface ChangeType {
  validate: (change: any, ctx: EvolutionContext, preview: StoreIndex) => string | null;
  preview:  (change: any, preview: StoreIndex) => void;
  apply:    (change: any, ctx: EvolutionContext) => void;
  /** What the propose/apply response shows (default: the touched pattern). */
  focus?:   (change: any, preview: StoreIndex) => Record<string, unknown>;
  /** What blocks the change, keyed by the preview field that lists it: existing
   *  data it would strand (violations) or config that still names what it removes
   *  (facet_references). Listed in the propose preview; at apply each is recomputed
   *  against CURRENT data and any item refuses — so a blocker that appears after
   *  propose blocks too. */
  blockers?: { violations?: BlockerFinder; facet_references?: BlockerFinder };
}

type BlockerFinder = (change: any, ctx: EvolutionContext) => { reason: string }[];

/** Every blocker a change type declares, evaluated now: [preview field, items]. */
function findBlockers(handler: ChangeType, change: any, ctx: EvolutionContext): [string, { reason: string }[]][] {
  return Object.entries(handler.blockers ?? {}).map(([field, find]) => [field, find!(change, ctx)]);
}

/** The relation-vocabulary focus: the relation as the change leaves it. */
const relationFocus = (change: any, preview: StoreIndex) =>
  ({ relation: preview.relations.find((r) => r.name === change.name) ?? { name: change.name ?? null } });

const CHANGE_TYPES: Record<string, ChangeType> = {

  create_pattern: {
    validate(change, ctx) {
      if (!change.pattern_name) return "pattern_name is required for create_pattern";
      const nameErr = validateName("Pattern", change.pattern_name);
      if (nameErr) return nameErr;
      // The leading-underscore namespace is reserved for kernel patterns — a
      // user pattern named "_foo" would collide with the write-class registry
      // (isKernelPattern) and be denied as unclassified. Refuse it at the source.
      if (isKernelPattern(change.pattern_name))
        return `Pattern name "${change.pattern_name}" is reserved — names starting with "_" belong to the kernel. Choose a name starting with a letter.`;
      // The `__rebuild` suffix names the temporary copy of a trigger-safe table
      // rebuild (audit-triggers.ts), which boot recovery acts on: never a pattern.
      if (isRebuildName(change.pattern_name))
        return `Pattern name "${change.pattern_name}" is reserved — names ending in "${REBUILD_SUFFIX}" belong to table-rebuild recovery. Choose another name.`;
      if (!change.doctrine) return "doctrine is required for create_pattern — describe how this pattern should be used";
      if (!change.facets?.length) return "At least one facet is required for create_pattern";
      if (change.facets.length > LIMITS.FACETS_PER_PATTERN)
        return `Too many facets: ${change.facets.length} exceeds limit of ${LIMITS.FACETS_PER_PATTERN}`;
      if (ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" already exists`;
      if (change.pattern_class != null && !PATTERN_CLASSES.has(change.pattern_class))
        return `Invalid pattern_class "${change.pattern_class}". Use "knowledge" (default) or "dataset".`;
      return validateFacets(change.facets, ctx);
    },
    preview(change, preview) {
      preview.patterns.push({
        name: change.pattern_name,
        description: change.pattern_description || "",
        doctrine: change.doctrine,
        ...(change.pattern_class === "dataset" ? { pattern_class: "dataset" } : {}),
        facets: change.facets.map(facetToIndexEntry),
        entry_count: 0,
        latest_activity: null,
      });
    },
    apply(change, { db }) {
      const colDefs = change.facets.map(facetToDDL);
      // `version` is the one user-overridable kernel column (USER_OVERRIDABLE_KERNEL_COLUMNS,
      // the same declaration FACET_RESERVED_COLUMNS excludes) — a user `version` facet
      // replaces the kernel default below. Every other kernel column is reserved, so it
      // can never appear here.
      const hasUserVersion = change.facets.some((a: any) => USER_OVERRIDABLE_KERNEL_COLUMNS.has(a.name));
      const kernelCols = [
        ...(hasUserVersion ? [] : ["version INTEGER NOT NULL DEFAULT 0"]),
        "created_at TEXT NOT NULL DEFAULT (datetime('now'))",
        "updated_at TEXT NOT NULL DEFAULT (datetime('now'))",
        // Attribution (Phase 2 shared hive): which member created/last-touched
        // this entry. Set by the mutate engine from the session actor.
        "created_by TEXT",
        "updated_by TEXT",
        "archived_at TEXT",
      ];
      db.exec(`CREATE TABLE ${quoteIdent(change.pattern_name)} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ${colDefs.join(",\n        ")},
        ${kernelCols.join(",\n        ")}
      )`);
      db.exec("INSERT INTO _objects (name, description, doctrine, pattern_class) VALUES (?, ?, ?, ?)",
        change.pattern_name, change.pattern_description || "", change.doctrine,
        change.pattern_class === "dataset" ? "dataset" : "knowledge");
      registerFacets(db, change.pattern_name, change.facets);
      ensureAuditTriggers(db, change.pattern_name);
    },
  },

  set_class: {
    validate(change, ctx) {
      if (!change.pattern_name) return "pattern_name is required for set_class";
      if (!ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" does not exist`;
      if (isKernelPattern(change.pattern_name))
        return `Pattern class applies to user patterns, not kernel pattern "${change.pattern_name}"`;
      if (!PATTERN_CLASSES.has(change.pattern_class))
        return `Invalid pattern_class "${change.pattern_class}". Use "knowledge" or "dataset".`;
      // A clipboard requires a dataset-class target (so submitted values are coerced and
      // the completion log aggregates soundly — clipboards/hooks.ts enforces it at bind
      // time). Demoting a bound pattern to knowledge would break that invariant out from
      // under the clipboard, so refuse it while a binding is active.
      if (change.pattern_class === "knowledge") {
        try {
          const bound = ctx.db.exec(
            `SELECT 1 FROM _clipboards WHERE target_pattern = ? AND archived_at IS NULL LIMIT 1`,
            change.pattern_name,
          ).toArray().length > 0;
          if (bound)
            return `Pattern "${change.pattern_name}" is bound by an active clipboard, which requires a dataset-class target. Archive the clipboard before demoting it to knowledge.`;
        } catch { /* _clipboards absent (pre-migration) → no binding to protect */ }
      }
      return null;
    },
    preview(change, preview) {
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      if (pat) {
        if (change.pattern_class === "dataset") pat.pattern_class = "dataset";
        else delete pat.pattern_class;
      }
    },
    // Affects future writes (validation) and recall (prime exclusion). Existing
    // rows are untouched; vectors already written linger until re-embedded or
    // archived — acceptable, prime filters dataset patterns at read time too.
    apply(change, { db }) {
      db.exec(
        "UPDATE _objects SET pattern_class = ? WHERE name = ?",
        change.pattern_class, change.pattern_name
      );
    },
  },

  add_facet: {
    validate(change, ctx, preview) {
      if (!change.pattern_name) return "pattern_name is required for add_facet";
      if (!change.facets?.length) return "At least one facet is required for add_facet";
      if (!ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" does not exist`;
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      if (!pat) return `Pattern "${change.pattern_name}" does not exist`;
      if (pat.facets.length + change.facets.length > LIMITS.FACETS_PER_PATTERN)
        return `Adding ${change.facets.length} facets would exceed the limit of ${LIMITS.FACETS_PER_PATTERN} facets per pattern`;
      // A NOT NULL column added to an EXISTING table needs a DEFAULT — SQLite
      // rejects `ALTER TABLE ADD COLUMN <c> <T> NOT NULL` with no default
      // unconditionally ("Cannot add a NOT NULL column with default value NULL"),
      // so the apply would always throw. (CREATE TABLE in create_pattern is fine,
      // hence this check lives here and not in the shared validateFacets.)
      for (const a of change.facets) {
        if (a.required && a.default_value == null)
          return `Facet "${a.name}": a required facet added to an existing pattern must provide a default_value (existing entries need a value for the new column).`;
        if (pat.computed?.some((c) => c.name === a.name))
          return `Facet "${a.name}" is already a computed facet of "${change.pattern_name}" — pick another name, or drop the computed facet with set_computed first.`;
      }
      return validateFacets(change.facets, ctx, pat.facets);
    },
    preview(change, preview) {
      const pat = preview.patterns.find((p) => p.name === change.pattern_name)!;
      for (const a of change.facets) pat.facets.push(facetToIndexEntry(a));
    },
    apply(change, { db }) {
      for (const a of change.facets) {
        let ddl = `ALTER TABLE ${quoteIdent(change.pattern_name)} ADD COLUMN ${facetToDDL(a)}`;
        db.exec(ddl);
      }
      registerFacets(db, change.pattern_name, change.facets);
      db.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(`_audit_${change.pattern_name}_insert`)}`);
      db.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(`_audit_${change.pattern_name}_update`)}`);
      db.exec(`DROP TRIGGER IF EXISTS ${quoteIdent(`_audit_${change.pattern_name}_delete`)}`);
      ensureAuditTriggers(db, change.pattern_name);
    },
  },

  set_sharing: {
    validate(change, ctx) {
      if (!change.pattern_name) return "pattern_name is required for set_sharing";
      if (change.entry_id == null) return "entry_id is required for set_sharing";
      if (isKernelPattern(change.pattern_name))
        return `Kernel pattern "${change.pattern_name}" cannot be shared — sharing exposes user-pattern entries only.`;
      if (!ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" does not exist`;
      if (!ctx.entryExists(change.pattern_name, change.entry_id))
        return `Entry ${change.entry_id} not found in "${change.pattern_name}"`;
      const vis = change.visibility ?? "public";
      if (!["public", "unlisted", "private"].includes(vis))
        return `Invalid visibility "${vis}". Use "public", "unlisted", or "private".`;
      return null;
    },
    preview() { /* sharing doesn't alter the schema index */ },
    apply(change, { db }) {
      const vis = change.visibility ?? "public";
      // Always archive existing sharing entry
      db.exec(
        `UPDATE "_shared" SET archived_at = datetime('now'), updated_at = datetime('now') WHERE source_pattern = ? AND source_id = ? AND archived_at IS NULL`,
        change.pattern_name, change.entry_id
      );
      if (vis !== "private") {
        db.exec(
          `INSERT INTO "_shared" (source_pattern, source_id, visibility) VALUES (?, ?, ?)`,
          change.pattern_name, change.entry_id, vis
        );
      }
    },
  },

  set_options: {
    validate(change, ctx, preview) {
      if (!change.pattern_name) return "pattern_name is required for set_options";
      if (!change.facet_name) return "facet_name is required for set_options";
      if (!ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" does not exist`;
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      if (!pat) return `Pattern "${change.pattern_name}" does not exist`;
      const facet = pat.facets.find((f) => f.name === change.facet_name);
      if (!facet) return `Facet "${change.facet_name}" does not exist on "${change.pattern_name}"`;
      if (facet.type !== "text" && facet.type !== "select")
        return `set_options only works on text or select facets, "${change.facet_name}" is ${facet.type}`;
      if (!Array.isArray(change.options) || change.options.length === 0)
        return "options must be a non-empty array of strings";
      // `closed`: which options end an item. Omitted keeps the current declaration
      // where it still fits the new options; null clears it.
      if (change.closed !== undefined) {
        const err = validateFacetDeclarations(change.facet_name, "select", change.options, undefined, change.closed);
        if (err) return err;
      } else if (facet.closed?.some((c) => !change.options.includes(c))) {
        return `The current closed values (${facet.closed.join(", ")}) are not all among the new options; pass closed explicitly`;
      }
      return null;
    },
    preview(change, preview) {
      const pat = preview.patterns.find((p) => p.name === change.pattern_name)!;
      const facet = pat.facets.find((f) => f.name === change.facet_name)!;
      facet.type = "select";
      facet.options = change.options;
      if (change.closed !== undefined) {
        if (change.closed) facet.closed = change.closed; else delete facet.closed;
      }
    },
    apply(change, { db }) {
      if (change.closed !== undefined) {
        db.exec(
          "UPDATE _fields SET type = 'select', options = ?, closed = ? WHERE object_name = ? AND name = ?",
          JSON.stringify(change.options), change.closed ? JSON.stringify(change.closed) : null, change.pattern_name, change.facet_name
        );
      } else {
        db.exec(
          "UPDATE _fields SET type = 'select', options = ? WHERE object_name = ? AND name = ?",
          JSON.stringify(change.options), change.pattern_name, change.facet_name
        );
      }
    },
  },

  set_resolution: {
    validate(change, ctx, preview) {
      if (!change.pattern_name) return "pattern_name is required for set_resolution";
      if (!change.facet) return "facet is required for set_resolution";
      if (!ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" does not exist`;
      if (isKernelPattern(change.pattern_name))
        return `Resolutions apply to user patterns, not kernel pattern "${change.pattern_name}"`;
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      const facet = pat?.facets.find((f) => f.name === change.facet);
      if (!facet) return `Facet "${change.facet}" does not exist on "${change.pattern_name}"`;
      return validateFacetDeclarations(change.facet, facet.type, undefined, change.resolution ?? "instant", undefined);
    },
    preview(change, preview) {
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      const facet = pat?.facets.find((f) => f.name === change.facet);
      if (facet) { if (change.resolution) facet.resolution = change.resolution; else delete facet.resolution; }
    },
    // Declaring "day" is refused while any stored value carries a time of day: the
    // declaration must be true of the data, never a wish. The writer resolves them.
    blockers: {
      violations: (change, ctx) => {
        if (change.resolution !== "day") return [];
        try {
          const rows = ctx.db.exec(
            `SELECT id, ${quoteIdent(change.facet)} AS v FROM ${quoteIdent(change.pattern_name)} WHERE ${quoteIdent(change.facet)} IS NOT NULL AND ${quoteIdent(change.facet)} NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`,
          ).toArray() as { id: number; v: string }[];
          return rows.map((r) => ({ reason: `${change.pattern_name}/${r.id} holds ${JSON.stringify(r.v)}, not a calendar day` }));
        } catch {
          return [];
        }
      },
    },
    apply(change, { db }) {
      db.exec(
        "UPDATE _fields SET resolution = ? WHERE object_name = ? AND name = ?",
        change.resolution ?? null, change.pattern_name, change.facet
      );
    },
  },

  set_doctrine: {
    validate(change, ctx) {
      if (!change.pattern_name) return "pattern_name is required for set_doctrine";
      if (!change.doctrine) return "doctrine is required for set_doctrine";
      if (!ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" does not exist`;
      return null;
    },
    preview(change, preview) {
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      if (pat) pat.doctrine = change.doctrine;
    },
    apply(change, { db }) {
      db.exec(
        "UPDATE _objects SET doctrine = ? WHERE name = ?",
        change.doctrine, change.pattern_name
      );
    },
  },

  set_memory_policy: {
    validate(change, ctx, preview) {
      if (!change.pattern_name) return "pattern_name is required for set_memory_policy";
      if (!ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" does not exist`;
      if (isKernelPattern(change.pattern_name))
        return `Memory policy applies to user patterns, not kernel pattern "${change.pattern_name}"`;
      const p = change.policy;
      if (p === null) return null; // explicit clear
      if (!p || typeof p !== "object" || Array.isArray(p))
        return "policy is required for set_memory_policy: {half_life_days?, conflict_check?, exclusive_facets?} (or null to clear)";
      const KNOWN = new Set(["half_life_days", "conflict_check", "exclusive_facets"]);
      for (const key of Object.keys(p)) {
        if (!KNOWN.has(key)) return `Unknown policy field "${key}". Valid: half_life_days, conflict_check, exclusive_facets`;
      }
      if (p.half_life_days != null && (typeof p.half_life_days !== "number" || !(p.half_life_days > 0)))
        return "half_life_days must be a positive number of days, or null for no decay";
      if (p.conflict_check != null && !["annotate", "off"].includes(p.conflict_check))
        return `Invalid conflict_check "${p.conflict_check}". Use "annotate" or "off".`;
      if (p.exclusive_facets != null) {
        if (!Array.isArray(p.exclusive_facets) || p.exclusive_facets.some((f: unknown) => typeof f !== "string"))
          return "exclusive_facets must be an array of facet names";
        const pat = preview.patterns.find((x) => x.name === change.pattern_name);
        for (const f of p.exclusive_facets) {
          if (!pat?.facets.some((x) => x.name === f))
            return `exclusive_facets names facet "${f}" which does not exist on "${change.pattern_name}"`;
        }
      }
      return null;
    },
    preview(change, preview) {
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      if (pat) pat.memory_policy = change.policy ?? null;
    },
    apply(change, { db }) {
      db.exec(
        "UPDATE _objects SET memory_policy = ? WHERE name = ?",
        change.policy ? JSON.stringify(change.policy) : null, change.pattern_name
      );
    },
  },

  set_computed: {
    validate(change, ctx, preview) {
      if (!change.pattern_name) return "pattern_name is required for set_computed";
      if (!ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" does not exist`;
      if (isKernelPattern(change.pattern_name))
        return `Computed facets apply to user patterns, not kernel pattern "${change.pattern_name}"`;
      if (change.computed === null) return null; // explicit clear
      if (change.computed === undefined)
        return "computed is required for set_computed: the full list of [{name, rollup: {relation, fn, facet?}} | {name, formula}] (null or [] clears)";
      const pat = preview.patterns.find((x) => x.name === change.pattern_name);
      return validateComputed(ctx.db, change.pattern_name, change.computed, pat?.facets ?? []);
    },
    preview(change, preview) {
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      if (!pat) return;
      if (change.computed?.length) pat.computed = change.computed;
      else delete pat.computed;
    },
    apply(change, { db }) {
      db.exec(
        "UPDATE _objects SET computed = ? WHERE name = ?",
        change.computed?.length ? JSON.stringify(change.computed) : null, change.pattern_name
      );
    },
  },

  set_facet_format: {
    validate(change, ctx, preview) {
      if (!change.pattern_name) return "pattern_name is required for set_facet_format";
      if (!ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" does not exist`;
      if (isKernelPattern(change.pattern_name))
        return `Facet formats apply to user patterns, not kernel pattern "${change.pattern_name}"`;
      if (!change.facet) return "facet is required for set_facet_format";
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      if (!pat?.facets.some((f) => f.name === change.facet))
        return `Facet "${change.facet}" does not exist on "${change.pattern_name}"`;
      if (change.format === null) return null; // explicit clear → derive from type
      if (typeof change.format !== "string" || !isFormat(change.format))
        return `format must be one of: ${FORMAT_IDS.join(", ")} (or null to clear)`;
      return null;
    },
    preview(change, preview) {
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      const facet = pat?.facets.find((f) => f.name === change.facet);
      if (facet) facet.format = change.format ?? undefined;
    },
    apply(change, { db }) {
      db.exec(
        "UPDATE _fields SET format = ? WHERE object_name = ? AND name = ?",
        change.format ?? null, change.pattern_name, change.facet
      );
    },
  },

  archive_pattern: {
    validate(change, ctx) {
      if (!change.pattern_name) return "pattern_name is required for archive_pattern";
      if (!ctx.patternExists(change.pattern_name))
        return `Pattern "${change.pattern_name}" does not exist`;
      if (isKernelPattern(change.pattern_name))
        return `Cannot archive kernel pattern "${change.pattern_name}"`;
      return null;
    },
    preview(change, preview) {
      preview.patterns = preview.patterns.filter((p) => p.name !== change.pattern_name);
    },
    // Owner decision O2: a container pattern can't be archived out from under
    // active members in other patterns (containment relations, relations.ts).
    blockers: { violations: (change, ctx) => rel.containmentHolders(ctx.db, change.pattern_name) },
    apply(change, { db }) {
      db.exec(
        "UPDATE _objects SET archived_at = datetime('now') WHERE name = ?",
        change.pattern_name
      );
    },
  },

  drop_facet: {
    validate(change, ctx, preview) {
      if (!change.pattern_name) return "pattern_name is required for drop_facet";
      if (!change.facet) return "facet is required for drop_facet";
      if (isKernelPattern(change.pattern_name))
        return `Facets of kernel pattern "${change.pattern_name}" are owned by code and cannot be dropped.`;
      if (!ctx.patternExists(change.pattern_name)) return `Pattern "${change.pattern_name}" does not exist`;
      if (KERNEL_COLUMN_SET.has(change.facet))
        return `"${change.facet}" is a kernel column (auto-provided on every pattern) and cannot be dropped.`;
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      const facet = pat?.facets.find((f) => f.name === change.facet);
      if (!pat || !facet) return `Facet "${change.facet}" does not exist on "${change.pattern_name}"`;
      // Owner decision O4: a not-yet-migrated reference facet (a foreign-key
      // column SQLite won't drop) is retired by the v19 boot migration to a
      // relation, never dropped here. Read straight from _fields: no read surface
      // reports references_object any more.
      const ref = ctx.db.exec(`SELECT references_object FROM _fields WHERE object_name = ? AND name = ?`, change.pattern_name, change.facet).toArray()[0] as any;
      if (ref?.references_object)
        return `"${change.facet}" is a reference facet (→ ${ref.references_object}); reference facets are retired in Phase 3 by migrating them to a relation (the next boot does it), not dropped. Declare a relation with declare_relation and link the entries instead.`;
      if (pat.facets.length <= 1)
        return `"${change.facet}" is the only facet of "${change.pattern_name}" — a pattern needs at least one facet. Archive the pattern instead.`;
      return null;
    },
    preview(change, preview) {
      const pat = preview.patterns.find((p) => p.name === change.pattern_name);
      if (pat) pat.facets = pat.facets.filter((f) => f.name !== change.facet);
    },
    focus: (change, preview) => ({ pattern: preview.patterns.find((p) => p.name === change.pattern_name) ?? { name: change.pattern_name }, dropped_facet: change.facet }),
    // Owner decision O3: refused while anything names the facet — no cascade, no
    // dangling reference (facet-references.ts declares every kind).
    blockers: { facet_references: (change, ctx) => facetReferences(ctx.db, change.pattern_name, change.facet) },
    apply(change, { db }) {
      // dropColumn is trigger-safe (the audit triggers name every column, so a
      // plain DROP COLUMN is refused): it drops, alters and rebuilds them.
      dropColumn(db, change.pattern_name, change.facet);
      db.exec("DELETE FROM _fields WHERE object_name = ? AND name = ?", change.pattern_name, change.facet);
    },
  },

  unarchive_pattern: {
    validate(change, { db }) {
      if (!change.pattern_name) return "pattern_name is required for unarchive_pattern";
      const rows = db.exec(
        "SELECT 1 FROM _objects WHERE name = ? AND archived_at IS NOT NULL", change.pattern_name
      ).toArray();
      if (rows.length === 0)
        return `No archived pattern "${change.pattern_name}" found`;
      return null;
    },
    preview() { /* pattern reappears after apply — preview unchanged */ },
    // Back-to-live entries are judged like any unarchive: no member under an
    // archived container, no entry lacking a required relation's link.
    blockers: { violations: (change, ctx) => rel.unarchivePatternViolations(ctx.db, change.pattern_name) },
    apply(change, { db }) {
      db.exec(
        "UPDATE _objects SET archived_at = NULL WHERE name = ?",
        change.pattern_name
      );
    },
  },

  // --- Relation vocabulary (relations.ts owns the rules; these rows wire them) ---

  declare_relation: {
    validate: (change, ctx) => rel.validateDeclare(ctx, change),
    preview(change, preview) { preview.relations.push(rel.declaredRelation(change, preview.relations)); },
    focus: relationFocus,
    blockers: { violations: (change, ctx) => rel.declareViolations(ctx.db, change) },
    apply: (change, ctx) => rel.declareRelation(ctx, change),
  },

  amend_relation: {
    validate: (change, ctx) => rel.validateAmend(ctx, change),
    preview(change, preview) {
      const i = preview.relations.findIndex((r) => r.name === change.name);
      if (i >= 0) preview.relations[i] = rel.amendedRelation(preview.relations[i], change);
    },
    focus: relationFocus,
    blockers: { violations: (change, ctx) => rel.amendViolations(ctx.db, change) },
    apply: (change, ctx) => rel.amendRelation(ctx, change),
  },

  retire_relation: {
    validate: (change, ctx) => rel.validateRetire(ctx, change),
    preview(change, preview) { preview.relations = preview.relations.filter((r) => r.name !== change.name); },
    focus: (change) => ({ relation: change.name ?? null, retired: true }),
    blockers: { violations: (change, ctx) => rel.retireViolations(ctx.db, change) },
    apply: (change, ctx) => rel.retireRelation(ctx, change),
  },
};

// The change types an agent may propose — the single source the MCP tool's
// `change.type` enum derives from (session.ts), so a new change type is exposed
// through MCP automatically and the protocol contract can't drift from the
// engine's CHANGE_TYPES table.
export const CHANGE_TYPE_NAMES = Object.keys(CHANGE_TYPES) as [string, ...string[]];

// === Generic dispatchers ===

// A change touches one pattern (or one entry within one). Returning the whole
// index + charter on every propose/apply is a multi-thousand-token drain that's
// ~95% irrelevant to the change — and the charter's epistemic_caution block
// alone dominates it. Return only what's needed to confirm the change looks
// right; agents that want the full picture resolve mnemion://index.
//
// The exception is downstream impact: a destructive change (archiving a pattern)
// can leave references elsewhere dangling. Minimalism that hides a broken
// reference is worse than the bloat, so we surface the affected set — the target
// plus what the change actually breaks. That's a targeted inbound-reference
// query, not a re-serialization of the hive.
function focusedPreview(change: any, index: StoreIndex, ctx: EvolutionContext): Record<string, unknown> {
  const focus = CHANGE_TYPES[change.type]?.focus;
  if (focus) return focus(change, index);
  const name = change.pattern_name;
  switch (change.type) {
    case "set_sharing":
      return { pattern_name: name, entry_id: change.entry_id, visibility: change.visibility ?? "public" };
    case "archive_pattern": {
      const impact = referenceImpact(ctx, name);
      return { pattern_name: name, archived: true, ...(impact ? { impact } : {}) };
    }
    case "unarchive_pattern":
      return { pattern_name: name, unarchived: true };
    default: {
      const pat = name ? index.patterns.find((p) => p.name === name) : undefined;
      return pat ? { pattern: pat } : { pattern_name: name ?? null };
    }
  }
}

// Links from elsewhere that point INTO `patternName` — active `_links` whose
// target is one of its entries. After the pattern is archived they go dormant
// (the entries become unreachable), so the propose/apply return flags them.
// Self-references are excluded: they're archived together with the pattern.
function referenceImpact(ctx: EvolutionContext, patternName: string): Record<string, unknown> | null {
  if (!patternName) return null;
  const CAP = 25;
  let links: { source_pattern: string; source_id: number; label: string | null }[] = [];
  try {
    links = ctx.db.exec(
      `SELECT source_pattern, source_id, label FROM "_links"
       WHERE target_pattern = ? AND source_pattern != ? AND archived_at IS NULL
       ORDER BY source_pattern, source_id`,
      patternName, patternName
    ).toArray() as any[];
  } catch { /* _links may not exist yet */ }

  if (links.length === 0) return null;

  return {
    dangling_reference_count: links.length,
    dangling_references: links.slice(0, CAP).map((l) => ({
      from: `${l.source_pattern}/${l.source_id}`,
      uri: uri(`entry/${l.source_pattern}/${l.source_id}`),
      ...(l.label ? { label: l.label } : {}),
    })),
    ...(links.length > CAP ? { dangling_references_truncated: links.length - CAP } : {}),
    warning: `Archiving "${patternName}" leaves ${links.length} link(s) from other entries pointing at now-archived entries (they stay, dormant, until unarchive). Re-point or archive those, or reconsider the archive.`,
  };
}


/** Schema evolution never touches a kernel pattern. Checked here, once, for
 *  every change type at both propose and apply — not per change type, where any
 *  one that forgot would let an agent rewrite kernel doctrine or facets. Kernel
 *  structure changes only in code (schema.ts). */
function kernelRefusal(change: any): string | null {
  const name = change?.pattern_name;
  // create_pattern refuses the reserved namespace itself, with its own reason.
  if (change?.type === "create_pattern") return null;
  if (typeof name === "string" && isKernelPattern(name))
    return `${change.type} changes user patterns only: "${name}" is a kernel pattern, whose structure and doctrine are defined by the system.`;
  return null;
}

export function proposeChange(
  description: string,
  changeJson: string,
  ctx: EvolutionContext,
  getCurrentIndex: () => StoreIndex,
): string {
  const change = JSON.parse(changeJson);
  const handler = CHANGE_TYPES[change.type];
  if (!handler) return errorJson(`Unknown change type: ${change.type}`);

  const kernel = kernelRefusal(change);
  if (kernel) return errorJson(kernel);

  const preview = structuredClone(getCurrentIndex());

  const err = handler.validate(change, ctx, preview);
  if (err) return errorJson(err);

  // The data a drop_facet would lose — computed before the preview hides the facet.
  const nonNull = change.type === "drop_facet" ? nonNullValues(ctx.db, change.pattern_name, change.facet) : undefined;
  handler.preview(change, preview);
  const blocked = findBlockers(handler, change, ctx);
  const blocking = blocked.reduce((n, [, items]) => n + items.length, 0);

  const changeId = crypto.randomUUID();
  ctx.db.exec(
    "INSERT INTO _pending_changes (id, description, change_spec, preview_index) VALUES (?, ?, ?, ?)",
    changeId, description, JSON.stringify(change), JSON.stringify(preview)
  );

  return JSON.stringify({
    change_id: changeId,
    description,
    change_type: change.type,
    version: preview.version,
    preview: {
      ...focusedPreview(change, preview, ctx),
      ...(nonNull !== undefined ? { non_null_values: nonNull } : {}),
      ...Object.fromEntries(blocked),
    },
    message: blocking
      ? `Change proposed, but ${blocking} item(s) block it (${blocked.filter(([, i]) => i.length).map(([f]) => `preview.${f}`).join(", ")}). apply_change is refused until they are resolved.`
      : "Change proposed. Call apply_change with this change_id to commit.",
  }, null, 2);
}

export async function applyChange(
  changeId: string,
  ctx: EvolutionContext,
  getCurrentIndex: () => StoreIndex,
  getBookmark: () => Promise<string | null>,
  broadcastChange: (patterns: string[]) => void,
): Promise<string> {
  const rows = ctx.db.exec("SELECT * FROM _pending_changes WHERE id = ?", changeId).toArray() as any[];
  if (rows.length === 0) return errorJson(`No pending change found with id: ${changeId}`);

  const pending = rows[0];
  const change = JSON.parse(pending.change_spec);
  const handler = CHANGE_TYPES[change.type];
  if (!handler) return errorJson(`Unknown change type: ${change.type}`);
  const kernel = kernelRefusal(change);
  if (kernel) return errorJson(kernel);

  // PITR bookmark BEFORE the change's first data effect, so reverting this
  // history row restores the state before the change (as bootSchema does). Taken
  // before the blocker re-check so no await separates that check from apply.
  const bookmark = await getBookmark();

  // Re-check against CURRENT data: a blocker written between propose and apply
  // blocks the change just as one present at propose does. Nothing is written.
  const blocked = findBlockers(handler, change, ctx);
  const items = blocked.flatMap(([, i]) => i);
  if (items.length)
    return JSON.stringify({
      error: true,
      message: `Refused: ${items.length} item(s) block this change — ${items.map((v) => v.reason).join("; ")}. Resolve them, then apply again.`,
      ...Object.fromEntries(blocked),
    });

  try {
    handler.apply(change, ctx);

    // Update meta version
    ctx.db.exec("UPDATE _meta SET version = version + 1, updated_at = datetime('now')");

    // Update guidance if still has empty-instance text
    const meta = ctx.db.exec("SELECT guidance FROM _meta WHERE id = 1").one() as { guidance: string };
    if (meta.guidance.includes("No objects exist yet")) {
      const objCount = ctx.db.exec("SELECT COUNT(*) as count FROM _objects").one() as { count: number };
      if (objCount.count > 0) {
        ctx.db.exec("UPDATE _meta SET guidance = ?",
          `${PRODUCT_NAME} is active. Read ${uri("index")} for orientation, then query and mutate to work with data.`);
      }
    }

    // Log to history with the PITR bookmark captured before apply
    ctx.db.exec(
      "INSERT INTO _schema_history (description, change_type, change_detail, bookmark) VALUES (?, ?, ?, ?)",
      pending.description, change.type, pending.change_spec, bookmark
    );

    ctx.db.exec("DELETE FROM _pending_changes WHERE id = ?", changeId);

    broadcastChange(["_schema"]);

    const freshIndex = getCurrentIndex();
    return JSON.stringify({
      applied: true,
      description: pending.description,
      change_type: change.type,
      pattern_name: change.pattern_name ?? null,
      version: freshIndex.version,
      preview: focusedPreview(change, freshIndex, ctx),
    }, null, 2);
  } catch (err: any) {
    return errorJson(`Failed to apply change: ${err.message}`);
  }
}

export function revertChange(
  historyId: number,
  ctx: EvolutionContext,
  restoreBookmark: (bookmark: string) => void,
  abort: () => void,
): string {
  const rows = ctx.db.exec("SELECT * FROM _schema_history WHERE id = ?", historyId).toArray() as any[];
  if (rows.length === 0) return errorJson(`No schema history entry with id: ${historyId}`);

  const entry = rows[0];
  if (!entry.bookmark)
    return errorJson("No PITR bookmark stored for this change. Rollback unavailable (change may predate PITR support or was made in local dev).");

  try {
    restoreBookmark(entry.bookmark);
    abort();
    return JSON.stringify({
      reverted: true, description: entry.description,
      message: "PITR restore initiated. The Durable Object will restart at the state before this change. WARNING: This restores ALL data, not just schema.",
    }, null, 2);
  } catch (err: any) {
    return errorJson(`Rollback failed: ${err.message}`);
  }
}

function errorJson(message: string): string {
  return JSON.stringify({ error: true, message });
}
