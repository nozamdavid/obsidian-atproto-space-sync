import { Notice, TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import { vi } from "vitest";
import { SyncPluginContext } from "../../src/sync/context";
import {
  AtprotoAuthManagerInterface,
  AtprotoBlobRef,
  AtprotoSpaceClientInterface,
  DEFAULT_SETTINGS,
  PluginSettings,
  SpaceCommit,
  SpaceOpEntry,
  SpaceWriteOp,
  SpaceWriteResult
} from "../../src/types";
import { sha256Hex } from "../../src/atproto/recordCodec";

const TFileCtor = TFile as unknown as new (
  path: string,
  mtime?: number,
  size?: number
) => TFile;
const TFolderCtor = TFolder as unknown as new (
  path: string,
  children?: TAbstractFile[]
) => TFolder;

export interface MemoryVaultHarness {
  files: Map<string, { bytes: Uint8Array; mtime: number }>;
  folders: Set<string>;
  configFiles: Map<string, { bytes: Uint8Array; mtime: number }>;
  trashedPaths: string[];
  ctx: SyncPluginContext;
  putLocalFile: (path: string, content: string | Uint8Array, mtime?: number) => void;
  putLocalFolder: (path: string) => void;
  putConfigFile: (path: string, content: string | Uint8Array, mtime?: number) => void;
  readLocalText: (path: string) => string | undefined;
  readLocalBytes: (path: string) => Uint8Array | undefined;
}

function toBytes(data: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof data === "string") {
    return new TextEncoder().encode(data);
  }
  if (data instanceof Uint8Array) {
    return new Uint8Array(data);
  }
  return new Uint8Array(data);
}

export function createTestHarness(
  overrides?: Partial<PluginSettings>
): MemoryVaultHarness {
  const files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  const folders = new Set<string>();
  const configFiles = new Map<string, { bytes: Uint8Array; mtime: number }>();
  const trashedPaths: string[] = [];

  const settings: PluginSettings = {
    ...structuredClone(DEFAULT_SETTINGS),
    did: "did:plc:alice123",
    handle: "alice.bsky.social",
    pdsUrl: "https://pds.example",
    spaceKey: "test-vault",
    spaceUri: "at:space/did:plc:alice123/am.noz.obsidian-atproto-sync.vault/test-vault",
    ...overrides
  };

  const configDir = ".obsidian";

  const ensureParentFolders = (normPath: string) => {
    const parts = normPath.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (!parent.startsWith(configDir)) {
        folders.add(parent);
      }
    }
  };

  const getAbstractFileByPath = (rawPath: string): TAbstractFile | null => {
    const norm = normalizePath(rawPath);
    const f = files.get(norm);
    if (f) {
      return new TFileCtor(norm, f.mtime, f.bytes.byteLength);
    }
    if (folders.has(norm)) {
      return new TFolderCtor(norm);
    }
    return null;
  };

  const getAllLoadedFiles = (): TAbstractFile[] => {
    const out: TAbstractFile[] = [new TFolderCtor("/")];
    for (const folder of folders) {
      out.push(new TFolderCtor(folder));
    }
    for (const [p, f] of files.entries()) {
      out.push(new TFileCtor(p, f.mtime, f.bytes.byteLength));
    }
    return out;
  };

  const adapter = {
    exists: vi.fn(async (rawPath: string) => {
      const norm = normalizePath(rawPath);
      if (norm === configDir) return true;
      if (configFiles.has(norm)) return true;
      for (const k of configFiles.keys()) {
        if (k.startsWith(`${norm}/`)) return true;
      }
      return false;
    }),
    stat: vi.fn(async (rawPath: string) => {
      const norm = normalizePath(rawPath);
      const cf = configFiles.get(norm);
      if (cf) {
        return { type: "file", size: cf.bytes.byteLength, mtime: cf.mtime, ctime: cf.mtime };
      }
      for (const k of configFiles.keys()) {
        if (k.startsWith(`${norm}/`)) {
          return { type: "folder", size: 0, mtime: 0, ctime: 0 };
        }
      }
      return null;
    }),
    list: vi.fn(async (rawPath: string) => {
      const norm = normalizePath(rawPath);
      const prefix = `${norm}/`;
      const listedFiles = new Set<string>();
      const listedFolders = new Set<string>();
      for (const k of configFiles.keys()) {
        if (k.startsWith(prefix)) {
          const rest = k.slice(prefix.length);
          const slashIdx = rest.indexOf("/");
          if (slashIdx === -1) {
            listedFiles.add(k);
          } else {
            listedFolders.add(`${norm}/${rest.slice(0, slashIdx)}`);
          }
        }
      }
      return {
        files: Array.from(listedFiles),
        folders: Array.from(listedFolders)
      };
    }),
    readBinary: vi.fn(async (rawPath: string) => {
      const norm = normalizePath(rawPath);
      const cf = configFiles.get(norm);
      if (!cf) throw new Error(`Missing config file: ${norm}`);
      return cf.bytes.slice().buffer;
    }),
    writeBinary: vi.fn(async (rawPath: string, data: ArrayBuffer, opts?: { mtime?: number }) => {
      const norm = normalizePath(rawPath);
      configFiles.set(norm, { bytes: new Uint8Array(data), mtime: opts?.mtime ?? Date.now() });
    }),
    write: vi.fn(async (rawPath: string, data: string, opts?: { mtime?: number }) => {
      const norm = normalizePath(rawPath);
      configFiles.set(norm, { bytes: toBytes(data), mtime: opts?.mtime ?? Date.now() });
    }),
    mkdir: vi.fn(async () => {}),
    remove: vi.fn(async (rawPath: string) => {
      configFiles.delete(normalizePath(rawPath));
    }),
    rmdir: vi.fn(async (rawPath: string) => {
      const prefix = `${normalizePath(rawPath)}/`;
      for (const k of Array.from(configFiles.keys())) {
        if (k.startsWith(prefix)) configFiles.delete(k);
      }
    })
  };

  const vault = {
    configDir,
    getName: () => "Test Vault",
    getAbstractFileByPath,
    getAllLoadedFiles,
    readBinary: vi.fn(async (file: TFile) => {
      const entry = files.get(normalizePath(file.path));
      if (!entry) throw new Error(`Missing file: ${file.path}`);
      return entry.bytes.slice().buffer;
    }),
    adapter
  };

  const auth: AtprotoAuthManagerInterface = {
    getPdsUrl: () => settings.pdsUrl,
    getDid: () => settings.did,
    getSpaceUri: () => settings.spaceUri,
    isAuthenticated: vi.fn(() => true),
    getAuthHeaders: vi.fn(async () => ({})),
    handleAuthError: vi.fn(async () => false),
    resolveIdentity: vi.fn(async () => ({
      did: settings.did,
      handle: settings.handle,
      pdsUrl: settings.pdsUrl
    })),
    buildSpaceScope: () => "atproto",
    startOAuthFlow: vi.fn(),
    completeOAuthCallback: vi.fn(),
    loginWithPdsPassword: vi.fn(),
    refreshIfNeeded: vi.fn(async () => true),
    logout: vi.fn()
  };

  const space: AtprotoSpaceClientInterface = {
    checkConnection: vi.fn(async () => true),
    getSpace: vi.fn(async () => null),
    createSpace: vi.fn(async () => settings.spaceUri),
    ensureSpace: vi.fn(async () => settings.spaceUri),
    listSpaces: vi.fn(async () => []),
    getLatestCommit: vi.fn(async (): Promise<SpaceCommit | null> => ({
      ver: 1,
      repo: settings.did,
      space: settings.spaceUri,
      rev: "rev-latest",
      data: "commit-data"
    })),
    listRepoOps: vi.fn(
      async (): Promise<{ ops: SpaceOpEntry[]; commit: SpaceCommit } | null> => null
    ),
    listRecords: vi.fn(async () => []) as unknown as AtprotoSpaceClientInterface["listRecords"],
    getRecord: vi.fn(async () => null),
    putRecord: vi.fn(async () => ({ uri: "at://...", cid: "cid-put" })),
    deleteRecord: vi.fn(async () => {}),
    applyWrites: vi.fn(async (writes: SpaceWriteOp[]): Promise<SpaceWriteResult[]> =>
      writes.map((w, idx) => ({
        cid: w.$type.endsWith("#delete") ? undefined : `cid-${idx + 1}`,
        uri: `at://${settings.did}/${w.collection}/${w.rkey ?? idx}`
      }))
    ),
    uploadBlob: vi.fn(async (data: ArrayBuffer | Uint8Array, mimeType: string): Promise<AtprotoBlobRef> => {
      const bytes = toBytes(data);
      const hash = await sha256Hex(bytes);
      return {
        $type: "blob",
        ref: { $link: `bafy-${hash.slice(0, 16)}` },
        mimeType,
        size: bytes.byteLength
      };
    }),
    getBlob: vi.fn(async () => new ArrayBuffer(0)),
    listBlobs: vi.fn(async () => [])
  };

  const ctx: SyncPluginContext = {
    app: { vault } as unknown as SyncPluginContext["app"],
    settings,
    auth,
    space,
    syncing: false,
    saveSettings: vi.fn(async () => {}),
    startSync: vi.fn(() => {
      if (ctx.syncing) return false;
      ctx.syncing = true;
      return true;
    }),
    endSync: vi.fn(async (_notice?: Notice, commit?: SpaceCommit | null) => {
      ctx.syncing = false;
      settings.lastSyncedAt = Date.now();
      if (commit?.rev) settings.lastRepoRev = commit.rev;
      if (typeof commit?.data === "string") settings.lastCommitData = commit.data;
    }),
    abortSync: vi.fn((_notice?: Notice) => {
      ctx.syncing = false;
    }),
    createFolder: vi.fn(async (rawPath: string) => {
      const norm = normalizePath(rawPath);
      ensureParentFolders(norm);
      folders.add(norm);
      return new TFolderCtor(norm);
    }),
    createFile: vi.fn(async (rawPath: string, data: ArrayBuffer | string, mtime?: number) => {
      const norm = normalizePath(rawPath);
      const bytes = toBytes(data);
      if (norm.startsWith(`${configDir}/`)) {
        configFiles.set(norm, { bytes, mtime: mtime ?? Date.now() });
        return null;
      }
      ensureParentFolders(norm);
      const ts = mtime ?? Date.now();
      files.set(norm, { bytes, mtime: ts });
      return new TFileCtor(norm, ts, bytes.byteLength);
    }),
    modifyFile: vi.fn(async (file: TFile, data: ArrayBuffer | string, mtime?: number) => {
      const norm = normalizePath(file.path);
      const bytes = toBytes(data);
      files.set(norm, { bytes, mtime: mtime ?? Date.now() });
    }),
    upsertFile: vi.fn(async (rawPath: string, data: ArrayBuffer | string, mtime?: number) => {
      const norm = normalizePath(rawPath);
      const bytes = toBytes(data);
      if (norm.startsWith(`${configDir}/`)) {
        configFiles.set(norm, { bytes, mtime: mtime ?? Date.now() });
        return null;
      }
      ensureParentFolders(norm);
      const ts = mtime ?? Date.now();
      files.set(norm, { bytes, mtime: ts });
      return new TFileCtor(norm, ts, bytes.byteLength);
    }),
    deleteFile: vi.fn(async (target: TAbstractFile | string) => {
      const norm = normalizePath(typeof target === "string" ? target : target.path);
      if (files.delete(norm)) {
        trashedPaths.push(norm);
        return true;
      }
      if (folders.delete(norm)) {
        trashedPaths.push(norm);
        for (const f of Array.from(files.keys())) {
          if (f.startsWith(`${norm}/`)) files.delete(f);
        }
        for (const sub of Array.from(folders)) {
          if (sub.startsWith(`${norm}/`)) folders.delete(sub);
        }
        return true;
      }
      if (configFiles.delete(norm)) {
        trashedPaths.push(norm);
        return true;
      }
      return false;
    }),
    deleteFilesMinimumOperations: vi.fn(async (paths: string[]) => {
      const sorted = Array.from(new Set(paths.map((p) => normalizePath(p)))).sort(
        (a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)
      );
      const roots: string[] = [];
      for (const p of sorted) {
        if (roots.some((r) => p === r || p.startsWith(`${r}/`))) continue;
        if (await ctx.deleteFile(p)) {
          roots.push(p);
        }
      }
    }),
    updateStatusBar: vi.fn()
  };

  return {
    files,
    folders,
    configFiles,
    trashedPaths,
    ctx,
    putLocalFile: (rawPath, content, mtime = 1000) => {
      const norm = normalizePath(rawPath);
      ensureParentFolders(norm);
      files.set(norm, { bytes: toBytes(content), mtime });
    },
    putLocalFolder: (rawPath) => {
      const norm = normalizePath(rawPath);
      ensureParentFolders(norm);
      folders.add(norm);
    },
    putConfigFile: (rawPath, content, mtime = 1000) => {
      const norm = normalizePath(rawPath);
      configFiles.set(norm, { bytes: toBytes(content), mtime });
    },
    readLocalText: (rawPath) => {
      const f = files.get(normalizePath(rawPath));
      return f ? new TextDecoder().decode(f.bytes) : undefined;
    },
    readLocalBytes: (rawPath) => {
      return files.get(normalizePath(rawPath))?.bytes;
    }
  };
}
