// WebAuthn passkey registration + authentication (SimpleWebAuthn).
//
// @why Lazy-imported (dynamic import in routes/auth) to dodge a tslib
// resolution issue in the vitest/workerd test environment. User verification is
// required on both registration and authentication so the passkey is a true
// second factor, not merely possession of the device.

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticatorTransportFuture,
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
} from "@simplewebauthn/server";
import { PRODUCT_NAME } from "../core/constants";

// === Types ===

export interface StoredPasskey {
  credential_id: string;   // base64url
  public_key: string;      // base64url (raw SPKI bytes)
  counter: number;
  transports: string;      // JSON array of AuthenticatorTransportFuture
}

// === Server-side WebAuthn operations ===

/** True if the browser reported the ceremony as running inside a frame from
 *  another origin. The pages refuse framing, and this refuses the ceremony too,
 *  so a passkey approval can't be collected by a page the person can't see. */
function crossOriginCeremony(clientDataJSON: string | undefined): boolean {
  if (!clientDataJSON) return true;
  try {
    const b64 = clientDataJSON.replace(/-/g, "+").replace(/_/g, "/");
    const json = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
    return json.crossOrigin === true;
  } catch {
    return true;
  }
}

function getRpID(request: Request): string {
  return new URL(request.url).hostname;
}

function getOrigin(request: Request): string {
  return new URL(request.url).origin;
}

export async function beginRegistration(
  request: Request,
  identity?: { userName?: string; userDisplayName?: string },
) {
  const rpID = getRpID(request);

  const options = await generateRegistrationOptions({
    rpName: PRODUCT_NAME,
    rpID,
    userName: identity?.userName ?? "owner",
    userDisplayName: identity?.userDisplayName ?? `${PRODUCT_NAME} Owner`,
    attestationType: "none",
    authenticatorSelection: {
      residentKey: "preferred",
      // Require user verification (biometric/PIN). The passkey gates the entire
      // OAuth grant and browser session, so it must be a true second factor, not
      // mere possession of an unlocked device.
      userVerification: "required",
    },
  });

  return { options, challenge: options.challenge };
}

export async function completeRegistration(
  request: Request,
  response: RegistrationResponseJSON,
  expectedChallenge: string,
): Promise<StoredPasskey> {
  const rpID = getRpID(request);
  const origin = getOrigin(request);
  if (crossOriginCeremony(response?.response?.clientDataJSON)) {
    throw new Error("Registration must happen on this site, not inside another page");
  }

  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  });

  if (!verification.verified || !verification.registrationInfo) {
    throw new Error("Registration verification failed");
  }

  const { credential } = verification.registrationInfo;
  // Encode publicKey bytes as base64url for storage
  const keyBytes = credential.publicKey;
  const b64Key = btoa(String.fromCharCode(...keyBytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");

  return {
    credential_id: credential.id,
    public_key: b64Key,
    counter: credential.counter,
    transports: JSON.stringify(response.response.transports ?? []),
  };
}

export async function beginAuthentication(
  request: Request,
  stored: StoredPasskey | StoredPasskey[],
) {
  const rpID = getRpID(request);
  const list = Array.isArray(stored) ? stored : [stored];

  const options = await generateAuthenticationOptions({
    rpID,
    // Offer every registered member's credential; the authenticator picks one.
    allowCredentials: list.map((s) => ({
      id: s.credential_id,
      transports: JSON.parse(s.transports || "[]") as AuthenticatorTransportFuture[],
    })),
    userVerification: "required",
  });

  return { options, challenge: options.challenge };
}

export async function completeAuthentication(
  request: Request,
  response: AuthenticationResponseJSON,
  expectedChallenge: string,
  stored: StoredPasskey | StoredPasskey[],
): Promise<{ verified: boolean; newCounter: number; credentialId: string | null }> {
  const rpID = getRpID(request);
  const origin = getOrigin(request);

  // Select the registered credential the assertion was made with. Returning
  // which one verified lets the caller resolve the member (actor) behind it.
  const list = Array.isArray(stored) ? stored : [stored];
  const matched = list.find((s) => s.credential_id === response?.id) ?? null;
  if (!matched || crossOriginCeremony(response?.response?.clientDataJSON)) {
    return { verified: false, newCounter: 0, credentialId: null };
  }
  stored = matched;

  // Decode stored public key from base64url back to Uint8Array
  const b64 = stored.public_key.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  const binary = atob(b64 + pad);
  const keyBytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) keyBytes[i] = binary.charCodeAt(i);

  const transports: AuthenticatorTransportFuture[] = JSON.parse(stored.transports || "[]");

  const verification = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
    credential: {
      id: stored.credential_id,
      publicKey: keyBytes,
      counter: stored.counter,
      transports,
    },
  });

  // A verified assertion that carries no authenticationInfo is anomalous —
  // treat it as a failure rather than silently preserving the old counter, which
  // would mask a missing/regressed signature counter (clone-detection signal).
  if (verification.verified && !verification.authenticationInfo) {
    return { verified: false, newCounter: stored.counter, credentialId: stored.credential_id };
  }

  return {
    verified: verification.verified,
    newCounter: verification.authenticationInfo?.newCounter ?? stored.counter,
    credentialId: stored.credential_id,
  };
}
