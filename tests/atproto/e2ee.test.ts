import { describe, expect, it } from "vitest";
import {
  createE2eeMetaRecord,
  exportVaultKeysToCache,
  importCachedVaultKeys,
  unlockWithE2eeMeta
} from "../../src/atproto/e2ee";
import {
  decodeFileRecordMeta,
  decodeFolderRecordMeta,
  decodeRecordToBytes,
  encodeFileToRecord,
  encodeFolderToRecord
} from "../../src/atproto/recordCodec";
import {
  AtprotoBlobRef,
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  INLINE_TEXT_MAX_BYTES,
  VaultFileRecord
} from "../../src/types";

const SPACE_URI = "at:space/did:plc:alice123/am.noz.obsidian-atproto-sync.vault/my-vault";
const FAST_ITERATIONS = 10_000;

describe("E2EE vault encryption", () => {
  it("creates verifier metadata, unlocks with right passphrase, and rejects wrong passphrase or space", async () => {
    const { meta, keys } = await createE2eeMetaRecord(
      "correct horse battery staple",
      SPACE_URI,
      FAST_ITERATIONS
    );

    expect(meta.version).toBe(1);
    expect(meta.kdf).toBe("PBKDF2-SHA256");
    expect(meta.iterations).toBe(FAST_ITERATIONS);

    const unlocked = await unlockWithE2eeMeta(
      "correct horse battery staple",
      meta,
      SPACE_URI
    );
    expect(unlocked.encKeyRaw).toEqual(keys.encKeyRaw);
    expect(unlocked.rkeyKeyRaw).toEqual(keys.rkeyKeyRaw);

    await expect(
      unlockWithE2eeMeta("wrong passphrase", meta, SPACE_URI)
    ).rejects.toThrow(/Incorrect E2EE passphrase/);

    await expect(
      unlockWithE2eeMeta(
        "correct horse battery staple",
        meta,
        "at:space/did:plc:other/am.noz.obsidian-atproto-sync.vault/my-vault"
      )
    ).rejects.toThrow(/Incorrect E2EE passphrase/);
  });

  it("round-trips cached derived keys cleanly", async () => {
    const { keys } = await createE2eeMetaRecord(
      "my-secret-pass",
      SPACE_URI,
      FAST_ITERATIONS
    );
    const cache = exportVaultKeysToCache(keys);
    const restored = await importCachedVaultKeys(cache);

    expect(restored.spaceUri).toBe(SPACE_URI);
    expect(restored.encKeyRaw).toEqual(keys.encKeyRaw);
    expect(restored.rkeyKeyRaw).toEqual(keys.rkeyKeyRaw);
  });

  it("encrypts inline files hiding path, content, and exact size, then decrypts cleanly", async () => {
    const { keys } = await createE2eeMetaRecord(
      "note-secret",
      SPACE_URI,
      FAST_ITERATIONS
    );

    const rawBytes = new TextEncoder().encode("# Super Secret Diary\nTop secret content.");
    const encoded = await encodeFileToRecord({
      path: "Private/Diary.md",
      bytes: rawBytes,
      mtime: 1_700_000_000_000,
      isConfig: false,
      uploadBlob: async () => {
        throw new Error("Should not upload blob for small inline file");
      },
      e2ee: keys
    });

    expect(encoded.rkey.startsWith("fe-")).toBe(true);
    expect(encoded.record.$type).toBe(FILE_COLLECTION_NSID);
    expect(encoded.record.encoding).toBe("e2ee-inline");
    expect(encoded.record.path).toBe("");
    expect(encoded.record.size).toBe(0);
    expect(encoded.record.mtime).toBe(0);

    const serialized = JSON.stringify(encoded.record);
    expect(serialized).not.toContain("Private/Diary.md");
    expect(serialized).not.toContain("Super Secret Diary");
    expect(serialized).not.toContain(encoded.contentHash);

    // Fails when locked (no keys)
    await expect(
      decodeFileRecordMeta(encoded.record, encoded.rkey)
    ).rejects.toThrow(/Unlock E2EE/);

    // Decrypts metadata and payload with keys
    const hydrated = await decodeFileRecordMeta(
      encoded.record,
      encoded.rkey,
      keys
    );
    expect(hydrated.path).toBe("Private/Diary.md");
    expect(hydrated.size).toBe(rawBytes.byteLength);
    expect(hydrated.mtime).toBe(1_700_000_000_000);
    expect(hydrated.contentHash).toBe(encoded.contentHash);

    const decryptedBuf = await decodeRecordToBytes(
      hydrated,
      async () => {
        throw new Error("Should not fetch blob for inline encrypted file");
      },
      { rkey: encoded.rkey, e2ee: keys }
    );
    expect(new Uint8Array(decryptedBuf)).toEqual(rawBytes);
  });

  it("encrypts large/binary blobs with opaque application/octet-stream MIME and decrypts cleanly", async () => {
    const { keys } = await createE2eeMetaRecord(
      "blob-secret",
      SPACE_URI,
      FAST_ITERATIONS
    );

    const rawBytes = new Uint8Array(INLINE_TEXT_MAX_BYTES + 1024);
    for (let i = 0; i < rawBytes.length; i++) {
      rawBytes[i] = (i * 31) & 0xff;
    }

    const uploadedBlobs = new Map<string, Uint8Array>();
    let uploadedMime = "";

    const encoded = await encodeFileToRecord({
      path: "Attachments/scan.pdf",
      bytes: rawBytes,
      mtime: 1_700_000_005_000,
      uploadBlob: async (data, mimeType): Promise<AtprotoBlobRef> => {
        uploadedMime = mimeType;
        uploadedBlobs.set("bafy-enc-blob", new Uint8Array(data));
        return {
          $type: "blob",
          ref: { $link: "bafy-enc-blob" },
          mimeType,
          size: data.byteLength
        };
      },
      e2ee: keys
    });

    expect(encoded.record.encoding).toBe("e2ee-blob");
    expect(uploadedMime).toBe("application/octet-stream");
    expect(encoded.blobCid).toBe("bafy-enc-blob");

    const ciphertext = uploadedBlobs.get("bafy-enc-blob")!;
    expect(ciphertext.byteLength).toBeGreaterThan(rawBytes.byteLength);
    expect(ciphertext.slice(12, 12 + 32)).not.toEqual(rawBytes.slice(0, 32));

    const hydrated = await decodeFileRecordMeta(
      encoded.record as VaultFileRecord,
      encoded.rkey,
      keys
    );
    expect(hydrated.path).toBe("Attachments/scan.pdf");
    expect(hydrated.mimeType).toBe("application/pdf");

    const decrypted = await decodeRecordToBytes(
      hydrated,
      async (cid) => {
        const b = uploadedBlobs.get(cid)!;
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
      },
      { rkey: encoded.rkey, e2ee: keys }
    );
    expect(new Uint8Array(decrypted)).toEqual(rawBytes);
  });

  it("encrypts folder paths with opaque de- rkeys and decrypts cleanly", async () => {
    const { keys } = await createE2eeMetaRecord(
      "folder-secret",
      SPACE_URI,
      FAST_ITERATIONS
    );

    const { rkey, record } = await encodeFolderToRecord(
      "Secret/Nested Folder",
      false,
      keys
    );

    expect(rkey.startsWith("de-")).toBe(true);
    expect(record.$type).toBe(FOLDER_COLLECTION_NSID);
    expect(record.path).toBe("");
    expect(JSON.stringify(record)).not.toContain("Secret/Nested Folder");

    const hydrated = await decodeFolderRecordMeta(record, rkey, keys);
    expect(hydrated.path).toBe("Secret/Nested Folder");
    expect(hydrated.isConfig).toBe(false);
  });
});
