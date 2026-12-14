import { TFile, TFolder, normalizePath } from "obsidian";
import { importCachedVaultKeys, type VaultCryptoKeys } from "../atproto/e2ee";
import { buildSpaceUri, sanitizeSpaceKey } from "../atproto/recordCodec";
import {
  E2EE_META_RKEY,
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  META_COLLECTION_NSID,
  SPACE_TYPE_NSID,
  SpaceCommit,
  SyncedItemMeta,
  VaultE2eeMetaRecord,
  VaultFileRecord,
  VaultFolderRecord
} from "../types";
import { SyncPluginContext } from "./context";
import { isConfigPath, shouldIgnorePath } from "./operations";

export async function ensureResolvedSpace(ctx: SyncPluginContext): Promise<string> {
  const resolvedKey =
    ctx.settings.spaceKey.trim() || sanitizeSpaceKey(ctx.app.vault.getName());
  const spaceUri = await ctx.space.ensureSpace(
    ctx.settings.spaceType,
    resolvedKey
  );
  if (
    ctx.settings.spaceKey !== resolvedKey ||
    ctx.settings.spaceUri !== spaceUri
  ) {
    ctx.settings.spaceKey = resolvedKey;
    ctx.settings.spaceUri = spaceUri;
  }
  return spaceUri;
}

export type PostSignInResult =
  | { status: "no-space" }
  | { status: "needs-unlock"; spaceUri: string }
  | { status: "pulled"; spaceUri: string };

/**
 * Runs immediately after signing in on any auth path:
 * - Checks whether the vault's remote ATProto Space already exists.
 * - If it has an E2EE metadata header, enables E2EE locally and prompts to unlock
 *   (unless keys for this exact Space are already unlocked).
 * - If it exists and is not encrypted (or is already unlocked), triggers an initial pull.
 */
export async function handlePostSignIn(
  ctx: SyncPluginContext,
  options: {
    pullRemote: () => Promise<void>;
    onNeedsUnlock?: (spaceUri: string) => void;
  }
): Promise<PostSignInResult> {
  if (!ctx.auth.isAuthenticated() || !ctx.settings.did) {
    return { status: "no-space" };
  }

  const spaceType = ctx.settings.spaceType.trim() || SPACE_TYPE_NSID;
  const spaceKey =
    ctx.settings.spaceKey.trim() || sanitizeSpaceKey(ctx.app.vault.getName());
  const spaceUri =
    ctx.settings.spaceUri.trim() ||
    buildSpaceUri(ctx.settings.did, spaceType, spaceKey);

  const existingSpace = await ctx.space.getSpace(spaceUri);
  if (!existingSpace) {
    return { status: "no-space" };
  }

  ctx.settings.spaceType = spaceType;
  ctx.settings.spaceKey = spaceKey;
  ctx.settings.spaceUri = spaceUri;

  const e2eeMeta = await ctx.space.getRecord<VaultE2eeMetaRecord>(
    META_COLLECTION_NSID,
    E2EE_META_RKEY,
    spaceUri
  );

  if (e2eeMeta?.value) {
    ctx.settings.e2eeEnabled = true;
    ctx.settings.e2eeSalt = e2eeMeta.value.salt;
    ctx.settings.e2eeIterations = e2eeMeta.value.iterations;

    let unlocked =
      Boolean(ctx.e2eeKeys) && ctx.e2eeKeys?.spaceUri === spaceUri;
    if (
      !unlocked &&
      ctx.settings.e2eeRememberKey &&
      ctx.settings.e2eeKeyCache &&
      ctx.settings.e2eeKeyCache.spaceUri === spaceUri
    ) {
      try {
        ctx.e2eeKeys = await importCachedVaultKeys(ctx.settings.e2eeKeyCache);
        unlocked = true;
      } catch {
        ctx.e2eeKeys = null;
        ctx.settings.e2eeKeyCache = undefined;
      }
    }

    if (!unlocked) {
      if (ctx.e2eeKeys && ctx.e2eeKeys.spaceUri !== spaceUri) {
        ctx.e2eeKeys = null;
      }
      if (
        ctx.settings.e2eeKeyCache &&
        ctx.settings.e2eeKeyCache.spaceUri !== spaceUri
      ) {
        ctx.settings.e2eeKeyCache = undefined;
      }
      await ctx.saveSettings();
      ctx.updateStatusBar();
      options.onNeedsUnlock?.(spaceUri);
      return { status: "needs-unlock", spaceUri };
    }
  }

  await ctx.saveSettings();
  ctx.updateStatusBar();
  await options.pullRemote();
  return { status: "pulled", spaceUri };
}

export async function resolveActiveE2eeKeys(
  ctx: SyncPluginContext
): Promise<VaultCryptoKeys | undefined> {
  if (!ctx.settings.e2eeEnabled) {
    return undefined;
  }
  const spaceUri = ctx.settings.spaceUri || ctx.auth.getSpaceUri();
  if (ctx.e2eeKeys && (!spaceUri || ctx.e2eeKeys.spaceUri === spaceUri)) {
    return ctx.e2eeKeys;
  }
  if (
    ctx.settings.e2eeRememberKey &&
    ctx.settings.e2eeKeyCache &&
    (!spaceUri || ctx.settings.e2eeKeyCache.spaceUri === spaceUri)
  ) {
    const imported = await importCachedVaultKeys(ctx.settings.e2eeKeyCache);
    ctx.e2eeKeys = imported;
    return imported;
  }
  throw new Error(
    "End-to-end encryption is locked. Open Settings → ATProto Spaces Sync and enter your passphrase to unlock."
  );
}

export function collectLocalVaultPaths(
  ctx: SyncPluginContext
): Map<string, "file" | "folder"> {
  const localPaths = new Map<string, "file" | "folder">();
  const configDir = ctx.app.vault.configDir;
  for (const item of ctx.app.vault.getAllLoadedFiles()) {
    if (item instanceof TFolder && item.isRoot()) {
      continue;
    }
    const norm = normalizePath(item.path);
    if (!norm || norm === "/") {
      continue;
    }
    if (
      shouldIgnorePath(
        norm,
        ctx.settings.ignorePatterns,
        configDir,
        ctx.settings.syncConfigFiles
      )
    ) {
      continue;
    }
    localPaths.set(norm, item instanceof TFolder ? "folder" : "file");
  }
  return localPaths;
}

export async function existsLocally(
  ctx: SyncPluginContext,
  path: string
): Promise<boolean> {
  const norm = normalizePath(path);
  if (ctx.app.vault.getAbstractFileByPath(norm) !== null) {
    return true;
  }
  if (isConfigPath(norm, ctx.app.vault.configDir)) {
    return await ctx.app.vault.adapter.exists(norm);
  }
  return false;
}

export async function readLocalFileBytes(
  ctx: SyncPluginContext,
  path: string
): Promise<{ bytes: Uint8Array; mtime: number } | null> {
  const norm = normalizePath(path);
  const abstract = ctx.app.vault.getAbstractFileByPath(norm);
  if (abstract instanceof TFile) {
    const buf = await ctx.app.vault.readBinary(abstract);
    return {
      bytes: new Uint8Array(buf),
      mtime: abstract.stat.mtime
    };
  }

  if (isConfigPath(norm, ctx.app.vault.configDir)) {
    if (await ctx.app.vault.adapter.exists(norm)) {
      const buf = await ctx.app.vault.adapter.readBinary(norm);
      const stat = await ctx.app.vault.adapter.stat(norm);
      return {
        bytes: new Uint8Array(buf),
        mtime: stat?.mtime ?? Date.now()
      };
    }
  }

  return null;
}

export function formatCommitData(data: SpaceCommit["data"] | undefined): string {
  if (!data) return "";
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) {
    return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  if (typeof data === "object" && "$bytes" in data && typeof data.$bytes === "string") {
    return data.$bytes;
  }
  return "";
}

export function updateCommitState(
  ctx: SyncPluginContext,
  commit: SpaceCommit | null | undefined
): void {
  if (!commit) return;
  if (commit.rev) {
    ctx.settings.lastRepoRev = commit.rev;
  }
  const formatted = formatCommitData(commit.data);
  if (formatted) {
    ctx.settings.lastCommitData = formatted;
  }
}

export function buildFileSyncedMeta(
  rkey: string,
  cid: string,
  record: VaultFileRecord,
  extra?: {
    baseContent?: string;
    deferred?: boolean;
  }
): SyncedItemMeta {
  return {
    path: normalizePath(record.path),
    kind: "file",
    collection: FILE_COLLECTION_NSID,
    rkey,
    cid,
    contentHash: record.contentHash,
    blobCid: record.blob?.ref.$link,
    blobSize: record.blob?.size,
    size: record.size,
    mtime: record.mtime,
    isConfig: Boolean(record.isConfig),
    ...(extra?.baseContent !== undefined
      ? { baseContent: extra.baseContent }
      : {}),
    ...(extra?.deferred ? { deferred: true } : {})
  };
}

export function buildFolderSyncedMeta(
  rkey: string,
  cid: string,
  record: VaultFolderRecord
): SyncedItemMeta {
  return {
    path: normalizePath(record.path),
    kind: "folder",
    collection: FOLDER_COLLECTION_NSID,
    rkey,
    cid,
    isConfig: Boolean(record.isConfig)
  };
}
