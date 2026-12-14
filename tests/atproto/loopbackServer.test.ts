import * as http from "node:http";
import { describe, expect, it } from "vitest";
import {
  buildLoopbackClientId,
  isLoopbackClientId,
  startLoopbackCallbackServer
} from "../../src/atproto/loopbackServer";

describe("loopbackServer", () => {
  it("builds a spec-compliant ATProto http://localhost client_id", () => {
    const redirectUri = "http://127.0.0.1:43210/callback";
    const scope =
      "atproto space:am.noz.obsidian-atproto-sync.vault?skey=*&action=read_self blob:*/*";
    const clientId = buildLoopbackClientId(redirectUri, scope);

    expect(clientId.startsWith("http://localhost?")).toBe(true);
    expect(isLoopbackClientId(clientId)).toBe(true);
    expect(isLoopbackClientId("https://example.com/client-metadata.json")).toBe(
      false
    );

    const parsed = new URL(clientId);
    expect(parsed.origin).toBe("http://localhost");
    expect(parsed.pathname).toBe("/");
    expect(parsed.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(parsed.searchParams.get("scope")).toBe(scope);
  });

  it("rejects non-loopback or localhost hostname redirect URIs per RFC 8252", () => {
    expect(() =>
      buildLoopbackClientId("http://localhost:8080/callback", "atproto")
    ).toThrow(/127\.0\.0\.1/);
    expect(() =>
      buildLoopbackClientId("https://example.com/callback", "atproto")
    ).toThrow(/127\.0\.0\.1/);
  });

  it("receives an OAuth callback over 127.0.0.1 and shuts down cleanly", async () => {
    const session = await startLoopbackCallbackServer({
      httpModule: http,
      timeoutMs: 10_000
    });

    expect(session.port).toBeGreaterThan(0);
    expect(session.redirectUri).toBe(
      `http://127.0.0.1:${session.port}/callback`
    );

    const callbackPromise = session.waitForCallback();

    const response = await fetch(
      `${session.redirectUri}?code=abc123&state=xyz789&iss=${encodeURIComponent("https://bsky.social")}`
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Signed in to ATProto Spaces Sync");

    const result = await callbackPromise;
    expect(result).toEqual({
      code: "abc123",
      state: "xyz789",
      iss: "https://bsky.social"
    });
  });

  it("rejects with OAuth error when provider redirects with error param", async () => {
    const session = await startLoopbackCallbackServer({
      httpModule: http,
      timeoutMs: 10_000
    });

    const callbackPromise = session.waitForCallback();
    const assertion = expect(callbackPromise).rejects.toThrow(
      /access_denied: User cancelled/
    );
    const response = await fetch(
      `${session.redirectUri}?error=access_denied&error_description=User+cancelled`
    );
    expect(response.status).toBe(400);

    await assertion;
  });

  it("returns 404 for unknown paths and closes cleanly on manual close()", async () => {
    const session = await startLoopbackCallbackServer({
      httpModule: http,
      timeoutMs: 10_000
    });

    const callbackPromise = session.waitForCallback();
    const notFound = await fetch(`http://127.0.0.1:${session.port}/favicon.ico`);
    expect(notFound.status).toBe(404);

    await session.close();
    await expect(callbackPromise).rejects.toThrow(/closed/i);
  });
});
