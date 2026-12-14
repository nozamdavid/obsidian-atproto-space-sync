import { Notice, TFolder, normalizePath } from "obsidian";
import {
  encodeFileToRecord,
  encodeFolderToRecord,
  extractInlineText
} from "../atproto/recordCodec";
import { isTid, mintTid } from "../atproto/tid";
import {
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  SpaceWriteOp,
  SyncedItemMeta
} from "../types";
import { ConfirmPushModal } from "../ui/modals";
import { SyncPluginContext } from "./context";
import {
  collectLocalVaultPaths,
  ensureResolvedSpace,
  readLocalFileBytes,
  resolveActiveE2eeKeys
} from "./helpers";
import {
  batchAsync,
  findSyncedByPath,
  foldersToBatches,
  getConfigFilesToSync,
  getSyncMessage,
  isConfigPath,
  reconcileOfflineChanges,
  shouldIgnorePath
} from "./operations";
import { pull } from "./pull";

interface PendingWriteTracking {
  action: "delete" | "upsert";
  path: string;
  rkey: string;
  meta?: SyncedItemMeta;
}

async function detectPendingConfigChanges(ctx: SyncPluginContext): Promise<void> {
  if (!ctx.settings.syncConfigFiles) {
    return;
  }

  const modifiedConfigFiles = await getConfigFilesToSync(
    ctx.app.vault,
    ctx.settings.lastSyncedAt,
    ctx.settings.ignorePatterns
  );

  for (const configPath of modifiedConfigFiles) {
    if (ctx.settings.operations[configPath]) {
      continue;
    }
    const existing = findSyncedByPath(ctx.settings.syncedIndex, configPath);
    ctx.settings.operations[configPath] = existing ? "modify" : "create";
  }

  for (const meta of Object.values(ctx.settings.syncedIndex)) {
    if (!meta.isConfig) continue;
    const normPath = normalizePath(meta.path);
    if (
      shouldIgnorePath(
        normPath,
        ctx.settings.ignorePatterns,
        ctx.app.vault.configDir,
        true
      )
    ) {
      continue;
    }
    const exists = await ctx.app.vault.adapter.exists(normPath);
    if (!exists && !ctx.settings.operations[normPath]) {
      ctx.settings.operations[normPath] = "delete";
    }
  }
}

export async function push(
  ctx: SyncPluginContext,
  options?: { skipConfirmation?: boolean }
): Promise<boolean> {
  if (!ctx.auth.isAuthenticated()) {
    if (!options?.skipConfirmation) {
      new Notice("Please sign in to ATProto before pushing.");
    }
    return false;
  }

  if (ctx.syncing) {
    return false;
  }

  // 1. Ensure space exists, verify E2EE keys if enabled & reconcile offline changes
  await ensureResolvedSpace(ctx);
  const e2ee = await resolveActiveE2eeKeys(ctx);
  const localPaths = collectLocalVaultPaths(ctx);
  reconcileOfflineChanges(
    ctx.settings.operations,
    ctx.settings.syncedIndex,
    localPaths,
    ctx.app.vault.configDir,
    {
      observedDeletesOnly: ctx.settings.observedDeletesOnly,
      renamedRkeys: ctx.settings.renamedRkeys
    }
  );
  await detectPendingConfigChanges(ctx);

  if (Object.keys(ctx.settings.operations).length === 0) {
    if (!options?.skipConfirmation) {
      new Notice("No local changes to push.");
    }
    return true;
  }

  // 2. Ask user confirmation unless skipped
  if (!options?.skipConfirmation) {
    const confirmed = await ConfirmPushModal.prompt(ctx);
    if (!confirmed) {
      return false;
    }
    if (Object.keys(ctx.settings.operations).length === 0) {
      return true;
    }
  }

  if (!ctx.startSync()) {
    return false;
  }

  const syncNotice = new Notice("Syncing (0%)", 0);

  try {
    // 3. Pull first to incorporate remote changes and resolve conflicts
    await pull(ctx, { silenceNotices: true });

    const opsEntries = Object.entries(ctx.settings.operations);
    if (opsEntries.length === 0) {
      await ctx.endSync(syncNotice);
      return true;
    }

    const configDir = ctx.app.vault.configDir;
    const ignorePatterns = ctx.settings.ignorePatterns;
    const syncConfigFiles = ctx.settings.syncConfigFiles;

    const deletePaths: string[] = [];
    const folderPaths: string[] = [];
    const filePaths: string[] = [];
    const processedPaths = new Set<string>();

    // 4. Classify pending operations
    for (const [rawPath, op] of opsEntries) {
      const normPath = normalizePath(rawPath);
      if (
        shouldIgnorePath(normPath, ignorePatterns, configDir, syncConfigFiles)
      ) {
        delete ctx.settings.operations[rawPath];
        continue;
      }

      processedPaths.add(rawPath);

      if (op === "delete") {
        deletePaths.push(normPath);
        continue;
      }

      const abstract = ctx.app.vault.getAbstractFileByPath(normPath);
      if (abstract instanceof TFolder) {
        folderPaths.push(normPath);
      } else if (abstract) {
        filePaths.push(normPath);
      } else if (isConfigPath(normPath, configDir)) {
        const stat = await ctx.app.vault.adapter.stat(normPath);
        if (stat?.type === "folder") {
          folderPaths.push(normPath);
        } else if (stat?.type === "file") {
          filePaths.push(normPath);
        } else {
          delete ctx.settings.operations[rawPath];
        }
      } else {
        delete ctx.settings.operations[rawPath];
      }
    }

    syncNotice.setMessage("Syncing (25%)");

    // 5. Build SpaceWriteOp[]
    const writes: SpaceWriteOp[] = [];
    const tracking: PendingWriteTracking[] = [];

    // 5a. Deletes
    for (const delPath of deletePaths) {
      const existing = findSyncedByPath(ctx.settings.syncedIndex, delPath);
      if (!existing) {
        continue;
      }
      writes.push({
        $type: "com.atproto.space.applyWrites#delete",
        collection: existing.collection,
        rkey: existing.rkey
      });
      tracking.push({
        action: "delete",
        path: delPath,
        rkey: existing.rkey
      });
    }

    // 5b. Folders (sorted by depth ascending)
    const renamedRkeys = ctx.settings.renamedRkeys ?? {};
    const folderBatches = foldersToBatches(folderPaths);
    for (const batch of folderBatches) {
      for (const folderPath of batch) {
        const isConfig = isConfigPath(folderPath, configDir);
        const renamedTid = renamedRkeys[folderPath];
        const existingByPath = renamedTid
          ? ctx.settings.syncedIndex[renamedTid]
          : findSyncedByPath(ctx.settings.syncedIndex, folderPath);

        const matchesMode = (meta: SyncedItemMeta | undefined): boolean => {
          if (!meta) return false;
          if (isTid(meta.rkey)) return true;
          return e2ee ? meta.rkey.startsWith("de-") : meta.rkey.startsWith("d-");
        };

        const targetRkey =
          renamedTid && isTid(renamedTid)
            ? renamedTid
            : matchesMode(existingByPath)
              ? existingByPath!.rkey
              : mintTid();

        const { rkey, record } = await encodeFolderToRecord(
          folderPath,
          isConfig,
          e2ee,
          targetRkey
        );
        const existingAtTarget = ctx.settings.syncedIndex[rkey];

        writes.push({
          $type: existingAtTarget
            ? "com.atproto.space.applyWrites#update"
            : "com.atproto.space.applyWrites#create",
          collection: FOLDER_COLLECTION_NSID,
          rkey,
          value: record as unknown as Record<string, unknown>
        });
        tracking.push({
          action: "upsert",
          path: folderPath,
          rkey,
          meta: {
            path: folderPath,
            kind: "folder",
            collection: FOLDER_COLLECTION_NSID,
            rkey,
            cid: existingAtTarget?.cid ?? "",
            isConfig
          }
        });

        // If migrating from a legacy path-hashed rkey to a new rkey, delete old rkey
        if (existingByPath && existingByPath.rkey !== rkey) {
          writes.push({
            $type: "com.atproto.space.applyWrites#delete",
            collection: existingByPath.collection,
            rkey: existingByPath.rkey
          });
          tracking.push({
            action: "delete",
            path: folderPath,
            rkey: existingByPath.rkey
          });
        }
      }
    }

    // 5c. Files (encode + upload blobs concurrently)
    const totalFiles = filePaths.length;
    let encodedCount = 0;

    const preparedFiles = await batchAsync(
      filePaths.map((filePath) => async () => {
        const localData = await readLocalFileBytes(ctx, filePath);
        if (!localData) {
          encodedCount += 1;
          syncNotice.setMessage(getSyncMessage(25, 75, encodedCount, totalFiles));
          return null;
        }

        const isConfig = isConfigPath(filePath, configDir);
        const renamedTid = renamedRkeys[filePath];
        const existingByPath = renamedTid
          ? ctx.settings.syncedIndex[renamedTid]
          : findSyncedByPath(ctx.settings.syncedIndex, filePath);

        const matchesMode = (meta: SyncedItemMeta | undefined): boolean => {
          if (!meta) return false;
          if (isTid(meta.rkey)) return true;
          return e2ee ? meta.rkey.startsWith("fe-") : meta.rkey.startsWith("f-");
        };

        const targetRkey =
          renamedTid && isTid(renamedTid)
            ? renamedTid
            : matchesMode(existingByPath)
              ? existingByPath!.rkey
              : mintTid();

        const existingAtTarget = ctx.settings.syncedIndex[targetRkey];

        const encoded = await encodeFileToRecord({
          path: filePath,
          bytes: localData.bytes,
          mtime: localData.mtime,
          isConfig,
          uploadBlob: (data, mimeType) => ctx.space.uploadBlob(data, mimeType),
          existingMeta: existingAtTarget,
          e2ee,
          rkey: targetRkey
        });

        encodedCount += 1;
        syncNotice.setMessage(getSyncMessage(25, 75, encodedCount, totalFiles));

        // No-op optimization: skip only if contentHash, path, AND rkey are all unchanged
        if (
          existingAtTarget &&
          existingAtTarget.contentHash === encoded.contentHash &&
          normalizePath(existingAtTarget.path) === normalizePath(filePath) &&
          (!existingByPath || existingByPath.rkey === encoded.rkey)
        ) {
          return null;
        }

        const rkey = encoded.rkey;
        const baseContent = extractInlineText(filePath, localData.bytes);
        const ops: SpaceWriteOp[] = [
          {
            $type: existingAtTarget
              ? "com.atproto.space.applyWrites#update"
              : "com.atproto.space.applyWrites#create",
            collection: FILE_COLLECTION_NSID,
            rkey,
            value: encoded.record as unknown as Record<string, unknown>
          }
        ];
        const tracks: PendingWriteTracking[] = [
          {
            action: "upsert",
            path: filePath,
            rkey,
            meta: {
              path: filePath,
              kind: "file",
              collection: FILE_COLLECTION_NSID,
              rkey,
              cid: existingAtTarget?.cid ?? "",
              contentHash: encoded.contentHash,
              blobCid: encoded.blobCid,
              blobSize: encoded.blobSize,
              size: localData.bytes.byteLength,
              mtime: Math.trunc(localData.mtime),
              isConfig,
              ...(baseContent !== undefined ? { baseContent } : {})
            }
          }
        ];

        // If switching from a legacy path-hashed rkey to a new rkey, delete old rkey
        if (existingByPath && existingByPath.rkey !== rkey) {
          ops.push({
            $type: "com.atproto.space.applyWrites#delete",
            collection: existingByPath.collection,
            rkey: existingByPath.rkey
          });
          tracks.push({
            action: "delete",
            path: filePath,
            rkey: existingByPath.rkey
          });
        }

        return { ops, tracks };
      }),
      6
    );

    for (const item of preparedFiles) {
      if (item) {
        writes.push(...item.ops);
        tracking.push(...item.tracks);
      }
    }

    syncNotice.setMessage("Syncing (85%)");

    // 6. Submit writes in batches via spaceClient
    if (writes.length > 0) {
      const results = await ctx.space.applyWrites(writes);
      for (let i = 0; i < tracking.length; i++) {
        const entry = tracking[i];
        const res = results[i];
        if (entry.action === "delete") {
          delete ctx.settings.syncedIndex[entry.rkey];
        } else if (entry.meta) {
          ctx.settings.syncedIndex[entry.rkey] = {
            ...entry.meta,
            cid: res?.cid ?? entry.meta.cid
          };
        }
      }
    }

    // 7. Clear processed operations & TID rename tracking, advance commit rev
    for (const p of processedPaths) {
      delete ctx.settings.operations[p];
      if (ctx.settings.renamedRkeys) {
        delete ctx.settings.renamedRkeys[normalizePath(p)];
      }
    }

    const latestCommit = await ctx.space.getLatestCommit();
    await ctx.endSync(syncNotice, latestCommit);

    if (!options?.skipConfirmation) {
      new Notice("Pushed changes to ATProto Space.");
    }
    return true;
  } catch (err) {
    ctx.abortSync(syncNotice);
    throw err;
  }
}
