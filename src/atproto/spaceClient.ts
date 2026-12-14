import {
  AtprotoError, MAX_APPLY_WRITES_BATCH, MAX_APPLY_WRITES_JSON_BYTES, PERSONAL_SPACE_POLICY_TYPE,
  SPACE_TYPE_NSID, type AtprotoBlobRef, type AtprotoSpaceClientInterface, type AuthTokenProvider,
  type SpaceCommit, type SpaceInfo, type SpaceOpEntry, type SpacePolicy, type SpaceRecordEntry,
  type SpaceView, type SpaceWriteOp, type SpaceWriteResult, type VaultSpaceRecord
} from "../types";
import { buildXrpcUrl, xrpcRequest, type XrpcRequestParams } from "./http";
import { buildSpaceUri, parseSpaceUri } from "./recordCodec";

type Query = NonNullable<XrpcRequestParams["query"]>;
type ListOptions = { spaceUri?: string; limit?: number; excludeValues?: boolean };
type RecordResponse<T> = { uri: string; cid: string; value: T };

function isMissing(error: unknown, ...codes: string[]): boolean {
  return error instanceof AtprotoError && ["RepoNotFound", "SpaceNotFound", ...codes].includes(error.errorCode);
}

export class AtprotoSpaceClient implements AtprotoSpaceClientInterface {
  constructor(private readonly auth: AuthTokenProvider) {}

  private async request<T>(params: Omit<XrpcRequestParams, "baseUrl" | "headers">): Promise<T> {
    const request = { ...params, baseUrl: this.auth.getPdsUrl() };
    const url = buildXrpcUrl(request);
    const send = async () => xrpcRequest<T>({
      ...request, headers: await this.auth.getAuthHeaders(params.method, url)
    });
    try {
      return await send();
    } catch (error) {
      if (error instanceof AtprotoError && await this.auth.handleAuthError(error, params.method, url)) {
        return send();
      }
      throw error;
    }
  }

  private get<T>(name: string, query: Query): Promise<T> {
    return this.request({ nsid: "com.atproto.space." + name, method: "GET", query });
  }

  private post<T>(name: string, body: unknown): Promise<T> {
    return this.request({ nsid: "com.atproto.space." + name, method: "POST", body });
  }

  private repo(space = this.auth.getSpaceUri()) {
    return { space, repo: this.auth.getDid() };
  }

  private async *pages<T>(name: string, query: Query, cursor?: string) {
    const seen = new Set<string>();
    do {
      if (cursor) {
        if (seen.has(cursor)) throw new AtprotoError("Repeated pagination cursor", 400, "InvalidCursor");
        seen.add(cursor);
      }
      const page = await this.get<T & { cursor?: string }>(name, { ...query, cursor });
      yield page;
      cursor = page.cursor;
    } while (cursor);
  }

  async checkConnection(): Promise<boolean> {
    try {
      await xrpcRequest({ baseUrl: this.auth.getPdsUrl(), nsid: "_health", method: "GET" });
      return true;
    } catch {
      return false;
    }
  }

  async getSpace(spaceUri = this.auth.getSpaceUri()): Promise<SpaceInfo | null> {
    try {
      return await this.get("getSpace", { space: spaceUri });
    } catch (error) {
      if (error instanceof AtprotoError && error.errorCode === "SpaceNotFound") return null;
      throw error;
    }
  }

  private spaceParams(spaceType?: string, skey?: string) {
    const current = parseSpaceUri(this.auth.getSpaceUri());
    return {
      spaceType: spaceType ?? current?.spaceType ?? SPACE_TYPE_NSID,
      skey: skey ?? current?.skey ?? "obsidian-vault"
    };
  }

  async createSpace(spaceType?: string, skey?: string, policy: SpacePolicy = { $type: PERSONAL_SPACE_POLICY_TYPE }) {
    const result = await this.post<{ space: string }>("createSpace", {
      ...this.spaceParams(spaceType, skey), policy
    });
    return result.space;
  }

  async ensureSpace(spaceType?: string, skey?: string): Promise<string> {
    const target = this.spaceParams(spaceType, skey);
    const uri = buildSpaceUri(this.auth.getDid(), target.spaceType, target.skey);
    if (!await this.getSpace(uri)) {
      try {
        await this.createSpace(target.spaceType, target.skey);
      } catch (error) {
        // Another device may have created the same space after our lookup.
        if (!(error instanceof AtprotoError && error.errorCode === "SpaceAlreadyExists")) throw error;
      }
    }
    return uri;
  }

  async listSpaces(params: { spaceDid?: string; spaceType?: string; limit?: number; cursor?: string } = {}) {
    const { cursor, ...query } = params;
    const spaces: SpaceView[] = [];
    for await (const page of this.pages<{ spaces: SpaceView[] }>("listSpaces", query, cursor)) {
      spaces.push(...page.spaces);
    }
    return spaces;
  }

  async getLatestCommit(spaceUri?: string): Promise<SpaceCommit | null> {
    try {
      const result = await this.get<{ commit: SpaceCommit }>("getLatestCommit", this.repo(spaceUri));
      return result.commit;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async listRepoOps({ spaceUri, since, limit = 100, excludeValues = false }: ListOptions & { since?: string }) {
    const query = { ...this.repo(spaceUri), since, limit, excludeValues };
    const ops: SpaceOpEntry[] = [];
    let commit: SpaceCommit | undefined;
    try {
      for await (const page of this.pages<{ ops: SpaceOpEntry[]; commit: SpaceCommit }>("listRepoOps", query)) {
        ops.push(...page.ops);
        commit = page.commit;
      }
      return commit ? { ops, commit } : null;
    } catch (error) {
      if (isMissing(error, "InvalidCursor")) return null;
      throw error;
    }
  }

  async listRecords<T = VaultSpaceRecord>({
    spaceUri, collection, limit = 100, excludeValues = false
  }: ListOptions & { collection?: string } = {}): Promise<SpaceRecordEntry<T>[]> {
    const query = { ...this.repo(spaceUri), collection, limit, excludeValues };
    const records: SpaceRecordEntry<T>[] = [];
    try {
      for await (const page of this.pages<{ records: SpaceRecordEntry<T>[] }>("listRecords", query)) {
        records.push(...page.records);
      }
      return records;
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  async getRecord<T = VaultSpaceRecord>(
    collection: string, rkey: string, spaceUri?: string
  ): Promise<RecordResponse<T> | null> {
    try {
      return await this.get("getRecord", { ...this.repo(spaceUri), collection, rkey });
    } catch (error) {
      if (isMissing(error, "RecordNotFound")) return null;
      throw error;
    }
  }

  putRecord(collection: string, rkey: string, record: Record<string, unknown>, spaceUri?: string) {
    return this.post<{ uri: string; cid: string }>("putRecord", {
      ...this.repo(spaceUri), collection, rkey, record, validate: false
    });
  }

  async deleteRecord(collection: string, rkey: string, spaceUri?: string): Promise<void> {
    await this.post("deleteRecord", { ...this.repo(spaceUri), collection, rkey });
  }

  async applyWrites(writes: SpaceWriteOp[], spaceUri?: string): Promise<SpaceWriteResult[]> {
    const metadata = { ...this.repo(spaceUri), validate: false };
    const encoder = new TextEncoder();
    const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
    const overhead = jsonBytes({ ...metadata, writes: [] });
    // Preflight every write before submitting any part of this batch.
    const sizes = writes.map(jsonBytes);
    if (sizes.some(size => overhead + size > MAX_APPLY_WRITES_JSON_BYTES)) {
      throw new Error("A single write exceeds the applyWrites JSON byte limit");
    }

    const results: SpaceWriteResult[] = [];
    let start = 0;
    while (start < writes.length) {
      let end = start;
      let bytes = overhead;
      while (end < writes.length && end - start < MAX_APPLY_WRITES_BATCH) {
        const next = sizes[end] + (end === start ? 0 : 1); // comma between writes
        if (bytes + next > MAX_APPLY_WRITES_JSON_BYTES) break;
        bytes += next;
        end++;
      }
      const response = await this.post<{ results?: SpaceWriteResult[] }>("applyWrites", {
        ...metadata, writes: writes.slice(start, end)
      });
      results.push(...(response.results ?? []));
      start = end;
    }
    return results;
  }

  async uploadBlob(data: ArrayBuffer | Uint8Array, mimeType: string): Promise<AtprotoBlobRef> {
    const result = await this.request<{ blob: AtprotoBlobRef }>({
      nsid: "com.atproto.repo.uploadBlob", method: "POST", binaryBody: data, contentType: mimeType
    });
    return result.blob;
  }

  getBlob(cid: string, spaceUri?: string): Promise<ArrayBuffer> {
    return this.request({
      nsid: "com.atproto.space.getBlob", method: "GET", query: { ...this.repo(spaceUri), cid },
      responseType: "arrayBuffer"
    });
  }

  async listBlobs(spaceUri?: string): Promise<string[]> {
    const cids: string[] = [];
    for await (const page of this.pages<{ cids: string[] }>("listBlobs", this.repo(spaceUri))) {
      cids.push(...page.cids);
    }
    return cids;
  }
}
