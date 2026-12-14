import type { DpopKeyPairJwk } from "../types";

const utf8 = new TextEncoder();
const curve = { name: "ECDSA", namedCurve: "P-256" };

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(str: string): Uint8Array {
  const binary = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function publicFields({ kty, crv, x, y }: JsonWebKey): JsonWebKey {
  return { kty, crv, x, y };
}

export async function generateDpopKeyPair(): Promise<DpopKeyPairJwk> {
  const { subtle } = globalThis.crypto;
  const pair = await subtle.generateKey(curve, true, ["sign", "verify"]);
  return {
    publicJwk: publicFields(await subtle.exportKey("jwk", pair.publicKey)),
    privateJwk: await subtle.exportKey("jwk", pair.privateKey)
  };
}

export function generateRandomState(): string {
  return base64UrlEncode(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

async function hash(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", utf8.encode(value));
  return base64UrlEncode(new Uint8Array(digest));
}

export async function generatePkcePair(): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const codeVerifier = generateRandomState();
  return { codeVerifier, codeChallenge: await hash(codeVerifier) };
}

function jwtPart(value: object): string {
  return base64UrlEncode(utf8.encode(JSON.stringify(value)));
}

export async function createDpopProof({ keyPair, method, url, nonce, accessToken }: {
  keyPair: DpopKeyPairJwk;
  method: string;
  url: string;
  nonce?: string;
  accessToken?: string;
}): Promise<string> {
  const { origin, pathname } = new URL(url);
  const header = jwtPart({ typ: "dpop+jwt", alg: "ES256", jwk: publicFields(keyPair.publicJwk) });
  const payload = jwtPart({
    jti: generateRandomState(),
    htm: method.toUpperCase(),
    htu: origin + pathname,
    iat: Math.floor(Date.now() / 1000),
    nonce: nonce || undefined,
    ath: accessToken ? await hash(accessToken) : undefined
  });
  const message = `${header}.${payload}`;
  const { subtle } = globalThis.crypto;
  const key = await subtle.importKey("jwk", keyPair.privateJwk, curve, false, ["sign"]);
  const signature = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8.encode(message));
  return `${message}.${base64UrlEncode(new Uint8Array(signature))}`;
}
