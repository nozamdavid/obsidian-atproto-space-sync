import { describe, expect, it, vi } from "vitest";
import {
  buildFolderRecord,
  filePathToRkey,
  folderPathToRkey,
  sha256Hex
} from "../../src/atproto/recordCodec";
import { pull } from "../../src/sync/pull";
import {
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  VaultFileRecord
} from "../../src/types";
import { createTestHarness } from "./testHelpers";

async function makeRemoteFileRecord(
  path: string,
  text: string,
  mtime = 2000
): Promise<{ rkey: string; record: VaultFileRecord }> {
  const bytes = new TextEncoder().encode(text);
  const [rkey, contentHash] = await Promise.all([
    filePathToRkey(path),
    sha256Hex(bytes)
  ]);
  return {
    rkey,
    record: {
      $type: FILE_COLLECTION_NSID,
      path,
      encoding: "utf-8",
      text,
      mimeType: "text/markdown",
      contentHash,
      size: bytes.byteLength,
      mtime,
      isConfig: false,
      updatedAt: "2026-12-14T00:00:00.000Z"
    }
  };
}

describe("sync/pull", () => {
  it("falls back to full sync via listRecords when listRepoOps returns null", async () => {
    const h = createTestHarness();
    const folderRkey = await folderPathToRkey("Notes");
    const folderRecord = buildFolderRecord("Notes");
    const { rkey: fileRkey, record: fileRecord } = await makeRemoteFileRecord(
      "Notes/Hello.md",
      "# Hello from ATProto"
    );

    vi.mocked(h.ctx.space.listRepoOps).mockResolvedValueOnce(null);
    vi.mocked(h.ctx.space.listRecords).mockResolvedValueOnce([
      {
        collection: FOLDER_COLLECTION_NSID,
        rkey: folderRkey,
        cid: "cid-folder",
        value: folderRecord
      },
      {
        collection: FILE_COLLECTION_NSID,
        rkey: fileRkey,
        cid: "cid-file",
        value: fileRecord
      }
    ]);
    vi.mocked(h.ctx.space.getLatestCommit).mockResolvedValueOnce({
      ver: 1,
      repo: "did:plc:alice123",
      space: h.ctx.settings.spaceUri,
      rev: "rev-100",
      data: "commit-100"
    });

    const ok = await pull(h.ctx, { silenceNotices: true });

    expect(ok).toBe(true);
    expect(h.folders.has("Notes")).toBe(true);
    expect(h.readLocalText("Notes/Hello.md")).toBe("# Hello from ATProto");
    expect(h.ctx.settings.lastRepoRev).toBe("rev-100");
    expect(h.ctx.settings.syncedIndex[fileRkey]?.cid).toBe("cid-file");
    expect(h.ctx.settings.syncedIndex[folderRkey]?.cid).toBe("cid-folder");
    expect(h.ctx.settings.operations).toEqual({});
  });

  it("applies incremental listRepoOps coalescing multiple ops and fetching missing values", async () => {
    const h = createTestHarness({ lastRepoRev: "rev-1" });
    const existing = await makeRemoteFileRecord("Keep.md", "v1");
    const toDelete = await makeRemoteFileRecord("DeleteMe.md", "bye");
    h.putLocalFile("Keep.md", "v1");
    h.putLocalFile("DeleteMe.md", "bye");
    h.ctx.settings.syncedIndex[existing.rkey] = {
      path: "Keep.md",
      kind: "file",
      collection: FILE_COLLECTION_NSID,
      rkey: existing.rkey,
      cid: "cid-old",
      contentHash: existing.record.contentHash
    };
    h.ctx.settings.syncedIndex[toDelete.rkey] = {
      path: "DeleteMe.md",
      kind: "file",
      collection: FILE_COLLECTION_NSID,
      rkey: toDelete.rkey,
      cid: "cid-del",
      contentHash: toDelete.record.contentHash
    };

    const updated = await makeRemoteFileRecord("Keep.md", "v2");

    vi.mocked(h.ctx.space.listRepoOps).mockResolvedValueOnce({
      commit: {
        ver: 1,
        repo: "did:plc:alice123",
        space: h.ctx.settings.spaceUri,
        rev: "rev-2",
        data: "commit-2"
      },
      ops: [
        // DeleteMe.md created/updated then finally deleted (cid: null)
        {
          rev: "rev-2a",
          collection: FILE_COLLECTION_NSID,
          rkey: toDelete.rkey,
          cid: "cid-intermediate",
          prev: "cid-del"
        },
        {
          rev: "rev-2b",
          collection: FILE_COLLECTION_NSID,
          rkey: toDelete.rkey,
          cid: null,
          prev: "cid-intermediate"
        },
        // Keep.md updated without inline value -> pull fetches via getRecord
        {
          rev: "rev-2c",
          collection: FILE_COLLECTION_NSID,
          rkey: existing.rkey,
          cid: "cid-v2",
          prev: "cid-old"
        }
      ]
    });

    vi.mocked(h.ctx.space.getRecord).mockResolvedValueOnce({
      uri: `at://did:plc:alice123/${FILE_COLLECTION_NSID}/${existing.rkey}`,
      cid: "cid-v2",
      value: updated.record
    });

    const ok = await pull(h.ctx, { silenceNotices: true });

    expect(ok).toBe(true);
    expect(h.readLocalText("Keep.md")).toBe("v2");
    expect(h.files.has("DeleteMe.md")).toBe(false);
    expect(h.trashedPaths).toContain("DeleteMe.md");
    expect(h.ctx.settings.syncedIndex[toDelete.rkey]).toBeUndefined();
    expect(h.ctx.settings.lastRepoRev).toBe("rev-2");
  });

  it("preserves locally modified file when deleted remotely by re-marking as create", async () => {
    const h = createTestHarness({ lastRepoRev: "rev-1" });
    const fileRkey = await filePathToRkey("Important.md");
    h.putLocalFile("Important.md", "local edits");
    h.ctx.settings.operations["Important.md"] = "modify";
    h.ctx.settings.syncedIndex[fileRkey] = {
      path: "Important.md",
      kind: "file",
      collection: FILE_COLLECTION_NSID,
      rkey: fileRkey,
      cid: "cid-1"
    };

    vi.mocked(h.ctx.space.listRepoOps).mockResolvedValueOnce({
      commit: {
        ver: 1,
        repo: "did:plc:alice123",
        space: h.ctx.settings.spaceUri,
        rev: "rev-2",
        data: "commit-2"
      },
      ops: [
        {
          rev: "rev-2",
          collection: FILE_COLLECTION_NSID,
          rkey: fileRkey,
          cid: null,
          prev: "cid-1"
        }
      ]
    });

    await pull(h.ctx, { silenceNotices: true });

    expect(h.readLocalText("Important.md")).toBe("local edits");
    expect(h.ctx.settings.operations["Important.md"]).toBe("create");
    expect(h.ctx.settings.syncedIndex[fileRkey]).toBeUndefined();
  });

  it("handles conflicts according to keep-both, keep-local, and keep-remote strategies", async () => {
    const remote = await makeRemoteFileRecord("Note.md", "remote version");

    // 1. keep-both
    const hBoth = createTestHarness({
      lastRepoRev: "rev-1",
      conflictStrategy: "keep-both"
    });
    hBoth.putLocalFile("Note.md", "local version");
    hBoth.ctx.settings.operations["Note.md"] = "modify";
    hBoth.ctx.settings.syncedIndex[remote.rkey] = {
      path: "Note.md",
      kind: "file",
      collection: FILE_COLLECTION_NSID,
      rkey: remote.rkey,
      cid: "cid-1"
    };
    vi.mocked(hBoth.ctx.space.listRepoOps).mockResolvedValueOnce({
      commit: { ver: 1, repo: "did:plc:alice123", space: hBoth.ctx.settings.spaceUri, rev: "rev-2", data: "" },
      ops: [{ rev: "rev-2", collection: FILE_COLLECTION_NSID, rkey: remote.rkey, cid: "cid-2", prev: "cid-1", value: remote.record }]
    });

    await pull(hBoth.ctx, { silenceNotices: true });

    expect(hBoth.readLocalText("Note.md")).toBe("local version");
    expect(hBoth.ctx.settings.operations["Note.md"]).toBe("modify");
    expect(hBoth.ctx.settings.recentConflicts).toHaveLength(1);
    const conflictPath = hBoth.ctx.settings.recentConflicts[0].conflictCopyPath!;
    expect(conflictPath).toMatch(/^Note \(conflict .+\)\.md$/);
    expect(hBoth.readLocalText(conflictPath)).toBe("remote version");
    expect(hBoth.ctx.settings.operations[conflictPath]).toBe("create");

    // 2. keep-local
    const hLocal = createTestHarness({
      lastRepoRev: "rev-1",
      conflictStrategy: "keep-local"
    });
    hLocal.putLocalFile("Note.md", "local version");
    hLocal.ctx.settings.operations["Note.md"] = "modify";
    hLocal.ctx.settings.syncedIndex[remote.rkey] = {
      path: "Note.md",
      kind: "file",
      collection: FILE_COLLECTION_NSID,
      rkey: remote.rkey,
      cid: "cid-1"
    };
    vi.mocked(hLocal.ctx.space.listRepoOps).mockResolvedValueOnce({
      commit: { ver: 1, repo: "did:plc:alice123", space: hLocal.ctx.settings.spaceUri, rev: "rev-2", data: "" },
      ops: [{ rev: "rev-2", collection: FILE_COLLECTION_NSID, rkey: remote.rkey, cid: "cid-2", prev: "cid-1", value: remote.record }]
    });

    await pull(hLocal.ctx, { silenceNotices: true });
    expect(hLocal.readLocalText("Note.md")).toBe("local version");
    expect(hLocal.ctx.settings.operations["Note.md"]).toBe("modify");
    expect(hLocal.ctx.settings.recentConflicts[0].strategy).toBe("keep-local");

    // 3. keep-remote
    const hRemote = createTestHarness({
      lastRepoRev: "rev-1",
      conflictStrategy: "keep-remote"
    });
    hRemote.putLocalFile("Note.md", "local version");
    hRemote.ctx.settings.operations["Note.md"] = "modify";
    hRemote.ctx.settings.syncedIndex[remote.rkey] = {
      path: "Note.md",
      kind: "file",
      collection: FILE_COLLECTION_NSID,
      rkey: remote.rkey,
      cid: "cid-1"
    };
    vi.mocked(hRemote.ctx.space.listRepoOps).mockResolvedValueOnce({
      commit: { ver: 1, repo: "did:plc:alice123", space: hRemote.ctx.settings.spaceUri, rev: "rev-2", data: "" },
      ops: [{ rev: "rev-2", collection: FILE_COLLECTION_NSID, rkey: remote.rkey, cid: "cid-2", prev: "cid-1", value: remote.record }]
    });

    await pull(hRemote.ctx, { silenceNotices: true });
    expect(hRemote.readLocalText("Note.md")).toBe("remote version");
    expect(hRemote.ctx.settings.operations["Note.md"]).toBeUndefined();
    expect(hRemote.ctx.settings.recentConflicts[0].strategy).toBe("keep-remote");
  });

  it("downloads binary blobs when encoding is 'blob'", async () => {
    const h = createTestHarness();
    const binaryBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
    const rkey = await filePathToRkey("Assets/pic.png");
    const contentHash = await sha256Hex(binaryBytes);

    const blobRecord: VaultFileRecord = {
      $type: FILE_COLLECTION_NSID,
      path: "Assets/pic.png",
      encoding: "blob",
      blob: {
        $type: "blob",
        ref: { $link: "bafyblob123" },
        mimeType: "image/png",
        size: binaryBytes.byteLength
      },
      mimeType: "image/png",
      contentHash,
      size: binaryBytes.byteLength,
      mtime: 3000,
      isConfig: false,
      updatedAt: "2026-12-14T00:00:00.000Z"
    };

    vi.mocked(h.ctx.space.listRecords).mockResolvedValueOnce([
      {
        collection: FILE_COLLECTION_NSID,
        rkey,
        cid: "cid-png",
        value: blobRecord
      }
    ]);
    vi.mocked(h.ctx.space.getBlob).mockResolvedValueOnce(binaryBytes.buffer);

    await pull(h.ctx, { silenceNotices: true });

    expect(h.ctx.space.getBlob).toHaveBeenCalledWith("bafyblob123");
    expect(h.readLocalBytes("Assets/pic.png")).toEqual(binaryBytes);
  });
});
