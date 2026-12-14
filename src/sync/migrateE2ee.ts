import { Notice, normalizePath } from "obsidian";
import {
  decodeFileRecordMeta,
  decodeFolderRecordMeta,
  decodeRecordToBytes,
  encodeFileToRecord,
  encodeFolderToRecord,
  extractInlineText,
  isEncryptedFileRecord,
  isEncryptedFolderRecord
} from "../atproto/recordCodec";
import { isTid } from "../atproto/tid";
import {
  E2EE_META_RKEY,
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  META_COLLECTION_NSID,
  SpaceRecordEntry,
  SpaceWriteOp,
  SyncedItemMeta,
  VaultFileRecord,
  VaultFolderRecord,
  VaultSpaceRecord
} from "../types";
import { SyncPluginContext } from "./context";
import { ensureResolvedSpace, resolveActiveE2eeKeys } from "./helpers";
import { batchAsync, getSyncMessage } from "./operations";

export interface MigrationStats {
  migratedFiles: number;
  migratedFolders: number;
  deletedLegacyRecords: number;
  skippedAlreadyMigrated: number;
}

interface MigrationWriteTrack {
  action: "upsert" | "delete";
  rkey: string;
  meta?: SyncedItemMeta;
}

async function resolveRecordValue(
  ctx: SyncPluginContext,
  entry: SpaceRecordEntry<VaultSpaceRecord>
): Promise<{ cid: string; value: VaultSpaceRecord } | null> {
  if (entry.value) {
    return { cid: entry.cid, value: entry.value };
  }
  const fetched = await ctx.space.getRecord<VaultSpaceRecord>(
    entry.collection,
    entry.rkey
  );
  if (!fetched) return null;
  return { cid: fetched.cid, value: fetched.value };
}

/**
 * Re-encrypts all plaintext files and folders in the remote ATProto Space under
 * opaque E2EE record keys (`fe-...` / `de-...`), then deletes the old plaintext records.
 * Safe to re-run if interrupted: encrypted records are written before old records are deleted.
 */
export async function migrateSpaceToEncrypted(
  ctx: SyncPluginContext,
  options?: { silenceNotices?: boolean }
): Promise<MigrationStats> {
  if (!ctx.auth.isAuthenticated()) {
    throw new Error("Please sign in to ATProto before migrating.");
  }
  if (!ctx.startSync()) {
    throw new Error("A sync operation is already in progress.");
  }

  const syncNotice = options?.silenceNotices
    ? undefined
    : new Notice("Migrating Space to E2EE (0%)", 0);

  try {
    await ensureResolvedSpace(ctx);
    const e2ee = await resolveActiveE2eeKeys(ctx);
    if (!e2ee) {
      throw new Error(
        "Enable and unlock End-to-End Encryption before migrating existing records."
      );
    }

    const entries = await ctx.space.listRecords<VaultSpaceRecord>();
    const existingRemoteKeys = new Set(
      entries.map((e) => `${e.collection}:${e.rkey}`)
    );

    const plaintextFolders: Array<{
      rkey: string;
      record: VaultFolderRecord;
    }> = [];
    const plaintextFiles: Array<{
      rkey: string;
      record: VaultFileRecord;
    }> = [];
    let skippedAlreadyMigrated = 0;

    for (const entry of entries) {
      if (entry.collection === META_COLLECTION_NSID) {
        continue;
      }
      const resolved = await resolveRecordValue(ctx, entry);
      if (!resolved) continue;

      if (entry.collection === FOLDER_COLLECTION_NSID) {
        const rec = resolved.value as VaultFolderRecord;
        if (isEncryptedFolderRecord(rec)) {
          skippedAlreadyMigrated += 1;
        } else {
          plaintextFolders.push({ rkey: entry.rkey, record: rec });
        }
      } else if (entry.collection === FILE_COLLECTION_NSID) {
        const rec = resolved.value as VaultFileRecord;
        if (isEncryptedFileRecord(rec)) {
          skippedAlreadyMigrated += 1;
        } else {
          plaintextFiles.push({ rkey: entry.rkey, record: rec });
        }
      }
    }

    const total = plaintextFolders.length + plaintextFiles.length;
    if (total === 0) {
      const latestCommit = await ctx.space.getLatestCommit();
      await ctx.endSync(syncNotice, latestCommit);
      if (!options?.silenceNotices) {
        new Notice("All records in this ATProto Space are already encrypted.");
      }
      return {
        migratedFiles: 0,
        migratedFolders: 0,
        deletedLegacyRecords: 0,
        skippedAlreadyMigrated
      };
    }

    const upsertOps: SpaceWriteOp[] = [];
    const upsertTracks: MigrationWriteTrack[] = [];
    const deleteOps: SpaceWriteOp[] = [];
    const deleteTracks: MigrationWriteTrack[] = [];

    let completed = 0;

    // 1. Re-encrypt folders (preserve permanent TIDs in place)
    for (const { rkey: oldRkey, record } of plaintextFolders) {
      const normPath = normalizePath(record.path);
      const isConfig = Boolean(record.isConfig);
      const { rkey: newRkey, record: encRecord } = await encodeFolderToRecord(
        normPath,
        isConfig,
        e2ee,
        isTid(oldRkey) ? oldRkey : undefined
      );
      const existsAtTarget = existingRemoteKeys.has(
        `${FOLDER_COLLECTION_NSID}:${newRkey}`
      );

      upsertOps.push({
        $type: existsAtTarget
          ? "com.atproto.space.applyWrites#update"
          : "com.atproto.space.applyWrites#create",
        collection: FOLDER_COLLECTION_NSID,
        rkey: newRkey,
        value: encRecord as unknown as Record<string, unknown>
      });
      upsertTracks.push({
        action: "upsert",
        rkey: newRkey,
        meta: {
          path: normPath,
          kind: "folder",
          collection: FOLDER_COLLECTION_NSID,
          rkey: newRkey,
          cid: "",
          isConfig
        }
      });

      if (oldRkey !== newRkey) {
        deleteOps.push({
          $type: "com.atproto.space.applyWrites#delete",
          collection: FOLDER_COLLECTION_NSID,
          rkey: oldRkey
        });
        deleteTracks.push({ action: "delete", rkey: oldRkey });
      }

      completed += 1;
      syncNotice?.setMessage(
        getSyncMessage(10, 80, completed, total).replace(
          "Syncing",
          "Encrypting Space"
        )
      );
    }

    // 2. Re-encrypt files (including blobs)
    const preparedFiles = await batchAsync(
      plaintextFiles.map(({ rkey: oldRkey, record }) => async () => {
        const normPath = normalizePath(record.path);
        const isConfig = Boolean(record.isConfig);
        const rawBuf = await decodeRecordToBytes(record, (blobCid) =>
          ctx.space.getBlob(blobCid)
        );
        const rawBytes = new Uint8Array(rawBuf);

        const encoded = await encodeFileToRecord({
          path: normPath,
          bytes: rawBytes,
          mtime: record.mtime,
          isConfig,
          uploadBlob: (data, mimeType) => ctx.space.uploadBlob(data, mimeType),
          e2ee,
          rkey: isTid(oldRkey) ? oldRkey : undefined
        });
        const baseContent = extractInlineText(normPath, rawBytes);

        const existsAtTarget = existingRemoteKeys.has(
          `${FILE_COLLECTION_NSID}:${encoded.rkey}`
        );

        completed += 1;
        syncNotice?.setMessage(
          getSyncMessage(10, 80, completed, total).replace(
            "Syncing",
            "Encrypting Space"
          )
        );

        return {
          oldRkey,
          upsertOp: {
            $type: existsAtTarget
              ? "com.atproto.space.applyWrites#update"
              : "com.atproto.space.applyWrites#create",
            collection: FILE_COLLECTION_NSID,
            rkey: encoded.rkey,
            value: encoded.record as unknown as Record<string, unknown>
          } as SpaceWriteOp,
          upsertTrack: {
            action: "upsert" as const,
            rkey: encoded.rkey,
            meta: {
              path: normPath,
              kind: "file" as const,
              collection: FILE_COLLECTION_NSID,
              rkey: encoded.rkey,
              cid: "",
              contentHash: encoded.contentHash,
              blobCid: encoded.blobCid,
              blobSize: encoded.blobSize,
              size: rawBytes.byteLength,
              mtime: Math.trunc(record.mtime),
              isConfig,
              ...(baseContent !== undefined ? { baseContent } : {})
            }
          }
        };
      }),
      4
    );

    for (const item of preparedFiles) {
      upsertOps.push(item.upsertOp);
      upsertTracks.push(item.upsertTrack);
      if (item.oldRkey !== item.upsertTrack.rkey) {
        deleteOps.push({
          $type: "com.atproto.space.applyWrites#delete",
          collection: FILE_COLLECTION_NSID,
          rkey: item.oldRkey
        });
        deleteTracks.push({ action: "delete", rkey: item.oldRkey });
      }
    }

    syncNotice?.setMessage("Encrypting Space (85%)");

    // Write encrypted records FIRST, then delete old plaintext records.
    const allOps = [...upsertOps, ...deleteOps];
    const allTracks = [...upsertTracks, ...deleteTracks];
    const results = await ctx.space.applyWrites(allOps);

    for (let i = 0; i < allTracks.length; i++) {
      const track = allTracks[i];
      const res = results[i];
      if (track.action === "delete") {
        delete ctx.settings.syncedIndex[track.rkey];
      } else if (track.meta) {
        ctx.settings.syncedIndex[track.rkey] = {
          ...track.meta,
          cid: res?.cid ?? track.meta.cid
        };
      }
    }

    const latestCommit = await ctx.space.getLatestCommit();
    await ctx.endSync(syncNotice, latestCommit);

    const stats: MigrationStats = {
      migratedFiles: plaintextFiles.length,
      migratedFolders: plaintextFolders.length,
      deletedLegacyRecords: deleteOps.length,
      skippedAlreadyMigrated
    };

    if (!options?.silenceNotices) {
      new Notice(
        `Encrypted ${stats.migratedFiles} file(s) and ${stats.migratedFolders} folder(s) in your ATProto Space.`
      );
    }
    return stats;
  } catch (err) {
    ctx.abortSync(syncNotice);
    throw err;
  }
}

/**
 * Decrypts all E2EE files and folders in the remote ATProto Space back into
 * plaintext records (`f-...` / `d-...`), removes old encrypted records and the
 * `am.noz.obsidian-atproto-sync.meta/e2ee` header, and disables E2EE locally.
 */
export async function migrateSpaceToPlaintext(
  ctx: SyncPluginContext,
  options?: { silenceNotices?: boolean }
): Promise<MigrationStats> {
  if (!ctx.auth.isAuthenticated()) {
    throw new Error("Please sign in to ATProto before migrating.");
  }
  if (!ctx.startSync()) {
    throw new Error("A sync operation is already in progress.");
  }

  const syncNotice = options?.silenceNotices
    ? undefined
    : new Notice("Decrypting Space to plaintext (0%)", 0);

  try {
    await ensureResolvedSpace(ctx);
    const e2ee = await resolveActiveE2eeKeys(ctx);
    if (!e2ee) {
      throw new Error(
        "Unlock End-to-End Encryption with your passphrase first so records can be decrypted."
      );
    }

    const entries = await ctx.space.listRecords<VaultSpaceRecord>();
    const existingRemoteKeys = new Set(
      entries.map((e) => `${e.collection}:${e.rkey}`)
    );

    const encryptedFolders: Array<{
      rkey: string;
      record: VaultFolderRecord;
    }> = [];
    const encryptedFiles: Array<{
      rkey: string;
      record: VaultFileRecord;
    }> = [];
    let hasE2eeMeta = false;
    let skippedAlreadyMigrated = 0;

    for (const entry of entries) {
      if (
        entry.collection === META_COLLECTION_NSID &&
        entry.rkey === E2EE_META_RKEY
      ) {
        hasE2eeMeta = true;
        continue;
      }
      if (entry.collection === META_COLLECTION_NSID) {
        continue;
      }
      const resolved = await resolveRecordValue(ctx, entry);
      if (!resolved) continue;

      if (entry.collection === FOLDER_COLLECTION_NSID) {
        const rec = resolved.value as VaultFolderRecord;
        if (isEncryptedFolderRecord(rec)) {
          encryptedFolders.push({ rkey: entry.rkey, record: rec });
        } else {
          skippedAlreadyMigrated += 1;
        }
      } else if (entry.collection === FILE_COLLECTION_NSID) {
        const rec = resolved.value as VaultFileRecord;
        if (isEncryptedFileRecord(rec)) {
          encryptedFiles.push({ rkey: entry.rkey, record: rec });
        } else {
          skippedAlreadyMigrated += 1;
        }
      }
    }

    const total = encryptedFolders.length + encryptedFiles.length;
    const upsertOps: SpaceWriteOp[] = [];
    const upsertTracks: MigrationWriteTrack[] = [];
    const deleteOps: SpaceWriteOp[] = [];
    const deleteTracks: MigrationWriteTrack[] = [];

    let completed = 0;

    // 1. Decrypt folders (preserve permanent TIDs in place)
    for (const { rkey: oldRkey, record } of encryptedFolders) {
      const hydrated = await decodeFolderRecordMeta(record, oldRkey, e2ee);
      const normPath = normalizePath(hydrated.path);
      const isConfig = Boolean(hydrated.isConfig);
      const { rkey: newRkey, record: plainRecord } =
        await encodeFolderToRecord(
          normPath,
          isConfig,
          undefined,
          isTid(oldRkey) ? oldRkey : undefined
        );
      const existsAtTarget = existingRemoteKeys.has(
        `${FOLDER_COLLECTION_NSID}:${newRkey}`
      );

      upsertOps.push({
        $type: existsAtTarget
          ? "com.atproto.space.applyWrites#update"
          : "com.atproto.space.applyWrites#create",
        collection: FOLDER_COLLECTION_NSID,
        rkey: newRkey,
        value: plainRecord as unknown as Record<string, unknown>
      });
      upsertTracks.push({
        action: "upsert",
        rkey: newRkey,
        meta: {
          path: normPath,
          kind: "folder",
          collection: FOLDER_COLLECTION_NSID,
          rkey: newRkey,
          cid: "",
          isConfig
        }
      });

      if (oldRkey !== newRkey) {
        deleteOps.push({
          $type: "com.atproto.space.applyWrites#delete",
          collection: FOLDER_COLLECTION_NSID,
          rkey: oldRkey
        });
        deleteTracks.push({ action: "delete", rkey: oldRkey });
      }

      completed += 1;
      syncNotice?.setMessage(
        getSyncMessage(10, 80, completed, Math.max(1, total)).replace(
          "Syncing",
          "Decrypting Space"
        )
      );
    }

    // 2. Decrypt files (including blobs)
    const preparedFiles = await batchAsync(
      encryptedFiles.map(({ rkey: oldRkey, record }) => async () => {
        const hydrated = await decodeFileRecordMeta(record, oldRkey, e2ee);
        const normPath = normalizePath(hydrated.path);
        const isConfig = Boolean(hydrated.isConfig);
        const rawBuf = await decodeRecordToBytes(
          hydrated,
          (blobCid) => ctx.space.getBlob(blobCid),
          { rkey: oldRkey, e2ee }
        );
        const rawBytes = new Uint8Array(rawBuf);

        const encoded = await encodeFileToRecord({
          path: normPath,
          bytes: rawBytes,
          mtime: hydrated.mtime,
          isConfig,
          uploadBlob: (data, mimeType) => ctx.space.uploadBlob(data, mimeType),
          rkey: isTid(oldRkey) ? oldRkey : undefined
        });
        const baseContent = extractInlineText(normPath, rawBytes);

        const existsAtTarget = existingRemoteKeys.has(
          `${FILE_COLLECTION_NSID}:${encoded.rkey}`
        );

        completed += 1;
        syncNotice?.setMessage(
          getSyncMessage(10, 80, completed, Math.max(1, total)).replace(
            "Syncing",
            "Decrypting Space"
          )
        );

        return {
          oldRkey,
          upsertOp: {
            $type: existsAtTarget
              ? "com.atproto.space.applyWrites#update"
              : "com.atproto.space.applyWrites#create",
            collection: FILE_COLLECTION_NSID,
            rkey: encoded.rkey,
            value: encoded.record as unknown as Record<string, unknown>
          } as SpaceWriteOp,
          upsertTrack: {
            action: "upsert" as const,
            rkey: encoded.rkey,
            meta: {
              path: normPath,
              kind: "file" as const,
              collection: FILE_COLLECTION_NSID,
              rkey: encoded.rkey,
              cid: "",
              contentHash: encoded.contentHash,
              blobCid: encoded.blobCid,
              blobSize: encoded.blobSize,
              size: rawBytes.byteLength,
              mtime: Math.trunc(hydrated.mtime),
              isConfig,
              ...(baseContent !== undefined ? { baseContent } : {})
            }
          }
        };
      }),
      4
    );

    for (const item of preparedFiles) {
      upsertOps.push(item.upsertOp);
      upsertTracks.push(item.upsertTrack);
      if (item.oldRkey !== item.upsertTrack.rkey) {
        deleteOps.push({
          $type: "com.atproto.space.applyWrites#delete",
          collection: FILE_COLLECTION_NSID,
          rkey: item.oldRkey
        });
        deleteTracks.push({ action: "delete", rkey: item.oldRkey });
      }
    }

    if (hasE2eeMeta) {
      deleteOps.push({
        $type: "com.atproto.space.applyWrites#delete",
        collection: META_COLLECTION_NSID,
        rkey: E2EE_META_RKEY
      });
      deleteTracks.push({ action: "delete", rkey: E2EE_META_RKEY });
    }

    syncNotice?.setMessage("Decrypting Space (85%)");

    // Write plaintext records FIRST, then delete old encrypted records and E2EE meta.
    const allOps = [...upsertOps, ...deleteOps];
    const allTracks = [...upsertTracks, ...deleteTracks];

    if (allOps.length > 0) {
      const results = await ctx.space.applyWrites(allOps);
      for (let i = 0; i < allTracks.length; i++) {
        const track = allTracks[i];
        const res = results[i];
        if (track.action === "delete") {
          delete ctx.settings.syncedIndex[track.rkey];
        } else if (track.meta) {
          ctx.settings.syncedIndex[track.rkey] = {
            ...track.meta,
            cid: res?.cid ?? track.meta.cid
          };
        }
      }
    }

    // Disable E2EE locally only after all remote records have been migrated cleanly.
    ctx.e2eeKeys = null;
    ctx.settings.e2eeEnabled = false;
    ctx.settings.e2eeSalt = undefined;
    ctx.settings.e2eeIterations = undefined;
    ctx.settings.e2eeKeyCache = undefined;

    const latestCommit = await ctx.space.getLatestCommit();
    await ctx.endSync(syncNotice, latestCommit);

    const stats: MigrationStats = {
      migratedFiles: encryptedFiles.length,
      migratedFolders: encryptedFolders.length,
      deletedLegacyRecords: deleteOps.length,
      skippedAlreadyMigrated
    };

    if (!options?.silenceNotices) {
      new Notice(
        `Decrypted ${stats.migratedFiles} file(s) and ${stats.migratedFolders} folder(s) to plaintext and disabled E2EE.`
      );
    }
    return stats;
  } catch (err) {
    ctx.abortSync(syncNotice);
    throw err;
  }
}
