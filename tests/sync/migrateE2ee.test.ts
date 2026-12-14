import { describe, expect, it } from "vitest";
import { createE2eeMetaRecord } from "../../src/atproto/e2ee";
import { filePathToRkey, sha256Hex } from "../../src/atproto/recordCodec";
import { isTid } from "../../src/atproto/tid";
import {
  migrateSpaceToEncrypted,
  migrateSpaceToPlaintext
} from "../../src/sync/migrateE2ee";
import { pull } from "../../src/sync/pull";
import { push } from "../../src/sync/push";
import {
  AtprotoBlobRef,
  E2EE_META_RKEY,
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  INLINE_TEXT_MAX_BYTES,
  META_COLLECTION_NSID,
  SpaceRecordEntry,
  SpaceWriteOp,
  VaultFileRecord,
  VaultSpaceRecord
} from "../../src/types";
import { createTestHarness } from "./testHelpers";

function createInMemorySpace(spaceUri: string) {
  const records = new Map<string, SpaceRecordEntry<VaultSpaceRecord>>();
  const blobs = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  let blobSeq = 0;
  let cidSeq = 0;
  let revSeq = 0;
  const recordedWriteBatches: SpaceWriteOp[][] = [];

  const bind = (harness: ReturnType<typeof createTestHarness>) => {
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
    harness.ctx.space.getRecord = (async (collection: string, rkey: string) => {
      const entry = records.get(`${collection}:${rkey}`);
      if (!entry) return null;
      return {
        uri: `${spaceUri}/did:plc:alice123/${collection}/${rkey}`,
        cid: entry.cid,
        value: entry.value
      };
    }) as typeof harness.ctx.space.getRecord;
    harness.ctx.space.putRecord = async (
      collection: string,
      rkey: string,
      record: Record<string, unknown>
    ) => {
      cidSeq += 1;
      revSeq += 1;
      const cid = `bafy-put-${cidSeq}`;
      records.set(`${collection}:${rkey}`, {
        collection,
        rkey,
        cid,
        value: record as unknown as VaultSpaceRecord
      });
      return {
        uri: `${spaceUri}/did:plc:alice123/${collection}/${rkey}`,
        cid
      };
    };
    harness.ctx.space.uploadBlob = async (
      data: ArrayBuffer | Uint8Array,
      mimeType: string
    ): Promise<AtprotoBlobRef> => {
      blobSeq += 1;
      const cid = `bafy-blob-${blobSeq}`;
      const bytes =
        data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
      blobs.set(cid, { bytes, mimeType });
      return {
        $type: "blob",
        ref: { $link: cid },
        mimeType,
        size: bytes.byteLength
      };
    };
    harness.ctx.space.getBlob = async (cid: string) => {
      const entry = blobs.get(cid);
      if (!entry) throw new Error(`Blob not found: ${cid}`);
      return entry.bytes.buffer.slice(
        entry.bytes.byteOffset,
        entry.bytes.byteOffset + entry.bytes.byteLength
      ) as ArrayBuffer;
    };
    harness.ctx.space.applyWrites = async (writes: SpaceWriteOp[]) => {
      recordedWriteBatches.push(writes);
      revSeq += 1;
      return writes.map((w) => {
        if (w.$type === "com.atproto.space.applyWrites#delete") {
          records.delete(`${w.collection}:${w.rkey}`);
          return {};
        }
        cidSeq += 1;
        const cid = `bafy-rec-${cidSeq}`;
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

  return { records, blobs, recordedWriteBatches, bind };
}

describe("E2EE push rkey transition & full Space migration", () => {
  const spaceUri =
    "at:space/did:plc:alice123/am.noz.obsidian-atproto-sync.vault/test-vault";

  it("push transitions an edited legacy f-... plaintext file to a new TID/E2EE record and deletes the old f-... record", async () => {
    const space = createInMemorySpace(spaceUri);
    const legacyRkey = await filePathToRkey("Notes/Plan.md");
    const legacyContent = "v1 plaintext";
    const legacyHash = await sha256Hex(legacyContent);
    const legacyRec: VaultFileRecord = {
      $type: FILE_COLLECTION_NSID,
      path: "Notes/Plan.md",
      encoding: "utf-8",
      text: legacyContent,
      contentHash: legacyHash,
      size: legacyContent.length,
      mtime: 1_700_000_000_000,
      updatedAt: new Date().toISOString()
    };

    // Seed remote Space & local syncedIndex with a legacy f-... plaintext record
    space.records.set(`${FILE_COLLECTION_NSID}:${legacyRkey}`, {
      collection: FILE_COLLECTION_NSID,
      rkey: legacyRkey,
      cid: "bafy-legacy-1",
      value: legacyRec
    });

    const { keys } = await createE2eeMetaRecord("pass-1", spaceUri, 10_000);
    const devA = createTestHarness({
      e2eeEnabled: true,
      spaceUri,
      operations: { "Notes/Plan.md": "modify" },
      syncedIndex: {
        [legacyRkey]: {
          path: "Notes/Plan.md",
          kind: "file",
          collection: FILE_COLLECTION_NSID,
          rkey: legacyRkey,
          cid: "bafy-legacy-1",
          contentHash: legacyHash
        }
      }
    });
    devA.putLocalFile("Notes/Plan.md", "v2 encrypted");
    space.bind(devA);
    devA.ctx.e2eeKeys = keys;

    expect(await push(devA.ctx, { skipConfirmation: true })).toBe(true);

    // Old legacy f-... record must be deleted and replaced by an encrypted TID record
    const newFileKeys = Array.from(space.records.keys()).filter((k) =>
      k.startsWith(`${FILE_COLLECTION_NSID}:`)
    );
    expect(newFileKeys).toHaveLength(1);
    const newRkey = newFileKeys[0].slice(`${FILE_COLLECTION_NSID}:`.length);
    expect(isTid(newRkey)).toBe(true);
    expect(JSON.stringify(Array.from(space.records.values()))).not.toContain(
      "v2 encrypted"
    );

    // Another E2EE device pulls and decrypts with matching AAD
    const devB = createTestHarness({ e2eeEnabled: true, spaceUri });
    space.bind(devB);
    devB.ctx.e2eeKeys = keys;
    expect(await pull(devB.ctx, { silenceNotices: true })).toBe(true);
    expect(devB.readLocalText("Notes/Plan.md")).toBe("v2 encrypted");
  });

  it("migrates an existing plaintext Space (inline + blob + folder) to E2EE in-place (preserving TIDs) and back to plaintext cleanly", async () => {
    const space = createInMemorySpace(spaceUri);
    const largeAttachment = new Uint8Array(INLINE_TEXT_MAX_BYTES + 2048);
    for (let i = 0; i < largeAttachment.length; i++) {
      largeAttachment[i] = (i * 17 + 3) & 0xff;
    }

    // 1. Populate Space in plaintext mode (uses permanent TIDs)
    const devA = createTestHarness({
      e2eeEnabled: false,
      spaceUri,
      lazyAttachmentsEnabled: false,
      operations: {
        Journal: "create",
        "Journal/Entry.md": "create",
        "Journal/photo.png": "create"
      }
    });
    devA.putLocalFolder("Journal");
    devA.putLocalFile("Journal/Entry.md", "# Private Day\nHello plaintext");
    devA.putLocalFile("Journal/photo.png", largeAttachment);
    space.bind(devA);

    expect(await push(devA.ctx, { skipConfirmation: true })).toBe(true);
    expect(space.records.size).toBe(3);
    const initialTidKeys = Array.from(space.records.keys()).sort();

    // 2. Initialize E2EE metadata & run migrateSpaceToEncrypted
    const { meta, keys } = await createE2eeMetaRecord(
      "migrate-secret",
      spaceUri,
      10_000
    );
    await devA.ctx.space.putRecord(
      META_COLLECTION_NSID,
      E2EE_META_RKEY,
      meta as unknown as Record<string, unknown>,
      spaceUri
    );
    devA.ctx.settings.e2eeEnabled = true;
    devA.ctx.e2eeKeys = keys;

    const encStats = await migrateSpaceToEncrypted(devA.ctx, {
      silenceNotices: true
    });
    expect(encStats).toEqual({
      migratedFiles: 2,
      migratedFolders: 1,
      deletedLegacyRecords: 0, // TID records update cleanly in place!
      skippedAlreadyMigrated: 0
    });

    // Verify all original TIDs were preserved and zero plaintext remains
    const encDataKeys = Array.from(space.records.keys())
      .filter((k) => !k.startsWith(`${META_COLLECTION_NSID}:`))
      .sort();
    expect(encDataKeys).toEqual(initialTidKeys);
    expect(JSON.stringify(Array.from(space.records.values()))).not.toContain(
      "Journal/Entry.md"
    );

    // Re-running encrypt migration is a clean idempotent no-op
    const encAgain = await migrateSpaceToEncrypted(devA.ctx, {
      silenceNotices: true
    });
    expect(encAgain.migratedFiles).toBe(0);
    expect(encAgain.migratedFolders).toBe(0);
    expect(encAgain.skippedAlreadyMigrated).toBe(3);

    // Fresh E2EE device pulls all encrypted files & binary blob intact
    const devEncrypted = createTestHarness({
      e2eeEnabled: true,
      spaceUri,
      lazyAttachmentsEnabled: false
    });
    space.bind(devEncrypted);
    devEncrypted.ctx.e2eeKeys = keys;
    expect(await pull(devEncrypted.ctx, { silenceNotices: true })).toBe(true);
    expect(devEncrypted.readLocalText("Journal/Entry.md")).toBe(
      "# Private Day\nHello plaintext"
    );
    expect(devEncrypted.readLocalBytes("Journal/photo.png")).toEqual(
      largeAttachment
    );
    expect(devEncrypted.folders.has("Journal")).toBe(true);

    // 3. Now decrypt the entire Space back to plaintext & disable E2EE
    const decStats = await migrateSpaceToPlaintext(devA.ctx, {
      silenceNotices: true
    });
    expect(decStats).toEqual({
      migratedFiles: 2,
      migratedFolders: 1,
      deletedLegacyRecords: 1, // deletes am.noz.obsidian-atproto-sync.meta/e2ee; TIDs updated in place
      skippedAlreadyMigrated: 0
    });
    expect(devA.ctx.settings.e2eeEnabled).toBe(false);
    expect(devA.ctx.e2eeKeys).toBeNull();

    // Verify meta/e2ee is deleted and TIDs are preserved
    const plainKeys = Array.from(space.records.keys()).sort();
    expect(plainKeys).toEqual(initialTidKeys);

    // Fresh plaintext device (no E2EE keys) pulls everything intact!
    const devPlain = createTestHarness({
      e2eeEnabled: false,
      spaceUri,
      lazyAttachmentsEnabled: false
    });
    space.bind(devPlain);
    expect(await pull(devPlain.ctx, { silenceNotices: true })).toBe(true);
    expect(devPlain.readLocalText("Journal/Entry.md")).toBe(
      "# Private Day\nHello plaintext"
    );
    expect(devPlain.readLocalBytes("Journal/photo.png")).toEqual(
      largeAttachment
    );
    expect(devPlain.folders.has("Journal")).toBe(true);
  });
});
