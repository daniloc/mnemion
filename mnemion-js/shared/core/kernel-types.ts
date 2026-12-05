// Pure structural contracts for kernel hooks, pattern effects, and feature
// manifests. Lives in shared/core so feature leaves (entities/features/*) and
// the feature composer (entities/features) depend only downward on shared/core,
// never back into entities/Hive or shared/Routing.

export const PATTERN_CLASSES = ["knowledge", "dataset"] as const;
export type PatternClass = (typeof PATTERN_CLASSES)[number];

/** Minimal DB handle accepted by kernel/relations/migration code. */
export type SqlDb = { exec: (sql: string, ...params: any[]) => { toArray: () => any[]; one: () => any } };

/** What the link checks and change types need: the db plus the two existence
 *  probes the engine already exposes (active pattern, active entry). */
export interface RelationsContext {
  db: SqlDb;
  patternExists(name: string): boolean;
  entryExists(pattern: string, id: number): boolean;
}

export interface KernelContext {
  patternExists(name: string): boolean;
  facetMeta(pattern: string, facet: string): { type: string; options?: string[] } | null;
  /** A pattern's class — "dataset" (structured records) or "knowledge" (default). */
  patternClass(name: string): PatternClass;
  entryExists(pattern: string, id: number): boolean;
  /** An active, non-archived member with this label exists in the roster. */
  memberActive(label: string): boolean;
  /** Read one column of one entry. Returns null if the row/column is absent. */
  entryField(pattern: string, id: number, field: string): unknown;
  /** The relations registry's hands (db + existence probes). */
  relations: RelationsContext;
}

export type HookResult = Record<string, unknown> | { error: true; message: string };
export type CreateHook = (data: Record<string, unknown>, ctx: KernelContext) => HookResult;
export type WriteHook = (data: Record<string, unknown>, operation: string, ctx: KernelContext) => HookResult;
export interface ImmutableRule { fields: string[]; message: string }

export interface EffectContext {
  env: any;
  /** A public URL on this instance (host is configuration, never request data). */
  instanceUrl(path: string): string;
  /** Post-response work that outlives the RPC (ctx.waitUntil). */
  schedule(p: Promise<unknown>): void;
  /** Run a queued system task. */
  runTask(taskId: number, task: string): Promise<unknown>;
  /** A narrow single-column read by id (literal pattern/field only). */
  readField(pattern: string, id: number, field: string): unknown;
  /** The ONLY trusted write an effect may perform: a born-hashed create through the
   *  core's owner context. Returns the committed entry + the one-time raw secret. */
  internalCreate(
    pattern: string,
    data: Record<string, unknown>,
  ): Promise<{ entry?: any; error?: boolean; once?: Record<string, string> | null }>;
  /** Fan a scratchpad post out to every live MCP session. */
  fanoutScratch(pad: string): void;
}

export type EffectScratch = Record<string, unknown>;

export interface PatternEffect {
  before?(parsed: any, operation: string, ctx: EffectContext): EffectScratch | void;
  after?(
    entry: any,
    result: any,
    parsed: any,
    operation: string,
    scratch: EffectScratch,
    ctx: EffectContext,
  ): void | Promise<void>;
}

// === Feature manifest contracts ===

export interface FeaturePattern {
  name: string;
  description: string;
  doctrine: string;
  ddl: string;
  indexes?: string[];
  facets: Array<{ name: string; type: string; required: boolean; options?: string[] }>;
}

export interface FeatureMigration {
  version: number;
  label: string;
  apply: (db: any) => void;
}

/** Named HTTP handlers that feature manifests may reference declaratively and
 *  src/index.ts resolves fail-closed against the I/O route implementations. */
export type FeatureHandlerName =
  | "uploadDocument"
  | "serveDocument"
  | "servePage"
  | "servePageOg"
  | "servePageOgPng";

export interface FeatureRoute {
  method: "GET" | "POST" | "ANY";
  pattern: string;
  /** Auth gate name (matches the `Auth` enum). Omit → NONE. */
  auth?: string;
  where?: Record<string, RegExp>;
  /** Either a declarative handler name (resolved in src/index.ts) or a direct
   *  handler function (used in composeRoutes unit tests). */
  handler: FeatureHandlerName | ((ctx: any) => Promise<Response> | Response);
  /** Wrap the resolved handler with edge caching (`cached(...)` in src/index.ts). */
  cache?: boolean;
  /** Path prefix the worker owns for this route (feeds BACKEND_PREFIXES). */
  backendPrefix?: string;
}

export interface FeatureTool {
  name: string;
  description: string;
  when: string;
  register?: (server: any, hive: any) => void;
}

export interface FeatureSystemDoc {
  slug: string;
  title: string;
  body: string;
}

export interface Feature {
  name: string;
  effectPatterns?: readonly string[];
  effects?: Record<string, PatternEffect>;
  hooks?: {
    onCreate?: Record<string, CreateHook>;
    onWrite?: Record<string, WriteHook>;
    immutable?: Record<string, ImmutableRule>;
  };
  patterns?: FeaturePattern[];
  migrations?: FeatureMigration[];
  routes?: FeatureRoute[];
  tools?: FeatureTool[];
  systemDocs?: FeatureSystemDoc[];
}
