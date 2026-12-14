import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AtprotoAuthManager, AtprotoSpaceClient, base64UrlEncode, buildSpaceUri, generateDpopKeyPair
} from "../../src/atproto";
import {
  AtprotoError, DEFAULT_SETTINGS, FILE_COLLECTION_NSID, MAX_APPLY_WRITES_JSON_BYTES,
  PERSONAL_SPACE_POLICY_TYPE, SPACE_TYPE_NSID, type AuthTokenProvider, type PluginSettings, type SpaceWriteOp
} from "../../src/types";
import { requestUrl } from "../mocks/obsidian";
import { claims, reply, request } from "./requests";

const pdsUrl = "https://pds.test";
const did = "did:plc:abc";
const space = buildSpaceUri(did, SPACE_TYPE_NSID, "notes");
const collection = FILE_COLLECTION_NSID;
const repo = { space, repo: did };
const policy = { $type: PERSONAL_SPACE_POLICY_TYPE };
const base = pdsUrl + "/xrpc/com.atproto.space.";
const auth: AuthTokenProvider = {
  getDid: () => did, getPdsUrl: () => pdsUrl + "/", getSpaceUri: () => space,
  isAuthenticated: () => true,
  getAuthHeaders: async () => ({ Authorization: "Bearer session" }),
  handleAuthError: async () => false
};
const client = new AtprotoSpaceClient(auth);
const query = (index: number) => Object.fromEntries(new URL(request(index).url).searchParams);
const body = (index: number) => JSON.parse(request(index).body as string);

beforeEach(() => requestUrl.mockReset());

describe("space management", () => {
  it("reports health probe failure and success", async () => {
    reply({}, 503);
    expect(await client.checkConnection()).toBe(false);
    expect(request(0).url).toBe(pdsUrl + "/xrpc/_health");
    reply({ version: "1" });
    expect(await client.checkConnection()).toBe(true);
  });

  it("creates a missing personal space once, and reuses an existing space", async () => {
    reply({ error: "SpaceNotFound" }, 400);
    reply({ space });
    reply({ space, policy });
    expect(await client.ensureSpace(SPACE_TYPE_NSID, "notes")).toBe(space);
    expect(query(0)).toEqual({ space });
    expect(request(1)).toMatchObject({
      url: base + "createSpace", method: "POST", contentType: "application/json",
      headers: { Authorization: "Bearer session" }, throw: false
    });
    expect(body(1)).toEqual({ policy, spaceType: SPACE_TYPE_NSID, skey: "notes" });
    expect(await client.ensureSpace()).toBe(space);
    expect(requestUrl).toHaveBeenCalledTimes(3);
  });

  it("retains error details and never creates a space on permission failures", async () => {
    reply({ error: "NotAuthorized", message: "Denied" }, 403, { "X-Test": "detail" });
    await expect(client.ensureSpace()).rejects.toMatchObject({
      message: "Denied", errorCode: "NotAuthorized", status: 403, headers: { "x-test": "detail" }
    });
    expect(requestUrl).toHaveBeenCalledTimes(1);
  });

  it("passes space filters and the caller's initial cursor through pagination", async () => {
    reply({ spaces: [{ space }], cursor: "second" });
    reply({ spaces: [{ space: "other" }] });
    const params = { spaceDid: did, spaceType: SPACE_TYPE_NSID, cursor: "first" };
    expect(await client.listSpaces(params)).toEqual([{ space }, { space: "other" }]);
    expect(query(0)).toEqual(params);
    expect(query(1)).toEqual({ ...params, cursor: "second" });
  });
});

describe("repository reads", () => {
  it("uses the last page commit and passes all incremental query parameters", async () => {
    reply({ ops: [{ rev: "1" }], cursor: "next+/", commit: { rev: "1" } });
    reply({ ops: [{ rev: "2" }], commit: { rev: "2" } });
    expect(await client.listRepoOps({ since: "start" })).toEqual({
      ops: [{ rev: "1" }, { rev: "2" }], commit: { rev: "2" }
    });
    const initial = { ...repo, since: "start", limit: "100", excludeValues: "false" };
    expect(query(0)).toEqual(initial);
    expect(query(1)).toEqual({ ...initial, cursor: "next+/" });
    reply({ commit: { rev: "3" } });
    expect(await client.getLatestCommit()).toEqual({ rev: "3" });
    expect(query(2)).toEqual(repo);
  });

  it.each(["RepoNotFound", "SpaceNotFound", "InvalidCursor"])("discards partial ops on %s", async error => {
    reply({ ops: [{ rev: "a" }], commit: { rev: "a" }, cursor: "b" });
    reply({ error }, 400);
    expect(await client.listRepoOps({})).toBeNull();
  });

  it("paginates records and treats only missing spaces or repositories as empty", async () => {
    reply({ records: [{ rkey: "a" }], cursor: "b" });
    reply({ records: [{ rkey: "b" }] });
    expect(await client.listRecords({ collection, excludeValues: true, limit: 1 }))
      .toEqual([{ rkey: "a" }, { rkey: "b" }]);
    expect(query(1)).toEqual({ ...repo, collection, limit: "1", excludeValues: "true", cursor: "b" });
    reply({ error: "RepoNotFound" }, 400);
    expect(await client.listRecords()).toEqual([]);
    reply({ error: "RepoNotFound" }, 400);
    expect(await client.getLatestCommit()).toBeNull();
    reply({ error: "InvalidCursor" }, 400);
    await expect(client.listRecords()).rejects.toBeInstanceOf(AtprotoError);
  });

  it("reads, writes and deletes a record with its collection, key and repository", async () => {
    reply({ error: "RecordNotFound" }, 400);
    expect(await client.getRecord(collection, "key")).toBeNull();
    const target = { ...repo, collection, rkey: "key" };
    expect(query(0)).toEqual(target);
    const record = { path: "note.md" };
    reply({ uri: "at:record", cid: "cid" });
    expect(await client.putRecord(collection, "key", record)).toEqual({ uri: "at:record", cid: "cid" });
    expect(body(1)).toEqual({ ...target, record, validate: false });
    reply({}, 204);
    await client.deleteRecord(collection, "key");
    expect(body(2)).toEqual(target);
  });
});

describe("applyWrites", () => {
  const write = (index: number, text = ""): SpaceWriteOp => ({
    $type: "com.atproto.space.applyWrites#create", collection, rkey: String(index), value: { text }
  });

  it("chunks by count and concatenates results in order", async () => {
    expect(await client.applyWrites([])).toEqual([]);
    const writes = Array.from({ length: 401 }, (_, i) => write(i));
    for (const cid of ["a", "b", "c"]) reply({ results: [{ cid }] });
    expect(await client.applyWrites(writes)).toEqual([{ cid: "a" }, { cid: "b" }, { cid: "c" }]);
    expect([0, 1, 2].map(i => body(i).writes.length)).toEqual([200, 200, 1]);
    expect(body(2)).toEqual({ ...repo, validate: false, writes: [writes[400]] });
  });

  it("measures serialized UTF-8 bytes including commas and wrapper fields", async () => {
    const encoder = new TextEncoder();
    const size = (writes: SpaceWriteOp[]) => encoder.encode(JSON.stringify({ ...repo, validate: false, writes })).length;
    const first = write(0, "✨".repeat(120_000));
    const remaining = MAX_APPLY_WRITES_JSON_BYTES - size([first, write(1)]);
    const exact = write(1, "x".repeat(remaining));
    reply({});
    reply({});
    expect(await client.applyWrites([first, exact, write(2)])).toEqual([]);
    expect(encoder.encode(request(0).body as string).length).toBe(MAX_APPLY_WRITES_JSON_BYTES);
    expect(body(1).writes).toEqual([write(2)]);
  });

  it("fails before any uploads if an individual write cannot fit", async () => {
    await expect(client.applyWrites([write(0), write(1, "x".repeat(MAX_APPLY_WRITES_JSON_BYTES))]))
      .rejects.toThrow(/byte limit/);
    expect(requestUrl).not.toHaveBeenCalled();
  });
});

describe("blob transport", () => {
  it("uploads just a typed array view, downloads raw bytes and pages blob CIDs", async () => {
    const data = new Uint8Array([0, 1, 255, 0]).subarray(1, 3);
    const blob = { $type: "blob", ref: { $link: "cid" }, size: 2, mimeType: "image/png" };
    reply({ blob });
    expect(await client.uploadBlob(data, blob.mimeType)).toEqual(blob);
    expect(request(0)).toMatchObject({
      url: pdsUrl + "/xrpc/com.atproto.repo.uploadBlob", contentType: "image/png", body: data.slice().buffer
    });
    const buffer = data.slice().buffer;
    requestUrl.mockResolvedValueOnce({
      status: 200, headers: {}, arrayBuffer: buffer,
      get json(): never { throw new Error("Cannot parse a blob as JSON"); },
      get text(): never { throw new Error("Cannot decode a blob as text"); }
    });
    expect(await client.getBlob("cid")).toBe(buffer);
    expect(query(1)).toEqual({ ...repo, cid: "cid" });
    reply({ cids: ["a"], cursor: "next" });
    reply({ cids: ["b"] });
    expect(await client.listBlobs()).toEqual(["a", "b"]);
    expect(query(3)).toEqual({ ...repo, cursor: "next" });
  });
});

it("re-signs exactly once for a PDS nonce challenge even if the retry fails", async () => {
  const settings: PluginSettings = {
    ...DEFAULT_SETTINGS, did, pdsUrl, spaceUri: space, dpopKeyPair: await generateDpopKeyPair(),
    oauthSession: {
      accessToken: "access", refreshToken: "refresh", tokenType: "DPoP",
      expiresAt: Date.now() + 300_000, scope: "atproto", issuer: pdsUrl, tokenEndpoint: pdsUrl + "/token"
    }
  };
  const save = vi.fn(async () => {});
  const realClient = new AtprotoSpaceClient(new AtprotoAuthManager(() => settings, save));
  for (const nonce of ["first", "second"]) reply({ error: "use_dpop_nonce" }, 401, { "DPOP-Nonce": nonce });
  await expect(realClient.getSpace()).rejects.toMatchObject({ status: 401 });
  expect(requestUrl).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenCalledTimes(1);
  expect(claims(0).nonce).toBeUndefined();
  expect(claims(1)).toMatchObject({
    nonce: "first", htu: base + "getSpace", htm: "GET",
    ath: base64UrlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("access"))))
  });
  expect(claims(1).jti).not.toBe(claims(0).jti);
});
