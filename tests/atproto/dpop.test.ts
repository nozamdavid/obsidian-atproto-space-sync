import { describe, expect, it } from "vitest";
import {
  base64UrlDecode, base64UrlEncode, createDpopProof, generateDpopKeyPair,
  generatePkcePair, generateRandomState
} from "../../src/atproto/dpop";

const utf8 = new TextEncoder();
const parse = (part: string) => JSON.parse(new TextDecoder().decode(base64UrlDecode(part)));

async function digest(text: string) {
  return base64UrlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text))));
}

describe("DPoP", () => {
  it("encodes binary data with the unpadded URL-safe alphabet", () => {
    const data = new Uint8Array([251, 255]);
    expect(base64UrlEncode(data)).toBe("-_8");
    expect(base64UrlDecode("-_8")).toEqual(data);
  });

  it("exports a P-256 key pair and signs a verifiable ES256 proof with a public-only JWK", async () => {
    const keyPair = await generateDpopKeyPair();
    expect(keyPair.privateJwk.d).toBeTruthy();
    expect(keyPair.publicJwk).toEqual({ kty: "EC", crv: "P-256", x: expect.any(String), y: expect.any(String) });
    const url = "https://example.net:8443/xrpc/get?value=hidden#fragment";
    const accessToken = "test.opaque.token";
    const now = Math.floor(Date.now() / 1000);
    const proof = await createDpopProof({ keyPair, method: "get", url, nonce: "nonce", accessToken });
    const [header, payload, signature] = proof.split(".");
    expect(parse(header)).toEqual({ typ: "dpop+jwt", alg: "ES256", jwk: keyPair.publicJwk });
    expect(parse(payload)).toEqual({
      jti: expect.any(String), htm: "GET", htu: "https://example.net:8443/xrpc/get",
      nonce: "nonce", ath: await digest(accessToken), iat: expect.any(Number)
    });
    expect(parse(payload).iat).toBeGreaterThanOrEqual(now);
    expect(parse(payload).iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey("jwk", keyPair.publicJwk,
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const bytes = base64UrlDecode(signature);
    expect(bytes.length).toBe(64);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
      bytes.slice(), utf8.encode(header + "." + payload))).toBe(true);
    const other = parse((await createDpopProof({ keyPair, method: "POST", url })).split(".")[1]);
    expect(other.jti).not.toBe(parse(payload).jti);
    expect(other).not.toHaveProperty("ath");
    expect(other).not.toHaveProperty("nonce");
  });

  it("generates independent state and S256 PKCE challenges", async () => {
    const pair = await generatePkcePair();
    expect(pair.codeVerifier).toMatch(/^[a-zA-Z0-9_-]{43,128}$/);
    expect(pair.codeChallenge).toBe(await digest(pair.codeVerifier));
    expect((await generatePkcePair()).codeVerifier).not.toBe(pair.codeVerifier);
    expect(generateRandomState()).not.toBe(generateRandomState());
  });
});
