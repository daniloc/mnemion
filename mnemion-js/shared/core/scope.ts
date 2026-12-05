// Scope matching — pure hierarchical prefix matcher with ":" boundary.
// Used by both credential verification (shared/Auth/credentials.ts) and
// kernel token-creation rules (entities/Hive/kernel.ts).

/** Check if tokenScope grants access for requiredScope. Hierarchical prefix match with : boundary. */
export function scopeMatches(tokenScope: string, requiredScope: string): boolean {
  if (tokenScope === "*") return true;
  if (tokenScope === requiredScope) return true;
  if (requiredScope.startsWith(tokenScope + ":")) return true;
  return false;
}
