import { Platform } from "obsidian";

export const LOOPBACK_CLIENT_ID_PREFIX = "http://localhost";
const DEFAULT_CALLBACK_PATH = "/callback";
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

export interface LoopbackHttpRequest {
  url?: string;
  method?: string;
}

export interface LoopbackHttpResponse {
  writeHead(statusCode: number, headers?: Record<string, string>): unknown;
  end(chunk?: string): unknown;
}

export interface LoopbackHttpServer {
  listening: boolean;
  address(): { port: number } | string | null;
  listen(port: number, hostname: string, listeningListener?: () => void): unknown;
  close(callback?: () => void): unknown;
  closeAllConnections?(): void;
  once(event: "error", listener: (err: Error) => void): unknown;
  removeListener(event: "error", listener: (err: Error) => void): unknown;
}

export interface LoopbackHttpModule {
  createServer(
    requestListener: (
      req: LoopbackHttpRequest,
      res: LoopbackHttpResponse
    ) => void
  ): LoopbackHttpServer;
}

export interface LoopbackCallbackResult {
  code: string;
  state: string;
  iss?: string;
}

export interface LoopbackCallbackSession {
  port: number;
  redirectUri: string;
  waitForCallback(): Promise<LoopbackCallbackResult>;
  close(): Promise<void>;
}

function loadNodeHttp(): LoopbackHttpModule | null {
  if (!Platform.isDesktop) {
    return null;
  }
  try {
    const win =
      typeof window !== "undefined"
        ? (window as unknown as { require?: (id: string) => unknown })
        : undefined;
    const dynamicRequire = win?.require;
    if (typeof dynamicRequire !== "function") {
      return null;
    }
    const mod = dynamicRequire("http") as LoopbackHttpModule | undefined;
    return mod && typeof mod.createServer === "function" ? mod : null;
  } catch {
    return null;
  }
}

export function isLoopbackServerSupported(): boolean {
  return loadNodeHttp() !== null;
}

export function isLoopbackClientId(clientId: string): boolean {
  const trimmed = clientId.trim();
  return (
    trimmed === LOOPBACK_CLIENT_ID_PREFIX ||
    trimmed.startsWith(`${LOOPBACK_CLIENT_ID_PREFIX}?`) ||
    trimmed.startsWith(`${LOOPBACK_CLIENT_ID_PREFIX}/`)
  );
}

/**
 * Builds an ATProto OAuth loopback client_id per https://atproto.com/specs/oauth:
 * origin MUST be `http://localhost` (no port, no path), with `redirect_uri` (using
 * 127.0.0.1 loopback IP per RFC 8252) and `scope` encoded as query parameters.
 */
export function buildLoopbackClientId(
  redirectUri: string,
  scope: string
): string {
  const parsed = new URL(redirectUri);
  if (parsed.protocol !== "http:" || (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]")) {
    throw new Error(
      "Loopback redirect_uri must use http://127.0.0.1 or http://[::1]"
    );
  }
  const params = new URLSearchParams();
  params.set("redirect_uri", redirectUri);
  params.set("scope", scope);
  return `${LOOPBACK_CLIENT_ID_PREFIX}?${params.toString()}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderHtmlPage(title: string, message: string, ok: boolean): string {
  const accent = ok ? "#16a34a" : "#dc2626";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; background: #0f172a; color: #f8fafc; }
    main { max-width: 440px; padding: 28px 32px; border-radius: 12px; background: #1e293b; border-top: 4px solid ${accent}; box-shadow: 0 10px 30px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 10px; font-size: 1.2rem; }
    p { margin: 0; line-height: 1.5; color: #cbd5e1; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

export async function startLoopbackCallbackServer(options?: {
  callbackPath?: string;
  timeoutMs?: number;
  httpModule?: LoopbackHttpModule;
}): Promise<LoopbackCallbackSession> {
  const http = options?.httpModule ?? loadNodeHttp();
  if (!http) {
    throw new Error(
      "Localhost OAuth callback server is only available on desktop."
    );
  }

  const callbackPath = options?.callbackPath ?? DEFAULT_CALLBACK_PATH;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let settled = false;
  let resolveCallback!: (result: LoopbackCallbackResult) => void;
  let rejectCallback!: (err: Error) => void;

  const callbackPromise = new Promise<LoopbackCallbackResult>(
    (resolve, reject) => {
      resolveCallback = resolve;
      rejectCallback = reject;
    }
  );
  // Prevent unhandled rejection if close() is called before waitForCallback() is awaited.
  callbackPromise.catch(() => {});

  let timer: number | null = null;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method !== "GET" || reqUrl.pathname !== callbackPath) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    const errorParam = reqUrl.searchParams.get("error");
    const errorDesc = reqUrl.searchParams.get("error_description");
    const code = reqUrl.searchParams.get("code")?.trim();
    const state = reqUrl.searchParams.get("state")?.trim();
    const iss = reqUrl.searchParams.get("iss")?.trim() || undefined;

    if (errorParam) {
      const detail = errorDesc ? `${errorParam}: ${errorDesc}` : errorParam;
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        renderHtmlPage(
          "ATProto Sign-In Failed",
          `Authorization was not completed (${detail}). You can close this tab and try again in Obsidian.`,
          false
        )
      );
      finishError(new Error(`OAuth authorization failed: ${detail}`));
      return;
    }

    if (!code || !state) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        renderHtmlPage(
          "Missing OAuth Parameters",
          "The callback URL was missing the authorization code or state parameter.",
          false
        )
      );
      finishError(new Error("OAuth callback missing code or state"));
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      renderHtmlPage(
        "Signed in to ATProto Spaces Sync",
        "Authorization succeeded! You can close this browser tab and return to Obsidian.",
        true
      )
    );
    finishSuccess({ code, state, iss });
  });

  const closeServer = (): Promise<void> =>
    new Promise((resolve) => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    });

  const finishSuccess = (result: LoopbackCallbackResult) => {
    if (settled) return;
    settled = true;
    void closeServer();
    resolveCallback(result);
  };

  const finishError = (err: Error) => {
    if (settled) return;
    settled = true;
    void closeServer();
    rejectCallback(err);
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer();
    throw new Error("Failed to bind localhost loopback callback port");
  }

  const port = address.port;
  const redirectUri = `http://127.0.0.1:${port}${callbackPath}`;

  timer = window.setTimeout(() => {
    finishError(
      new Error("Timed out waiting for ATProto OAuth browser callback")
    );
  }, timeoutMs);

  return {
    port,
    redirectUri,
    waitForCallback: () => callbackPromise,
    close: async () => {
      finishError(new Error("OAuth loopback listener closed"));
      await closeServer();
    }
  };
}
