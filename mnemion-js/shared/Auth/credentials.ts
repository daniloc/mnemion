// Credential infrastructure: passkey storage + access token operations
//
// Pure functions that take a db accessor. HiveDO keeps thin RPC wrappers.
// Auth concerns separated from the cognitive substrate.
//
// @why Auth primitives (passkeys + access/register tokens) isolated as pure
// db-accessor functions so credential concerns stay separate from the cognitive
// substrate. The multi-row passkey model (one credential per member, NULL =
// bootstrap owner) exists because one hive is shared by several people who each
// authenticate as themselves. resolveRegisterToken re-validates
// scope/owner/roster at setup/consume time — independent of how the token's
// fields were set — because an adversarial review showed mint-time checks alone
// could be bypassed by a post-create constraints update to mount an
// owner-takeover; a malformed member-less token must be unusable rather than
// defaulting to the owner sentinel.

import { scopeMatches } from "../../entities/Hive/kernel";
import { OWNER_ACTOR } from "../core/constants";
export { scopeMatches };

type DB = { exec: (sql: string, ...params: any[]) => { toArray: () => any[]; one: () => any } };

// === Passkey storage ===
//
// One passkey per member (a member's `member` label, or NULL for the bootstrap
// owner credential). Several members each register their own credential, so the
// table holds many rows; re-registering a given member replaces only that
// member's row.

export interface StoredPasskeyRow {
  credential_id: string;
  public_key: string;
  counter: number;
  transports: string;
  member: string | null;
}

export function hasPasskey(db: DB): boolean {
  return db.exec("SELECT 1 FROM _passkeys LIMIT 1").toArray().length > 0;
}

/** All registered passkeys — the authentication candidate set. */
export function getPasskeys(db: DB): StoredPasskeyRow[] {
  const rows = db.exec("SELECT * FROM _passkeys").toArray() as any[];
  return rows.map((r) => ({
    credential_id: r.credential_id,
    public_key: r.public_key,
    counter: r.counter,
    transports: r.transports,
    member: r.member ?? null,
  }));
}

/**
 * Store a member's passkey, replacing any existing credential for that same
 * member (per-member rotation — the original "single credential, replaced on
 * re-registration" semantic, now scoped to one member). `member` is the member
 * label, or null for the bootstrap owner credential.
 */
export function storePasskey(
  db: DB,
  credentialId: string,
  publicKey: string,
  counter: number,
  transports: string,
  member: string | null = null,
): void {
  if (member == null) {
    db.exec("DELETE FROM _passkeys WHERE member IS NULL");
  } else {
    // A member's working passkey is never replaced through an invite: the
    // register hook refuses to mint one, and this refuses to bind one, so a
    // passkey can't be swapped under another person's name even by a token that
    // predates their current one. Dead rows (from before the member last became
    // active) are cleared.
    if (livePasskeyExists(db, member)) throw new Error(`"${member}" already has a passkey`);
    db.exec("DELETE FROM _passkeys WHERE member = ?", member);
  }
  db.exec(
    "INSERT INTO _passkeys (member, credential_id, public_key, counter, transports) VALUES (?, ?, ?, ?, ?)",
    member, credentialId, publicKey, counter, transports
  );
}

/** Bump the signature counter for a specific credential (clone detection). */
export function updatePasskeyCounter(db: DB, credentialId: string, counter: number): void {
  db.exec("UPDATE _passkeys SET counter = ? WHERE credential_id = ?", counter, credentialId);
}

// === Access tokens ===

/** SHA-256 hex of a token. Access tokens are stored HASHED at rest — the raw
 *  token is shown once at mint, and every lookup hashes the presented value and
 *  compares digests. So a read of an `_access_tokens` row (a query, a search hit,
 *  a leaked DO snapshot) discloses only a digest, never a usable bearer. This is
 *  the architectural stance that neuters the whole "token reached a serve sink"
 *  class regardless of which sink leaks. */
export async function hashToken(raw: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Find a usable access token: not archived, expired or consumed, AND live —
 *  its member is active and it was minted since they last became active
 *  (credentialLive). This is the one lookup every token path goes through
 *  (served reads, ingress, uploads, document tickets, marketplace, invites, MCP,
 *  sign-in codes), so liveness can't be skipped by a path that forgets it.
 *  Hashes the presented token and matches against the stored digest. */
export async function findAccessToken(db: DB, token: string): Promise<any | null> {
  const rows = db.exec(
    `SELECT * FROM "_access_tokens" WHERE token = ? AND archived_at IS NULL AND consumed_at IS NULL`,
    await hashToken(token)
  ).toArray() as any[];
  if (rows.length === 0) return null;
  const row = rows[0];
  if (row.expires_at && new Date(row.expires_at) < new Date()) return null;
  if (!credentialLive(db, row.member ?? OWNER_ACTOR, toUnix(row.created_at))) return null;
  return row;
}

/** Mark a token as consumed (for single-use tokens). */
export function consumeToken(db: DB, id: number): void {
  db.exec(
    `UPDATE "_access_tokens" SET consumed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    id
  );
}

/** Validate a token against a required scope. Consumes single-use tokens. */
export async function validateAccessToken(db: DB, token: string, requiredScope: string): Promise<boolean> {
  const accessToken = await findAccessToken(db, token);
  if (!accessToken) return false;
  if (!scopeMatches(accessToken.scope, requiredScope)) return false;
  if (accessToken.single_use) consumeToken(db, accessToken.id);
  return true;
}

/**
 * Validate a token and resolve the actor (member) it authenticates as. Returns
 * the member label, or null if the token is invalid / out of scope / belongs to
 * a suspended-or-archived member. A token with no `member` resolves to the owner
 * sentinel (legacy and headless tokens). Used by the OAuth external-token path
 * to attribute the resulting session to a person.
 */
export async function resolveTokenActor(db: DB, token: string, requiredScope: string): Promise<string | null> {
  const accessToken = await findAccessToken(db, token);
  if (!accessToken) return null;
  if (!scopeMatches(accessToken.scope, requiredScope)) return null;
  // Liveness was checked by findAccessToken.
  const member: string = accessToken.member ?? OWNER_ACTOR;
  if (accessToken.single_use) consumeToken(db, accessToken.id);
  return member;
}

/** A member exists, is active, and not archived. The owner sentinel is always active. */
export function isMemberActive(db: DB, member: string): boolean {
  if (member === OWNER_ACTOR) return true;
  const rows = db.exec(
    `SELECT 1 FROM "_members" WHERE label = ? AND status = 'active' AND archived_at IS NULL`,
    member
  ).toArray();
  return rows.length > 0;
}

// === Credential liveness: the one rule every credential obeys ===
//
// A credential is anything that lets a person act as a member: a passkey, an
// access token, a browser session cookie, an OAuth grant, an open socket. Each
// carries the moment it was issued. It works only while its member is active AND
// it was issued at or after the member's active_since (set by the _members write
// hook whenever they become active). So suspending, archiving, or re-activating a
// member ends every credential they had at once, with no list of places to revoke
// and nothing to remember when a new kind of credential is added: it just has to
// say when it was issued. The owner sentinel is always live (the master secret
// is its root of trust, rotated by `npm run setup`).

/** Seconds since the epoch for a SQLite datetime / ISO string, or 0 if absent. */
function toUnix(v: unknown): number {
  if (v == null || v === "") return 0;
  const s = String(v);
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? s.replace(" ", "T") + "Z" : s;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
}

/** True if a credential for `member` issued at `issuedAt` (unix seconds) still works. */
export function credentialLive(db: DB, member: string, issuedAt: number): boolean {
  if (member === OWNER_ACTOR) return true;
  const row = db.exec(
    `SELECT active_since FROM "_members" WHERE label = ? AND status = 'active' AND archived_at IS NULL`,
    member
  ).toArray()[0] as any;
  if (!row) return false;
  return issuedAt >= toUnix(row.active_since);
}

/** The member holds a passkey registered since they last became active. */
export function livePasskeyExists(db: DB, member: string): boolean {
  const rows = db.exec(`SELECT created_at FROM _passkeys WHERE member = ?`, member).toArray() as any[];
  return rows.some((r) => credentialLive(db, member, toUnix(r.created_at)));
}

/** The member a verified passkey authenticates as, or null if that credential no
 *  longer works. A NULL member column is the owner's bootstrap credential. */
export function passkeyActor(db: DB, credentialId: string): string | null {
  const row = db.exec(`SELECT member, created_at FROM _passkeys WHERE credential_id = ?`, credentialId).toArray()[0] as any;
  if (!row) return null;
  const member: string = row.member ?? OWNER_ACTOR;
  return credentialLive(db, member, toUnix(row.created_at)) ? member : null;
}

/**
 * Validate a "register"-scoped setup token down to the member it provisions,
 * with display fields for the WebAuthn ceremony. Enforces the invariants that
 * don't depend on approval: register scope, never the owner, and an active
 * non-archived roster member. Returns null otherwise. Does NOT check approval —
 * callers layer that on (see getRegisterToken / resolveRegisterToken).
 */
async function validateRegisterToken(db: DB, token: string): Promise<{
  row: any; member: string; userName: string; userDisplayName: string;
} | null> {
  const row = await findAccessToken(db, token);
  if (!row) return null;
  // Must be register-scoped specifically — a wildcard API token is not a setup link.
  if (row.scope !== "register") return null;
  let member = "";
  try {
    const c = JSON.parse(row.constraints || "{}");
    if (c && typeof c.member === "string" && c.member) member = c.member;
  } catch { /* no member → unusable, rejected below */ }
  if (!member) return null;
  // Robust gate (independent of how `member`/constraints got their value — the
  // create hook validates at mint time, but an update could tamper with them):
  // the owner is never provisionable via an invite, and the target must be an
  // active, non-archived roster member.
  if (member === OWNER_ACTOR) return null;
  const m = db.exec(
    `SELECT label, display_name FROM "_members" WHERE label = ? AND status = 'active' AND archived_at IS NULL`,
    member
  ).toArray()[0] as any;
  if (!m) return null;
  return { row, member, userName: m.label, userDisplayName: m.display_name || member };
}

/**
 * Register-token info for the approval page (does not require approval). Returns
 * the member + display fields and whether it has already been approved.
 */
export async function getRegisterToken(db: DB, token: string): Promise<{
  id: number; member: string; userName: string; userDisplayName: string; approved: boolean;
} | null> {
  const v = await validateRegisterToken(db, token);
  if (!v) return null;
  return { id: v.row.id, member: v.member, userName: v.userName, userDisplayName: v.userDisplayName, approved: !!v.row.approved_at };
}

/**
 * Resolve a register token for the /setup flow. Adds the human-approval gate on
 * top of validateRegisterToken: an invite is inert until a member approves it
 * via passkey at /invite/{token}. This is the last line before a passkey is
 * bound, so an unapproved (or tampered) token must not pass.
 */
export async function resolveRegisterToken(db: DB, token: string): Promise<{
  id: number; member: string; userName: string; userDisplayName: string;
} | null> {
  const v = await validateRegisterToken(db, token);
  if (!v) return null;
  if (!v.row.approved_at) return null;
  return { id: v.row.id, member: v.member, userName: v.userName, userDisplayName: v.userDisplayName };
}

/**
 * Mark a register token approved (human-present passkey approval). Validates the
 * same invariants, then stamps approved_at via raw SQL — approved_at is IMMUTABLE
 * on the mutate path, so this is the only way it can be set. Returns the member
 * approved, or null if the token is invalid / not a register token.
 */
export async function approveRegisterToken(db: DB, token: string): Promise<{ member: string } | null> {
  const v = await validateRegisterToken(db, token);
  if (!v) return null;
  db.exec(
    `UPDATE "_access_tokens" SET approved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    v.row.id
  );
  return { member: v.member };
}

// A login code (a `*` token typed into the sign-in page) is just a credential
// like any other: the sign-in routes resolve it with resolveTokenActor(code, "*"),
// which yields the member it speaks for (or the owner for a member-less token)
// and refuses one whose member is suspended or was re-activated since. There is
// no boolean "is this a valid code" check that could forget to say WHO it is.
