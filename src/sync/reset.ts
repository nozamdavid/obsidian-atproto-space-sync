import { Notice, normalizePath } from "obsidian";
import {
  decodeFileRecordMeta,
  decodeFolderRecordMeta,
  decodeRecordToBytes,
  extractInlineText,
  sha256Hex
} from "../atproto/recordCodec";
import {
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  META_COLLECTION_NSID,
  SyncedItemMeta,
  VaultFileRecord,
  VaultFolderRecord,
  VaultSpaceRecord
} from "../types";
import { ConfirmResetModal } from "../ui/modals";
import { SyncPluginContext } from "./context";
import {
  buildFileSyncedMeta,
  buildFolderSyncedMeta,
  collectLocalVaultPaths,
  ensureResolvedSpace,
  existsLocally,
  readLocalFileBytes,
  resolveActiveE2eeKeys
} from "./helpers";
import {
  batchAsync,
  foldersToBatches,
  getSyncMessage,
  listAllConfigFiles,
  shouldIgnorePath
} from "./operations";

export async function reset(
  ctx: SyncPluginContext,
  options?: { skipConfirmation?: boolean }
): Promise<boolean> {
  if (!ctx.auth.isAuthenticated()) {
    if (!options?.skipConfirmation) {
      new Notice("Please sign in to ATProto before resetting.");
    }
    return false;
  }

  if (ctx.syncing) {
    return false;
  }

  if (!options?.skipConfirmation) {
    const confirmed = await ConfirmResetModal.prompt(ctx);
    if (!confirmed) {
      return false;
    }
  }

  if (!ctx.startSync()) {
    return false;
  }

  const syncNotice = new Notice("Resetting vault (0%)", 0);

  try {
    await ensureResolvedSpace(ctx);
    const e2ee = await resolveActiveE2eeKeys(ctx);

    const entries = await ctx.space.listRecords<VaultSpaceRecord>();
    const latestCommit = await ctx.space.getLatestCommit();

    const configDir = ctx.app.vault.configDir;
    const ignorePatterns = ctx.settings.ignorePatterns;
    const syncConfigFiles = ctx.settings.syncConfigFiles;

    const remoteFolders = new Map<
      string,
      { rkey: string; cid: string; record: VaultFolderRecord }
    >();
    const remoteFiles = new Map<
      string,
      { rkey: string; cid: string; record: VaultFileRecord }
    >();
    const newSyncedIndex: Record<string, SyncedItemMeta> = {};

    for (const entry of entries) {
      if (entry.collection === META_COLLECTION_NSID) {
        continue;
      }
      let value = entry.value;
      let cid = entry.cid;
      if (!value) {
        const fetched = await ctx.space.getRecord<VaultSpaceRecord>(
          entry.collection,
          entry.rkey
        );
        if (!fetched) continue;
        value = fetched.value;
        cid = fetched.cid;
      }

      if (entry.collection === FOLDER_COLLECTION_NSID) {
        const record = await decodeFolderRecordMeta(
          value as VaultFolderRecord,
          entry.rkey,
          e2ee
        );
        const normPath = normalizePath(record.path);
        if (shouldIgnorePath(normPath, ignorePatterns, configDir, syncConfigFiles)) {
          continue;
        }
        remoteFolders.set(normPath, { rkey: entry.rkey, cid, record });
        newSyncedIndex[entry.rkey] = buildFolderSyncedMeta(entry.rkey, cid, record);
      } else if (entry.collection === FILE_COLLECTION_NSID) {
        const record = await decodeFileRecordMeta(
          value as VaultFileRecord,
          entry.rkey,
          e2ee
        );
        const normPath = normalizePath(record.path);
        if (shouldIgnorePath(normPath, ignorePatterns, configDir, syncConfigFiles)) {
          continue;
        }
        remoteFiles.set(normPath, { rkey: entry.rkey, cid, record });
        newSyncedIndex[entry.rkey] = buildFileSyncedMeta(entry.rkey, cid, record);
      }
    }

    syncNotice.setMessage("Resetting vault (25%)");

    // Delete local-only files and folders (not present in remote Space)
    const localPaths = collectLocalVaultPaths(ctx);
    const localOnlyPaths: string[] = [];

    for (const localPath of localPaths.keys()) {
      if (!remoteFiles.has(localPath) && !remoteFolders.has(localPath)) {
        localOnlyPaths.push(localPath);
      }
    }

    if (syncConfigFiles) {
      const configFiles = await listAllConfigFiles(ctx.app.vault, ignorePatterns);
      for (const configPath of configFiles) {
        if (!remoteFiles.has(configPath)) {
          localOnlyPaths.push(configPath);
        }
      }
    }

    if (localOnlyPaths.length > 0) {
      await ctx.deleteFilesMinimumOperations(localOnlyPaths);
    }

    syncNotice.setMessage("Resetting vault (45%)");

    // Recreate missing remote folders in depth order
    const folderBatches = foldersToBatches(Array.from(remoteFolders.keys()));
    for (const batch of folderBatches) {
      for (const folderPath of batch) {
        if (!(await existsLocally(ctx, folderPath))) {
          await ctx.createFolder(folderPath);
        }
      }
    }

    // Restore remote files where missing or differing locally
    const fileItems = Array.from(remoteFiles.entries());
    const totalFiles = fileItems.length;
    let restored = 0;

    await batchAsync(
      fileItems.map(([filePath, { rkey, record }]) => async () => {
        const localData = await readLocalFileBytes(ctx, filePath);
        let needsWrite = true;

        if (localData) {
          const localHash = await sha256Hex(localData.bytes);
          if (localHash === record.contentHash) {
            needsWrite = false;
          }
        }

        if (needsWrite) {
          const bytes = await decodeRecordToBytes(
            record,
            (blobCid) => ctx.space.getBlob(blobCid),
            { rkey, e2ee }
          );
          await ctx.upsertFile(filePath, bytes, record.mtime);
          const baseContent = extractInlineText(
            filePath,
            new Uint8Array(bytes)
          );
          if (baseContent !== undefined && newSyncedIndex[rkey]) {
            newSyncedIndex[rkey].baseContent = baseContent;
          }
        } else if (localData && newSyncedIndex[rkey]) {
          const baseContent = extractInlineText(filePath, localData.bytes);
          if (baseContent !== undefined) {
            newSyncedIndex[rkey].baseContent = baseContent;
          }
        }

        restored += 1;
        syncNotice.setMessage(
          getSyncMessage(45, 95, restored, totalFiles).replace("Syncing", "Resetting vault")
        );
      }),
      6
    );

    ctx.settings.syncedIndex = newSyncedIndex;
    ctx.settings.operations = {};
    ctx.settings.renamedRkeys = {};
    ctx.settings.recentConflicts = [];

    await ctx.endSync(syncNotice, latestCommit);

    if (!options?.skipConfirmation) {
      new Notice("Local vault reset to ATProto Space state.");
    }
    return true;
  } catch (err) {
    ctx.abortSync(syncNotice);
    throw err;
  }
}
