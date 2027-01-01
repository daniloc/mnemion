// Declarative HTTP dispatch: a route table matched in declaration order.
//
// @why The auth helpers here are security-load-bearing: timingSafeEqual is
// constant-time specifically to close a timing-attack finding on master-secret
// / setup-token / session-signature checks (replacing `===`), and session
// cookies carry a random sid plus a KV-stored epoch so every session can be
// revoked without rotating MNEMION_SECRET. The route table keeps the whole HTTP
// surface scannable (method, pattern, auth gate, handler per line) so the
// system's shape is graspable from the declarations alone.

import type { HiveDO } from "../../entities/Hive/hive";
import { PRODUCT_NAME, HIVE_ID, OWNER_ACTOR } from "../core/constants";
import { logError } from "../core/log";

// === Types ===

export interface Env {
  OAUTH_KV: KVNamespace;
  MNEMION_HIVE: DurableObjectNamespace;
  MCP_OBJECT: DurableObjectNamespace;
  DOCUMENTS?: R2Bucket;  // optional — present only when R2 is enabled + bound
  MNEMION_SECRET: string;
  WORKER_HOST?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  ASSETS?: Fetcher;  // static-assets binding for the React SPA (dist/web)
  RL_INGRESS?: RateLimit; // optional limiter for the public WRITE surface (/i) — fails open if unbound
  RL_PUBLIC?: RateLimit;  // optional limiter for the public READ surfaces (/o, /p, /marketplace) — fails open if unbound
}

export enum Method {
  GET = "GET",
  POST = "POST",
  ANY = "*",
}

export enum Auth {
  NONE = "none",
  DEV = "dev",
  CONFIGURED = "configured",
  SECRET = "secret",
  SESSION = "session",
}

export interface RouteContext {
  request: Request;
  url: URL;
  env: Env;
  params: Record<string, string>;
  hive: DurableObjectStub<HiveDO>;
  /** The authenticated member for this request (owner sentinel by default). */
  actor: string;
  /** When the credential behind `actor` was issued (unix seconds); 0 for
   *  unauthenticated routes and dev auto-approve. */
  issuedAt: number;
  /** How the request proved who it is. "cookie" is a person in this site's own
   *  pages; "bearer" is an OAuth client (a native app, or anything else a person
   *  signed in), whose consent-gated writes wait for a person's approval like an
   *  MCP agent's; "dev" is explicit local dev auto-approve; "none" is public. */
  via: "cookie" | "bearer" | "dev" | "none";
}

export type RouteHandler = (ctx: RouteContext) => Promise<Response>;

export interface Route {
  method: Method;
  pattern: string;
  auth?: Auth;
  where?: Record<string, RegExp>;
  /** The cost guard this route runs under, per client IP: "public" for reads
   *  anyone can make, "ingress" for writes anyone can send. Every route a client
   *  can reach without authenticating declares one (the route-limit totality
   *  test holds every such route to it). */
  limit?: RouteLimit;
  handler: RouteHandler;
}

export type RouteLimit = "public" | "ingress";

// === Helpers ===

/**
 * Constant-time string comparison. Hashes both inputs to fixed-length digests
 * and compares with a branch-free XOR accumulator, so timing does not leak the
 * length or content of the expected value. Use for any comparison against the
 * master secret or an HMAC signature.
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

/** Dev auto-approve is OPT-IN, never the default. A missing MNEMION_SECRET alone
 *  used to mean "auto-approve every request as the owner" — fail-OPEN: a secretless
 *  PRODUCTION deploy served every owner-only API unauthenticated. It now applies
 *  ONLY when DEV is also explicitly set by a local dev command, so an
 *  unconfigured instance fails CLOSED. "Unconfigured" means no access, not all access. */
export function isDevAutoApprove(env: { MNEMION_SECRET?: unknown; DEV?: unknown }): boolean {
  return !env.MNEMION_SECRET && env.DEV === "true";
}

export function extractBasicPassword(request: Request): string | null {
  const auth = request.headers.get("Authorization");
  if (!auth?.startsWith("Basic ")) return null;
  try {
    const decoded = atob(auth.slice(6));
    return decoded.split(":").slice(1).join(":");
  } catch {
    return null;
  }
}

/**
 * The Bearer-token serve gate, in one place. Parses `Authorization: Bearer
 * <token>` and validates it against the required `scope` via the hive. The ONLY
 * thing a served/ingress route varies is the scope string (`read:output:<path>`,
 * `write:input:<path>`, …); the header parse + the `validateAccessToken` call —
 * the security invariant — live here so they can't drift per call site, and a new
 * served route inherits the exact gate by passing only its scope.
 *
 * Returns `null` when the request is authorized (proceed); otherwise the `401
 * Unauthorized` Response the caller returns directly. Call sites still own their
 * surrounding allow-list (visibility !== "public") and the dev-mode 404 refusal;
 * this owns only the common Bearer parse + validate that was copied verbatim.
 */
export async function denyUnlessBearerScope(
  ctx: RouteContext,
  scope: string,
): Promise<Response | null> {
  const authHeader = ctx.request.headers.get("Authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token || !(await ctx.hive.validateAccessToken(token, scope))) {
    return new Response("Unauthorized", { status: 401 });
  }
  return null;
}

// Rate-limit guard for the public surfaces (operational cost protection, NOT a
// security boundary). Returns a 429 when the limiter rejects `key`, else null.
// Fails OPEN by design: a missing binding (an env without it, or a runtime lacking
// the simulator) or a limiter error lets the request through — the binding ships in
// wrangler.toml but must never take down a deploy/test env that doesn't provide it.
export async function rateLimit(limiter: RateLimit | undefined, key: string): Promise<Response | null> {
  if (!limiter?.limit) return null;
  try {
    const { success } = await limiter.limit({ key });
    if (!success) return new Response("Rate limit exceeded — slow down and retry shortly.", { status: 429, headers: { "Retry-After": "60" } });
  } catch { /* limiter unavailable — fail open */ }
  return null;
}

/** The requesting client's IP, for per-client rate-limit keys. Cloudflare sets
 *  cf-connecting-ip; falls back to "unknown" off-platform (local/test). */
export function clientIp(ctx: RouteContext): string {
  return ctx.request.headers.get("cf-connecting-ip") || "unknown";
}

// Edge-cache wrapper for PUBLIC read handlers. On a GET, serve from Cloudflare's
// per-colo cache (caches.default) when present — skipping the Worker AND the single
// HiveDO entirely within the response's max-age, so viral/cache-busting public reads
// don't serialize through the owner's DO. Only responses the handler marks
// `Cache-Control: public` are stored (private/unlisted/304/errors never are), keyed by
// request URL — so a public resource caches and a private one falls through on every
// request. The put is awaited (a few ms, on the miss path only); a hit returns before
// any DO work. A runtime without the Cache API is a transparent pass-through.
export function cached(handler: RouteHandler): RouteHandler {
  return async (ctx) => {
    const cache = typeof caches !== "undefined" ? caches.default : undefined;
    if (!cache || ctx.request.method !== "GET") return handler(ctx);
    const hit = await cache.match(ctx.request);
    if (hit) return hit;
    const res = await handler(ctx);
    if (res.status === 200 && (res.headers.get("Cache-Control") || "").includes("public")) {
      try { await cache.put(ctx.request, res.clone()); } catch { /* cache unavailable — serve uncached */ }
    }
    return res;
  };
}

// === Session cookies ===

const SESSION_COOKIE = "__session";
const SESSION_MAX_AGE = 86400; // 24 hours
const SESSION_EPOCH_KEY = "session_epoch";

async function hmacSign(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function getSessionEpoch(kv: KVNamespace): Promise<string> {
  return (await kv.get(SESSION_EPOCH_KEY)) ?? "0";
}

/**
 * Revoke every existing session by bumping the stored epoch. Cookies embed the
 * epoch they were minted under, and validateSession rejects any whose epoch no
 * longer matches — so the owner can invalidate all sessions (e.g. after a
 * suspected cookie theft) without rotating MNEMION_SECRET. KV is eventually
 * consistent, so global propagation can take up to ~60s.
 */
export async function revokeAllSessions(kv: KVNamespace): Promise<void> {
  const current = Number(await getSessionEpoch(kv)) || 0;
  await kv.put(SESSION_EPOCH_KEY, String(current + 1));
}

// base64url for the actor segment so a member label can't inject a "." into the
// dot-delimited cookie payload.
function b64urlEncode(s: string): string {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}
function b64urlDecode(s: string): string {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  return atob(b + "=".repeat((4 - (b.length % 4)) % 4));
}

/** Who a request acts as, and when the credential that proves it was issued.
 *  Every authenticated path produces one; `credentialLive` (credentials.ts)
 *  decides per request whether it still works. */
export interface Principal { actor: string; issuedAt: number }

/** Unix seconds now — the issue time stamped on a new credential. */
export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

// `actor` is required: a session always names the member who signed in. There
// is no default, so no sign-in path can fall back to the owner by omission.
export async function createSessionCookie(secret: string, host: string, kv: KVNamespace, actor: string): Promise<string> {
  const ts = Math.floor(Date.now() / 1000).toString();
  // Random per-session id: gives each session a distinct, signable identity
  // (two logins in the same second no longer collide) and an audit handle.
  const sid = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const epoch = await getSessionEpoch(kv);
  // Payload carries the authenticated member so browser-UI writes are attributed.
  const payload = `${ts}.${sid}.${epoch}.${b64urlEncode(actor)}`;
  const sig = await hmacSign(secret, `session:${payload}`);
  const hostname = host.split(":")[0].toLowerCase();
  const secure = !(hostname === "localhost" || hostname === "127.0.0.1" || hostname.endsWith(".localhost"));
  return `${SESSION_COOKIE}=${payload}.${sig}; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE}`;
}

/**
 * Validate a session cookie and return the authenticated member (actor), or null
 * if invalid. Accepts both the new 5-part (ts.sid.epoch.actor.sig) and the legacy
 * 4-part (ts.sid.epoch.sig → owner) format, so existing sessions aren't forced to
 * re-login on deploy. Pre-actor (2-part) cookies fail and re-login.
 */
async function validateSession(request: Request, secret: string, kv: KVNamespace): Promise<Principal | null> {
  const cookie = request.headers.get("Cookie");
  if (!cookie) return null;
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  if (!match) return null;
  const parts = match[1].split(".");
  let ts: string, sid: string, epoch: string, sig: string, signed: string, actorB64: string | null;
  if (parts.length === 5) {
    [ts, sid, epoch, actorB64, sig] = parts;
    signed = `session:${ts}.${sid}.${epoch}.${actorB64}`;
  } else if (parts.length === 4) {
    [ts, sid, epoch, sig] = parts;
    signed = `session:${ts}.${sid}.${epoch}`;
    actorB64 = null;
  } else {
    return null;
  }
  const age = Math.floor(Date.now() / 1000) - parseInt(ts);
  if (isNaN(age) || age < 0 || age > SESSION_MAX_AGE) return null;
  const expected = await hmacSign(secret, signed);
  if (!(await timingSafeEqual(sig, expected))) return null;
  // Revocation: reject cookies minted under a superseded epoch.
  if (epoch !== (await getSessionEpoch(kv))) return null;
  const issuedAt = parseInt(ts);
  if (!actorB64) return { actor: OWNER_ACTOR, issuedAt };
  try {
    return { actor: b64urlDecode(actorB64) || OWNER_ACTOR, issuedAt };
  } catch {
    return null;
  }
}

// === OAuth bearer (native clients) ===

/** The slice of the workers-oauth-provider helpers the gate needs. The provider
 *  injects `env.OAUTH_PROVIDER` into every non-/mcp request it hands to `handle()`. */
interface OAuthHelpers {
  unwrapToken(token: string): Promise<{
    audience?: string | string[];
    grant: { props?: { hiveId?: string; actor?: string; issuedAt?: number } };
  } | null>;
}

// Mirrors the provider's own /mcp audience rule (RFC 8707): a token bound to a
// resource is only good at that resource's origin + path prefix. A token minted
// for `https://host/mcp` is refused at `/api`; an unbound token is good anywhere
// on the instance.
function audienceMatches(requestUrl: URL, audience: string): boolean {
  try {
    const aud = new URL(audience);
    if (aud.origin !== requestUrl.origin) return false;
    if (aud.search && aud.search !== requestUrl.search) return false;
    if (aud.pathname === "/" || aud.pathname === "") return true;
    return requestUrl.pathname === aud.pathname || requestUrl.pathname.startsWith(aud.pathname + "/");
  } catch {
    return false;
  }
}

/**
 * OAuth bearer auth for Auth.SESSION routes — the native-client twin of the
 * session cookie. Returns `undefined` when the request carries no Bearer header
 * (fall through to the cookie), `null` when it carries one that must be refused,
 * or the authenticated member.
 *
 * Fails closed at every step: an unparseable/expired/unknown token, a grant for
 * another hive, an audience bound elsewhere, or a member suspended/archived since
 * the grant was issued (re-checked per request, so roster revocation reaches
 * native sessions immediately rather than at access-token expiry).
 */
async function validateBearer(
  request: Request,
  url: URL,
  env: Env,
): Promise<Principal | null | undefined> {
  const header = request.headers.get("Authorization");
  if (!header?.startsWith("Bearer ")) return undefined;
  const provider = (env as Env & { OAUTH_PROVIDER?: OAuthHelpers }).OAUTH_PROVIDER;
  if (!provider) return null;
  let token;
  try {
    token = await provider.unwrapToken(header.slice(7));
  } catch {
    return null;
  }
  if (!token) return null;
  const props = token.grant.props ?? {};
  if (props.hiveId !== HIVE_ID) return null;
  // A token must have been asked for this site's session plane by name (RFC 8707
  // `resource`). One with no audience is good only at /mcp: that's what an MCP
  // client's grant looks like, and letting it reach /api would let an agent skip
  // the approvals /mcp requires. The native app asks for the site root.
  const auds = token.audience == null ? [] : Array.isArray(token.audience) ? token.audience : [token.audience];
  if (!auds.some((a) => audienceMatches(url, a))) return null;
  // A grant from before issue times were recorded counts as issued at 0: it keeps
  // working for a member who has been active all along and dies the moment they
  // are suspended or re-activated, like every other credential.
  return { actor: props.actor || OWNER_ACTOR, issuedAt: Number(props.issuedAt) || 0 };
}

// === Router ===

interface CompiledRoute {
  route: Route;
  regex: RegExp;
  paramNames: string[];
}

function compile(pattern: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const isPrefix = pattern.endsWith("*");
  const base = isPrefix ? pattern.slice(0, -1) : pattern;

  const escaped = base.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const re = escaped.replace(/:([a-zA-Z_]+)/g, (_, name) => {
    paramNames.push(name);
    return "([^/]+)";
  });

  return {
    regex: isPrefix ? new RegExp(`^${re}(.*)$`) : new RegExp(`^${re}$`),
    paramNames: isPrefix ? [...paramNames, "_rest"] : paramNames,
  };
}

export function createRouter(routes: Route[]) {
  const compiled: CompiledRoute[] = routes.map(route => ({
    route,
    ...compile(route.pattern),
  }));

  return async function dispatch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    for (const { route, regex, paramNames } of compiled) {
      if (route.method !== Method.ANY && route.method !== request.method) continue;

      const m = url.pathname.match(regex);
      if (!m) continue;

      // Auth gate
      const auth = route.auth ?? Auth.NONE;
      if (auth === Auth.DEV && !isDevAutoApprove(env)) continue;
      if (auth === Auth.CONFIGURED && !env.MNEMION_SECRET) continue;
      if (auth === Auth.SECRET) {
        if (!env.MNEMION_SECRET) continue;
        const password = extractBasicPassword(request);
        if (!password || !(await timingSafeEqual(password, env.MNEMION_SECRET))) {
          return new Response("Master password required", {
            status: 401,
            headers: { "WWW-Authenticate": `Basic realm="${PRODUCT_NAME}"` },
          });
        }
      }
      const hiveId = env.MNEMION_HIVE.idFromName(HIVE_ID);
      const hive = env.MNEMION_HIVE.get(hiveId) as DurableObjectStub<HiveDO>;

      // Default actor (dev mode, or non-session routes) is the owner sentinel;
      // a validated browser session or OAuth bearer resolves the actual member.
      let actor = OWNER_ACTOR;
      // A presented Bearer is decisive: valid → that member, invalid → 401 (never
      // a silent fallback to the cookie or to dev auto-approve). Checked only on a
      // configured or explicit-dev instance; an unconfigured one stays closed below.
      const bearer = auth === Auth.SESSION && (env.MNEMION_SECRET || isDevAutoApprove(env))
        ? await validateBearer(request, url, env)
        : undefined;
      if (bearer === null) {
        return Response.json(
          { error: "invalid_token" },
          { status: 401, headers: { "WWW-Authenticate": `Bearer realm="${PRODUCT_NAME}", error="invalid_token"` } },
        );
      }
      // The credential that proves who this is, when presented: checked once,
      // below, against the member's current standing — the same rule for a
      // cookie and a bearer, so neither outlives a suspension.
      let principal: Principal | null = null;
      if (bearer) {
        principal = bearer;
      } else if (auth === Auth.SESSION) {
        if (env.MNEMION_SECRET) {
          principal = await validateSession(request, env.MNEMION_SECRET, env.OAUTH_KV);
          if (!principal) {
            const returnTo = encodeURIComponent(url.pathname + url.search);
            return new Response(null, {
              status: 302,
              headers: { Location: `/login?return=${returnTo}` },
            });
          }
        } else if (!isDevAutoApprove(env)) {
          // FAIL CLOSED. A missing MNEMION_SECRET used to mean "auto-approve as
          // owner" — so a secretless PRODUCTION deploy served every owner-only API
          // (/api, /export, /ws) unauthenticated. "Unconfigured" must mean NO
          // access, not ALL access. Dev auto-approve is now opt-IN (DEV=true, set
          // by the dev script + [env.test]); an unconfigured instance locks down.
          return new Response(
            "This instance is not configured (no MNEMION_SECRET). Run `npm run setup` to secure it.",
            { status: 503 },
          );
        }
        // else: no secret + DEV=true → dev auto-approve (actor stays the owner sentinel).
      }
      // Cross-site request forgery: a write authorized by ambient authority — the
      // browser cookie, or dev auto-approve — must come from this site's own pages.
      // Browsers always send Origin on a cross-origin (and same-origin) POST, so a
      // POST whose Origin isn't this origin, or that isn't JSON, is refused. A
      // bearer request carries its authority explicitly and isn't subject to this.
      if (auth === Auth.SESSION && !bearer && request.method !== "GET" && request.method !== "HEAD") {
        const sameOrigin = request.headers.get("Origin") === url.origin;
        const json = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase() === "application/json";
        if (!sameOrigin || !json) {
          return Response.json({ error: true, message: "Cross-site request refused" }, { status: 403 });
        }
      }
      if (principal) {
        if (!(await hive.credentialLive(principal.actor, principal.issuedAt))) {
          return bearer
            ? Response.json(
                { error: "invalid_token" },
                { status: 401, headers: { "WWW-Authenticate": `Bearer realm="${PRODUCT_NAME}", error="invalid_token"` } },
              )
            : new Response(null, { status: 302, headers: { Location: `/login?return=${encodeURIComponent(url.pathname + url.search)}` } });
        }
        actor = principal.actor;
      }

      // Extract params
      const params: Record<string, string> = {};
      paramNames.forEach((name, i) => { params[name] = m[i + 1] ?? ""; });

      // Param constraints
      if (route.where) {
        const failed = Object.entries(route.where).some(([k, re]) => !re.test(params[k] ?? ""));
        if (failed) continue;
      }

      // The route's declared cost guard, before any work.
      if (route.limit) {
        const limiter = route.limit === "ingress" ? env.RL_INGRESS : env.RL_PUBLIC;
        const ip = request.headers.get("cf-connecting-ip") || "unknown";
        const limited = await rateLimit(limiter, `${route.limit}:${route.pattern}:${ip}`);
        if (limited) return limited;
      }

      // Per-route error boundary (defense-in-depth beneath handle()'s catch):
      // a throw from any matched handler is logged with route attribution and
      // answered with a generic 500 — internals logged, never leaked. The matched
      // route's pattern + the pathname give per-route attribution; query string is
      // omitted (it can carry tokens). Since this returns the 500 itself, the
      // outer handle() catch only fires for throws OUTSIDE routing.
      try {
        const via: RouteContext["via"] = bearer ? "bearer" : principal ? "cookie" : auth === Auth.SESSION ? "dev" : "none";
        return await route.handler({ request, url, env, params, hive, actor, issuedAt: principal?.issuedAt ?? 0, via });
      } catch (err) {
        logError("route.handler_threw", err, {
          method: request.method,
          pattern: route.pattern,
          path: url.pathname,
        });
        return new Response("Internal Server Error", { status: 500 });
      }
    }

    return new Response("Not found", { status: 404 });
  };
}
