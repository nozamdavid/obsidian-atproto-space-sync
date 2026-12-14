import { requestUrl, type RequestUrlParam } from "../mocks/obsidian";
import { base64UrlDecode } from "../../src/atproto/dpop";

export function reply(json: unknown, status = 200, headers: Record<string, string> = {}) {
  const text = JSON.stringify(json);
  requestUrl.mockResolvedValueOnce({
    status, headers, json, text, arrayBuffer: new TextEncoder().encode(text).buffer
  });
}

export function request(index: number): RequestUrlParam {
  return requestUrl.mock.calls[index][0] as RequestUrlParam;
}

export function claims(index: number) {
  const token = request(index).headers!.DPoP;
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(token.split(".")[1])));
}
