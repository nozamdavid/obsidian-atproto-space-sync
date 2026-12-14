import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AtprotoAuthManager, resolveHostedOAuthConfig } from "../../src/atproto/auth";
import {
  DEFAULT_HOSTED_OAUTH_CLIENT_ID,
  DEFAULT_HOSTED_OAUTH_REDIRECT_URI,
  DEFAULT_SETTINGS
} from "../../src/types";

interface ClientMetadata {
  client_id: string;
  client_name: string;
  client_uri: string;
  redirect_uris: string[];
  scope: string;
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
  application_type: string;
  dpop_bound_access_tokens: boolean;
}

describe("oauth-site metadata and hosted OAuth resolution", () => {
  const root = resolve(process.cwd(), "oauth-site");
  const metadata = JSON.parse(
    readFileSync(resolve(root, "oauth/client-metadata.json"), "utf8")
  ) as ClientMetadata;
  const callbackHtml = readFileSync(resolve(root, "oauth/callback.html"), "utf8");

  it("keeps oauth-site client-metadata.json aligned with plugin defaults and ATProto OAuth rules", () => {
    const auth = new AtprotoAuthManager(
      () => structuredClone(DEFAULT_SETTINGS),
      async () => {}
    );

    expect(metadata.client_id).toBe(DEFAULT_HOSTED_OAUTH_CLIENT_ID);
    expect(metadata.redirect_uris).toContain(DEFAULT_HOSTED_OAUTH_REDIRECT_URI);
    expect(metadata.client_id.startsWith(`${metadata.client_uri}/`)).toBe(true);
    expect(metadata.scope).toBe(auth.buildSpaceScope());
    expect(metadata.dpop_bound_access_tokens).toBe(true);
    expect(metadata.token_endpoint_auth_method).toBe("none");
    expect(metadata.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(metadata.response_types).toEqual(["code"]);
  });

  it("bounces back to the Obsidian protocol handler from callback.html", () => {
    expect(callbackHtml).toContain("obsidian://atproto-space-sync?");
  });

  it("falls back to default hosted wisp.place config when blank or carrying desktop/legacy values", () => {
    expect(resolveHostedOAuthConfig("", "")).toEqual({
      clientId: DEFAULT_HOSTED_OAUTH_CLIENT_ID,
      redirectUri: DEFAULT_HOSTED_OAUTH_REDIRECT_URI,
      isDefaultHosted: true
    });

    expect(
      resolveHostedOAuthConfig(
        "http://localhost?redirect_uri=http%3A%2F%2F127.0.0.1%3A44123%2Fcallback&scope=atproto",
        "http://127.0.0.1:44123/callback"
      )
    ).toEqual({
      clientId: DEFAULT_HOSTED_OAUTH_CLIENT_ID,
      redirectUri: DEFAULT_HOSTED_OAUTH_REDIRECT_URI,
      isDefaultHosted: true
    });

    expect(resolveHostedOAuthConfig("", "obsidian://atproto-space-sync")).toEqual({
      clientId: DEFAULT_HOSTED_OAUTH_CLIENT_ID,
      redirectUri: DEFAULT_HOSTED_OAUTH_REDIRECT_URI,
      isDefaultHosted: true
    });
  });

  it("auto-derives sibling callback.html for custom hosted client IDs and preserves explicit overrides", () => {
    expect(
      resolveHostedOAuthConfig(
        "https://sync.example.com/oauth/client-metadata.json",
        ""
      )
    ).toEqual({
      clientId: "https://sync.example.com/oauth/client-metadata.json",
      redirectUri: "https://sync.example.com/oauth/callback.html",
      isDefaultHosted: false
    });

    expect(
      resolveHostedOAuthConfig(
        "https://sync.example.com/oauth/client-metadata.json",
        DEFAULT_HOSTED_OAUTH_REDIRECT_URI
      )
    ).toEqual({
      clientId: "https://sync.example.com/oauth/client-metadata.json",
      redirectUri: "https://sync.example.com/oauth/callback.html",
      isDefaultHosted: false
    });

    expect(
      resolveHostedOAuthConfig(
        "https://sync.example.com/oauth/client-metadata.json",
        "https://sync.example.com/custom-cb"
      )
    ).toEqual({
      clientId: "https://sync.example.com/oauth/client-metadata.json",
      redirectUri: "https://sync.example.com/custom-cb",
      isDefaultHosted: false
    });
  });
});
