import { requestUrl, type RequestUrlParam } from "obsidian";
import { AtprotoError, type XrpcErrorBody } from "../types";

export function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
}

export async function rawRequest(params: Omit<RequestUrlParam, "throw">) {
  const response = await requestUrl({ ...params, throw: false });
  // Obsidian decodes response bodies lazily. Avoid decoding blobs as text or JSON.
  return {
    status: response.status,
    headers: normalizeHeaders(response.headers),
    get text() { return response.text; },
    get json(): unknown {
      try {
        return response.json as unknown;
      } catch {
        return undefined;
      }
    },
    get arrayBuffer() { return response.arrayBuffer; }
  };
}

export function checkResponse(response: Awaited<ReturnType<typeof rawRequest>>): void {
  if (response.status >= 200 && response.status < 300) return;
  const body = response.json as (XrpcErrorBody & { error_description?: string }) | undefined;
  throw new AtprotoError(
    body?.message || body?.error_description || body?.error || `HTTP ${response.status}`,
    response.status, body?.error, response.headers
  );
}

export interface XrpcRequestParams {
  baseUrl: string;
  nsid: string;
  method: "GET" | "POST";
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  binaryBody?: ArrayBuffer | Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
  responseType?: "json" | "arrayBuffer";
}

export function buildXrpcUrl({ baseUrl, nsid, query }: Pick<XrpcRequestParams, "baseUrl" | "nsid" | "query">) {
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/xrpc/${nsid}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url.href;
}

export async function xrpcRequest<T>(params: XrpcRequestParams): Promise<T> {
  const { method, headers, binaryBody, contentType } = params;
  let body: string | ArrayBuffer | undefined;
  if (binaryBody !== undefined) {
    body = binaryBody instanceof Uint8Array ? binaryBody.slice().buffer : binaryBody;
  } else if (params.body !== undefined) {
    body = JSON.stringify(params.body);
  }

  const response = await rawRequest({
    url: buildXrpcUrl(params), method, headers, body,
    contentType: contentType ?? (typeof body === "string" ? "application/json" : undefined)
  });
  checkResponse(response);
  return (params.responseType === "arrayBuffer" ? response.arrayBuffer : response.json) as T;
}
