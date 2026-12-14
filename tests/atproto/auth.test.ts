import { beforeEach, describe, expect, it, vi } from "vitest";
import { AtprotoAuthManager, base64UrlEncode } from "../../src/atproto";
import { AtprotoError, DEFAULT_SETTINGS, type PluginSettings } from "../../src/types";
import { requestUrl } from "../mocks/obsidian";
import { claims, reply, request } from "./requests";

const did = "did:plc:abc";
const handle = "alice.test";
const pdsUrl = "https://pds.test";
const issuer = "https://auth.test";
const clientId = "https://app.test/client.json";
const redirectUri = DEFAULT_SETTINGS.oauthRedirectUri;
const login = { handleOrDid: did, clientId, redirectUri };
const doc = {
  id: did, service: [{ id: did + "#atproto_pds", serviceEndpoint: pdsUrl + "/" }],
  alsoKnownAs: ["https://alice.test", "at://" + handle]
};
const tokens = {
  sub: did, access_token: "access", refresh_token: "refresh", token_type: "DPoP", expires_in: 3600,
  scope: "atproto"
};

function metadata(par = false) {
  reply(doc);
  reply({ resource: pdsUrl, authorization_servers: [issuer] });
  reply({
    issuer, token_endpoint: issuer + "/token", authorization_endpoint: issuer + "/authorize",
    pushed_authorization_request_endpoint: par ? issuer + "/par" : undefined
  });
}

function challenge(nonce: string) {
  reply({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": nonce });
}

function form(index: number) {
  return Object.fromEntries(new URLSearchParams(request(index).body as string));
}

let settings: PluginSettings;
let auth: AtprotoAuthManager;
const save = vi.fn(async () => {});
beforeEach(() => {
  requestUrl.mockReset();
  save.mockClear();
  settings = structuredClone(DEFAULT_SETTINGS);
  auth = new AtprotoAuthManager(() => settings, save);
});

describe("identity", () => {
  it("uses the authoritative PLC service after handle resolution and public fallback", async () => {
    reply({ error: "NotFound" }, 404);
    reply({ did });
    reply(doc);
    expect(await auth.resolveIdentity(" @Alice.Test ")).toEqual({ did, handle, pdsUrl });
    const suffix = "/xrpc/com.atproto.identity.resolveHandle?handle=alice.test";
    expect(request(0).url).toBe("https://bsky.social" + suffix);
    expect(request(1).url).toBe("https://public.api.bsky.app" + suffix);
    expect(request(2).url).toBe("https://plc.directory/" + did);
  });

  it("resolves did:web and relative service ids", async () => {
    const web = "did:web:alice.test";
    reply({ ...doc, id: web, service: [{ id: "#atproto_pds", serviceEndpoint: pdsUrl }] });
    expect(await auth.resolveIdentity(web)).toEqual({ did: web, handle, pdsUrl });
    expect(request(0).url).toBe("https://alice.test/.well-known/did.json");
  });

  it("rejects a mismatched or incomplete DID document", async () => {
    reply({ ...doc, id: "did:plc:other" });
    await expect(auth.resolveIdentity(did)).rejects.toThrow(/mismatch/);
    reply({ id: did });
    await expect(auth.resolveIdentity(did)).rejects.toThrow(/atproto_pds/);
  });
});

describe("OAuth", () => {
  it("runs PAR, code exchange and refresh with one nonce retry each, isolating PDS nonces", async () => {
    metadata(true);
    challenge("par");
    reply({ request_uri: "urn:request:abc" }, 201, { "DPoP-Nonce": "next" });
    const { pending, authorizeUrl } = await auth.startOAuthFlow(login);
    expect(request(1).url).toBe(pdsUrl + "/.well-known/oauth-protected-resource");
    expect(request(2).url).toBe(issuer + "/.well-known/oauth-authorization-server");
    expect(request(3)).toMatchObject({
      url: issuer + "/par", method: "POST", contentType: "application/x-www-form-urlencoded", throw: false
    });
    expect(form(4)).toMatchObject({
      client_id: clientId, response_type: "code", redirect_uri: redirectUri, state: pending.state,
      code_challenge_method: "S256", login_hint: handle, scope: auth.buildSpaceScope()
    });
    expect(form(4).code_challenge).toBe(base64UrlEncode(new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pending.codeVerifier))
    )));
    expect(claims(3).nonce).toBeUndefined();
    expect(claims(4).nonce).toBe("par");
    expect(claims(4).jti).not.toBe(claims(3).jti);
    expect(settings.pendingOAuth).toEqual(pending);
    expect(settings.dpopKeyPair).toBeDefined();
    expect(save).toHaveBeenCalled();
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe(issuer + "/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: clientId, request_uri: "urn:request:abc" });

    challenge("exchange");
    reply(tokens, 200, { "dpop-nonce": "renew" });
    const session = await auth.completeOAuthCallback({ code: "code", state: pending.state, iss: issuer });
    expect(settings).toMatchObject({ did, handle, pdsUrl, oauthSession: session, authMode: "oauth" });
    expect(settings.pendingOAuth).toBeUndefined();
    expect(request(5).url).toBe(issuer + "/token");
    expect(claims(5).nonce).toBe("next");
    expect(claims(6).nonce).toBe("exchange");
    expect(form(6)).toEqual({
      grant_type: "authorization_code", code: "code", redirect_uri: redirectUri,
      client_id: clientId, code_verifier: pending.codeVerifier
    });
    const headers = await auth.getAuthHeaders("GET", pdsUrl);
    expect(headers.Authorization).toBe("DPoP access");
    expect(headers.DPoP).toBeTruthy();
    expect(await auth.handleAuthError(new AtprotoError("nonce", 401, "UnknownError", {
      "www-authenticate": 'DPoP error="use_dpop_nonce"', "dpop-nonce": "pds"
    }), "GET", pdsUrl)).toBe(true);
    expect(session.pdsDpopNonce).toBe("pds");
    expect(await auth.refreshIfNeeded()).toBe(false);
    session.expiresAt = Date.now() + 30_000;
    challenge("refresh");
    reply({ access_token: "rotated", expires_in: 1800 });
    await Promise.all([auth.refreshIfNeeded(), auth.refreshIfNeeded()]);
    expect(requestUrl).toHaveBeenCalledTimes(9);
    expect(claims(7).nonce).toBe("renew");
    expect(claims(8).nonce).toBe("refresh");
    expect(form(8)).toEqual({ grant_type: "refresh_token", refresh_token: "refresh", client_id: clientId });
    expect(settings.oauthSession).toMatchObject({
      accessToken: "rotated", refreshToken: "refresh", authServerDpopNonce: "refresh", pdsDpopNonce: "pds"
    });
  });

  it("supports direct authorization, persisted callbacks, and Bearer replies", async () => {
    metadata();
    const { authorizeUrl, pending } = await auth.startOAuthFlow({ ...login, spaceType: "app.test.vault" });
    const query = new URL(authorizeUrl).searchParams;
    expect(query.get("scope")).toBe("atproto space:app.test.vault?skey=*&collection=am.noz.obsidian-atproto-sync.file&collection=am.noz.obsidian-atproto-sync.folder&collection=am.noz.obsidian-atproto-sync.meta&action=read_self&action=create&action=update&action=delete&manage=create&manage=update blob:*/*");
    expect(query.get("state")).toBe(pending.state);
    expect(query.get("code_challenge_method")).toBe("S256");
    settings = structuredClone(settings);
    auth = new AtprotoAuthManager(() => settings, save);
    reply({ ...tokens, token_type: "Bearer" });
    await auth.completeOAuthCallback({ code: "code", state: pending.state });
    expect(await auth.getAuthHeaders("GET", pdsUrl)).toEqual({ Authorization: "Bearer access" });
  });

  it("rejects missing state, issuer mismatch and account substitution", async () => {
    const callback = { code: "code", state: "wrong" };
    await expect(auth.completeOAuthCallback(callback)).rejects.toThrow(/pending/);
    metadata();
    const { pending } = await auth.startOAuthFlow(login);
    await expect(auth.completeOAuthCallback(callback)).rejects.toThrow(/state/);
    callback.state = pending.state;
    await expect(auth.completeOAuthCallback({ ...callback, iss: "https://other.test" })).rejects.toThrow(/issuer/);
    expect(requestUrl).toHaveBeenCalledTimes(3);
    reply({ ...tokens, sub: "did:plc:other" });
    await expect(auth.completeOAuthCallback(callback)).rejects.toThrow(/subject/);
    reply({ access_token: "unbound" });
    await expect(auth.completeOAuthCallback(callback)).rejects.toThrow(/subject/);
    expect(auth.isAuthenticated()).toBe(false);
  });

  it("stops after the second nonce challenge", async () => {
    metadata(true);
    challenge("one");
    challenge("two");
    await expect(auth.startOAuthFlow(login)).rejects.toMatchObject({ errorCode: "use_dpop_nonce" });
    expect(requestUrl).toHaveBeenCalledTimes(5);
  });
});

describe("password session", () => {
  it("uses the resolved account PDS when no explicit server was provided", async () => {
    reply({ did });
    reply(doc);
    reply({ did, handle, accessJwt: "token", refreshJwt: "refresh" });
    await auth.loginWithPdsPassword({ identifier: "@" + handle, password: "pass" });
    expect(request(2).url).toBe(pdsUrl + "/xrpc/com.atproto.server.createSession");
    expect(JSON.parse(request(2).body as string)).toEqual({ identifier: handle, password: "pass" });
    expect(auth.getPdsUrl()).toBe(pdsUrl);
    expect(auth.getDid()).toBe(did);
  });

  it("uses JWT expiry, refreshes proactively and on 401, and clears credentials on logout", async () => {
    const exp = Math.floor(Date.now() / 1000) + 10;
    const accessJwt = "a." + base64UrlEncode(new TextEncoder().encode(JSON.stringify({ exp }))) + ".c";
    reply({ did, handle, accessJwt, refreshJwt: "refresh" });
    const { session } = await auth.loginWithPdsPassword({ identifier: handle, password: "pass", pdsUrl });
    expect(session.expiresAt).toBe(exp * 1000);
    expect(request(0).url).toBe(pdsUrl + "/xrpc/com.atproto.server.createSession");
    expect(JSON.parse(request(0).body as string)).toEqual({ identifier: handle, password: "pass" });
    expect(auth.isAuthenticated()).toBe(true);
    expect(settings.authMode).toBe("pds-session");
    reply({ did, handle, accessJwt: "opaque", refreshJwt: "new" });
    expect(await auth.getAuthHeaders("GET", pdsUrl)).toEqual({ Authorization: "Bearer opaque" });
    expect(request(1)).toMatchObject({
      url: pdsUrl + "/xrpc/com.atproto.server.refreshSession", headers: { Authorization: "Bearer refresh" }
    });
    expect(settings.pdsSession!.expiresAt).toBeGreaterThan(Date.now() + 3_500_000);
    reply({ did, handle, accessJwt: "last", refreshJwt: "rotated" });
    expect(await auth.handleAuthError(new AtprotoError("expired", 401), "GET", pdsUrl)).toBe(true);
    expect(request(2).headers).toEqual({ Authorization: "Bearer new" });
    expect(save).toHaveBeenCalledTimes(3);
    auth.logout();
    expect(auth.isAuthenticated()).toBe(false);
    expect(settings.pdsSession).toBeUndefined();
    await expect(auth.getAuthHeaders("GET", pdsUrl)).rejects.toThrow(/authenticated/);
  });
});
