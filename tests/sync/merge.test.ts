import { describe, expect, it } from "vitest";
import { merge3 } from "../../src/sync/merge";
import { pull } from "../../src/sync/pull";
import { FILE_COLLECTION_NSID, VaultFileRecord } from "../../src/types";
import { sha256Hex } from "../../src/atproto/recordCodec";
import { createTestHarness } from "./testHelpers";

describe("merge3 three-way line merge", () => {
  it("silently merges non-overlapping edits from local and remote", () => {
    const base = [
      "# Project Notes",
      "",
      "Intro paragraph.",
      "",
      "## Tasks",
      "- Task A",
      "- Task B"
    ].join("\n");

    const local = [
      "# Project Notes (Updated Title)",
      "",
      "Intro paragraph.",
      "",
      "## Tasks",
      "- Task A",
      "- Task B"
    ].join("\n");

    const remote = [
      "# Project Notes",
      "",
      "Intro paragraph.",
      "",
      "## Tasks",
      "- Task A",
      "- Task B",
      "- Task C (from phone)"
    ].join("\n");

    const result = merge3(base, local, remote);
    expect(result.clean).toBe(true);
    if (result.clean) {
      expect(result.content).toBe(
        [
          "# Project Notes (Updated Title)",
          "",
          "Intro paragraph.",
          "",
          "## Tasks",
          "- Task A",
          "- Task B",
          "- Task C (from phone)"
        ].join("\n")
      );
      expect(result.content).not.toContain("<<<<<<<");
    }
  });

  it("converges cleanly when both sides make the exact same edit", () => {
    const base = "line 1\nline 2\nline 3";
    const both = "line 1\nline 2 edited\nline 3";
    expect(merge3(base, both, both)).toEqual({ clean: true, content: both });
  });

  it("returns clean: false on genuinely overlapping edits without conflict markers", () => {
    const base = "line 1\nshared line\nline 3";
    const local = "line 1\nlocal edit\nline 3";
    const remote = "line 1\nremote edit\nline 3";
    expect(merge3(base, local, remote)).toEqual({ clean: false });
  });

  it("auto-merges non-overlapping edits during pull without creating a conflict copy", async () => {
    const base = "Header\n\nMiddle\n\nFooter";
    const local = "Header (Desktop)\n\nMiddle\n\nFooter";
    const remote = "Header\n\nMiddle\n\nFooter (Mobile)";
    const rkey = "3mwcj3b6uak2f";
    const remoteHash = await sha256Hex(remote);

    const harness = createTestHarness({
      lastRepoRev: "3mwcj3b6uak2a",
      conflictStrategy: "keep-both",
      operations: { "Note.md": "modify" },
      syncedIndex: {
        [rkey]: {
          path: "Note.md",
          kind: "file",
          collection: FILE_COLLECTION_NSID,
          rkey,
          cid: "bafy-old",
          contentHash: await sha256Hex(base),
          baseContent: base
        }
      }
    });
    harness.putLocalFile("Note.md", local);

    const remoteRecord: VaultFileRecord = {
      $type: FILE_COLLECTION_NSID,
      path: "Note.md",
      encoding: "utf-8",
      text: remote,
      contentHash: remoteHash,
      size: remote.length,
      mtime: Date.now(),
      updatedAt: new Date().toISOString()
    };

    harness.ctx.space.listRepoOps = async () => ({
      ops: [
        {
          rev: "3mwcj3b6uak2z",
          collection: FILE_COLLECTION_NSID,
          rkey,
          cid: "bafy-new",
          prev: "bafy-old",
          value: remoteRecord
        }
      ],
      commit: {
        ver: 1,
        repo: "did:plc:alice123",
        space: harness.ctx.settings.spaceUri,
        rev: "3mwcj3b6uak2z",
        data: "digest"
      }
    });

    const ok = await pull(harness.ctx, { silenceNotices: true });
    expect(ok).toBe(true);
    expect(harness.readLocalText("Note.md")).toBe(
      "Header (Desktop)\n\nMiddle\n\nFooter (Mobile)"
    );
    expect(harness.ctx.settings.recentConflicts).toHaveLength(0);
    expect(harness.ctx.settings.operations["Note.md"]).toBe("modify");
    expect(Array.from(harness.files.keys())).toEqual(["Note.md"]);
  });
});
