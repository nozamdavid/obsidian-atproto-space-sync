import { describe, expect, it, vi } from "vitest";
import { filePathToRkey, sha256Hex } from "../../src/atproto/recordCodec";
import { push } from "../../src/sync/push";
import { ConfirmPushModal } from "../../src/ui/modals";
import {
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  VaultFileRecord
} from "../../src/types";
import { createTestHarness } from "./testHelpers";

describe("sync/push", () => {
  it("pulls first and then pushes creates, modifies, and deletes via applyWrites", async () => {
    const h = createTestHarness({ lastRepoRev: "rev-1" });

    // Local created folder + file
    h.putLocalFolder("Folder");
    h.putLocalFile("Folder/New.md", "brand new");
    h.ctx.settings.operations["Folder"] = "create";
    h.ctx.settings.operations["Folder/New.md"] = "create";

    // Local modified file
    const modRkey = await filePathToRkey("Modified.md");
    h.putLocalFile("Modified.md", "updated content");
    h.ctx.settings.operations["Modified.md"] = "modify";
    h.ctx.settings.syncedIndex[modRkey] = {
      path: "Modified.md",
      kind: "file",
      collection: FILE_COLLECTION_NSID,
      rkey: modRkey,
      cid: "cid-mod-old",
      contentHash: await sha256Hex("original content")
    };

    // Local deleted file
    const delRkey = await filePathToRkey("Deleted.md");
    h.ctx.settings.operations["Deleted.md"] = "delete";
    h.ctx.settings.syncedIndex[delRkey] = {
      path: "Deleted.md",
      kind: "file",
      collection: FILE_COLLECTION_NSID,
      rkey: delRkey,
      cid: "cid-del-old",
      contentHash: await sha256Hex("gone")
    };

    // Incremental pull returns empty ops
    vi.mocked(h.ctx.space.listRepoOps).mockResolvedValueOnce({
      commit: {
        ver: 1,
        repo: "did:plc:alice123",
        space: h.ctx.settings.spaceUri,
        rev: "rev-1",
        data: "commit-1"
      },
      ops: []
    });
    vi.mocked(h.ctx.space.getLatestCommit).mockResolvedValueOnce({
      ver: 1,
      repo: "did:plc:alice123",
      space: h.ctx.settings.spaceUri,
      rev: "rev-2",
      data: "commit-2"
    });

    const ok = await push(h.ctx, { skipConfirmation: true });

    expect(ok).toBe(true);
    expect(h.ctx.space.listRepoOps).toHaveBeenCalledTimes(1);
    expect(h.ctx.space.applyWrites).toHaveBeenCalledTimes(1);

    const writes = vi.mocked(h.ctx.space.applyWrites).mock.calls[0][0];
    expect(writes).toHaveLength(4);

    // Delete
    expect(writes[0]).toMatchObject({
      $type: "com.atproto.space.applyWrites#delete",
      collection: FILE_COLLECTION_NSID,
      rkey: delRkey
    });

    // Folder create
    expect(writes[1]).toMatchObject({
      $type: "com.atproto.space.applyWrites#create",
      collection: FOLDER_COLLECTION_NSID
    });

    // File creates & updates
    const fileWrites = writes.slice(2);
    const createWrite = fileWrites.find(
      (w) => w.$type === "com.atproto.space.applyWrites#create"
    );
    const updateWrite = fileWrites.find(
      (w) => w.$type === "com.atproto.space.applyWrites#update"
    );
    expect(createWrite).toBeDefined();
    expect((createWrite as unknown as { value: VaultFileRecord }).value.text).toBe("brand new");
    expect(updateWrite).toMatchObject({
      $type: "com.atproto.space.applyWrites#update",
      collection: FILE_COLLECTION_NSID,
      rkey: modRkey
    });

    expect(h.ctx.settings.operations).toEqual({});
    expect(h.ctx.settings.syncedIndex[delRkey]).toBeUndefined();
    expect(h.ctx.settings.syncedIndex[modRkey]?.contentHash).toBe(
      await sha256Hex("updated content")
    );
    expect(h.ctx.settings.lastRepoRev).toBe("rev-2");
  });

  it("skips writes when local contentHash matches syncedIndex (no-op optimization)", async () => {
    const h = createTestHarness({ lastRepoRev: "rev-1" });
    const rkey = await filePathToRkey("Same.md");
    const hash = await sha256Hex("unchanged");

    h.putLocalFile("Same.md", "unchanged");
    h.ctx.settings.operations["Same.md"] = "modify";
    h.ctx.settings.syncedIndex[rkey] = {
      path: "Same.md",
      kind: "file",
      collection: FILE_COLLECTION_NSID,
      rkey,
      cid: "cid-same",
      contentHash: hash
    };

    vi.mocked(h.ctx.space.listRepoOps).mockResolvedValueOnce({
      commit: { ver: 1, repo: "did:plc:alice123", space: h.ctx.settings.spaceUri, rev: "rev-1", data: "" },
      ops: []
    });

    const ok = await push(h.ctx, { skipConfirmation: true });

    expect(ok).toBe(true);
    expect(h.ctx.space.applyWrites).not.toHaveBeenCalled();
    expect(h.ctx.settings.operations).toEqual({});
  });

  it("uploads blobs for binary files", async () => {
    const h = createTestHarness({ lastRepoRev: "rev-1" });
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x42]);
    h.putLocalFile("img.png", pngBytes);
    h.ctx.settings.operations["img.png"] = "create";

    vi.mocked(h.ctx.space.listRepoOps).mockResolvedValueOnce({
      commit: { ver: 1, repo: "did:plc:alice123", space: h.ctx.settings.spaceUri, rev: "rev-1", data: "" },
      ops: []
    });

    await push(h.ctx, { skipConfirmation: true });

    expect(h.ctx.space.uploadBlob).toHaveBeenCalledTimes(1);
    const writes = vi.mocked(h.ctx.space.applyWrites).mock.calls[0][0];
    const fileWrite = writes[0] as unknown as { value: VaultFileRecord };
    expect(fileWrite.value.encoding).toBe("blob");
    expect(fileWrite.value.blob?.ref.$link).toMatch(/^bafy-/);
  });

  it("aborts push if user cancels confirmation modal", async () => {
    const h = createTestHarness();
    h.putLocalFile("Draft.md", "hello");
    h.ctx.settings.operations["Draft.md"] = "create";

    const spy = vi.spyOn(ConfirmPushModal, "prompt").mockResolvedValueOnce(false);
    const ok = await push(h.ctx);
    spy.mockRestore();

    expect(ok).toBe(false);
    expect(h.ctx.space.applyWrites).not.toHaveBeenCalled();
    expect(h.ctx.settings.operations["Draft.md"]).toBe("create");
  });
});
