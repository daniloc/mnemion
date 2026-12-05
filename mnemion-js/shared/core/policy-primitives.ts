// Policy primitives — pure types, enums, and predicates shared between
// feature declarations (entities/features/*) and the enforcement registries
// in entities/Hive/policy.ts. Zero upward imports so feature security and
// hook files never cycle back into entities/Hive.

// === Shared domain enums ===

/** Visibility levels for served/shared resources (public, unlisted, private). */
export const VISIBILITIES = ["public", "unlisted", "private"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

/** Visibilities that actually expose a resource (used by _shared rows). */
export const EXPOSED_VISIBILITIES = ["public", "unlisted"] as const;
export type ExposedVisibility = (typeof EXPOSED_VISIBILITIES)[number];

export function isVisibility(v: unknown): v is Visibility {
  return typeof v === "string" && (VISIBILITIES as readonly string[]).includes(v);
}

export function visibilityError(v: unknown): string {
  return `Invalid visibility "${String(v)}". Use "public", "unlisted", or "private".`;
}

/** Valid member roles in the _members roster. */
export const MEMBER_ROLES = ["owner", "member"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

// === Write classes ===

export enum WriteClass {
  /** Agent-writable user pattern. The only valid ingress/upload write target. */
  User = "user",
  /** Agent-writable kernel pattern; no consent. NOT an ingress/upload target. */
  Open = "kernel_open",
  /** Agent-writable kernel pattern via the interactive MCP path only — a human
   *  confirmation round-trip gates escalating writes. NOT an ingress/upload
   *  target (HTTP paths can't satisfy the round-trip, so they can't reach it). */
  Consent = "kernel_consent",
  /** Never agent-writable — system caches/audit logs written by internal code. */
  System = "system_only",
}

export type ConsentCondition = "always" | "on_expose" | "on_broad_token" | "patch_only";

export interface ConsentPolicy {
  condition: ConsentCondition;
  /** Shown to the agent on the first (unconfirmed) call. */
  message: string;
}

export interface KernelPolicy {
  class: WriteClass;
  consent?: ConsentPolicy;
  primeInclude?: boolean;
  auditExempt?: boolean;
}

/** The `_` namespace is reserved for the kernel (create_pattern refuses it), so
 *  a leading underscore is the exact, single definition of "kernel pattern." */
export function isKernelPattern(pattern: string): boolean {
  return pattern.startsWith("_");
}

export type SensitivityKind = "secret" | "redact";
export interface SensitiveColumn { column: string; kind: SensitivityKind }
