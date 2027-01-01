// Computed facets — values a pattern DERIVES at read time instead of storing.
//
// @why data is destiny: store truth once, derive its consequences. A budget's
// "spent" is the sum of the expenses charged to it; storing it as a number means
// every writer must remember to keep it in step, and two agents in separate
// conversations that each add an expense and bump the total lose one bump. So a
// pattern declares its computed facets (set_computed, one JSON list on
// `_objects.computed`) and every trusted read derives them from the rows and
// links as they are now. Nothing is ever written back.
//
// Two kinds, evaluated in declared order so a formula can use an earlier one:
//   - rollup:  an aggregate (sum|count|avg|min|max) of a facet across the
//              entries linked by a relation (relations.ts reads the links).
//   - formula: arithmetic (+ - * / and parentheses) over numeric facets and
//              earlier computed facets, e.g. "planned - spent".
//
// Pure functions over an injected db, like data.ts. Served (untrusted) reads
// never derive: a rollup reads `_links`, a kernel table.

import { quoteIdent } from "../../shared/core/sql";
import { KERNEL_COLUMN_SET } from "./kernel-columns";
import { readerRelation, rollupAcross, type RollupParts } from "./relations";

type DB = { exec: (sql: string, ...params: any[]) => { toArray: () => any[]; one: () => any } };

export const ROLLUP_FNS = ["sum", "count", "avg", "min", "max"] as const;
export type RollupFn = (typeof ROLLUP_FNS)[number];

export interface RollupDef { name: string; description?: string; rollup: { relation: string; fn: RollupFn; facet?: string } }
export interface FormulaDef { name: string; description?: string; formula: string }
export type ComputedDef = RollupDef | FormulaDef;

const MAX_COMPUTED = 16;
const NUMERIC_TYPES = new Set(["integer", "number"]);

/** A name the identifier chokepoint would accept (validated there, not re-decided here). */
function isIdentifier(name: unknown): name is string {
  if (typeof name !== "string") return false;
  try { quoteIdent(name); return true; } catch { return false; }
}

/** The rollup's value from its parts. An entry with nothing linked sums and
 *  counts to 0 (an untouched budget has spent nothing); avg/min/max are null. */
const FROM_PARTS: Record<RollupFn, (p: RollupParts | undefined) => number | null> = {
  sum: (p) => p?.sum ?? 0,
  count: (p) => p?.count ?? 0,
  avg: (p) => (p && p.count ? p.sum / p.count : null),
  min: (p) => p?.min ?? null,
  max: (p) => p?.max ?? null,
};

// === Formula: tokenize → parse to an AST → evaluate per row ===

type Node =
  | { k: "num"; v: number }
  | { k: "ref"; name: string }
  | { k: "neg"; e: Node }
  | { k: "bin"; op: "+" | "-" | "*" | "/"; l: Node; r: Node };

const TOKEN_RE = /\s*(?:(\d+(?:\.\d+)?|\.\d+)|([a-z_][a-z0-9_-]*)|([-+*/()]))/y;

function tokenize(src: string): string[] | string {
  const out: string[] = [];
  TOKEN_RE.lastIndex = 0;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    TOKEN_RE.lastIndex = pos;
    const m = TOKEN_RE.exec(src);
    if (!m) return `Unexpected character at position ${pos + 1} of formula "${src}". Use numbers, facet names, + - * / and parentheses.`;
    out.push(m[1] ?? m[2] ?? m[3]);
    pos = TOKEN_RE.lastIndex;
  }
  return out;
}

/** Parse a formula; every name must be in `known`. Returns the AST or an error. */
export function parseFormula(src: string, known: ReadonlySet<string>): Node | string {
  if (typeof src !== "string" || !src.trim()) return "formula must be a non-empty string";
  if (src.length > 500) return "formula is too long (max 500 characters)";
  const toks = tokenize(src);
  if (typeof toks === "string") return toks;
  let i = 0;
  const peek = () => toks[i];
  const fail = (msg: string): never => { throw new Error(msg); };
  const expr = (): Node => {
    let l = term();
    while (peek() === "+" || peek() === "-") { const op = toks[i++] as "+" | "-"; l = { k: "bin", op, l, r: term() }; }
    return l;
  };
  const term = (): Node => {
    let l = factor();
    while (peek() === "*" || peek() === "/") { const op = toks[i++] as "*" | "/"; l = { k: "bin", op, l, r: factor() }; }
    return l;
  };
  const factor = (): Node => {
    const t = toks[i++];
    if (t === undefined) return fail(`Formula "${src}" ends too early.`);
    if (t === "-") return { k: "neg", e: factor() };
    if (t === "(") { const e = expr(); if (toks[i++] !== ")") fail(`Formula "${src}" is missing a closing parenthesis.`); return e; }
    if (/^[\d.]/.test(t)) return { k: "num", v: Number(t) };
    if (/^[a-z_]/.test(t)) {
      if (!known.has(t)) {
        const hint = t.includes("-") ? " (put spaces around - to subtract)" : "";
        fail(`Formula "${src}" names "${t}", which is not a numeric facet or an earlier computed facet${hint}. Usable: ${[...known].join(", ") || "(none)"}.`);
      }
      return { k: "ref", name: t };
    }
    return fail(`Unexpected "${t}" in formula "${src}".`);
  };
  try {
    const ast = expr();
    if (i < toks.length) return `Unexpected "${toks[i]}" in formula "${src}".`;
    return ast;
  } catch (e: any) {
    return e.message;
  }
}

/** Evaluate against a row. Any missing operand, or a division by zero, is null:
 *  a derived value is never invented. Rounded to 10 places (0.1 + 0.2 = 0.3). */
export function evalFormula(ast: Node, row: Record<string, unknown>): number | null {
  const ev = (n: Node): number | null => {
    switch (n.k) {
      case "num": return n.v;
      case "ref": {
        const v = row[n.name];
        if (v == null || v === "") return null;
        const x = Number(v);
        return Number.isFinite(x) ? x : null;
      }
      case "neg": { const x = ev(n.e); return x == null ? null : -x; }
      case "bin": {
        const l = ev(n.l), r = ev(n.r);
        if (l == null || r == null) return null;
        if (n.op === "/") return r === 0 ? null : l / r;
        return n.op === "+" ? l + r : n.op === "-" ? l - r : l * r;
      }
    }
  };
  const x = ev(ast);
  return x == null || !Number.isFinite(x) ? null : Math.round(x * 1e10) / 1e10;
}

/** Every facet and computed name a formula reads. */
export function formulaNames(ast: Node): string[] {
  switch (ast.k) {
    case "num": return [];
    case "ref": return [ast.name];
    case "neg": return formulaNames(ast.e);
    case "bin": return [...formulaNames(ast.l), ...formulaNames(ast.r)];
  }
}

// === Declarations ===

/** The pattern's computed facets, as declared. A corrupt column reads as none. */
export function readComputed(db: DB, pattern: string): ComputedDef[] {
  try {
    const raw = db.exec(`SELECT computed FROM _objects WHERE name = ?`, pattern).toArray()[0]?.computed;
    if (!raw) return [];
    const defs = JSON.parse(raw);
    return Array.isArray(defs) ? defs : [];
  } catch { return []; }
}

export function computedNames(db: DB, pattern: string): string[] {
  return readComputed(db, pattern).map((d) => d.name);
}

const isRollup = (d: ComputedDef): d is RollupDef => "rollup" in d;

/** Validate a full computed list for `pattern`. `facets` are the pattern's stored
 *  facets (name + type). Returns null when valid. */
export function validateComputed(db: DB, pattern: string, defs: unknown, facets: { name: string; type: string }[]): string | null {
  if (!Array.isArray(defs)) return "computed must be an array of {name, rollup} or {name, formula} (or null / [] to clear)";
  if (defs.length > MAX_COMPUTED) return `Too many computed facets: ${defs.length} exceeds ${MAX_COMPUTED}`;
  const facetNames = new Set(facets.map((f) => f.name));
  const known = new Set(facets.filter((f) => NUMERIC_TYPES.has(f.type)).map((f) => f.name));
  const seen = new Set<string>();
  for (const d of defs as any[]) {
    if (!d || typeof d !== "object" || Array.isArray(d)) return "each computed facet must be an object";
    const name = d.name;
    if (!isIdentifier(name) || name.length > 64)
      return `computed facet name ${JSON.stringify(name)} must be lowercase letters, digits, hyphens or underscores (max 64)`;
    if (facetNames.has(name)) return `"${name}" is already a stored facet of "${pattern}" — pick another name for the computed facet`;
    if (KERNEL_COLUMN_SET.has(name)) return `"${name}" is a kernel column name and is reserved`;
    if (seen.has(name)) return `computed facet "${name}" is declared twice`;
    for (const key of Object.keys(d)) {
      if (!["name", "description", "rollup", "formula"].includes(key))
        return `Unknown key "${key}" on computed facet "${name}". Valid: name, description, rollup, formula`;
    }
    if (d.description != null && typeof d.description !== "string") return `description of "${name}" must be a string`;
    const hasRollup = d.rollup !== undefined, hasFormula = d.formula !== undefined;
    if (hasRollup === hasFormula) return `computed facet "${name}" needs exactly one of rollup or formula`;
    if (hasRollup) {
      const r = d.rollup;
      if (!r || typeof r !== "object" || Array.isArray(r)) return `rollup of "${name}" must be {relation, fn, facet?}`;
      for (const key of Object.keys(r)) {
        if (!["relation", "fn", "facet"].includes(key)) return `Unknown rollup key "${key}" on "${name}". Valid: relation, fn, facet`;
      }
      if (typeof r.relation !== "string" || !r.relation) return `rollup of "${name}" needs a relation`;
      if (!ROLLUP_FNS.includes(r.fn)) return `rollup fn of "${name}" must be one of: ${ROLLUP_FNS.join(", ")}`;
      if (r.fn !== "count" && (typeof r.facet !== "string" || !r.facet)) return `rollup "${name}" (${r.fn}) needs the facet to ${r.fn} on the linked entries`;
      if (r.facet != null && !isIdentifier(r.facet)) return `rollup facet of "${name}" must be a facet name`;
      const rr = readerRelation(db, pattern, r.relation);
      if (typeof rr === "string") return `rollup "${name}": ${rr}`;
    } else {
      const ast = parseFormula(d.formula, known);
      if (typeof ast === "string") return `computed facet "${name}": ${ast}`;
    }
    seen.add(name);
    known.add(name);
  }
  return null;
}

/** Stored facets of `pattern` a computed list reads (formulas only — a rollup
 *  reads the far pattern's facet). drop_facet refuses while one is named. */
export function computedReadsFacet(defs: ComputedDef[], facet: string): string[] {
  return defs.filter((d) => !isRollup(d) && allRefs(d.formula).includes(facet)).map((d) => d.name);
}

/** Names a formula mentions, without checking them (for reference finding). */
function allRefs(src: string): string[] {
  const t = tokenize(String(src ?? ""));
  return typeof t === "string" ? [] : t.filter((x) => /^[a-z_]/.test(x));
}

/** Computed facets on OTHER patterns whose rollups sum/avg/min/max `facet` of
 *  `pattern` (the far side of their relation). drop_facet refuses while one does. */
export function rollupsOverFacet(db: DB, pattern: string, facet: string): string[] {
  let rows: any[] = [];
  try { rows = db.exec(`SELECT name FROM _objects WHERE archived_at IS NULL AND computed IS NOT NULL`).toArray() as any[]; } catch { return []; }
  const hits: string[] = [];
  for (const o of rows) {
    for (const d of readComputed(db, o.name)) {
      if (!isRollup(d) || d.rollup.facet !== facet) continue;
      const rr = readerRelation(db, o.name, d.rollup.relation);
      if (typeof rr === "string") continue;
      // Conservative: a rollup over a facet of this name on a relation whose far
      // end admits this pattern blocks the drop.
      if (rr.far.includes("*") || rr.far.includes(pattern)) hits.push(`${o.name}.${d.name}`);
    }
  }
  return hits;
}

// === Read-time derivation ===

/** Rows of `pattern` with its computed facets added, in declared order. Rows
 *  need `id` (rollups) and the stored facets formulas read. Returns the same
 *  rows when the pattern declares none. */
export function withComputed<T extends Record<string, unknown>>(db: DB, pattern: string, rows: T[]): T[] {
  const defs = readComputed(db, pattern);
  if (!defs.length || !rows.length) return rows;
  const ids = rows.map((r) => Number(r.id)).filter((n) => Number.isFinite(n));
  const out = rows.map((r) => ({ ...r })) as Record<string, unknown>[];
  const known = new Set<string>([...Object.keys(rows[0]), ...defs.map((d) => d.name)]);
  for (const d of defs) {
    if (isRollup(d)) {
      const rr = readerRelation(db, pattern, d.rollup.relation);
      const parts = typeof rr === "string" ? null : rollupAcross(db, pattern, ids, rr, d.rollup.facet ?? null);
      const fn = FROM_PARTS[d.rollup.fn] ?? (() => null);
      for (const r of out) r[d.name] = parts ? round(fn(parts.get(Number(r.id)))) : null;
    } else {
      const ast = parseFormula(d.formula, known);
      for (const r of out) r[d.name] = typeof ast === "string" ? null : evalFormula(ast, r);
    }
  }
  return out as T[];
}

const round = (x: number | null) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e10) / 1e10);
