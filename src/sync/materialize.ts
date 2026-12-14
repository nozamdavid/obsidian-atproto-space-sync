import { Notice, normalizePath } from "obsidian";
import {
  decodeFileRecordMeta,
  decodeRecordToBytes,
  extractInlineText
} from "../atproto/recordCodec";
import { VaultFileRecord } from "../types";
import { SyncPluginContext } from "./context";
import {
  buildFileSyncedMeta,
  ensureResolvedSpace,
  resolveActiveE2eeKeys
} from "./helpers";
import { batchAsync } from "./operations";
import { matchDeferredReferences } from "./references";

/**
 * Downloads (and decrypts if E2EE) a single deferred remote attachment onto disk.
 */
export async function materializeDeferredByRkey(
  ctx: SyncPluginContext,
  rkey: string,
  options?: { silenceNotices?: boolean }
): Promise<boolean> {
  const meta = ctx.settings.syncedIndex[rkey];
  if (!meta || !meta.deferred || meta.kind !== "file") {
    return false;
  }
  if (!ctx.auth.isAuthenticated()) {
    return false;
  }

  await ensureResolvedSpace(ctx);
  const e2ee = await resolveActiveE2eeKeys(ctx);

  const remote = await ctx.space.getRecord<VaultFileRecord>(
    meta.collection,
    meta.rkey
  );
  if (!remote?.value) {
    return false;
  }

  const hydrated = await decodeFileRecordMeta(remote.value, meta.rkey, e2ee);
  const bytes = await decodeRecordToBytes(
    hydrated,
    (blobCid) => ctx.space.getBlob(blobCid),
    { rkey: meta.rkey, e2ee }
  );
  const normPath = normalizePath(hydrated.path || meta.path);
  await ctx.upsertFile(normPath, bytes, hydrated.mtime);

  const baseContent = extractInlineText(normPath, new Uint8Array(bytes));
  ctx.settings.syncedIndex[rkey] = buildFileSyncedMeta(
    meta.rkey,
    remote.cid,
    hydrated,
    { baseContent, deferred: false }
  );
  delete ctx.settings.operations[normPath];
  await ctx.saveSettings();

  if (!options?.silenceNotices) {
    new Notice(`Downloaded attachment: ${normPath}`);
  }
  return true;
}

/**
 * Scans an opened Markdown note for references to deferred attachments and
 * downloads only the referenced attachments on demand.
 */
export async function materializeReferencedAttachments(
  ctx: SyncPluginContext,
  notePath: string,
  markdown: string,
  options?: { silenceNotices?: boolean }
): Promise<string[]> {
  const deferredByPath = new Map<string, string>();
  for (const [rkey, meta] of Object.entries(ctx.settings.syncedIndex)) {
    if (meta.deferred && meta.kind === "file") {
      deferredByPath.set(normalizePath(meta.path), rkey);
    }
  }
  if (deferredByPath.size === 0) {
    return [];
  }

  const matchedPaths = matchDeferredReferences(
    notePath,
    markdown,
    deferredByPath.keys()
  );
  if (matchedPaths.length === 0) {
    return [];
  }

  const materialized: string[] = [];
  await batchAsync(
    matchedPaths.map((targetPath) => async () => {
      const rkey = deferredByPath.get(normalizePath(targetPath));
      if (!rkey) return;
      const ok = await materializeDeferredByRkey(ctx, rkey, options);
      if (ok) {
        materialized.push(targetPath);
      }
    }),
    3
  );
  return materialized;
}

/**
 * Downloads all deferred attachments in the Space onto disk.
 */
export async function materializeAllDeferred(
  ctx: SyncPluginContext,
  options?: { silenceNotices?: boolean }
): Promise<number> {
  const deferredRkeys = Object.values(ctx.settings.syncedIndex)
    .filter((m) => m.deferred && m.kind === "file")
    .map((m) => m.rkey);

  if (deferredRkeys.length === 0) {
    if (!options?.silenceNotices) {
      new Notice("No deferred attachments to download.");
    }
    return 0;
  }

  const notice = options?.silenceNotices
    ? undefined
    : new Notice(`Downloading ${deferredRkeys.length} deferred attachment(s)...`, 0);

  let count = 0;
  try {
    await batchAsync(
      deferredRkeys.map((rkey) => async () => {
        const ok = await materializeDeferredByRkey(ctx, rkey, {
          silenceNotices: true
        });
        if (ok) {
          count += 1;
          notice?.setMessage(
            `Downloaded ${count}/${deferredRkeys.length} deferred attachment(s)...`
          );
        }
      }),
      3
    );
  } finally {
    notice?.hide();
  }

  if (!options?.silenceNotices) {
    new Notice(`Downloaded ${count} deferred attachment(s).`);
  }
  return count;
}
