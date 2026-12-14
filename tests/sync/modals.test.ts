import { describe, expect, it, vi } from "vitest";
import { filePathToRkey, sha256Hex } from "../../src/atproto/recordCodec";
import { FILE_COLLECTION_NSID, VaultFileRecord } from "../../src/types";
import {
  ConfirmUndoModal,
  parseOAuthCallbackInput
} from "../../src/ui/modals";
import { createTestHarness } from "./testHelpers";

describe("ui/modals", () => {
  it("parses OAuth callback URLs and query strings", () => {
    expect(
      parseOAuthCallbackInput(
        "obsidian://atproto-space-sync?code=abc123&state=st456&iss=https%3A%2F%2Fbsky.social"
      )
    ).toEqual({
      code: "abc123",
      state: "st456",
      iss: "https://bsky.social"
    });

    expect(parseOAuthCallbackInput("code=c1&state=s1")).toEqual({
      code: "c1",
      state: "s1",
      iss: undefined
    });

    expect(parseOAuthCallbackInput("obsidian://atproto-space-sync?state=s1")).toBeNull();
  });

  it("undoes a local create by trashing the local file and clearing the op", async () => {
    const h = createTestHarness();
    h.putLocalFile("NewNote.md", "draft");
    h.ctx.settings.operations["NewNote.md"] = "create";

    const modal = new ConfirmUndoModal(
      h.ctx.app,
      h.ctx,
      "NewNote.md",
      "create",
      () => {}
    );
    await modal.executeUndo();

    expect(h.files.has("NewNote.md")).toBe(false);
    expect(h.trashedPaths).toContain("NewNote.md");
    expect(h.ctx.settings.operations["NewNote.md"]).toBeUndefined();
    expect(h.ctx.saveSettings).toHaveBeenCalled();
  });

  it("undoes a local modify or delete by restoring the file from ATProto Space", async () => {
    const h = createTestHarness();
    const rkey = await filePathToRkey("Synced.md");
    const bytes = new TextEncoder().encode("remote original");
    const remoteRecord: VaultFileRecord = {
      $type: FILE_COLLECTION_NSID,
      path: "Synced.md",
      encoding: "utf-8",
      text: "remote original",
      mimeType: "text/markdown",
      contentHash: await sha256Hex(bytes),
      size: bytes.byteLength,
      mtime: 4000,
      updatedAt: "2026-12-14T00:00:00.000Z"
    };

    h.putLocalFile("Synced.md", "dirty edit");
    h.ctx.settings.operations["Synced.md"] = "modify";
    h.ctx.settings.syncedIndex[rkey] = {
      path: "Synced.md",
      kind: "file",
      collection: FILE_COLLECTION_NSID,
      rkey,
      cid: "cid-1"
    };

    vi.mocked(h.ctx.space.getRecord).mockResolvedValueOnce({
      uri: `at://did:plc:alice123/${FILE_COLLECTION_NSID}/${rkey}`,
      cid: "cid-1",
      value: remoteRecord
    });

    const modal = new ConfirmUndoModal(
      h.ctx.app,
      h.ctx,
      "Synced.md",
      "modify",
      () => {}
    );
    await modal.executeUndo();

    expect(h.readLocalText("Synced.md")).toBe("remote original");
    expect(h.ctx.settings.operations["Synced.md"]).toBeUndefined();
  });
});
