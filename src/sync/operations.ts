import { TFolder, Vault, normalizePath } from "obsidian";
import { isTid } from "../atproto/tid";
import { LocalOperationType, SyncedItemMeta } from "../types";

export const BLACKLISTED_CONFIG_FILES = [
  "graph.json",
  "workspace.json",
  "workspace-mobile.json"
] as const;

export const WHITELISTED_PLUGIN_FILES = [
  "manifest.json",
  "styles.css",
  "main.js",
  "data.json"
] as const;

export const SELF_PLUGIN_ID = "atproto-space-sync";

function cleanPath(path: string): string {
  return normalizePath(path.trim());
}

/**
 * Converts a simple glob pattern (supporting `*`, `**`, `?`) into a RegExp.
 */
function globToRegExp(pattern: string): RegExp {
  let regexStr = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 3;
          continue;
        }
        regexStr += ".*";
        i += 2;
        continue;
      }
      regexStr += "[^/]*";
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
    i += 1;
  }
  regexStr += "$";
  return new RegExp(regexStr);
}

function matchesIgnorePattern(normPath: string, rawPattern: string): boolean {
  const trimmed = rawPattern.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return false;
  }

  const pattern = cleanPath(trimmed);
  if (!pattern) {
    return false;
  }

  // Exact match or folder prefix match (e.g. ".trash/" or ".trash")
  if (normPath === pattern || normPath.startsWith(`${pattern}/`)) {
    return true;
  }

  const hasWildcard = /[*?]/.test(pattern);
  const hasSlash = pattern.includes("/");

  if (hasWildcard) {
    const re = globToRegExp(pattern);
    if (re.test(normPath)) {
      return true;
    }
    if (!hasSlash) {
      const parts = normPath.split("/");
      const basename = parts[parts.length - 1] ?? "";
      if (re.test(basename)) {
        return true;
      }
    }
    return false;
  }

  // Literal without slash: match any path segment (e.g. ".DS_Store", "Thumbs.db")
  if (!hasSlash) {
    const parts = normPath.split("/");
    return parts.includes(pattern);
  }

  return false;
}

export function isConfigPath(path: string, configDir: string): boolean {
  const normPath = cleanPath(path);
  const normConfigDir = cleanPath(configDir);
  if (!normConfigDir) return false;
  return normPath === normConfigDir || normPath.startsWith(`${normConfigDir}/`);
}

/**
 * Determines whether a vault-relative path should be ignored during sync.
 */
export function shouldIgnorePath(
  path: string,
  ignorePatterns: string[],
  configDir: string,
  syncConfigFiles: boolean
): boolean {
  const normPath = cleanPath(path);
  if (!normPath || normPath === ".") {
    return true;
  }

  const normConfigDir = cleanPath(configDir);
  if (normConfigDir && (normPath === normConfigDir || normPath.startsWith(`${normConfigDir}/`))) {
    if (!syncConfigFiles) {
      return true;
    }

    if (normPath === normConfigDir) {
      return false;
    }

    const rel = normPath.slice(normConfigDir.length + 1);
    const parts = rel.split("/");
    const fileName = parts[parts.length - 1] ?? "";

    // Never sync our own plugin's data.json (holds OAuth/PDS tokens & sync state).
    if (rel === `plugins/${SELF_PLUGIN_ID}/data.json`) {
      return true;
    }

    // Ignore blacklisted volatile workspace/graph files inside configDir.
    if (
      parts.length === 1 &&
      (BLACKLISTED_CONFIG_FILES as readonly string[]).includes(fileName)
    ) {
      return true;
    }

    // Inside plugins/<id>/..., only allow the plugin folder itself or whitelisted plugin files.
    if (parts[0] === "plugins") {
      if (parts.length > 3) {
        return true;
      }
      if (parts.length === 3 && !(WHITELISTED_PLUGIN_FILES as readonly string[]).includes(parts[2])) {
        return true;
      }
    }
  }

  for (const pattern of ignorePatterns) {
    if (matchesIgnorePattern(normPath, pattern)) {
      return true;
    }
  }

  return false;
}

/**
 * Records a local create event with Google-Drive-Sync-style operation coalescing.
 */
export function recordCreate(
  ops: Record<string, LocalOperationType>,
  path: string,
  isFile: boolean
): void {
  const normPath = cleanPath(path);
  if (!normPath) return;

  const existing = ops[normPath];
  if (existing === "delete") {
    if (isFile) {
      ops[normPath] = "modify";
    } else {
      delete ops[normPath];
    }
    return;
  }

  if (!existing) {
    ops[normPath] = "create";
  }
}

/**
 * Records a local delete event with operation coalescing.
 */
export function recordDelete(
  ops: Record<string, LocalOperationType>,
  path: string
): void {
  const normPath = cleanPath(path);
  if (!normPath) return;

  if (ops[normPath] === "create") {
    delete ops[normPath];
    return;
  }

  ops[normPath] = "delete";
}

/**
 * Records a local file modification event with operation coalescing.
 */
export function recordModify(
  ops: Record<string, LocalOperationType>,
  path: string
): void {
  const normPath = cleanPath(path);
  if (!normPath) return;

  if (ops[normPath] === "create") {
    return;
  }

  ops[normPath] = "modify";
}

/**
 * Records a local rename event as delete(oldPath) + create(newPath).
 */
export function recordRename(
  ops: Record<string, LocalOperationType>,
  oldPath: string,
  newPath: string,
  isFile: boolean
): void {
  const normOld = cleanPath(oldPath);
  const normNew = cleanPath(newPath);
  if (!normOld || !normNew || normOld === normNew) {
    return;
  }

  recordDelete(ops, normOld);
  recordCreate(ops, normNew, isFile);
}

/**
 * TID-aware rename recorder: if the renamed item has a permanent TID identity in
 * `syncedIndex` (or `renamedRkeys`), tracks the rename as a single in-place update
 * (`renamedRkeys[newPath] = rkey` + `ops[newPath] = "modify"`) rather than delete+create.
 */
export function recordRenameWithTid(
  ops: Record<string, LocalOperationType>,
  renamedRkeys: Record<string, string>,
  syncedIndex: Record<string, SyncedItemMeta>,
  oldPath: string,
  newPath: string,
  isFile: boolean
): boolean {
  const normOld = cleanPath(oldPath);
  const normNew = cleanPath(newPath);
  if (!normOld || !normNew || normOld === normNew) {
    return false;
  }

  const pendingTid = renamedRkeys[normOld];
  const syncedMeta = pendingTid
    ? syncedIndex[pendingTid]
    : findSyncedByPath(syncedIndex, normOld);

  const tid =
    pendingTid && isTid(pendingTid)
      ? pendingTid
      : syncedMeta && isTid(syncedMeta.rkey)
        ? syncedMeta.rkey
        : undefined;

  if (!tid) {
    recordRename(ops, normOld, normNew, isFile);
    return false;
  }

  delete renamedRkeys[normOld];
  delete ops[normOld];

  // If renamed back to its original synced path, drop rename override (keep modify if file)
  if (syncedMeta && cleanPath(syncedMeta.path) === normNew) {
    delete renamedRkeys[normNew];
    if (isFile) {
      ops[normNew] = "modify";
    } else {
      delete ops[normNew];
    }
    return true;
  }

  renamedRkeys[normNew] = tid;
  ops[normNew] = "modify";
  return true;
}

export type LocalPathInput =
  | Map<string, "file" | "folder">
  | Record<string, "file" | "folder">
  | Set<string>;

function normalizeLocalPaths(localPaths: LocalPathInput): Map<string, "file" | "folder"> {
  const map = new Map<string, "file" | "folder">();

  if (localPaths instanceof Map) {
    for (const [p, kind] of localPaths.entries()) {
      const norm = cleanPath(p);
      if (norm) map.set(norm, kind);
    }
    return map;
  }

  if (localPaths instanceof Set) {
    const cleaned = Array.from(localPaths, (p) => cleanPath(p)).filter(Boolean);
    const folderPrefixes = new Set<string>();
    for (const p of cleaned) {
      const parts = p.split("/");
      for (let i = 1; i < parts.length; i++) {
        folderPrefixes.add(parts.slice(0, i).join("/"));
      }
    }
    for (const p of cleaned) {
      map.set(p, folderPrefixes.has(p) ? "folder" : "file");
    }
    return map;
  }

  for (const [p, kind] of Object.entries(localPaths)) {
    const norm = cleanPath(p);
    if (norm) map.set(norm, kind);
  }
  return map;
}

export interface ReconcileOfflineOptions {
  /**
   * When true, files missing from disk on scan are NOT marked for remote deletion;
   * only live observed Obsidian delete events propagate deletes.
   */
  observedDeletesOnly?: boolean;
  /** In-place TID renames (`newPath -> rkey`) whose old paths should not be treated as deletes. */
  renamedRkeys?: Record<string, string>;
}

/**
 * Detects files/folders added or deleted while Obsidian was closed and normalizes stale ops.
 * Paths inside `configDir` (typically `.obsidian`) are skipped here because Obsidian's
 * `vault.getAllLoadedFiles()` does not enumerate the config directory.
 */
export function reconcileOfflineChanges(
  ops: Record<string, LocalOperationType>,
  syncedIndex: Record<string, SyncedItemMeta>,
  localPaths: LocalPathInput,
  configDir = ".obsidian",
  options?: ReconcileOfflineOptions
): void {
  const localMap = normalizeLocalPaths(localPaths);
  const observedDeletesOnly = Boolean(options?.observedDeletesOnly);
  const renamedRkeys = options?.renamedRkeys ?? {};
  const renamedRkeySet = new Set(Object.values(renamedRkeys));

  const syncedByPath = new Map<string, SyncedItemMeta>();
  for (const meta of Object.values(syncedIndex)) {
    syncedByPath.set(cleanPath(meta.path), meta);
  }

  // 1. Detect files/folders removed offline (skipped for deferred attachments, TID renames, or observedDeletesOnly)
  if (!observedDeletesOnly) {
    for (const meta of syncedByPath.values()) {
      const normPath = cleanPath(meta.path);
      if (
        meta.isConfig ||
        meta.deferred ||
        renamedRkeySet.has(meta.rkey) ||
        isConfigPath(normPath, configDir)
      ) {
        continue;
      }
      if (!localMap.has(normPath)) {
        if (ops[normPath] !== "delete") {
          recordDelete(ops, normPath);
        }
      }
    }
  }

  // 2. Detect files/folders added offline
  for (const [normPath, kind] of localMap.entries()) {
    if (isConfigPath(normPath, configDir)) {
      continue;
    }
    const isPendingRename = Boolean(renamedRkeys[normPath]);
    if (!syncedByPath.has(normPath) && !isPendingRename) {
      if (ops[normPath] !== "create") {
        recordCreate(ops, normPath, kind === "file");
      }
    }
  }

  // 3. Normalize stale operations
  for (const [rawPath, op] of Object.entries(ops)) {
    const normPath = cleanPath(rawPath);
    if (!normPath || isConfigPath(normPath, configDir)) {
      continue;
    }

    const localKind = localMap.get(normPath);
    const existsLocally = localKind !== undefined;
    const syncedMeta = syncedByPath.get(normPath);
    const isPendingRename = Boolean(renamedRkeys[normPath]);
    const isSynced = syncedMeta !== undefined || isPendingRename;

    if (op === "create") {
      if (!existsLocally) {
        delete ops[rawPath];
      } else if (isSynced) {
        if (localKind === "folder" && !isPendingRename) {
          delete ops[rawPath];
        } else {
          ops[rawPath] = "modify";
        }
      }
    } else if (op === "modify") {
      if (!existsLocally) {
        if (isSynced && !observedDeletesOnly) {
          ops[rawPath] = "delete";
        } else {
          delete ops[rawPath];
        }
      } else if (!isSynced) {
        ops[rawPath] = "create";
      }
    } else if (op === "delete") {
      if (existsLocally) {
        if (isSynced) {
          if (localKind === "folder") {
            delete ops[rawPath];
          } else {
            ops[rawPath] = "modify";
          }
        } else {
          ops[rawPath] = "create";
        }
      } else if (!isSynced || syncedMeta?.deferred) {
        delete ops[rawPath];
      }
    }
  }
}

function getFolderPath<T extends string | TFolder>(item: T): string {
  return cleanPath(typeof item === "string" ? item : item.path);
}

/**
 * Groups folders into batches ordered by path depth ascending (parents before children).
 */
export function foldersToBatches<T extends string | TFolder>(folders: T[]): T[][] {
  const byDepth = new Map<number, T[]>();

  for (const folder of folders) {
    const p = getFolderPath(folder);
    if (!p) continue;
    const depth = p.split("/").length;
    const list = byDepth.get(depth);
    if (list) {
      list.push(folder);
    } else {
      byDepth.set(depth, [folder]);
    }
  }

  const depths = Array.from(byDepth.keys()).sort((a, b) => a - b);
  return depths.map((depth) => {
    const group = byDepth.get(depth) ?? [];
    return group.slice().sort((a, b) => getFolderPath(a).localeCompare(getFolderPath(b)));
  });
}

/**
 * Executes async tasks with a maximum concurrency limit, preserving result order.
 */
export async function batchAsync<T>(
  tasks: (() => Promise<T>)[],
  concurrency = 6
): Promise<T[]> {
  if (tasks.length === 0) {
    return [];
  }

  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= tasks.length) {
        return;
      }
      results[idx] = await tasks[idx]();
    }
  }

  const workerCount = Math.min(limit, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/**
 * Computes a formatted progress string interpolated between `min` and `max`.
 */
export function getSyncMessage(
  min: number,
  max: number,
  completed: number,
  total: number
): string {
  const ratio = total <= 0 ? 1 : Math.min(1, Math.max(0, completed / total));
  const pct = Math.round(min + (max - min) * ratio);
  return `Syncing (${pct}%)`;
}

/**
 * Builds a deterministic conflict copy path next to the original file.
 * Example: `Notes/Foo.md` -> `Notes/Foo (conflict 2026-12-14T02-30-00).md`
 */
export function buildConflictCopyPath(
  path: string,
  timestamp: Date = new Date()
): string {
  const normPath = cleanPath(path);
  const stamp = timestamp.toISOString().slice(0, 19).replace(/:/g, "-");
  const lastSlash = normPath.lastIndexOf("/");
  const dir = lastSlash >= 0 ? normPath.slice(0, lastSlash + 1) : "";
  const fileName = lastSlash >= 0 ? normPath.slice(lastSlash + 1) : normPath;

  const dotIdx = fileName.lastIndexOf(".");
  if (dotIdx > 0) {
    const base = fileName.slice(0, dotIdx);
    const ext = fileName.slice(dotIdx);
    return `${dir}${base} (conflict ${stamp})${ext}`;
  }
  return `${dir}${fileName} (conflict ${stamp})`;
}

/**
 * Looks up a synced item metadata entry by vault-relative path.
 */
export function findSyncedByPath(
  syncedIndex: Record<string, SyncedItemMeta>,
  path: string
): SyncedItemMeta | undefined {
  const normPath = cleanPath(path);
  for (const meta of Object.values(syncedIndex)) {
    if (cleanPath(meta.path) === normPath) {
      return meta;
    }
  }
  return undefined;
}

/**
 * Enumerates all sync-eligible `.obsidian` config files via `vault.adapter`.
 */
export async function listAllConfigFiles(
  vault: Vault,
  ignorePatterns: string[] = []
): Promise<string[]> {
  const configDir = cleanPath(vault.configDir);
  if (!configDir || !(await vault.adapter.exists(configDir))) {
    return [];
  }

  const results: string[] = [];
  const queue: string[] = [configDir];

  while (queue.length > 0) {
    const dir = queue.shift()!;
    let listed: { files: string[]; folders: string[] };
    try {
      listed = await vault.adapter.list(dir);
    } catch {
      continue;
    }

    for (const rawFile of listed.files) {
      const normFile = cleanPath(rawFile);
      if (!shouldIgnorePath(normFile, ignorePatterns, configDir, true)) {
        results.push(normFile);
      }
    }

    for (const rawFolder of listed.folders) {
      const normFolder = cleanPath(rawFolder);
      if (!shouldIgnorePath(normFolder, ignorePatterns, configDir, true)) {
        queue.push(normFolder);
      }
    }
  }

  return results.sort();
}

/**
 * Returns config files inside `vault.configDir` modified since `lastSyncedAt`,
 * excluding blacklisted volatile files and this plugin's own `data.json`.
 */
export async function getConfigFilesToSync(
  vault: Vault,
  lastSyncedAt: number,
  ignorePatterns: string[] = []
): Promise<string[]> {
  const allFiles = await listAllConfigFiles(vault, ignorePatterns);
  if (lastSyncedAt <= 0) {
    return allFiles;
  }

  const modified: string[] = [];
  for (const filePath of allFiles) {
    try {
      const stat = await vault.adapter.stat(filePath);
      if (stat && stat.mtime > lastSyncedAt) {
        modified.push(filePath);
      }
    } catch {
      // Ignore unreadable files
    }
  }

  return modified;
}
