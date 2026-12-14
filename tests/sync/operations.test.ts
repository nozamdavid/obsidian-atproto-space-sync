import { describe, expect, it } from "vitest";
import { TFolder, Vault } from "obsidian";
import {
  BLACKLISTED_CONFIG_FILES,
  SELF_PLUGIN_ID,
  WHITELISTED_PLUGIN_FILES,
  batchAsync,
  buildConflictCopyPath,
  findSyncedByPath,
  foldersToBatches,
  getConfigFilesToSync,
  getSyncMessage,
  reconcileOfflineChanges,
  recordCreate,
  recordDelete,
  recordModify,
  recordRename,
  shouldIgnorePath
} from "../../src/sync/operations";
import {
  FILE_COLLECTION_NSID,
  FOLDER_COLLECTION_NSID,
  LocalOperationType,
  SyncedItemMeta
} from "../../src/types";

describe("sync/operations", () => {
  describe("operation state-machine coalescing", () => {
    it("coalesces create + modify into create", () => {
      const ops: Record<string, LocalOperationType> = {};
      recordCreate(ops, "Notes/A.md", true);
      recordModify(ops, "Notes/A.md");
      expect(ops["Notes/A.md"]).toBe("create");
    });

    it("coalesces create + delete into no-op", () => {
      const ops: Record<string, LocalOperationType> = {};
      recordCreate(ops, "Notes/A.md", true);
      recordDelete(ops, "Notes/A.md");
      expect(ops["Notes/A.md"]).toBeUndefined();
    });

    it("coalesces delete + create into modify for files and removes op for folders", () => {
      const ops: Record<string, LocalOperationType> = {};
      recordDelete(ops, "Notes/A.md");
      recordCreate(ops, "Notes/A.md", true);
      expect(ops["Notes/A.md"]).toBe("modify");

      recordDelete(ops, "Notes/Sub");
      recordCreate(ops, "Notes/Sub", false);
      expect(ops["Notes/Sub"]).toBeUndefined();
    });

    it("coalesces modify + delete into delete", () => {
      const ops: Record<string, LocalOperationType> = {};
      recordModify(ops, "Notes/A.md");
      recordDelete(ops, "Notes/A.md");
      expect(ops["Notes/A.md"]).toBe("delete");
    });

    it("handles rename as delete(old) + create(new) with coalescing", () => {
      const ops: Record<string, LocalOperationType> = {};
      recordCreate(ops, "Draft.md", true);
      recordRename(ops, "Draft.md", "Final.md", true);
      expect(ops["Draft.md"]).toBeUndefined();
      expect(ops["Final.md"]).toBe("create");

      recordRename(ops, "Synced.md", "Renamed.md", true);
      expect(ops["Synced.md"]).toBe("delete");
      expect(ops["Renamed.md"]).toBe("create");
    });
  });

  describe("shouldIgnorePath", () => {
    const patterns = [".DS_Store", "Thumbs.db", ".trash/", "private/*.secret"];

    it("ignores config dir when syncConfigFiles is false", () => {
      expect(shouldIgnorePath(".obsidian/app.json", patterns, ".obsidian", false)).toBe(true);
      expect(shouldIgnorePath(".obsidian/plugins/foo/main.js", patterns, ".obsidian", false)).toBe(true);
    });

    it("allows safe config files and whitelisted plugin files when syncConfigFiles is true", () => {
      expect(shouldIgnorePath(".obsidian/app.json", patterns, ".obsidian", true)).toBe(false);
      for (const file of WHITELISTED_PLUGIN_FILES) {
        expect(
          shouldIgnorePath(`.obsidian/plugins/other-plugin/${file}`, patterns, ".obsidian", true)
        ).toBe(false);
      }
      expect(
        shouldIgnorePath(".obsidian/plugins/other-plugin/cache.bin", patterns, ".obsidian", true)
      ).toBe(true);
    });

    it("always ignores blacklisted config files and self plugin data.json", () => {
      for (const file of BLACKLISTED_CONFIG_FILES) {
        expect(shouldIgnorePath(`.obsidian/${file}`, patterns, ".obsidian", true)).toBe(true);
      }
      expect(
        shouldIgnorePath(
          `.obsidian/plugins/${SELF_PLUGIN_ID}/data.json`,
          patterns,
          ".obsidian",
          true
        )
      ).toBe(true);
      expect(
        shouldIgnorePath(
          `.obsidian/plugins/${SELF_PLUGIN_ID}/manifest.json`,
          patterns,
          ".obsidian",
          true
        )
      ).toBe(false);
    });

    it("matches prefix, basename, and glob ignore patterns", () => {
      expect(shouldIgnorePath("Notes/.DS_Store", patterns, ".obsidian", false)).toBe(true);
      expect(shouldIgnorePath(".trash/old.md", patterns, ".obsidian", false)).toBe(true);
      expect(shouldIgnorePath("private/key.secret", patterns, ".obsidian", false)).toBe(true);
      expect(shouldIgnorePath("Notes/Hello.md", patterns, ".obsidian", false)).toBe(false);
    });
  });

  describe("reconcileOfflineChanges", () => {
    it("detects offline creates, offline deletes, preserves config items, and normalizes stale ops", () => {
      const syncedIndex: Record<string, SyncedItemMeta> = {
        "f-synced": {
          path: "Synced.md",
          kind: "file",
          collection: FILE_COLLECTION_NSID,
          rkey: "f-synced",
          cid: "cid-1"
        },
        "f-deleted-offline": {
          path: "Gone.md",
          kind: "file",
          collection: FILE_COLLECTION_NSID,
          rkey: "f-deleted-offline",
          cid: "cid-2"
        },
        "f-config": {
          path: ".obsidian/app.json",
          kind: "file",
          collection: FILE_COLLECTION_NSID,
          rkey: "f-config",
          cid: "cid-3",
          isConfig: true
        }
      };

      const ops: Record<string, LocalOperationType> = {
        "Synced.md": "create", // stale create -> should normalize to modify
        "Ghost.md": "create", // missing locally & never synced -> should be removed
        "Gone.md": "modify" // missing locally & was synced -> should become delete
      };

      const localPaths = new Map<string, "file" | "folder">([
        ["Synced.md", "file"],
        ["AddedOffline.md", "file"],
        ["NewFolder", "folder"]
      ]);

      reconcileOfflineChanges(ops, syncedIndex, localPaths, ".obsidian");

      expect(ops["Synced.md"]).toBe("modify");
      expect(ops["Ghost.md"]).toBeUndefined();
      expect(ops["Gone.md"]).toBe("delete");
      expect(ops["AddedOffline.md"]).toBe("create");
      expect(ops["NewFolder"]).toBe("create");
      // Config item absent from vault.getAllLoadedFiles() must NOT be marked deleted
      expect(ops[".obsidian/app.json"]).toBeUndefined();
    });
  });

  describe("foldersToBatches", () => {
    it("groups folders by ascending path depth", () => {
      const batches = foldersToBatches([
        "A/B/C",
        "Z",
        "A/B",
        "A",
        "Z/Y"
      ]);
      expect(batches).toEqual([
        ["A", "Z"],
        ["A/B", "Z/Y"],
        ["A/B/C"]
      ]);

      const TFolderCtor = TFolder as unknown as new (path: string) => TFolder;
      const folderObjs = [new TFolderCtor("A/B"), new TFolderCtor("A")];
      expect(foldersToBatches(folderObjs).map((b) => b.map((f) => f.path))).toEqual([
        ["A"],
        ["A/B"]
      ]);
    });
  });

  describe("batchAsync", () => {
    it("runs tasks with bounded concurrency and preserves order", async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const tasks = Array.from({ length: 10 }, (_, idx) => async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return idx * 2;
      });

      const results = await batchAsync(tasks, 3);
      expect(maxInFlight).toBeLessThanOrEqual(3);
      expect(results).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
    });
  });

  describe("getSyncMessage & buildConflictCopyPath & findSyncedByPath", () => {
    it("formats interpolated progress messages", () => {
      expect(getSyncMessage(40, 95, 0, 10)).toBe("Syncing (40%)");
      expect(getSyncMessage(40, 95, 5, 10)).toBe("Syncing (68%)");
      expect(getSyncMessage(40, 95, 10, 10)).toBe("Syncing (95%)");
    });

    it("builds conflict copy paths preserving directory and extension", () => {
      const date = new Date("2026-12-14T02:30:00.000Z");
      expect(buildConflictCopyPath("Notes/Foo.md", date)).toBe(
        "Notes/Foo (conflict 2026-12-14T02-30-00).md"
      );
      expect(buildConflictCopyPath("README", date)).toBe(
        "README (conflict 2026-12-14T02-30-00)"
      );
    });

    it("finds synced metadata by normalized path", () => {
      const index: Record<string, SyncedItemMeta> = {
        "d-1": {
          path: "Notes",
          kind: "folder",
          collection: FOLDER_COLLECTION_NSID,
          rkey: "d-1",
          cid: "c-1"
        }
      };
      expect(findSyncedByPath(index, "/Notes/")?.rkey).toBe("d-1");
      expect(findSyncedByPath(index, "Missing")).toBeUndefined();
    });
  });

  describe("getConfigFilesToSync", () => {
    it("returns modified config files excluding blacklisted & self data.json", async () => {
      const mtimes: Record<string, number> = {
        ".obsidian/app.json": 2000,
        ".obsidian/old.json": 500,
        ".obsidian/workspace.json": 3000,
        [`.obsidian/plugins/${SELF_PLUGIN_ID}/data.json`]: 3000,
        [`.obsidian/plugins/${SELF_PLUGIN_ID}/manifest.json`]: 2500,
        ".obsidian/plugins/other/ignored.txt": 2500
      };

      const fakeVault = {
        configDir: ".obsidian",
        adapter: {
          exists: async (p: string) => p === ".obsidian",
          list: async (dir: string) => {
            if (dir === ".obsidian") {
              return {
                files: [
                  ".obsidian/app.json",
                  ".obsidian/old.json",
                  ".obsidian/workspace.json"
                ],
                folders: [".obsidian/plugins"]
              };
            }
            if (dir === ".obsidian/plugins") {
              return {
                files: [],
                folders: [
                  `.obsidian/plugins/${SELF_PLUGIN_ID}`,
                  ".obsidian/plugins/other"
                ]
              };
            }
            if (dir === `.obsidian/plugins/${SELF_PLUGIN_ID}`) {
              return {
                files: [
                  `.obsidian/plugins/${SELF_PLUGIN_ID}/data.json`,
                  `.obsidian/plugins/${SELF_PLUGIN_ID}/manifest.json`
                ],
                folders: []
              };
            }
            if (dir === ".obsidian/plugins/other") {
              return {
                files: [".obsidian/plugins/other/ignored.txt"],
                folders: []
              };
            }
            return { files: [], folders: [] };
          },
          stat: async (p: string) => ({
            type: "file",
            size: 10,
            mtime: mtimes[p] ?? 0,
            ctime: 0
          })
        }
      } as unknown as Vault;

      const changed = await getConfigFilesToSync(fakeVault, 1000);
      expect(changed).toEqual([
        ".obsidian/app.json",
        `.obsidian/plugins/${SELF_PLUGIN_ID}/manifest.json`
      ]);
    });
  });
});
