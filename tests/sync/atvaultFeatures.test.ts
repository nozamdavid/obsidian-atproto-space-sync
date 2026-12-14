import { describe, expect, it, vi } from "vitest";
import { createE2eeMetaRecord } from "../../src/atproto/e2ee";
import { sha256Hex } from "../../src/atproto/recordCodec";
import { isTid, mintTid } from "../../src/atproto/tid";
import {
  materializeAllDeferred,
  materializeReferencedAttachments
} from "../../src/sync/materialize";
import {
  reconcileOfflineChanges,
  recordRenameWithTid
} from "../../src/sync/operations";
import { pull } from "../../src/sync/pull";
import { push } from "../../src/sync/push";
import {
  extractNoteReferences,
  matchDeferredReferences
} from "../../src/sync/references";
import {
  AtprotoBlobRef,
  FILE_COLLECTION_NSID,
  INLINE_TEXT_MAX_BYTES,
  LocalOperationType,
  SpaceRecordEntry,
  SpaceWriteOp,
  VaultFileRecord,
  VaultSpaceRecord
} from "../../src/types";
import { createTestHarness } from "./testHelpers";

describe("atvault-inspired features: TID identity, observed deletes, lazy attachments", () => {
  it("mints strictly monotonic, spec-valid 13-char ATProto TIDs", () => {
    const tids = Array.from({ length: 20 }, () => mintTid());
    for (let i = 0; i < tids.length; i++) {
      expect(isTid(tids[i])).toBe(true);
      if (i > 0) {
        expect(tids[i] > tids[i - 1]).toBe(true);
      }
    }
    expect(isTid("f-1234567890abcdef1234567890abcdef")).toBe(false);
    expect(isTid("fe-1234567890abcdef1234567890abcdef")).toBe(false);
  });

  it("extracts wiki and markdown references and matches deferred paths", () => {
    const md = [
      "See ![[clip.mp4|400]] and [[Documents/spec.pdf#page=3]].",
      "Also ![diagram](./assets/diagram%20v2.png) and [site](https://example.com)."
    ].join("\n");

    const refs = extractNoteReferences(md);
    expect(refs).toContain("clip.mp4");
    expect(refs).toContain("Documents/spec.pdf");
    expect(refs).toContain("./assets/diagram v2.png");
    expect(refs).not.toContain("https://example.com");

    const matched = matchDeferredReferences("Notes/Today.md", md, [
      "Media/clip.mp4",
      "Documents/spec.pdf",
      "Notes/assets/diagram v2.png",
      "Media/unrelated.mov"
    ]);
    expect(matched.sort()).toEqual([
      "Documents/spec.pdf",
      "Media/clip.mp4",
      "Notes/assets/diagram v2.png"
    ]);
  });

  it("observedDeletesOnly prevents offline missing files from deleting remote records", () => {
    const ops: Record<string, LocalOperationType> = {};
    const syncedIndex = {
      "3mwcj3b6uak2f": {
        path: "Important.md",
        kind: "file" as const,
        collection: FILE_COLLECTION_NSID,
        rkey: "3mwcj3b6uak2f",
        cid: "bafy-1"
      }
    };

    // Missing from disk on scan with observedDeletesOnly: true -> NOT marked delete!
    reconcileOfflineChanges(ops, syncedIndex, new Map(), ".obsidian", {
      observedDeletesOnly: true
    });
    expect(ops["Important.md"]).toBeUndefined();

    // Live observed delete IS preserved
    ops["Important.md"] = "delete";
    reconcileOfflineChanges(ops, syncedIndex, new Map(), ".obsidian", {
      observedDeletesOnly: true
    });
    expect(ops["Important.md"]).toBe("delete");
  });

  it("defers large attachments (> threshold) on pull and materializes them when an opened note embeds them", async () => {
    const bigBytes = new Uint8Array(64);
    bigBytes.fill(0xab);
    const bigHash = await sha256Hex(bigBytes);
    const rkey = mintTid();

    const remoteRecord: VaultFileRecord = {
      $type: FILE_COLLECTION_NSID,
      path: "Attachments/lecture.mp4",
      encoding: "blob",
      blob: {
        $type: "blob",
        ref: { $link: "bafy-big-video" },
        mimeType: "video/mp4",
        size: 10 * 1024 * 1024 // 10 MB (> 5 MB threshold)
      },
      mimeType: "video/mp4",
      contentHash: bigHash,
      size: 10 * 1024 * 1024,
      mtime: 1_700_000_000_000,
      updatedAt: new Date().toISOString()
    };

    const getBlobMock = vi.fn(
      async () =>
        bigBytes.buffer.slice(
          bigBytes.byteOffset,
          bigBytes.byteOffset + bigBytes.byteLength
        ) as ArrayBuffer
    );

    const harness = createTestHarness({
      lazyAttachmentsEnabled: true,
      lazyAttachmentThresholdBytes: 5 * 1024 * 1024
    });
    harness.ctx.space.listRepoOps = async () => null;
    harness.ctx.space.listRecords = (async () => [
      {
        collection: FILE_COLLECTION_NSID,
        rkey,
        cid: "bafy-rec-vid",
        value: remoteRecord
      }
    ]) as typeof harness.ctx.space.listRecords;
    harness.ctx.space.getRecord = (async () => ({
      uri: `${harness.ctx.settings.spaceUri}/did:plc:alice123/${FILE_COLLECTION_NSID}/${rkey}`,
      cid: "bafy-rec-vid",
      value: remoteRecord
    })) as typeof harness.ctx.space.getRecord;
    harness.ctx.space.getBlob = getBlobMock;

    // 1. Initial pull defers the 10 MB attachment without calling getBlob
    expect(await pull(harness.ctx, { silenceNotices: true })).toBe(true);
    expect(getBlobMock).not.toHaveBeenCalled();
    expect(harness.ctx.settings.syncedIndex[rkey]?.deferred).toBe(true);
    expect(harness.readLocalBytes("Attachments/lecture.mp4")).toBeUndefined();

    // Offline scan does NOT treat deferred attachment as deleted
    reconcileOfflineChanges(
      harness.ctx.settings.operations,
      harness.ctx.settings.syncedIndex,
      new Map(),
      ".obsidian",
      { observedDeletesOnly: false }
    );
    expect(harness.ctx.settings.operations["Attachments/lecture.mp4"]).toBeUndefined();

    // 2. Opening a note referencing ![[lecture.mp4]] materializes it automatically
    const fetched = await materializeReferencedAttachments(
      harness.ctx,
      "Class/Week1.md",
      "Watch this: ![[lecture.mp4]]",
      { silenceNotices: true }
    );
    expect(fetched).toEqual(["Attachments/lecture.mp4"]);
    expect(getBlobMock).toHaveBeenCalledTimes(1);
    expect(harness.ctx.settings.syncedIndex[rkey]?.deferred).toBeUndefined();
    expect(harness.readLocalBytes("Attachments/lecture.mp4")).toEqual(bigBytes);

    // 3. No more deferred attachments left
    expect(
      await materializeAllDeferred(harness.ctx, { silenceNotices: true })
    ).toBe(0);
  });

  it("renames a TID-backed E2EE binary file as a single #update without re-uploading its blob, and renames remotely on Device B", async () => {
    const spaceUri =
      "at:space/did:plc:alice123/am.noz.obsidian-atproto-sync.vault/test-vault";
    const { keys } = await createE2eeMetaRecord("rename-pass", spaceUri, 10_000);

    const largeBytes = new Uint8Array(INLINE_TEXT_MAX_BYTES + 1024);
    largeBytes.fill(0x55);

    const records = new Map<string, SpaceRecordEntry<VaultSpaceRecord>>();
    const blobs = new Map<string, Uint8Array>();
    let uploadCalls = 0;
    let lastWrites: SpaceWriteOp[] = [];
    let revSeq = 0;

    const wire = (harness: ReturnType<typeof createTestHarness>) => {
      harness.ctx.space.ensureSpace = async () => spaceUri;
      harness.ctx.space.getLatestCommit = async () => ({
        ver: 1,
        repo: "did:plc:alice123",
        space: spaceUri,
        rev: `3mwcj3b6uak${String(revSeq).padStart(2, "0")}`,
        data: "digest"
      });
      harness.ctx.space.listRepoOps = async () => null;
      harness.ctx.space.listRecords = (async () =>
        Array.from(records.values())) as typeof harness.ctx.space.listRecords;
      harness.ctx.space.uploadBlob = async (
        data: ArrayBuffer | Uint8Array,
        mimeType: string
      ): Promise<AtprotoBlobRef> => {
        uploadCalls += 1;
        const cid = `bafy-blob-${uploadCalls}`;
        const bytes =
          data instanceof Uint8Array
            ? new Uint8Array(data)
            : new Uint8Array(data);
        blobs.set(cid, bytes);
        return {
          $type: "blob",
          ref: { $link: cid },
          mimeType,
          size: bytes.byteLength
        };
      };
      harness.ctx.space.getBlob = async (cid: string) => {
        const b = blobs.get(cid)!;
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
      };
      harness.ctx.space.applyWrites = async (writes: SpaceWriteOp[]) => {
        lastWrites = writes;
        revSeq += 1;
        return writes.map((w, idx) => {
          if (w.$type === "com.atproto.space.applyWrites#delete") {
            records.delete(`${w.collection}:${w.rkey}`);
            return {};
          }
          const cid = `bafy-cid-${revSeq}-${idx}`;
          records.set(`${w.collection}:${w.rkey}`, {
            collection: w.collection,
            rkey: w.rkey!,
            cid,
            value: w.value as unknown as VaultSpaceRecord
          });
          return { cid };
        });
      };
    };

    // 1. Device A pushes a new E2EE binary file -> gets permanent TID rkey
    const devA = createTestHarness({
      e2eeEnabled: true,
      spaceUri,
      lazyAttachmentsEnabled: false,
      operations: { "OldName.bin": "create" }
    });
    devA.putLocalFile("OldName.bin", largeBytes);
    wire(devA);
    devA.ctx.e2eeKeys = keys;

    expect(await push(devA.ctx, { skipConfirmation: true })).toBe(true);
    expect(uploadCalls).toBe(1);

    const fileEntry = Array.from(records.values()).find(
      (r) => r.collection === FILE_COLLECTION_NSID
    )!;
    expect(isTid(fileEntry.rkey)).toBe(true);

    // 2. Device B pulls the initial file
    const devB = createTestHarness({
      e2eeEnabled: true,
      spaceUri,
      lazyAttachmentsEnabled: false
    });
    wire(devB);
    devB.ctx.e2eeKeys = keys;
    expect(await pull(devB.ctx, { silenceNotices: true })).toBe(true);
    expect(devB.readLocalBytes("OldName.bin")).toEqual(largeBytes);

    // 3. Device A renames OldName.bin -> NewName.bin using TID rename tracking
    devA.files.delete("OldName.bin");
    devA.putLocalFile("NewName.bin", largeBytes);
    const usedTid = recordRenameWithTid(
      devA.ctx.settings.operations,
      devA.ctx.settings.renamedRkeys,
      devA.ctx.settings.syncedIndex,
      "OldName.bin",
      "NewName.bin",
      true
    );
    expect(usedTid).toBe(true);

    expect(await push(devA.ctx, { skipConfirmation: true })).toBe(true);

    // Single #update on the SAME TID, ZERO deletes, ZERO blob re-uploads!
    expect(uploadCalls).toBe(1);
    expect(lastWrites).toHaveLength(1);
    expect(lastWrites[0].$type).toBe("com.atproto.space.applyWrites#update");
    expect(lastWrites[0].rkey).toBe(fileEntry.rkey);

    // 4. Device B pulls -> file moves from OldName.bin to NewName.bin cleanly
    expect(await pull(devB.ctx, { silenceNotices: true })).toBe(true);
    expect(devB.readLocalBytes("OldName.bin")).toBeUndefined();
    expect(devB.readLocalBytes("NewName.bin")).toEqual(largeBytes);
  });
});
