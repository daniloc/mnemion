import type { RouteHandler, RouteContext } from "../router";
import { createSessionCookie, revokeAllSessions, timingSafeEqual, isDevAutoApprove, nowSeconds } from "../router";
import { PRODUCT_NAME, HIVE_ID, OWNER_ACTOR } from "../../core/constants";
import { escapeXml } from "../../core/escape";
import { readJsonBody } from "../../core/body";
import { authPage, signInPage, setupPage as setupPageParts, approvalPage } from "../../Auth/pages";
// @ts-ignore — text import via wrangler [[rules]] (.client.txt → string), built by vite.webauthn.ts.
import webauthnClient from "../../../dist/fragment/webauthn.client.txt";

// Passkey module loaded lazily to avoid tslib issues in test environments
type PasskeyModule = typeof import("../../Auth/passkey");
let _passkey: PasskeyModule | null = null;
async function passkey(): Promise<PasskeyModule> {
  if (!_passkey) _passkey = await import("../../Auth/passkey");
  return _passkey;
}

// === Helpers ===

// Names the OAuth client on the sign-in page, so the person sees who gets access
// and where the grant will be sent. A Client ID Metadata Document client's id is
// an https URL the provider fetched and validated, so its host is verified; a
// client_name (and every DCR client) is self-asserted, and the line says so. The
// redirect host is where the authorization code goes: it's the one fact a
// look-alike client can't fake, so the person is shown it before they approve.
export function clientLine(
  client: { clientId: string; clientName?: string } | null,
  redirectUri?: string,
  resource?: string | string[],
): string {
  if (!client) return "";
  let host: string | null = null;
  try {
    const url = new URL(client.clientId);
    if (url.protocol === "https:") host = url.host;
  } catch { /* not a URL: a registered (DCR) client id */ }
  let redirect: string | null = null;
  try {
    if (redirectUri) {
      const r = new URL(redirectUri);
      redirect = r.protocol === "https:" || r.protocol === "http:" ? r.host : `${r.protocol}//`;
    }
  } catch { /* leave unnamed */ }
  const name = client.clientName?.trim() || host || "An unnamed app";
  const source = host ? `from ${host}` : "self-registered, unverified";
  const to = redirect ? ` Access is sent to <strong>${escapeXml(redirect)}</strong>.` : "";
  const session = sessionPlaneRequested(resource)
    ? `<p class="client"><strong>This app is asking for app access, not just agent access:</strong> it can read and write through this hive's web API and live updates, like the Mnemion app. Adding members, creating access tokens and publishing still wait for your approval. If you didn't expect an app, stop here.</p>`
    : "";
  return `<p class="client">Sign in to give <strong>${escapeXml(name)}</strong> (${escapeXml(source)}) full read and write access to this hive.${to} Only continue if you started this from that app.</p>${session}`;
}

/** True if an OAuth request's resource (RFC 8707) reaches beyond /mcp, into the
 *  session plane (/api, /ws, /export). Consent-gated writes there wait for a
 *  person like an agent's do (hive.gateWrite); the page says plainly that the
 *  grant reaches further than an agent's. */
function sessionPlaneRequested(resource: string | string[] | undefined): boolean {
  const list = resource == null ? [] : Array.isArray(resource) ? resource : [resource];
  return list.some((r) => {
    try { return !/^\/mcp(\/|$)/.test(new URL(r).pathname); } catch { return true; }
  });
}

// Complete the OAuth grant for the member who authenticated. `actor` is required:
// every path that reaches here has proven WHO signed in (passkey, master secret →
// owner, or a one-time code → its member), and the grant records when, so the
// member's later suspension ends it (credentialLive).
async function completeOAuth(env: any, oauthReq: any, actor: string) {
  return (env as any).OAUTH_PROVIDER.completeAuthorization({
    request: oauthReq,
    userId: actor,
    metadata: {},
    scope: oauthReq.scope || [],
    props: { hiveId: HIVE_ID, actor, userId: actor, issuedAt: nowSeconds() },
  });
}

/** Who a typed secret authenticates as: the master secret is the owner; a `*`
 *  access token is whoever it speaks for (refused if that member's credentials
 *  have ended). Never a bare yes/no. */
async function actorForTypedSecret(ctx: RouteContext, secret: unknown): Promise<string | null> {
  if (typeof secret !== "string" || !secret) return null;
  if (ctx.env.MNEMION_SECRET && (await timingSafeEqual(secret, ctx.env.MNEMION_SECRET))) return OWNER_ACTOR;
  if (!/^[a-fA-F0-9]{32,64}$/.test(secret)) return null;
  return ctx.hive.resolveTokenActor(secret, "*");
}

const CID_RE = /^[a-f0-9-]{36}$/;

async function readJson(ctx: RouteContext): Promise<Record<string, any>> {
  const v = await readJsonBody(ctx.request, 65_536);
  return v && typeof v === "object" ? (v as Record<string, any>) : {};
}

/** Begin a passkey assertion over every registered credential; the challenge is
 *  stored under a fresh id bound to `purpose`. */
async function beginAssertion(ctx: RouteContext, purpose: string): Promise<Response> {
  const storedPasskeys = await ctx.hive.getPasskeys();
  if (storedPasskeys.length === 0) {
    return Response.json({ error: "No passkey registered; use the master secret" }, { status: 404 });
  }
  const { options, challenge } = await (await passkey()).beginAuthentication(ctx.request, storedPasskeys);
  const cid = crypto.randomUUID();
  await ctx.env.OAUTH_KV.put(`passkey_challenge:${purpose}:${cid}`, challenge, { expirationTtl: 300 });
  return Response.json({ options, cid });
}

/** Finish a passkey assertion begun under `purpose`. Returns the member it
 *  authenticates as, or a refusal Response. The challenge is single-use. */
async function completeAssertion(
  ctx: RouteContext,
  purpose: string,
  body: Record<string, any>,
): Promise<{ actor: string } | Response> {
  const cid = body.cid;
  if (typeof cid !== "string" || !CID_RE.test(cid)) {
    return Response.json({ error: "Invalid challenge id" }, { status: 400 });
  }
  const key = `passkey_challenge:${purpose}:${cid}`;
  const challenge = await ctx.env.OAUTH_KV.get(key);
  if (!challenge) return Response.json({ error: "Challenge expired" }, { status: 400 });
  await ctx.env.OAUTH_KV.delete(key);

  const storedPasskeys = await ctx.hive.getPasskeys();
  if (storedPasskeys.length === 0) return Response.json({ error: "No passkey registered" }, { status: 404 });
  try {
    const { verified, newCounter, credentialId } = await (await passkey()).completeAuthentication(
      ctx.request, body.assertion, challenge, storedPasskeys,
    );
    if (!verified || !credentialId) return Response.json({ error: "Passkey verification failed" }, { status: 401 });
    const actor = await ctx.hive.passkeyActor(credentialId);
    if (!actor) return Response.json({ error: "Member access has been revoked" }, { status: 403 });
    await ctx.hive.updatePasskeyCounter(credentialId, newCounter);
    return { actor };
  } catch (err: any) {
    return Response.json({ error: err?.message || "Passkey verification failed" }, { status: 401 });
  }
}

// === OAuth sign-in ===

export const authorize: RouteHandler = async (ctx) => {
  // parseAuthRequest throws for a client it can't accept (e.g. a client ID
  // metadata document that is unreachable or names another URL): a bad request.
  const oauthReq = await (ctx.env as any).OAUTH_PROVIDER.parseAuthRequest(ctx.request).catch(() => null);
  if (!oauthReq) {
    return new Response("Invalid OAuth request", { status: 400 });
  }

  // Dev mode is an EXPLICIT opt-in (no secret AND DEV=true), exactly like every
  // other auth path (isDevAutoApprove, router.ts). A secretless deploy WITHOUT
  // DEV fails CLOSED (503).
  if (isDevAutoApprove(ctx.env)) {
    const { redirectTo } = await completeOAuth(ctx.env, oauthReq, OWNER_ACTOR);
    return new Response(null, { status: 302, headers: { Location: redirectTo } });
  }
  if (!ctx.env.MNEMION_SECRET) {
    return new Response(
      "This instance is not configured (no MNEMION_SECRET). Run `npm run setup` to provision it.",
      { status: 503 },
    );
  }

  // Store OAuth request for after verification
  const authStateId = crypto.randomUUID();
  await ctx.env.OAUTH_KV.put(`auth_state:${authStateId}`, JSON.stringify(oauthReq), { expirationTtl: 600 });

  const hasPasskey = await ctx.hive.hasPasskey();
  const client = await (ctx.env as any).OAUTH_PROVIDER.lookupClient(oauthReq.clientId).catch(() => null);
  return authPage(signInPage({
    mode: "oauth",
    authStateId,
    clientLine: clientLine(client, oauthReq.redirectUri, oauthReq.resource),
    hasPasskey,
  }));
};

/** Read (without consuming) the OAuth request a sign-in page was opened for. */
async function authState(ctx: RouteContext, authStateId: unknown): Promise<any | null> {
  if (typeof authStateId !== "string" || !CID_RE.test(authStateId)) return null;
  return ctx.env.OAUTH_KV.get(`auth_state:${authStateId}`, { type: "json" });
}

export const authVerify: RouteHandler = async (ctx) => {
  const { authStateId, secret } = await readJson(ctx);
  // The session is checked first, so a one-time code is never spent on an
  // expired sign-in.
  const oauthReq = await authState(ctx, authStateId);
  if (!oauthReq) return Response.json({ error: "Session expired" }, { status: 400 });

  const actor = await actorForTypedSecret(ctx, secret);
  if (!actor) return Response.json({ error: "Invalid secret or code" }, { status: 401 });

  await ctx.env.OAUTH_KV.delete(`auth_state:${authStateId}`);
  const { redirectTo } = await completeOAuth(ctx.env, oauthReq, actor);
  return Response.json({ redirectTo });
};

export const passkeyBegin: RouteHandler = async (ctx) => {
  const { authStateId } = await readJson(ctx);
  // Only a sign-in that exists gets a challenge: no KV write for made-up ids.
  if (!(await authState(ctx, authStateId))) return Response.json({ error: "Session expired" }, { status: 400 });
  return beginAssertion(ctx, `oauth:${authStateId}`);
};

export const passkeyComplete: RouteHandler = async (ctx) => {
  const body = await readJson(ctx);
  const oauthReq = await authState(ctx, body.authStateId);
  if (!oauthReq) return Response.json({ error: "Session expired" }, { status: 400 });
  const who = await completeAssertion(ctx, `oauth:${body.authStateId}`, body);
  if (who instanceof Response) return who;
  await ctx.env.OAUTH_KV.delete(`auth_state:${body.authStateId}`);
  const { redirectTo } = await completeOAuth(ctx.env, oauthReq, who.actor);
  return Response.json({ redirectTo });
};

// === Passkey setup ===

// Resolve a /setup token to the member being provisioned. Two kinds of token
// open the setup page:
//   - the master secret → registers the owner's bootstrap passkey (member null)
//   - an approved "register"-scoped, single-use access token → registers an
//     invited member's passkey (member from the token's constraints)
// Returns null for any invalid token. `tokenId` is set for register tokens so
// completion can consume them.
async function resolveSetupToken(ctx: RouteContext, token: unknown): Promise<
  | { member: string | null; userName: string; userDisplayName: string; tokenId: number | null }
  | null
> {
  if (typeof token !== "string" || !token) return null;
  if (ctx.env.MNEMION_SECRET && (await timingSafeEqual(token, ctx.env.MNEMION_SECRET))) {
    return { member: null, userName: OWNER_ACTOR, userDisplayName: `${PRODUCT_NAME} Owner`, tokenId: null };
  }
  const reg = await ctx.hive.resolveRegisterToken(token);
  if (!reg) return null;
  return { member: reg.member, userName: reg.userName, userDisplayName: reg.userDisplayName, tokenId: reg.id };
}

// The page itself carries no token: it reads it from the URL fragment (never sent
// to the server, so never logged) and posts it to /setup/begin.
export const setupPage: RouteHandler = async () => authPage(setupPageParts());

export const setupBegin: RouteHandler = async (ctx) => {
  const { token } = await readJson(ctx);
  const setup = await resolveSetupToken(ctx, token);
  if (!setup) return Response.json({ error: "Invalid token" }, { status: 403 });

  const { options, challenge } = await (await passkey()).beginRegistration(ctx.request, {
    userName: setup.userName,
    userDisplayName: setup.userDisplayName,
  });
  const cid = crypto.randomUUID();
  await ctx.env.OAUTH_KV.put(`passkey_challenge:reg:${cid}`, challenge, { expirationTtl: 300 });
  return Response.json({ options, cid });
};

export const setupComplete: RouteHandler = async (ctx) => {
  const { token, credential, cid } = await readJson(ctx);
  const setup = await resolveSetupToken(ctx, token);
  if (!setup) return Response.json({ error: "Invalid token" }, { status: 403 });
  if (typeof cid !== "string" || !CID_RE.test(cid)) {
    return Response.json({ error: "Invalid challenge id" }, { status: 400 });
  }

  const challengeKey = `passkey_challenge:reg:${cid}`;
  const challenge = await ctx.env.OAUTH_KV.get(challengeKey);
  if (!challenge) return Response.json({ error: "Challenge expired" }, { status: 400 });
  await ctx.env.OAUTH_KV.delete(challengeKey);

  try {
    const stored = await (await passkey()).completeRegistration(ctx.request, credential, challenge);
    const bound = await ctx.hive.storePasskey(stored.credential_id, stored.public_key, stored.counter, stored.transports, setup.member);
    if ("error" in bound) return Response.json({ error: bound.error }, { status: 409 });
    // Burn the single-use invite token so the setup link can't be replayed.
    if (setup.tokenId != null) await ctx.hive.consumeAccessToken(setup.tokenId);
    return Response.json({ ok: true });
  } catch (err: any) {
    return Response.json({ error: err.message }, { status: 400 });
  }
};

// === Approval by a person: member invites and agent-requested actions ===
//
// Two things an agent can start but only a person can finish:
//   - an invite: a register token is inert until a member approves it here;
//   - a consent-gated action (a new member, a standing credential, publishing,
//     federation, a system doc, a history revert): the agent's first call opens
//     an approval request, a person approves it here, and only then does the
//     agent's repeated call go through.
// Both use the same ceremony: a passkey of a member whose credentials still work
// (credentialLive), or the master secret (the owner). Nothing an agent holds can
// complete it.

/** Who is approving: the owner (master secret) or the member whose passkey
 *  this is. Invites take the owner; an action takes its member or the owner. */
async function approverFrom(ctx: RouteContext, purpose: string, body: Record<string, any>): Promise<{ actor: string } | Response> {
  if (body.secret != null) {
    if (!ctx.env.MNEMION_SECRET || typeof body.secret !== "string" || !(await timingSafeEqual(body.secret, ctx.env.MNEMION_SECRET))) {
      return Response.json({ error: "Invalid secret" }, { status: 401 });
    }
    return { actor: OWNER_ACTOR };
  }
  return completeAssertion(ctx, purpose, body);
}

export const invitePage: RouteHandler = async (ctx) => {
  const info = await ctx.hive.getRegisterToken(ctx.params.token);
  if (!info) return new Response("Invalid, expired, or already-used invite.", { status: 404 });
  if (info.approved) return new Response("This invite has already been approved.", { status: 409 });
  const hasPasskey = await ctx.hive.hasPasskey();
  return authPage(approvalPage({
    title: "Approve invite",
    heading: "Approve invite",
    bodyHtml: `<p>Approve a new member for this ${PRODUCT_NAME} hive: <span class="who">${escapeXml(info.userDisplayName)}</span> (${escapeXml(info.member)}). Approving lets them register a passkey and gives them standing read and write access to everything in the hive.</p>`,
    base: `/invite/${ctx.params.token}`,
    hasPasskey,
    kind: "invite",
  }));
};

export const inviteBegin: RouteHandler = async (ctx) => {
  const info = await ctx.hive.getRegisterToken(ctx.params.token);
  if (!info || info.approved) return Response.json({ error: "Invalid or already-approved invite" }, { status: 404 });
  return beginAssertion(ctx, `invite:${ctx.params.token}`);
};

export const inviteComplete: RouteHandler = async (ctx) => {
  const token = ctx.params.token;
  const info = await ctx.hive.getRegisterToken(token);
  if (!info || info.approved) return Response.json({ error: "Invalid or already-approved invite" }, { status: 404 });
  const who = await approverFrom(ctx, `invite:${token}`, await readJson(ctx));
  if (who instanceof Response) return who;
  // Who joins the hive, and whose passkey gets bound, is the owner's decision.
  if (who.actor !== OWNER_ACTOR) return Response.json({ error: "Only the owner can approve an invite" }, { status: 403 });
  const approved = await ctx.hive.approveRegisterToken(token);
  if (!approved) return Response.json({ error: "Invalid invite" }, { status: 404 });
  return Response.json({ ok: true, setupPath: `/setup#token=${encodeURIComponent(token)}` });
};

export const approvalPageRoute: RouteHandler = async (ctx) => {
  const req = await ctx.hive.getConsentRequest(ctx.params.id);
  if (!req) return new Response("This approval request has expired or doesn't exist. Ask your agent to try again.", { status: 404 });
  if (req.approved) return new Response("This request is already approved. Tell your agent to continue.", { status: 409 });
  const hasPasskey = await ctx.hive.hasPasskey();
  const who = req.actor === OWNER_ACTOR ? "the owner" : req.actor;
  return authPage(approvalPage({
    title: "Approve action",
    heading: "Approve this action?",
    bodyHtml: `<p>An agent signed in as <span class="who">${escapeXml(who)}</span> is asking to do this:</p>
  <p class="who">${escapeXml(req.message)}</p>
  <p>The exact change (<code>${escapeXml(req.operation)}</code> on <code>${escapeXml(req.pattern)}</code>):</p>
  <pre>${escapeXml(req.detail)}</pre>
  <p>Only approve if you asked for this. If you didn't, close this page; nothing happens.</p>`,
    base: `/approve/${ctx.params.id}`,
    hasPasskey,
    kind: "action",
  }));
};

export const approvalBegin: RouteHandler = async (ctx) => {
  const req = await ctx.hive.getConsentRequest(ctx.params.id);
  if (!req || req.approved) return Response.json({ error: "Invalid or already-approved request" }, { status: 404 });
  return beginAssertion(ctx, `approve:${ctx.params.id}`);
};

export const approvalComplete: RouteHandler = async (ctx) => {
  const id = ctx.params.id;
  const req = await ctx.hive.getConsentRequest(id);
  if (!req || req.approved) return Response.json({ error: "Invalid or already-approved request" }, { status: 404 });
  const who = await approverFrom(ctx, `approve:${id}`, await readJson(ctx));
  if (who instanceof Response) return who;
  if (who.actor !== req.actor && who.actor !== OWNER_ACTOR) {
    return Response.json({ error: `Only ${req.actor} or the owner can approve this` }, { status: 403 });
  }
  const ok = await ctx.hive.approveConsentRequest(id, who.actor);
  if (!ok) return Response.json({ error: "Invalid or expired request" }, { status: 404 });
  return Response.json({ ok: true });
};

// === Session login (for browser pages, not OAuth) ===

/**
 * Restrict a post-login redirect target to a path on this site. It's resolved
 * the way the browser will resolve it, against this origin, and kept only if it
 * stays here — so control characters, backslashes and scheme-relative forms that
 * a browser would turn into another host all fall back to "/".
 */
export function safeReturnPath(raw: string | null | undefined): string {
  if (typeof raw !== "string" || !raw.startsWith("/")) return "/";
  if (/[\u0000-\u001f\u007f\\<>'"]/.test(raw)) return "/";
  try {
    const base = "https://return.invalid";
    const u = new URL(raw, base);
    if (u.origin !== base) return "/";
    return u.pathname + u.search + u.hash;
  } catch {
    return "/";
  }
}

export const loginPage: RouteHandler = async (ctx) => {
  const returnTo = safeReturnPath(ctx.url.searchParams.get("return"));
  const hasPasskey = await ctx.hive.hasPasskey();
  return authPage(signInPage({ mode: "session", returnTo, hasPasskey }));
};

export const loginBegin: RouteHandler = async (ctx) => {
  return beginAssertion(ctx, "login");
};

function signedIn(ctx: RouteContext, cookie: string, returnTo: unknown): Response {
  return new Response(JSON.stringify({ redirectTo: safeReturnPath(typeof returnTo === "string" ? returnTo : "/") }), {
    headers: { "Content-Type": "application/json", "Set-Cookie": cookie },
  });
}

export const loginComplete: RouteHandler = async (ctx) => {
  const body = await readJson(ctx);
  const who = await completeAssertion(ctx, "login", body);
  if (who instanceof Response) return who;
  const cookie = await createSessionCookie(ctx.env.MNEMION_SECRET, ctx.url.host, ctx.env.OAUTH_KV, who.actor);
  return signedIn(ctx, cookie, body.returnTo);
};

export const loginVerify: RouteHandler = async (ctx) => {
  const { secret, returnTo } = await readJson(ctx);
  const actor = await actorForTypedSecret(ctx, secret);
  if (!actor) return Response.json({ error: "Invalid secret or code" }, { status: 401 });
  const cookie = await createSessionCookie(ctx.env.MNEMION_SECRET, ctx.url.host, ctx.env.OAUTH_KV, actor);
  return signedIn(ctx, cookie, returnTo);
};

// POST /sessions/revoke — invalidate ALL browser sessions (Auth.SECRET gated).
// Bumps the session epoch so every issued cookie stops validating, and closes
// every open live-update socket, without rotating MNEMION_SECRET.
export const revokeSessions: RouteHandler = async (ctx) => {
  await revokeAllSessions(ctx.env.OAUTH_KV);
  await ctx.hive.closeLiveSockets();
  return Response.json({ ok: true, message: "All sessions revoked. Existing cookies are now invalid (propagation up to ~60s) and live sockets are closed." });
};

// GET /auth/webauthn.js — the passkey browser helper, from this origin.
export const webauthnScript: RouteHandler = async () =>
  new Response(webauthnClient as string, {
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
