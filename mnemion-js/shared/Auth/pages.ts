// Every HTML page the worker renders itself (sign-in, setup, invite and action
// approval) leaves through authPage, the one place their security headers are set.
//
// @why These pages are where a person types the master secret or taps a passkey.
// So they must never load script from another origin (a compromised CDN could read
// the secret), never run an injected inline script, and never be framed by another
// site (a framed page can be made to collect a passkey approval the person didn't
// mean to give). The page builder takes the nonce as an argument, so a page can't
// be written without it, and the passkey helper is served from this origin at
// /auth/webauthn.js.

import { PRODUCT_NAME } from "../core/constants";

/** The headers every worker-rendered HTML page carries. */
function authPageHeaders(nonce: string): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      "style-src 'unsafe-inline'",
      "connect-src 'self'",
      "img-src 'self' data:",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  };
}

/** The shared look of the auth pages. */
export const AUTH_PAGE_STYLE = `
    body { font-family: system-ui, sans-serif; max-width: 420px; margin: 80px auto; padding: 0 20px; }
    h1 { font-size: 1.4em; }
    p { color: #555; line-height: 1.5; }
    .who { font-weight: 600; color: #111; }
    button { display: block; width: 100%; padding: 12px; margin: 8px 0; font-size: 1em;
      border: 1px solid #111; border-radius: 6px; cursor: pointer; background: #111; color: #fff; }
    button:hover { background: #333; }
    button:disabled { background: #999; border-color: #999; cursor: default; }
    input { display: block; width: 100%; padding: 10px; margin: 8px 0; font-size: 1em;
      border: 1px solid #ccc; border-radius: 6px; box-sizing: border-box; }
    .divider { text-align: center; color: #999; margin: 16px 0; font-size: 0.9em; }
    .link { background: none; color: #555; border: none; text-decoration: underline;
      cursor: pointer; font-size: 0.9em; padding: 4px; width: auto; display: inline; }
    .hidden { display: none !important; }
    .ok { color: #080; } .err { color: #c00; }
    #error { color: #c00; margin-top: 8px; }
    code, pre { background: #f3f3f3; padding: 2px 5px; border-radius: 4px; word-break: break-all; white-space: pre-wrap; }
    pre { padding: 10px; font-size: 0.85em; max-height: 280px; overflow: auto; }`;

export interface AuthPageParts {
  title?: string;
  /** Escaped HTML for the page body. */
  body: string;
  /** Module script. `MnemionWebAuthn.startAuthentication` / `startRegistration` are in scope. */
  script: string;
  /** Extra CSS, appended to the shared style. */
  style?: string;
}

/** Render a worker-owned HTML page. The only way these pages are built. */
export function authPage(parts: AuthPageParts | ((nonce: string) => AuthPageParts)): Response {
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const p = typeof parts === "function" ? parts(nonce) : parts;
  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${p.title ? `${PRODUCT_NAME} — ${p.title}` : PRODUCT_NAME}</title>
  <style>${AUTH_PAGE_STYLE}${p.style ?? ""}</style>
</head>
<body>
${p.body}
  <script src="/auth/webauthn.js" nonce="${nonce}"></script>
  <script type="module" nonce="${nonce}">
    const { startAuthentication, startRegistration } = window.MnemionWebAuthn;
${p.script}
  </script>
</body>
</html>`;
  return new Response(html, { headers: authPageHeaders(nonce) });
}

// === The pages ===

const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

/** Sign-in: passkey first (when one is registered), master secret or a one-time
 *  `*` code as the fallback. `oauth` completes an OAuth grant for a client;
 *  `session` signs the browser in to this hive's own web app. */
export function signInPage(
  opts:
    | { mode: "oauth"; authStateId: string; clientLine: string; hasPasskey: boolean }
    | { mode: "session"; returnTo: string; hasPasskey: boolean },
): AuthPageParts {
  const oauth = opts.mode === "oauth";
  const endpoints = oauth
    ? { begin: "/auth/passkey/begin", complete: "/auth/passkey/complete", verify: "/auth/verify" }
    : { begin: "/login/begin", complete: "/login/complete", verify: "/login/verify" };
  const extra = oauth ? { authStateId: opts.authStateId } : { returnTo: opts.returnTo };
  const hp = opts.hasPasskey;
  return {
    body: `
  <h1>${PRODUCT_NAME}</h1>
  ${oauth ? opts.clientLine : ""}
  <button id="passkey-btn" class="${hp ? "" : "hidden"}">Sign in with passkey</button>
  <div class="divider ${hp ? "" : "hidden"}">or</div>
  <button id="toggle" class="link ${hp ? "" : "hidden"}">Use master secret instead</button>
  <form id="secret-form" class="${hp ? "hidden" : ""}">
    <input type="password" id="secret" placeholder="Master secret or one-time code" autocomplete="current-password" />
    <button type="submit">Sign in</button>
  </form>
  <div id="error"></div>`,
    script: `
    const endpoints = ${json(endpoints)};
    const extra = ${json(extra)};
    const errorEl = document.getElementById('error');
    const passkeyBtn = document.getElementById('passkey-btn');
    const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const go = (result) => {
      if (result && result.redirectTo) { window.location.href = result.redirectTo; return true; }
      return false;
    };
    passkeyBtn.addEventListener('click', async () => {
      passkeyBtn.disabled = true;
      errorEl.textContent = '';
      try {
        const beginRes = await post(endpoints.begin, extra);
        if (!beginRes.ok) throw new Error('Failed to start authentication');
        const { options, cid } = await beginRes.json();
        const assertion = await startAuthentication({ optionsJSON: options });
        const result = await (await post(endpoints.complete, { ...extra, assertion, cid })).json();
        if (!go(result)) throw new Error(result.error || 'Authentication failed');
      } catch (err) {
        errorEl.textContent = err.message || 'Passkey authentication failed';
        passkeyBtn.disabled = false;
      }
    });
    document.getElementById('toggle').addEventListener('click', () => {
      document.getElementById('secret-form').classList.remove('hidden');
      document.getElementById('toggle').classList.add('hidden');
    });
    document.getElementById('secret-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const secret = document.getElementById('secret').value;
      const result = await (await post(endpoints.verify, { ...extra, secret })).json();
      if (!go(result)) errorEl.textContent = result.error || 'Authentication failed';
    });`,
  };
}

/** Passkey registration. The token (the master secret for the owner, or an
 *  approved invite) travels in the URL fragment, which browsers never send to the
 *  server, so it can't land in request logs. The page moves it out of the
 *  address bar as soon as it loads. */
export function setupPage(): AuthPageParts {
  return {
    title: "Setup",
    body: `
  <h1>${PRODUCT_NAME}</h1>
  <p>Register a passkey to sign in with biometrics instead of a password.</p>
  <form id="token-form" class="hidden">
    <input type="password" id="token-input" placeholder="Master secret or setup code" autocomplete="off" />
  </form>
  <button id="register">Register passkey</button>
  <div id="status"></div>`,
    script: `
    const status = document.getElementById('status');
    const btn = document.getElementById('register');
    const fromHash = new URLSearchParams(location.hash.slice(1)).get('token');
    const fromQuery = new URLSearchParams(location.search).get('token');
    let token = fromHash || fromQuery || '';
    if (fromHash || fromQuery) history.replaceState(null, '', location.pathname);
    if (!token) document.getElementById('token-form').classList.remove('hidden');
    const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    btn.addEventListener('click', async () => {
      token = token || document.getElementById('token-input').value;
      btn.disabled = true;
      status.textContent = '';
      try {
        const beginRes = await post('/setup/begin', { token });
        if (!beginRes.ok) throw new Error((await beginRes.json()).error || 'Failed to start registration');
        const { options, cid } = await beginRes.json();
        const credential = await startRegistration({ optionsJSON: options });
        const result = await (await post('/setup/complete', { token, credential, cid })).json();
        if (!result.ok) throw new Error(result.error || 'Verification failed');
        const span = document.createElement('span');
        span.className = 'ok';
        span.textContent = 'Passkey registered. You can close this page.';
        status.replaceChildren(span);
      } catch (err) {
        const span = document.createElement('span');
        span.className = 'err';
        span.textContent = err.message || 'Registration failed';
        status.replaceChildren(span);
        btn.disabled = false;
      }
    });`,
  };
}

/** A person approves something in person: a member invite, or an action an agent
 *  asked for. Passkey first; the master secret is the fallback. `base` is the
 *  route the ceremony posts to (`/invite/<token>` or `/approve/<id>`). `bodyHtml`
 *  must already be escaped. */
export function approvalPage(opts: {
  title: string;
  heading: string;
  bodyHtml: string;
  base: string;
  hasPasskey: boolean;
  kind: "invite" | "action";
}): AuthPageParts {
  const hp = opts.hasPasskey;
  return {
    title: opts.title,
    body: `
  <h1>${opts.heading}</h1>
  ${opts.bodyHtml}
  <button id="passkey-btn" class="${hp ? "" : "hidden"}">Approve with passkey</button>
  <div class="divider ${hp ? "" : "hidden"}">or</div>
  <button id="toggle" class="link ${hp ? "" : "hidden"}">Use master secret instead</button>
  <form id="secret-form" class="${hp ? "hidden" : ""}">
    <input type="password" id="secret" placeholder="Master secret" autocomplete="off" />
    <button type="submit">Approve</button>
  </form>
  <div id="status"></div>`,
    script: `
    const base = ${json(opts.base)};
    const kind = ${json(opts.kind)};
    const status = document.getElementById('status');
    const passkeyBtn = document.getElementById('passkey-btn');
    const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const show = (cls, lines) => {
      status.replaceChildren(...lines.map((t) => { const p = document.createElement('p'); p.className = cls; p.textContent = t; return p; }));
    };
    function done(result) {
      if (!result || !result.ok) return false;
      for (const id of ['passkey-btn', 'toggle', 'secret-form']) document.getElementById(id).classList.add('hidden');
      for (const d of document.querySelectorAll('.divider')) d.classList.add('hidden');
      if (kind === 'invite') {
        show('ok', ['Invite approved. Send this one-time setup link to the invitee:', location.origin + result.setupPath]);
      } else {
        show('ok', ['Approved. Go back to your agent and tell it to continue.']);
      }
      return true;
    }
    const fail = (err) => show('err', [err.message || 'Approval failed']);
    passkeyBtn.addEventListener('click', async () => {
      passkeyBtn.disabled = true;
      status.textContent = '';
      try {
        const beginRes = await post(base + '/begin');
        if (!beginRes.ok) throw new Error((await beginRes.json()).error || 'Failed to start authentication');
        const { options, cid } = await beginRes.json();
        const assertion = await startAuthentication({ optionsJSON: options });
        const result = await (await post(base + '/complete', { assertion, cid })).json();
        if (!done(result)) throw new Error(result.error || 'Approval failed');
      } catch (err) { fail(err); passkeyBtn.disabled = false; }
    });
    document.getElementById('toggle').addEventListener('click', () => {
      document.getElementById('secret-form').classList.remove('hidden');
      document.getElementById('toggle').classList.add('hidden');
    });
    document.getElementById('secret-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const result = await (await post(base + '/complete', { secret: document.getElementById('secret').value })).json();
        if (!done(result)) throw new Error(result.error || 'Approval failed');
      } catch (err) { fail(err); }
    });`,
  };
}
