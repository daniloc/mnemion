// The browser half of the passkey ceremonies, served by the worker itself at
// /auth/webauthn.js. The sign-in, setup, invite and approval pages load it from
// this origin, never from a CDN: those pages are where the master secret is
// typed, so a script from anywhere else would be able to read it.
//
// Built by vite.webauthn.ts into a self-contained IIFE (.client.txt text module).
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";

(globalThis as any).MnemionWebAuthn = { startAuthentication, startRegistration };
