import { describe, expect, it, vi } from "vitest";
import {
  buildFolderRecord, buildSpaceUri, decodeRecordToBytes, encodeFileToRecord, filePathToRkey,
  folderPathToRkey, guessMimeType, isTextFile, normalizeVaultPath, parseSpaceUri, sanitizeSpaceKey, sha256Hex
} from "../../src/atproto/recordCodec";
import { FILE_COLLECTION_NSID, FOLDER_COLLECTION_NSID, INLINE_TEXT_MAX_BYTES, SPACE_TYPE_NSID } from "../../src/types";

const utf8 = new TextEncoder();
const uploadBlob = vi.fn(async (bytes: Uint8Array, mimeType: string) => ({
  $type: "blob" as const, size: bytes.length, mimeType, ref: { $link: "fresh" }
}));

describe("paths and keys", () => {
  it("normalizes separators and folder metadata", () => {
    expect(normalizeVaultPath("//a\\b//c/")).toBe("a/b/c");
    expect(normalizeVaultPath("/")).toBe("");
    expect(buildFolderRecord("/.obsidian//plugins/", true)).toEqual({
      $type: FOLDER_COLLECTION_NSID, path: ".obsidian/plugins", isConfig: true, updatedAt: expect.any(String)
    });
  });
  it("keeps valid keys and sanitizes invalid, reserved and long keys", () => {
    expect(sanitizeSpaceKey("A_1-2.:~")).toBe("A_1-2.:~");
    for (const bad of ["", "  ", ".", "..", "🙂"]) expect(sanitizeSpaceKey(bad)).toBe("obsidian-vault");
    expect(sanitizeSpaceKey("My/Notes 🙂")).toMatch(/^[A-Za-z0-9._:~-]+$/);
    expect(sanitizeSpaceKey("x".repeat(513))).toHaveLength(512);
  });
  it("parses space addresses and rejects incomplete or malformed values", () => {
    const uri = buildSpaceUri("did:plc:abc", SPACE_TYPE_NSID, "notes");
    expect(uri).toBe("at:space/did:plc:abc/am.noz.obsidian-atproto-sync.vault/notes");
    expect(parseSpaceUri(uri)).toEqual({ spaceDid: "did:plc:abc", spaceType: SPACE_TYPE_NSID, skey: "notes" });
    for (const bad of ["at://example", uri + "/other", uri + "?x", "at:space/a/b/.."]) {
      expect(parseSpaceUri(bad)).toBeNull();
    }
  });
  it("hashes exactly the requested bytes and prefixes normalized path keys by kind", async () => {
    const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    for (const value of ["abc", utf8.encode("abc").buffer, utf8.encode("-abc!").subarray(1, 4)]) {
      expect(await sha256Hex(value)).toBe(hash);
    }
    expect(await filePathToRkey("/abc/")).toBe("f-" + hash.slice(0, 32));
    expect(await folderPathToRkey("abc")).toBe("d-" + hash.slice(0, 32));
  });
});

describe("file records", () => {
  it("recognizes UTF-8 by extension and rejects invalid text, NUL or unknown formats", () => {
    for (const ext of "md txt json canvas css js ts yml yaml csv html xml svg".split(" ")) {
      expect(isTextFile("file." + ext, utf8.encode("✨"))).toBe(true);
    }
    expect(isTextFile("file.md", new Uint8Array([0x80]))).toBe(false);
    expect(isTextFile("file.md", new Uint8Array([0]))).toBe(false);
    expect(isTextFile("file.png", utf8.encode("abc"))).toBe(false);
    expect(guessMimeType("image.JPG")).toBe("image/jpeg");
    expect(guessMimeType("board.canvas")).toBe("application/json");
    expect(guessMimeType("unknown")).toBe("application/octet-stream");
  });
  it.each(["", "\uFEFF# héllo 🌎\r\n", "á".repeat(INLINE_TEXT_MAX_BYTES / 2)])(
    "preserves inline file bytes up to the exact limit (case %#)", async text => {
      uploadBlob.mockClear();
      const bytes = utf8.encode(text);
      const { record } = await encodeFileToRecord({ path: "/dir//a.MD", bytes, mtime: 10, uploadBlob });
      expect(record).toMatchObject({
        $type: FILE_COLLECTION_NSID, path: "dir/a.MD", encoding: "utf-8", text, mtime: 10,
        size: bytes.length, contentHash: await sha256Hex(bytes), mimeType: "text/markdown"
      });
      expect(record.blob).toBeUndefined();
      expect(uploadBlob).not.toHaveBeenCalled();
      expect(await decodeRecordToBytes(record, vi.fn())).toEqual(bytes.buffer);
    }
  );
  it("uploads oversized text as a blob and fetches by CID", async () => {
    const bytes = utf8.encode("a".repeat(INLINE_TEXT_MAX_BYTES + 1));
    const { record, blobCid } = await encodeFileToRecord({ path: "note.md", bytes, mtime: 1, uploadBlob });
    expect(record.encoding).toBe("blob");
    expect(record.text).toBeUndefined();
    expect(blobCid).toBe("fresh");
    const fetch = vi.fn().mockResolvedValue(bytes.buffer);
    expect(await decodeRecordToBytes(record, fetch)).toBe(bytes.buffer);
    expect(fetch).toHaveBeenCalledWith("fresh");
    await expect(decodeRecordToBytes({ ...record, blob: undefined }, fetch)).rejects.toThrow(/blob CID/);
  });
  it("reuses unchanged blob references only when the content hash matches", async () => {
    uploadBlob.mockClear();
    const bytes = new Uint8Array([0, 1, 2]);
    const path = "image.png";
    const existingMeta = {
      path, kind: "file" as const, collection: FILE_COLLECTION_NSID, rkey: "x", cid: "oldrecord",
      contentHash: await sha256Hex(bytes), blobCid: "cached"
    };
    const params = { path, bytes, uploadBlob, existingMeta, mtime: 3, isConfig: true };
    const result = await encodeFileToRecord(params);
    expect(result.record.blob).toEqual({
      $type: "blob", ref: { $link: "cached" }, mimeType: "image/png", size: 3
    });
    expect(result.record.isConfig).toBe(true);
    expect(result.blobCid).toBe("cached");
    expect(uploadBlob).not.toHaveBeenCalled();
    const changed = await encodeFileToRecord({ ...params, bytes: new Uint8Array([9]) });
    expect(uploadBlob).toHaveBeenCalledTimes(1);
    expect(changed.blobCid).toBe("fresh");
  });
});
