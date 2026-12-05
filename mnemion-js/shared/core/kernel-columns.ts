// Kernel columns — single canonical home for the auto-provided column set.
//
// Every pattern table carries these columns regardless of its declared facets
// (CLAUDE.md "Key conventions"). Pure dependency-free leaf in shared/core so
// both the worker (entities/Hive) and the SPA (web/src) reference the same list
// without web/src reaching into entities/.

/** The full kernel column set, in canonical order. The source of truth. */
export const KERNEL_COLUMNS = [
  "id",
  "version",
  "created_at",
  "updated_at",
  "archived_at",
  "created_by",
  "updated_by",
] as const;

export type KernelColumn = (typeof KERNEL_COLUMNS)[number];

/** Membership set over the full kernel column list. */
export const KERNEL_COLUMN_SET: ReadonlySet<string> = new Set(KERNEL_COLUMNS);
