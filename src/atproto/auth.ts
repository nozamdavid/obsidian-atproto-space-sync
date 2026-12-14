import {
  AtprotoError,
  DEFAULT_HOSTED_OAUTH_CLIENT_ID,
  DEFAULT_HOSTED_OAUTH_REDIRECT_URI,
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  META_COLLECTION_NSID,
  SPACE_TYPE_NSID,
  type AtprotoAuthManagerInterface,
  type DpopKeyPairJwk,
  type OAuthSession,
  type PdsSession,
  type PendingOAuthState,
  type PluginSettings
} from "../types";
import { isLoopbackClientId } from "./loopbackServer";
import {
  base64UrlDecode, createDpopProof, generateDpopKeyPair, generatePkcePair, generateRandomState
} from "./dpop";
import { checkResponse, rawRequest, xrpcRequest } from "./http";
import { buildSpaceUri, sanitizeSpaceKey } from "./recordCodec";

interface DidDocument {
  id?: string;
  alsoKnownAs?: string[];
  service?: { id: string; serviceEndpoint: string }[];
}

interface ServerMetadata {
  issuer?: string;
  authorization_endpoint: string;
  token_endpoint: string;
  pushed_authorization_request_endpoint?: string;
}

interface TokenResponse {
  sub?: string;
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

interface SessionResponse {
  did: string;
  handle: string;
  accessJwt: string;
  refreshJwt: string;
}

const DEFAULT_PDS = "https://bsky.social";
const LEGACY_DEEP_LINK_REDIRECT_URI = "obsidian://atproto-space-sync";

function deriveSiblingCallbackUri(clientId: string): string | null {
  try {
    const parsed = new URL(clientId);
    if (parsed.protocol !== "https:") return null;
    return new URL("./callback.html", parsed).href;
  } catch {
    return null;
  }
}

function isLoopbackRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

/**
 * Resolves the effective hosted (HTTPS) OAuth client_id and redirect_uri used on
 * mobile (or on desktop when the user configures a custom hosted client).
 */
export function resolveHostedOAuthConfig(
  oauthClientId: string,
  oauthRedirectUri: string
): { clientId: string; redirectUri: string; isDefaultHosted: boolean } {
  const trimmedClient = oauthClientId.trim();
  const customClientId =
    !trimmedClient || isLoopbackClientId(trimmedClient) ? "" : trimmedClient;
  const clientId = customClientId || DEFAULT_HOSTED_OAUTH_CLIENT_ID;
  const isDefaultHosted = clientId === DEFAULT_HOSTED_OAUTH_CLIENT_ID;

  const derivedRedirect =
    deriveSiblingCallbackUri(clientId) ?? DEFAULT_HOSTED_OAUTH_REDIRECT_URI;
  const trimmedRedirect = oauthRedirectUri.trim();
  const shouldUseDerived =
    !trimmedRedirect ||
    trimmedRedirect === LEGACY_DEEP_LINK_REDIRECT_URI ||
    isLoopbackRedirectUri(trimmedRedirect) ||
    (!isDefaultHosted && trimmedRedirect === DEFAULT_HOSTED_OAUTH_REDIRECT_URI);

  return {
    clientId,
    redirectUri: shouldUseDerived ? derivedRedirect : trimmedRedirect,
    isDefaultHosted
  };
}

function endpoint(value: string): string {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username || url.password || url.hash) {
    throw new Error("Expected an HTTPS endpoint or a loopback development URL");
  }
  return value;
}

function serviceUrl(value: string): string {
  const url = endpoint(value.trim()).replace(/\/+$/, "");
  if (new URL(url).search) throw new Error("Unexpected query in service URL");
  return url;
}

async function getJson<T>(url: string): Promise<T> {
  const response = await rawRequest({ url, method: "GET" });
  checkResponse(response);
  const body = response.json;
  if (!body) throw new Error("Missing JSON metadata");
  return body as T;
}

function nonceChallenge(error: AtprotoError): boolean {
  return error.errorCode === "use_dpop_nonce" ||
    (error.status === 401 && /\buse_dpop_nonce\b/i.test(error.headers["www-authenticate"] ?? ""));
}

async function postForm<T>(
  url: string, fields: Record<string, string>, keyPair: DpopKeyPairJwk, nonce?: string
): Promise<{ body: T; nonce?: string }> {
  const body = new URLSearchParams(fields).toString();
  for (let attempt = 0; ; attempt++) {
    const DPoP = await createDpopProof({ keyPair, method: "POST", url, nonce });
    const response = await rawRequest({
      url, method: "POST", headers: { DPoP }, contentType: "application/x-www-form-urlencoded", body
    });
    const nextNonce = response.headers["dpop-nonce"];
    try {
      checkResponse(response);
    } catch (error) {
      if (attempt === 0 && nextNonce && error instanceof AtprotoError && nonceChallenge(error)) {
        nonce = nextNonce;
        continue;
      }
      throw error;
    }
    return { body: response.json as T, nonce: nextNonce ?? nonce };
  }
}

function pdsSession({ accessJwt, refreshJwt }: SessionResponse): PdsSession {
  if (!accessJwt || !refreshJwt) throw new Error("PDS did not return session tokens");
  let expiresAt = Date.now() + 3_600_000;
  try {
    // The unverified JWT is only a hint for scheduling refresh.
    const { exp } = JSON.parse(new TextDecoder().decode(base64UrlDecode(accessJwt.split(".")[1]))) as { exp?: number };
    if (typeof exp === "number" && Number.isFinite(exp)) expiresAt = exp * 1000;
  } catch {
    // Opaque tokens use the fallback lifetime above.
  }
  return { accessJwt, refreshJwt, expiresAt };
}

export class AtprotoAuthManager implements AtprotoAuthManagerInterface {
  private refreshing?: Promise<boolean>;
  private parNonce?: string;

  constructor(
    private readonly getSettings: () => PluginSettings,
    private readonly saveSettings: () => Promise<void>
  ) {}

  getPdsUrl(): string {
    return serviceUrl(this.getSettings().pdsUrl || DEFAULT_PDS);
  }

  getDid(): string {
    return this.getSettings().did;
  }

  getSpaceUri(): string {
    const { spaceUri, did, spaceType, spaceKey } = this.getSettings();
    return spaceUri || (did ? buildSpaceUri(did, spaceType || SPACE_TYPE_NSID, sanitizeSpaceKey(spaceKey)) : "");
  }

  isAuthenticated(): boolean {
    const settings = this.getSettings();
    return settings.authMode === "oauth"
      ? !!settings.oauthSession?.accessToken
      : !!settings.pdsSession?.accessJwt;
  }

  async resolveIdentity(handleOrDid: string) {
    const identifier = handleOrDid.trim().replace(/^@/, "");
    const handle = identifier.startsWith("did:") ? "" : identifier.toLowerCase();
    let did = identifier;
    if (handle) {
      const resolve = (baseUrl: string) => xrpcRequest<{ did: string }>({
        baseUrl, nsid: "com.atproto.identity.resolveHandle", method: "GET", query: { handle }
      });
      const result = await resolve(this.getPdsUrl()).catch(() => resolve("https://public.api.bsky.app"));
      did = result.did;
    }
    let url: string;
    if (/^did:plc:[a-zA-Z0-9._-]+$/.test(did)) {
      url = `https://plc.directory/${did}`;
    } else if (/^did:web:[a-zA-Z0-9.-]+$/.test(did)) {
      url = `https://${did.slice("did:web:".length)}/.well-known/did.json`;
    } else {
      throw new Error("Expected an AT Protocol handle, did:plc or did:web");
    }
    const doc = await getJson<DidDocument>(url);
    if (doc.id && doc.id !== did) throw new Error("DID document identity mismatch");
    const pds = doc.service?.find(service =>
      service.id === "#atproto_pds" || service.id === did + "#atproto_pds"
    );
    if (!pds?.serviceEndpoint) throw new Error("DID document has no #atproto_pds service");
    const alias = doc.alsoKnownAs?.find(value => /^at:\/\/[^/]+$/.test(value))?.slice(5);
    if (handle && alias && alias.toLowerCase() !== handle) throw new Error("Handle does not match DID document");
    return { did, handle: alias || handle || did, pdsUrl: serviceUrl(pds.serviceEndpoint) };
  }

  buildSpaceScope(spaceType = SPACE_TYPE_NSID): string {
    // Explicitly list collections so the OAuth server does not require resolving an
    // external DNS space-type Lexicon declaration just to infer write collections.
    return `atproto space:${spaceType}?skey=*&collection=${FILE_COLLECTION_NSID}&collection=${FOLDER_COLLECTION_NSID}&collection=${META_COLLECTION_NSID}&action=read_self&action=create&action=update&action=delete&manage=create&manage=update blob:*/*`;
  }

  async startOAuthFlow({ handleOrDid, clientId, redirectUri, spaceType }: {
    handleOrDid: string; clientId: string; redirectUri: string; spaceType?: string;
  }) {
    const identity = await this.resolveIdentity(handleOrDid);
    const resource = await getJson<{ resource?: string; authorization_servers?: string[] }>(
      identity.pdsUrl + "/.well-known/oauth-protected-resource"
    );
    if (resource.resource && serviceUrl(resource.resource) !== identity.pdsUrl) {
      throw new Error("OAuth resource does not match PDS");
    }
    const issuer = resource.authorization_servers?.[0];
    if (!issuer) throw new Error("PDS did not advertise an OAuth authorization server");
    const metadata = await getJson<ServerMetadata>(serviceUrl(issuer) + "/.well-known/oauth-authorization-server");
    if (metadata.issuer && metadata.issuer !== issuer) throw new Error("OAuth issuer mismatch");
    const authorize = new URL(endpoint(metadata.authorization_endpoint));
    const tokenEndpoint = endpoint(metadata.token_endpoint);
    const settings = this.getSettings();
    if (!settings.dpopKeyPair) {
      settings.dpopKeyPair = await generateDpopKeyPair();
      await this.saveSettings();
    }
    const { codeVerifier, codeChallenge } = await generatePkcePair();
    const state = generateRandomState();
    const fields = {
      response_type: "code", client_id: clientId, redirect_uri: redirectUri,
      code_challenge: codeChallenge, code_challenge_method: "S256", state,
      scope: this.buildSpaceScope(spaceType), login_hint: identity.handle
    };
    const par = metadata.pushed_authorization_request_endpoint;
    this.parNonce = undefined;
    if (par) {
      const result = await postForm<{ request_uri: string }>(endpoint(par), fields, settings.dpopKeyPair);
      if (!result.body?.request_uri) throw new Error("PAR response is missing request_uri");
      this.parNonce = result.nonce;
      authorize.searchParams.set("client_id", clientId);
      authorize.searchParams.set("request_uri", result.body.request_uri);
    } else {
      for (const [key, value] of Object.entries(fields)) authorize.searchParams.set(key, value);
    }
    const pending: PendingOAuthState = {
      ...identity, issuer, tokenEndpoint, codeVerifier, state, redirectUri, clientId, createdAt: Date.now()
    };
    settings.pendingOAuth = pending;
    await this.saveSettings();
    return { authorizeUrl: authorize.href, pending };
  }

  private async exchange(
    target: { issuer: string; tokenEndpoint: string }, fields: Record<string, string>,
    did: string, previous?: OAuthSession
  ): Promise<OAuthSession> {
    const keyPair = this.getSettings().dpopKeyPair;
    if (!keyPair) throw new Error("Missing DPoP key. Sign in again.");
    const { body, nonce } = await postForm<TokenResponse>(
      endpoint(target.tokenEndpoint), fields, keyPair, previous ? previous.authServerDpopNonce : this.parNonce
    );
    if (!body?.access_token) throw new Error("OAuth response is missing access_token");
    // The initial grant establishes the account. Refresh responses may omit sub.
    if ((!previous || body.sub !== undefined) && body.sub !== did) {
      throw new Error("OAuth subject does not match account DID");
    }
    const type = (body.token_type ?? previous?.tokenType ?? "DPoP").toLowerCase();
    if (type !== "dpop" && type !== "bearer") throw new Error("Unsupported OAuth token type");
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? previous?.refreshToken ?? "",
      tokenType: type === "dpop" ? "DPoP" : "Bearer",
      expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
      scope: body.scope ?? previous?.scope ?? "",
      issuer: target.issuer, tokenEndpoint: target.tokenEndpoint,
      authServerDpopNonce: nonce, pdsDpopNonce: previous?.pdsDpopNonce
    };
  }

  async completeOAuthCallback({ code, state, iss }: { code: string; state: string; iss?: string }) {
    const settings = this.getSettings();
    const pending = settings.pendingOAuth;
    if (!pending) throw new Error("No pending OAuth login");
    if (pending.state !== state) throw new Error("OAuth state mismatch");
    if (iss !== undefined && pending.issuer !== iss) throw new Error("OAuth issuer mismatch");
    if (!code) throw new Error("Missing authorization code");
    const session = await this.exchange(pending, {
      grant_type: "authorization_code", code, redirect_uri: pending.redirectUri,
      client_id: pending.clientId, code_verifier: pending.codeVerifier
    }, pending.did);
    if (settings.pendingOAuth !== pending) throw new Error("OAuth login was cancelled");
    this.parNonce = undefined;
    this.setIdentity(pending);
    settings.authMode = "oauth";
    settings.oauthClientId = pending.clientId;
    settings.oauthRedirectUri = pending.redirectUri;
    settings.oauthSession = session;
    settings.pdsSession = undefined;
    settings.pendingOAuth = undefined;
    await this.saveSettings();
    return session;
  }

  private setIdentity({ did, handle, pdsUrl }: { did: string; handle: string; pdsUrl: string }) {
    const settings = this.getSettings();
    if (settings.did !== did) settings.spaceUri = "";
    Object.assign(settings, { did, handle, pdsUrl });
  }

  async loginWithPdsPassword({ identifier, password, pdsUrl }: {
    identifier: string; password: string; pdsUrl?: string;
  }) {
    identifier = identifier.trim().replace(/^@/, "");
    const identity = pdsUrl ? undefined : await this.resolveIdentity(identifier);
    const baseUrl = identity?.pdsUrl ?? serviceUrl(pdsUrl ?? "");
    const result = await xrpcRequest<SessionResponse>({
      baseUrl, method: "POST", nsid: "com.atproto.server.createSession", body: { identifier, password }
    });
    const { did, handle } = result;
    const expectedDid = identity?.did ?? (identifier.startsWith("did:") ? identifier : undefined);
    if (!did || (expectedDid && expectedDid !== did)) throw new Error("Unexpected PDS account DID");
    const session = pdsSession(result);
    const settings = this.getSettings();
    this.setIdentity({ did, handle, pdsUrl: baseUrl });
    settings.authMode = "pds-session";
    settings.pdsSession = session;
    settings.pendingOAuth = undefined;
    settings.oauthSession = undefined;
    await this.saveSettings();
    return { did, handle, pdsUrl: baseUrl, session };
  }

  async refreshIfNeeded(force = false): Promise<boolean> {
    // A rotating refresh token must only be exchanged once across concurrent requests.
    if (this.refreshing) return this.refreshing;
    const settings = this.getSettings();
    const session = settings.authMode === "oauth" ? settings.oauthSession : settings.pdsSession;
    if (!session || (!force && session.expiresAt > Date.now() + 60_000)) return false;
    this.refreshing = this.refresh(settings, session);
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = undefined;
    }
  }

  private async refresh(settings: PluginSettings, session: OAuthSession | PdsSession): Promise<boolean> {
    if ("refreshToken" in session) {
      if (!session.refreshToken) throw new Error("Missing refresh token. Sign in again.");
      const renewed = await this.exchange(session, {
        grant_type: "refresh_token", refresh_token: session.refreshToken, client_id: settings.oauthClientId
      }, settings.did, session);
      if (settings.oauthSession !== session) return false;
      settings.oauthSession = renewed;
    } else {
      const result = await xrpcRequest<SessionResponse>({
        baseUrl: this.getPdsUrl(), method: "POST", nsid: "com.atproto.server.refreshSession",
        headers: { Authorization: "Bearer " + session.refreshJwt }
      });
      if (settings.pdsSession !== session) return false;
      if (result.did && result.did !== settings.did) throw new Error("PDS refresh account mismatch");
      settings.pdsSession = pdsSession(result);
    }
    await this.saveSettings();
    return true;
  }

  async getAuthHeaders(method: string, url: string): Promise<Record<string, string>> {
    await this.refreshIfNeeded();
    const settings = this.getSettings();
    if (settings.authMode === "oauth" && settings.oauthSession) {
      const { accessToken, tokenType, pdsDpopNonce } = settings.oauthSession;
      if (tokenType === "Bearer") return { Authorization: "Bearer " + accessToken };
      if (!settings.dpopKeyPair) throw new Error("Missing DPoP key. Sign in again.");
      const DPoP = await createDpopProof({
        keyPair: settings.dpopKeyPair, method, url, accessToken, nonce: pdsDpopNonce
      });
      return { Authorization: "DPoP " + accessToken, DPoP };
    }
    if (settings.authMode === "pds-session" && settings.pdsSession) {
      return { Authorization: "Bearer " + settings.pdsSession.accessJwt };
    }
    throw new Error("Not authenticated");
  }

  async handleAuthError(error: AtprotoError, _method: string, _url: string): Promise<boolean> {
    const nonce = error.headers["dpop-nonce"];
    const settings = this.getSettings();
    if (nonce && nonceChallenge(error) && settings.authMode === "oauth" && settings.oauthSession) {
      settings.oauthSession.pdsDpopNonce = nonce;
      await this.saveSettings();
      return true;
    }
    return error.status === 401 && this.refreshIfNeeded(true);
  }

  logout(): void {
    this.parNonce = undefined;
    const settings = this.getSettings();
    const clearLoopback = isLoopbackClientId(settings.oauthClientId ?? "");
    const resetLegacySpaceType =
      settings.spaceType === "app.obsidianspace.vault";
    Object.assign(settings, {
      did: "", handle: "", spaceUri: "", pendingOAuth: undefined,
      oauthSession: undefined, pdsSession: undefined, dpopKeyPair: undefined,
      ...(clearLoopback ? { oauthClientId: "", oauthRedirectUri: "" } : {}),
      ...(resetLegacySpaceType ? { spaceType: SPACE_TYPE_NSID } : {})
    });
  }
}
