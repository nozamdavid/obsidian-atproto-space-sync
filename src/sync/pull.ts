import { Notice, normalizePath } from "obsidian";
import {
  decodeFileRecordMeta,
  decodeFolderRecordMeta,
  decodeRecordToBytes,
  extractInlineText,
  sha256Hex
} from "../atproto/recordCodec";
import {
  ConflictRecord,
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  META_COLLECTION_NSID,
  SpaceCommit,
  SpaceOpEntry,
  SpaceRecordEntry,
  SyncedItemMeta,
  VaultFileRecord,
  VaultFolderRecord,
  VaultSpaceRecord
} from "../types";
import { SyncPluginContext } from "./context";
import {
  buildFileSyncedMeta,
  buildFolderSyncedMeta,
  collectLocalVaultPaths,
  ensureResolvedSpace,
  existsLocally,
  readLocalFileBytes,
  resolveActiveE2eeKeys,
  updateCommitState
} from "./helpers";
import { merge3 } from "./merge";
import {
  batchAsync,
  buildConflictCopyPath,
  foldersToBatches,
  getSyncMessage,
  reconcileOfflineChanges,
  shouldIgnorePath
} from "./operations";

interface RemoteFolderUpsert {
  rkey: string;
  cid: string;
  record: VaultFolderRecord;
}

interface RemoteFileUpsert {
  rkey: string;
  cid: string;
  record: VaultFileRecord;
}

const MAX_RECENT_CONFLICTS = 50;

function appendConflict(ctx: SyncPluginContext, conflict: ConflictRecord): void {
  ctx.settings.recentConflicts.unshift(conflict);
  if (ctx.settings.recentConflicts.length > MAX_RECENT_CONFLICTS) {
    ctx.settings.recentConflicts.length = MAX_RECENT_CONFLICTS;
  }
}

function hasPendingChildWork(
  folderPath: string,
  operations: Record<string, string>
): boolean {
  const prefix = `${normalizePath(folderPath)}/`;
  for (const [opPath, op] of Object.entries(operations)) {
    if (
      (op === "create" || op === "modify") &&
      normalizePath(opPath).startsWith(prefix)
    ) {
      return true;
    }
  }
  return false;
}

export async function pull(
  ctx: SyncPluginContext,
  options?: {
    silenceNotices?: boolean;
    forceFullSync?: boolean;
    onChangesDetected?: () => void;
  }
): Promise<boolean> {
  if (!ctx.auth.isAuthenticated()) {
    if (!options?.silenceNotices) {
      new Notice("Please sign in to ATProto before syncing.");
    }
    return false;
  }

  const ownSync = !ctx.syncing;
  let syncNotice: Notice | undefined;

  if (ownSync) {
    if (!ctx.startSync()) {
      return false;
    }
    if (!options?.silenceNotices) {
      syncNotice = new Notice("Syncing (0%)", 0);
    }
  }

  try {
    // 1. Ensure space exists & resolve optional E2EE keys
    await ensureResolvedSpace(ctx);
    const e2ee = await resolveActiveE2eeKeys(ctx);

    // 2. Reconcile offline local changes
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

    const configDir = ctx.app.vault.configDir;
    const ignorePatterns = ctx.settings.ignorePatterns;
    const syncConfigFiles = ctx.settings.syncConfigFiles;

    const remoteDeletes: SyncedItemMeta[] = [];
    const remoteFolderUpserts: RemoteFolderUpsert[] = [];
    const remoteFileUpserts: RemoteFileUpsert[] = [];
    let latestCommit: SpaceCommit | null = null;

    // 3. Incremental vs Full sync
    let incrementalResult: { ops: SpaceOpEntry[]; commit: SpaceCommit } | null = null;
    if (!options?.forceFullSync && ctx.settings.lastRepoRev) {
      incrementalResult = await ctx.space.listRepoOps({
        since: ctx.settings.lastRepoRev
      });
    }

    if (incrementalResult !== null) {
      latestCommit = incrementalResult.commit;

      // Coalesce ops in order per (collection, rkey)
      const coalesced = new Map<string, SpaceOpEntry>();
      for (const op of incrementalResult.ops) {
        coalesced.set(`${op.collection}:${op.rkey}`, op);
      }

      for (const op of coalesced.values()) {
        if (op.collection === META_COLLECTION_NSID) {
          continue;
        }
        if (op.cid === null) {
          const existing = ctx.settings.syncedIndex[op.rkey];
          if (existing) {
            if (existing.isConfig && !syncConfigFiles) {
              continue;
            }
            remoteDeletes.push(existing);
          }
          continue;
        }

        let cid = op.cid;
        let value = op.value as VaultSpaceRecord | undefined;
        if (!value) {
          const fetched = await ctx.space.getRecord<VaultSpaceRecord>(
            op.collection,
            op.rkey
          );
          if (!fetched) {
            const existing = ctx.settings.syncedIndex[op.rkey];
            if (existing && !(existing.isConfig && !syncConfigFiles)) {
              remoteDeletes.push(existing);
            }
            continue;
          }
          cid = fetched.cid;
          value = fetched.value;
        }

        if (op.collection === FOLDER_COLLECTION_NSID) {
          const hydrated = await decodeFolderRecordMeta(
            value as VaultFolderRecord,
            op.rkey,
            e2ee
          );
          const normPath = normalizePath(hydrated.path);
          if (shouldIgnorePath(normPath, ignorePatterns, configDir, syncConfigFiles)) {
            continue;
          }
          const existing = ctx.settings.syncedIndex[op.rkey];
          const existsLocal = await existsLocally(ctx, normPath);
          if (existing && existing.cid === cid && existsLocal) {
            continue;
          }
          remoteFolderUpserts.push({
            rkey: op.rkey,
            cid,
            record: hydrated
          });
        } else if (op.collection === FILE_COLLECTION_NSID) {
          const hydrated = await decodeFileRecordMeta(
            value as VaultFileRecord,
            op.rkey,
            e2ee
          );
          const normPath = normalizePath(hydrated.path);
          if (shouldIgnorePath(normPath, ignorePatterns, configDir, syncConfigFiles)) {
            continue;
          }
          const existing = ctx.settings.syncedIndex[op.rkey];
          const existsLocal = await existsLocally(ctx, normPath);
          if (existing && existing.cid === cid && (existsLocal || existing.deferred)) {
            continue;
          }
          remoteFileUpserts.push({
            rkey: op.rkey,
            cid,
            record: hydrated
          });
        }
      }
    } else {
      // Full sync via listRecords() + getLatestCommit()
      const entries = await ctx.space.listRecords<VaultSpaceRecord>();
      latestCommit = await ctx.space.getLatestCommit();

      const remoteByRkey = new Map<string, SpaceRecordEntry<VaultSpaceRecord>>();
      for (const entry of entries) {
        remoteByRkey.set(entry.rkey, entry);
      }

      for (const [rkey, meta] of Object.entries(ctx.settings.syncedIndex)) {
        if (!remoteByRkey.has(rkey)) {
          if (meta.isConfig && !syncConfigFiles) {
            continue;
          }
          remoteDeletes.push(meta);
        }
      }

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
          const hydrated = await decodeFolderRecordMeta(
            value as VaultFolderRecord,
            entry.rkey,
            e2ee
          );
          const normPath = normalizePath(hydrated.path);
          if (shouldIgnorePath(normPath, ignorePatterns, configDir, syncConfigFiles)) {
            continue;
          }
          const existing = ctx.settings.syncedIndex[entry.rkey];
          const existsLocal = await existsLocally(ctx, normPath);
          const isPendingLocalDelete = ctx.settings.operations[normPath] === "delete";
          if (
            existing &&
            existing.cid === cid &&
            (existsLocal || (!options?.forceFullSync && isPendingLocalDelete))
          ) {
            continue;
          }
          remoteFolderUpserts.push({
            rkey: entry.rkey,
            cid,
            record: hydrated
          });
        } else if (entry.collection === FILE_COLLECTION_NSID) {
          const hydrated = await decodeFileRecordMeta(
            value as VaultFileRecord,
            entry.rkey,
            e2ee
          );
          const normPath = normalizePath(hydrated.path);
          if (shouldIgnorePath(normPath, ignorePatterns, configDir, syncConfigFiles)) {
            continue;
          }
          const existing = ctx.settings.syncedIndex[entry.rkey];
          const existsLocal = await existsLocally(ctx, normPath);
          const isPendingLocalDelete = ctx.settings.operations[normPath] === "delete";
          if (
            existing &&
            existing.cid === cid &&
            (existsLocal ||
              existing.deferred ||
              (!options?.forceFullSync && isPendingLocalDelete))
          ) {
            continue;
          }
          remoteFileUpserts.push({
            rkey: entry.rkey,
            cid,
            record: hydrated
          });
        }
      }
    }

    syncNotice?.setMessage("Syncing (25%)");

    // 4. Apply remote deletions safely
    const pathsToDelete: string[] = [];
    for (const meta of remoteDeletes) {
      const normPath = normalizePath(meta.path);
      const localOp = ctx.settings.operations[normPath];

      if (
        localOp === "modify" ||
        localOp === "create" ||
        (meta.kind === "folder" && hasPendingChildWork(normPath, ctx.settings.operations))
      ) {
        // Preserve locally modified/created item by re-marking it as a local create
        ctx.settings.operations[normPath] = "create";
        delete ctx.settings.syncedIndex[meta.rkey];
        continue;
      }

      pathsToDelete.push(normPath);
      delete ctx.settings.syncedIndex[meta.rkey];
      delete ctx.settings.operations[normPath];
    }

    if (pathsToDelete.length > 0) {
      await ctx.deleteFilesMinimumOperations(pathsToDelete);
    }

    syncNotice?.setMessage("Syncing (40%)");

    // 5. Create remote folders in depth order
    if (remoteFolderUpserts.length > 0) {
      const pathMap = new Map<string, RemoteFolderUpsert>();
      for (const item of remoteFolderUpserts) {
        pathMap.set(normalizePath(item.record.path), item);
      }
      const batches = foldersToBatches(Array.from(pathMap.keys()));

      for (const batch of batches) {
        for (const folderPath of batch) {
          const item = pathMap.get(folderPath);
          if (!item) continue;

          const localOp = ctx.settings.operations[folderPath];
          const existsLocal = await existsLocally(ctx, folderPath);

          if (!existsLocal && localOp !== "delete") {
            await ctx.createFolder(folderPath);
          }

          ctx.settings.syncedIndex[item.rkey] = buildFolderSyncedMeta(
            item.rkey,
            item.cid,
            item.record
          );

          if (localOp === "create") {
            delete ctx.settings.operations[folderPath];
          }
        }
      }
    }

    // 6. Apply remote file upserts concurrently
    const totalFiles = remoteFileUpserts.length;
    let completedFiles = 0;

    if (
      remoteDeletes.length > 0 ||
      remoteFolderUpserts.length > 0 ||
      remoteFileUpserts.length > 0
    ) {
      options?.onChangesDetected?.();
    }

    await batchAsync(
      remoteFileUpserts.map(({ rkey, cid, record }) => async () => {
        const normPath = normalizePath(record.path);
        const prevMeta = ctx.settings.syncedIndex[rkey];

        // Handle remote TID rename: same permanent rkey moved from prevMeta.path -> normPath
        if (prevMeta && normalizePath(prevMeta.path) !== normPath) {
          const oldPath = normalizePath(prevMeta.path);
          const oldExists = await existsLocally(ctx, oldPath);
          const newExists = await existsLocally(ctx, normPath);
          const oldOp = ctx.settings.operations[oldPath];
          if (oldExists && !newExists && !oldOp) {
            if (ctx.renameFile) {
              await ctx.renameFile(oldPath, normPath);
            } else {
              const oldData = await readLocalFileBytes(ctx, oldPath);
              if (oldData) {
                await ctx.upsertFile(normPath, oldData.bytes.buffer.slice(oldData.bytes.byteOffset, oldData.bytes.byteOffset + oldData.bytes.byteLength) as ArrayBuffer, oldData.mtime);
                await ctx.deleteFile(oldPath);
              }
            }
            delete ctx.settings.operations[oldPath];
          }
        }

        const localData = await readLocalFileBytes(ctx, normPath);
        const localOp = ctx.settings.operations[normPath];

        const isLargeRemoteBlob =
          ctx.settings.lazyAttachmentsEnabled &&
          (record.encoding === "blob" || record.encoding === "e2ee-blob") &&
          record.size > ctx.settings.lazyAttachmentThresholdBytes;

        if (!localData) {
          // File does not exist locally
          if (localOp === "delete" && ctx.settings.conflictStrategy === "keep-local") {
            // Keep local deletion pending; update syncedIndex cid so next push can delete
            ctx.settings.syncedIndex[rkey] = buildFileSyncedMeta(rkey, cid, record, {
              baseContent: prevMeta?.baseContent
            });
          } else if (isLargeRemoteBlob && localOp !== "delete") {
            // Defer downloading large remote attachment until a note referencing it is opened
            ctx.settings.syncedIndex[rkey] = buildFileSyncedMeta(rkey, cid, record, {
              deferred: true
            });
            delete ctx.settings.operations[normPath];
          } else {
            const remoteBytes = await decodeRecordToBytes(
              record,
              (blobCid) => ctx.space.getBlob(blobCid),
              { rkey, e2ee }
            );
            const remoteU8 = new Uint8Array(remoteBytes);
            await ctx.upsertFile(normPath, remoteBytes, record.mtime);
            ctx.settings.syncedIndex[rkey] = buildFileSyncedMeta(rkey, cid, record, {
              baseContent: extractInlineText(normPath, remoteU8)
            });
            delete ctx.settings.operations[normPath];
          }
        } else {
          const localHash = await sha256Hex(localData.bytes);

          if (localHash === record.contentHash) {
            // Identical content already on disk; no write needed
            ctx.settings.syncedIndex[rkey] = buildFileSyncedMeta(rkey, cid, record, {
              baseContent: extractInlineText(normPath, localData.bytes)
            });
            if (localOp === "create" || localOp === "modify") {
              delete ctx.settings.operations[normPath];
            }
          } else if (!localOp) {
            // No pending local change: cleanly apply remote update
            const remoteBytes = await decodeRecordToBytes(
              record,
              (blobCid) => ctx.space.getBlob(blobCid),
              { rkey, e2ee }
            );
            const remoteU8 = new Uint8Array(remoteBytes);
            await ctx.upsertFile(normPath, remoteBytes, record.mtime);
            ctx.settings.syncedIndex[rkey] = buildFileSyncedMeta(rkey, cid, record, {
              baseContent: extractInlineText(normPath, remoteU8)
            });
          } else {
            // Both local and remote differ: try clean 3-way line merge against baseContent first
            const remoteBytes = await decodeRecordToBytes(
              record,
              (blobCid) => ctx.space.getBlob(blobCid),
              { rkey, e2ee }
            );
            const remoteU8 = new Uint8Array(remoteBytes);
            const localText = extractInlineText(normPath, localData.bytes);
            const remoteText = extractInlineText(normPath, remoteU8);

            if (
              prevMeta?.baseContent !== undefined &&
              localText !== undefined &&
              remoteText !== undefined
            ) {
              const merged = merge3(prevMeta.baseContent, localText, remoteText);
              if (merged.clean) {
                const mergedMtime = Math.max(localData.mtime, record.mtime);
                await ctx.upsertFile(normPath, merged.content, mergedMtime);
                ctx.settings.syncedIndex[rkey] = buildFileSyncedMeta(
                  rkey,
                  cid,
                  record,
                  { baseContent: remoteText }
                );
                if (merged.content === remoteText) {
                  delete ctx.settings.operations[normPath];
                } else {
                  ctx.settings.operations[normPath] = "modify";
                }
                completedFiles += 1;
                syncNotice?.setMessage(
                  getSyncMessage(40, 95, completedFiles, totalFiles)
                );
                return;
              }
            }

            // Overlapping or binary conflict: fall back to configured conflict strategy
            const strategy = ctx.settings.conflictStrategy;

            if (strategy === "keep-local") {
              ctx.settings.operations[normPath] = "modify";
              ctx.settings.syncedIndex[rkey] = buildFileSyncedMeta(
                rkey,
                cid,
                record,
                { baseContent: remoteText }
              );
              appendConflict(ctx, {
                path: normPath,
                strategy,
                localHash,
                remoteHash: record.contentHash,
                detectedAt: Date.now()
              });
            } else if (strategy === "keep-remote") {
              await ctx.upsertFile(normPath, remoteBytes, record.mtime);
              delete ctx.settings.operations[normPath];
              ctx.settings.syncedIndex[rkey] = buildFileSyncedMeta(
                rkey,
                cid,
                record,
                { baseContent: remoteText }
              );
              appendConflict(ctx, {
                path: normPath,
                strategy,
                localHash,
                remoteHash: record.contentHash,
                detectedAt: Date.now()
              });
            } else {
              // keep-both (default)
              const conflictCopyPath = buildConflictCopyPath(normPath);
              await ctx.upsertFile(conflictCopyPath, remoteBytes, record.mtime);
              ctx.settings.operations[conflictCopyPath] = "create";
              ctx.settings.operations[normPath] = "modify";
              ctx.settings.syncedIndex[rkey] = buildFileSyncedMeta(
                rkey,
                cid,
                record,
                { baseContent: remoteText }
              );
              appendConflict(ctx, {
                path: normPath,
                conflictCopyPath,
                strategy,
                localHash,
                remoteHash: record.contentHash,
                detectedAt: Date.now()
              });
              if (!options?.silenceNotices) {
                new Notice(
                  `Conflict on "${normPath}": remote saved to "${conflictCopyPath}"`
                );
              }
            }
          }
        }

        completedFiles += 1;
        syncNotice?.setMessage(getSyncMessage(40, 95, completedFiles, totalFiles));
      }),
      6
    );

    // 7. Update commit state & finish
    if (ownSync) {
      await ctx.endSync(syncNotice, latestCommit);
    } else {
      updateCommitState(ctx, latestCommit);
      await ctx.saveSettings();
    }

    return true;
  } catch (err) {
    if (ownSync) {
      ctx.abortSync(syncNotice);
    }
    throw err;
  }
}
