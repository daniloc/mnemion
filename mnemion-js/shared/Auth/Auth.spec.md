# Auth

Credential primitives — multi-member passkeys and scoped access/register tokens — isolated as pure db-accessor functions.

## invariants
- credential liveness: A credential works only while its member is active and only if it was issued at or after the member last became active.
  over: access tokens, passkeys, browser session cookies, OAuth bearers on session routes, MCP grants, and live-update sockets, each driven through its real check before suspension, after it, and after re-activation
  via: credential liveness totality
  because: Removing someone has to end everything they hold at once, and a rule per credential kind is one more place to forget.
  crossing: served-untrusted -> owner-trusted
  entrances: none
  kinds: credential
  checklist: capability-authorization dismissed: what a credential may do is decided by its scope and the routes; this rule decides only whether it still works
  checklist: revalidated-permission declared as credential liveness
  checklist: message-authenticity dismissed: cookies and grants are authenticated by their own HMAC or provider checks before liveness is asked
  checklist: encrypted-storage dismissed: liveness compares issue times; it stores nothing new
  checklist: key-rotation-compatibility dismissed: the master secret and provider keys rotate separately; a grant without an issue time counts as issued at 0
  checklist: separation-of-duties dismissed: roles are not involved; the owner is always live and every member is judged the same way
- sign-in resolves who: Every sign-in path records the member who authenticated, and a one-time code signs in only as the member it speaks for while their credentials still work.
  over: the OAuth sign-in and browser login routes with the master secret, a member's full-access code, a suspended member's code and a capability token
  via: sign-in resolves who
  because: Who signed in decides attribution and liveness, so no sign-in path may leave it to a default.
  crossing: served-untrusted -> owner-trusted
  entrances: auth verify, login verify
  kinds: credential, identity
  checklist: capability-authorization declared as sign-in resolves who
  checklist: revalidated-permission dismissed: later requests are judged by credential liveness
  checklist: message-authenticity dismissed: the typed secret is compared in constant time; no signed message is exchanged
  checklist: encrypted-storage dismissed: tokens are stored as digests under born-hashed secrets
  checklist: key-rotation-compatibility dismissed: sign-in issues a new session; rotation of the master secret is setup's concern
  checklist: separation-of-duties dismissed: the member is attributed, not assigned a role
  checklist: canonical-encoding dismissed: member labels are stored once and compared exactly
  checklist: identity-continuity declared as sign-in resolves who
- passkeys bind once: A member's working passkey is never replaced through an invite, and a member never approves their own invite.
  over: register-token minting and passkey binding for a member with a working passkey, the same after re-activation, and self-approval of an invite
  via: passkeys bind once
  because: A passkey is a person's identity in the hive; binding a new one to someone who has one must not be something another member can do.
  crossing: agent-mcp -> owner-trusted
  entrances: none
  kinds: credential, identity
  checklist: capability-authorization declared as passkeys bind once
  checklist: revalidated-permission dismissed: the binding is judged when the token is minted and again when the passkey is stored
  checklist: message-authenticity dismissed: WebAuthn verification happens before this rule is asked
  checklist: encrypted-storage dismissed: passkey public keys are redact-classified under egress sensitivity
  checklist: key-rotation-compatibility declared as passkeys bind once
  checklist: separation-of-duties declared as passkeys bind once
  checklist: canonical-encoding dismissed: member labels are compared exactly
  checklist: identity-continuity declared as passkeys bind once
- worker pages refuse framing and foreign script: Every page the worker renders itself carries a nonce script policy, refuses framing, and loads script only from this origin.
  protects: authPageHeaders in shared/Auth/pages.ts
  chokepoint: authPage in shared/Auth/pages.ts
  over: the sign-in, setup, invite and approval pages, every other worker response, and post-login redirects
  via: worker pages refuse framing and foreign script
  because: The sign-in pages loaded a passkey library from a CDN where the master secret is typed, could be framed to collect a passkey tap, and let a tab character turn a return path into another host.
  crossing: served-untrusted -> owner-trusted
  entrances: none
  kinds: output
  checklist: destination-confinement declared as worker pages refuse framing and foreign script
  checklist: redaction dismissed: the pages carry no hive data
  checklist: commit-ordered-effects dismissed: rendering a page has no commit
  checklist: circuit-breaker-policy dismissed: no remote service is called to render a page
  checklist: declared-target-coverage declared as worker pages refuse framing and foreign script
- every token path is live: Every path that accepts an access token applies credential liveness, because they all look the token up through one function.
  over: served read tokens, marketplace tokens and document upload tickets before suspension, after it and after re-activation; ticket expiry; single-use tokens at the marketplace
  via: every token path is live
  because: A liveness rule applied path by path is one more place to forget; applied in the lookup, no path can.
  crossing: served-untrusted -> owner-trusted
  entrances: serve output, serve publication, serve shared entry, receive input, upload, marketplace git
  kinds: credential
  checklist: capability-authorization dismissed: scope checks are separate; this rule decides whether a token works at all
  checklist: revalidated-permission declared as every token path is live
  checklist: message-authenticity dismissed: tokens are bearer digests, not signed messages
  checklist: encrypted-storage dismissed: tokens are stored as digests under born-hashed secrets
  checklist: key-rotation-compatibility dismissed: a token that ends is replaced by a new mint
  checklist: separation-of-duties dismissed: roles are not involved
