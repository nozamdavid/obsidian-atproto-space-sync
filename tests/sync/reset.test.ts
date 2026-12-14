import { describe, expect, it, vi } from "vitest";
import {
  buildFolderRecord,
  filePathToRkey,
  folderPathToRkey,
  sha256Hex
} from "../../src/atproto/recordCodec";
import { reset } from "../../src/sync/reset";
import { ConfirmResetModal } from "../../src/ui/modals";
import {
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  VaultFileRecord
} from "../../src/types";
import { createTestHarness } from "./testHelpers";

describe("sync/reset", () => {
  it("trashes local-only files, restores modified/deleted remote files, and rebuilds syncedIndex", async () => {
    const h = createTestHarness({
      operations: {
        "LocalOnly.md": "create",
        "RemoteNote.md": "modify",
        "Restored.md": "delete"
      },
      recentConflicts: [
        {
          path: "RemoteNote.md",
          strategy: "keep-both",
          detectedAt: 123
        }
      ]
    });

    h.putLocalFile("LocalOnly.md", "trash me");
    h.putLocalFolder("LocalOnlyFolder");
    h.putLocalFile("LocalOnlyFolder/Nested.md", "trash parent");
    h.putLocalFile("RemoteNote.md", "dirty local edits");

    const remoteFolderRkey = await folderPathToRkey("Docs");
    const remoteNoteRkey = await filePathToRkey("RemoteNote.md");
    const restoredRkey = await filePathToRkey("Restored.md");
    const binRkey = await filePathToRkey("Docs/icon.png");

    const noteBytes = new TextEncoder().encode("clean remote note");
    const restoredBytes = new TextEncoder().encode("restored content");
    const binBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]);

    const noteRecord: VaultFileRecord = {
      $type: FILE_COLLECTION_NSID,
      path: "RemoteNote.md",
      encoding: "utf-8",
      text: "clean remote note",
      mimeType: "text/markdown",
      contentHash: await sha256Hex(noteBytes),
      size: noteBytes.byteLength,
      mtime: 5000,
      updatedAt: "2026-12-14T00:00:00.000Z"
    };

    const restoredRecord: VaultFileRecord = {
      $type: FILE_COLLECTION_NSID,
      path: "Restored.md",
      encoding: "utf-8",
      text: "restored content",
      mimeType: "text/markdown",
      contentHash: await sha256Hex(restoredBytes),
      size: restoredBytes.byteLength,
      mtime: 5000,
      updatedAt: "2026-12-14T00:00:00.000Z"
    };

    const binRecord: VaultFileRecord = {
      $type: FILE_COLLECTION_NSID,
      path: "Docs/icon.png",
      encoding: "blob",
      blob: {
        $type: "blob",
        ref: { $link: "bafy-icon" },
        mimeType: "image/png",
        size: binBytes.byteLength
      },
      mimeType: "image/png",
      contentHash: await sha256Hex(binBytes),
      size: binBytes.byteLength,
      mtime: 5000,
      updatedAt: "2026-12-14T00:00:00.000Z"
    };

    vi.mocked(h.ctx.space.listRecords).mockResolvedValueOnce([
      {
        collection: FOLDER_COLLECTION_NSID,
        rkey: remoteFolderRkey,
        cid: "cid-docs",
        value: buildFolderRecord("Docs")
      },
      {
        collection: FILE_COLLECTION_NSID,
        rkey: remoteNoteRkey,
        cid: "cid-note",
        value: noteRecord
      },
      {
        collection: FILE_COLLECTION_NSID,
        rkey: restoredRkey,
        cid: "cid-restored",
        value: restoredRecord
      },
      {
        collection: FILE_COLLECTION_NSID,
        rkey: binRkey,
        cid: "cid-bin",
        value: binRecord
      }
    ]);
    vi.mocked(h.ctx.space.getBlob).mockResolvedValueOnce(binBytes.buffer);
    vi.mocked(h.ctx.space.getLatestCommit).mockResolvedValueOnce({
      ver: 1,
      repo: "did:plc:alice123",
      space: h.ctx.settings.spaceUri,
      rev: "rev-reset",
      data: "commit-reset"
    });

    const ok = await reset(h.ctx, { skipConfirmation: true });

    expect(ok).toBe(true);
    expect(h.files.has("LocalOnly.md")).toBe(false);
    expect(h.folders.has("LocalOnlyFolder")).toBe(false);
    expect(h.files.has("LocalOnlyFolder/Nested.md")).toBe(false);
    expect(h.readLocalText("RemoteNote.md")).toBe("clean remote note");
    expect(h.readLocalText("Restored.md")).toBe("restored content");
    expect(h.readLocalBytes("Docs/icon.png")).toEqual(binBytes);
    expect(h.ctx.settings.operations).toEqual({});
    expect(h.ctx.settings.recentConflicts).toEqual([]);
    expect(h.ctx.settings.lastRepoRev).toBe("rev-reset");
    expect(Object.keys(h.ctx.settings.syncedIndex)).toHaveLength(4);
  });

  it("aborts reset if user cancels confirmation modal", async () => {
    const h = createTestHarness();
    h.putLocalFile("LocalOnly.md", "keep me");

    const spy = vi.spyOn(ConfirmResetModal, "prompt").mockResolvedValueOnce(false);
    const ok = await reset(h.ctx);
    spy.mockRestore();

    expect(ok).toBe(false);
    expect(h.readLocalText("LocalOnly.md")).toBe("keep me");
    expect(h.ctx.space.listRecords).not.toHaveBeenCalled();
  });
});
