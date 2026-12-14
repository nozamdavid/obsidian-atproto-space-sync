import {
  Notice,
  Plugin,
  TAbstractFile,
  TFile,
  TFolder,
  debounce,
  normalizePath
} from "obsidian";
import { AtprotoAuthManager } from "./atproto/auth";
import {
  createE2eeMetaRecord,
  exportVaultKeysToCache,
  importCachedVaultKeys,
  unlockWithE2eeMeta,
  type VaultCryptoKeys
} from "./atproto/e2ee";
import {
  LoopbackCallbackSession,
  buildLoopbackClientId,
  startLoopbackCallbackServer
} from "./atproto/loopbackServer";
import { sanitizeSpaceKey } from "./atproto/recordCodec";
import { AtprotoSpaceClient } from "./atproto/spaceClient";
import { SyncPluginContext } from "./sync/context";
import { ensureResolvedSpace, handlePostSignIn } from "./sync/helpers";
import {
  materializeAllDeferred,
  materializeReferencedAttachments
} from "./sync/materialize";
import {
  isConfigPath,
  recordCreate,
  recordDelete,
  recordModify,
  recordRenameWithTid,
  shouldIgnorePath
} from "./sync/operations";
import {
  migrateSpaceToEncrypted,
  migrateSpaceToPlaintext
} from "./sync/migrateE2ee";
import { pull } from "./sync/pull";
import { push } from "./sync/push";
import { reset } from "./sync/reset";
import { AdaptiveSyncScheduler } from "./sync/scheduler";
import {
  AtprotoAuthManagerInterface,
  AtprotoSpaceClientInterface,
  DEFAULT_SETTINGS,
  E2EE_META_RKEY,
  META_COLLECTION_NSID,
  PluginSettings,
  SpaceCommit,
  VaultE2eeMetaRecord
} from "./types";
import {
  ConfirmE2eeMigrationModal,
  SignInModal,
  UnlockE2eeModal
} from "./ui/modals";
import { AtprotoSpaceSyncSettingTab } from "./ui/settingsTab";

function toArrayBuffer(data: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (data instanceof ArrayBuffer) {
    return data;
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return copy.buffer;
}

export default class AtprotoSpaceSyncPlugin
  extends Plugin
  implements SyncPluginContext
{
  settings: PluginSettings = structuredClone(DEFAULT_SETTINGS);
  auth!: AtprotoAuthManagerInterface;
  space!: AtprotoSpaceClientInterface;
  syncing = false;
  e2eeKeys: VaultCryptoKeys | null = null;

  private ribbonIconEl: HTMLElement | null = null;
  private statusBarEl: HTMLElement | null = null;
  private settingTab: AtprotoSpaceSyncSettingTab | null = null;
  private activeSignInModal: SignInModal | null = null;
  private autoPushTimer: number | null = null;
  private leafFlushTimer: number | null = null;
  private lastActiveFilePath: string | null = null;
  private readonly dirtyEditorPaths = new Set<string>();
  private activeLoopbackSession: LoopbackCallbackSession | null = null;
  private scheduler: AdaptiveSyncScheduler | null = null;
  private readonly suppressedPaths = new Set<string>();
  private readonly debouncedSave = debounce(
    () => {
      void this.saveSettings();
    },
    1000,
    true
  );

  async onload(): Promise<void> {
    await this.loadSettings();

    if (
      this.settings.e2eeEnabled &&
      this.settings.e2eeRememberKey &&
      this.settings.e2eeKeyCache
    ) {
      try {
        this.e2eeKeys = await importCachedVaultKeys(this.settings.e2eeKeyCache);
      } catch {
        this.e2eeKeys = null;
        this.settings.e2eeKeyCache = undefined;
      }
    }

    this.auth = new AtprotoAuthManager(
      () => this.settings,
      () => this.saveSettings()
    );
    this.space = new AtprotoSpaceClient(this.auth);

    this.settingTab = new AtprotoSpaceSyncSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    this.registerObsidianProtocolHandler(
      "atproto-space-sync",
      async (params) => {
        if (params.error) {
          const detail = params.error_description || params.error;
          new Notice(`ATProto OAuth sign-in rejected: ${detail}`);
          return;
        }
        const code = params.code?.trim();
        const state = params.state?.trim();
        const iss = params.iss?.trim() || undefined;
        if (!code || !state) {
          new Notice("ATProto OAuth callback missing code or state.");
          return;
        }
        try {
          await this.auth.completeOAuthCallback({ code, state, iss });
          await this.saveSettings();
          this.updateStatusBar();
          this.settingTab?.onAuthStateChanged();
          new Notice("Signed in to ATProto successfully.");
          await this.onSignedIn();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          new Notice(`ATProto OAuth sign-in failed: ${msg}`);
        }
      }
    );

    this.ribbonIconEl = this.addRibbonIcon(
      "refresh-cw",
      "ATProto Spaces Sync",
      () => {
        void this.runFullSync();
      }
    );

    this.statusBarEl = this.addStatusBarItem();
    this.updateStatusBar();

    this.addCommand({
      id: "sync",
      name: "Sync (pull & push) with ATProto Space",
      callback: () => {
        void this.runFullSync();
      }
    });

    this.addCommand({
      id: "push",
      name: "Push changes to ATProto Space",
      callback: () => {
        void this.runAction(() => push(this), "Push");
      }
    });

    this.addCommand({
      id: "pull",
      name: "Pull changes from ATProto Space",
      callback: () => {
        void this.runAction(() => pull(this), "Pull");
      }
    });

    this.addCommand({
      id: "full-resync",
      name: "Full resync from ATProto Space",
      callback: () => {
        void this.runAction(
          () => pull(this, { forceFullSync: true }),
          "Full Resync"
        );
      }
    });

    this.addCommand({
      id: "reset",
      name: "Reset local vault to ATProto Space",
      callback: () => {
        void this.runAction(() => reset(this), "Reset");
      }
    });

    this.addCommand({
      id: "migrate-encrypt",
      name: "Re-encrypt existing ATProto Space records (E2EE)",
      callback: () => {
        void this.runAction(async () => {
          const ok = await ConfirmE2eeMigrationModal.prompt(this.app, "encrypt");
          if (!ok) return false;
          await migrateSpaceToEncrypted(this);
          return true;
        }, "Re-encrypt Space");
      }
    });

    this.addCommand({
      id: "migrate-decrypt",
      name: "Decrypt ATProto Space records & disable E2EE",
      callback: () => {
        void this.runAction(async () => {
          const ok = await ConfirmE2eeMigrationModal.prompt(this.app, "decrypt");
          if (!ok) return false;
          await migrateSpaceToPlaintext(this);
          return true;
        }, "Decrypt Space");
      }
    });

    this.addCommand({
      id: "sign-in",
      name: "Sign in to ATProto",
      callback: () => {
        this.openSignInModal(false);
      }
    });

    this.addCommand({
      id: "materialize-deferred",
      name: "Download all deferred attachments",
      callback: () => {
        void this.runAction(async () => {
          await materializeAllDeferred(this);
          return true;
        }, "Download Deferred Attachments");
      }
    });

    this.app.workspace.onLayoutReady(() => {
      this.registerVaultWatchers();
      this.registerLazyAttachmentLoader();
      this.registerAdaptiveSyncAndFocusHooks();

      if (this.auth.isAuthenticated()) {
        if (this.settings.e2eeEnabled && !this.e2eeKeys) {
          this.updateStatusBar();
          return;
        }
        void (async () => {
          try {
            const connected = await this.space.checkConnection();
            if (!connected) return;
            await pull(this, {
              silenceNotices: true,
              onChangesDetected: () => this.scheduler?.notifyActivity()
            });
          } catch (err) {
            console.error("[ATProto Spaces Sync] Quiet startup pull failed:", err);
          }
        })();
      } else if (!this.settings.onboardingDismissed) {
        this.openSignInModal(true);
      }
    });
  }

  openSignInModal(markDismissedOnClose = false): void {
    if (this.activeSignInModal) {
      return;
    }
    const modal = new SignInModal(this.app, this, () => {
      if (this.activeSignInModal === modal) {
        this.activeSignInModal = null;
      }
      if (markDismissedOnClose && !this.settings.onboardingDismissed) {
        this.settings.onboardingDismissed = true;
        void this.saveSettings();
      }
    });
    this.activeSignInModal = modal;
    modal.open();
  }

  onunload(): void {
    if (this.activeSignInModal) {
      const modal = this.activeSignInModal;
      this.activeSignInModal = null;
      modal.close();
    }
    if (this.autoPushTimer !== null) {
      window.clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
    }
    if (this.leafFlushTimer !== null) {
      window.clearTimeout(this.leafFlushTimer);
      this.leafFlushTimer = null;
    }
    this.dirtyEditorPaths.clear();
    this.lastActiveFilePath = null;
    this.scheduler?.stop();
    this.scheduler = null;
    if (this.activeLoopbackSession) {
      void this.activeLoopbackSession.close().catch(() => {});
      this.activeLoopbackSession = null;
    }
    this.e2eeKeys = null;
    this.debouncedSave.cancel();
  }

  refreshScheduler(): void {
    this.scheduler?.refreshConfig();
  }

  async enableOrUnlockE2ee(
    passphrase: string
  ): Promise<"initialized" | "unlocked"> {
    if (!this.auth.isAuthenticated()) {
      throw new Error("Sign in to ATProto before configuring E2EE.");
    }
    const spaceUri = await ensureResolvedSpace(this);
    const existing = await this.space.getRecord<VaultE2eeMetaRecord>(
      META_COLLECTION_NSID,
      E2EE_META_RKEY,
      spaceUri
    );

    let mode: "initialized" | "unlocked";
    let keys: VaultCryptoKeys;
    let meta: VaultE2eeMetaRecord;

    if (existing?.value) {
      meta = existing.value;
      keys = await unlockWithE2eeMeta(passphrase, meta, spaceUri);
      mode = "unlocked";
    } else {
      const created = await createE2eeMetaRecord(passphrase, spaceUri);
      meta = created.meta;
      keys = created.keys;
      await this.space.putRecord(
        META_COLLECTION_NSID,
        E2EE_META_RKEY,
        meta as unknown as Record<string, unknown>,
        spaceUri
      );
      mode = "initialized";
    }

    this.e2eeKeys = keys;
    this.settings.e2eeEnabled = true;
    this.settings.e2eeSalt = meta.salt;
    this.settings.e2eeIterations = meta.iterations;
    this.settings.e2eeKeyCache = this.settings.e2eeRememberKey
      ? exportVaultKeysToCache(keys)
      : undefined;
    await this.saveSettings();
    this.updateStatusBar();
    if (mode === "unlocked") {
      await this.runAction(
        () =>
          pull(this, {
            onChangesDetected: () => this.scheduler?.notifyActivity()
          }),
        "Pull"
      );
    }
    this.settingTab?.onAuthStateChanged();
    return mode;
  }

  async onSignedIn(): Promise<void> {
    if (this.activeSignInModal) {
      const modal = this.activeSignInModal;
      this.activeSignInModal = null;
      modal.markCompletedAndClose();
    }
    if (!this.settings.onboardingDismissed) {
      this.settings.onboardingDismissed = true;
      await this.saveSettings();
    }
    this.settingTab?.onAuthStateChanged();
    try {
      await handlePostSignIn(this, {
        pullRemote: async () => {
          await this.runAction(
            () =>
              pull(this, {
                onChangesDetected: () => this.scheduler?.notifyActivity()
              }),
            "Pull"
          );
          this.settingTab?.onAuthStateChanged();
        },
        onNeedsUnlock: () => {
          this.settingTab?.onAuthStateChanged();
          new Notice(
            "Encrypted ATProto Space detected. Enter your passphrase to unlock and sync."
          );
          new UnlockE2eeModal(this.app, async (passphrase) => {
            await this.enableOrUnlockE2ee(passphrase);
            new Notice("Vault unlocked and synced.");
          }).open();
        }
      });
    } catch (err) {
      console.error("[ATProto Spaces Sync] Post-sign-in Space check failed:", err);
    }
  }

  async lockE2ee(clearRememberedKey = false): Promise<void> {
    this.e2eeKeys = null;
    if (clearRememberedKey) {
      this.settings.e2eeKeyCache = undefined;
    }
    await this.saveSettings();
    this.updateStatusBar();
  }

  async disableE2ee(): Promise<void> {
    this.e2eeKeys = null;
    this.settings.e2eeEnabled = false;
    this.settings.e2eeSalt = undefined;
    this.settings.e2eeIterations = undefined;
    this.settings.e2eeKeyCache = undefined;
    await this.saveSettings();
    this.updateStatusBar();
  }

  async startDesktopLoopbackOAuth(
    handleOrDid: string,
    onSignedIn?: () => void
  ): Promise<{ authorizeUrl: string; redirectUri: string }> {
    if (this.activeLoopbackSession) {
      await this.activeLoopbackSession.close().catch(() => {});
      this.activeLoopbackSession = null;
    }

    const session = await startLoopbackCallbackServer();
    this.activeLoopbackSession = session;

    try {
      const scope = this.auth.buildSpaceScope(this.settings.spaceType);
      const clientId = buildLoopbackClientId(session.redirectUri, scope);
      const { authorizeUrl } = await this.auth.startOAuthFlow({
        handleOrDid,
        clientId,
        redirectUri: session.redirectUri,
        spaceType: this.settings.spaceType
      });
      await this.saveSettings();

      void session
        .waitForCallback()
        .then(async ({ code, state, iss }) => {
          await this.auth.completeOAuthCallback({ code, state, iss });
          await this.saveSettings();
          this.updateStatusBar();
          new Notice("Signed in to ATProto successfully.");
          onSignedIn?.();
          await this.onSignedIn();
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("loopback listener closed")) {
            new Notice(`ATProto OAuth sign-in failed: ${msg}`);
          }
        })
        .finally(() => {
          if (this.activeLoopbackSession === session) {
            this.activeLoopbackSession = null;
          }
        });

      return { authorizeUrl, redirectUri: session.redirectUri };
    } catch (err) {
      await session.close().catch(() => {});
      if (this.activeLoopbackSession === session) {
        this.activeLoopbackSession = null;
      }
      throw err;
    }
  }

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PluginSettings> | null;
    this.settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      ...(raw ?? {})
    };
    this.settings.ignorePatterns = Array.isArray(raw?.ignorePatterns)
      ? [...raw.ignorePatterns]
      : [...DEFAULT_SETTINGS.ignorePatterns];
    this.settings.operations =
      raw?.operations && typeof raw.operations === "object"
        ? { ...raw.operations }
        : {};
    this.settings.renamedRkeys =
      raw?.renamedRkeys && typeof raw.renamedRkeys === "object"
        ? { ...raw.renamedRkeys }
        : {};
    this.settings.syncedIndex =
      raw?.syncedIndex && typeof raw.syncedIndex === "object"
        ? { ...raw.syncedIndex }
        : {};
    this.settings.recentConflicts = Array.isArray(raw?.recentConflicts)
      ? [...raw.recentConflicts]
      : [];

    if (!this.settings.spaceKey.trim()) {
      this.settings.spaceKey = sanitizeSpaceKey(this.app.vault.getName());
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  startSync(): boolean {
    if (this.syncing) {
      return false;
    }
    this.syncing = true;
    this.ribbonIconEl?.addClass("atproto-sync-spin");
    this.updateStatusBar("ATProto: Syncing...");
    return true;
  }

  async endSync(syncNotice?: Notice, commit?: SpaceCommit | null): Promise<void> {
    this.syncing = false;
    this.ribbonIconEl?.removeClass("atproto-sync-spin");
    this.settings.lastSyncedAt = Date.now();
    if (commit) {
      if (commit.rev) {
        this.settings.lastRepoRev = commit.rev;
      }
      if (typeof commit.data === "string") {
        this.settings.lastCommitData = commit.data;
      } else if (commit.data instanceof Uint8Array) {
        this.settings.lastCommitData = Array.from(commit.data, (b) =>
          b.toString(16).padStart(2, "0")
        ).join("");
      } else if (
        commit.data &&
        typeof commit.data === "object" &&
        "$bytes" in commit.data &&
        typeof commit.data.$bytes === "string"
      ) {
        this.settings.lastCommitData = commit.data.$bytes;
      }
    }
    await this.saveSettings();
    syncNotice?.hide();
    this.updateStatusBar();
  }

  abortSync(syncNotice?: Notice): void {
    this.syncing = false;
    this.ribbonIconEl?.removeClass("atproto-sync-spin");
    syncNotice?.hide();
    this.updateStatusBar();
  }

  updateStatusBar(text?: string): void {
    if (!this.statusBarEl) return;
    if (text) {
      this.statusBarEl.setText(text);
      return;
    }
    if (!this.auth?.isAuthenticated()) {
      this.statusBarEl.setText("ATProto: Signed out");
      return;
    }
    if (this.syncing) {
      this.statusBarEl.setText("ATProto: Syncing...");
      return;
    }
    if (this.settings.e2eeEnabled && !this.e2eeKeys) {
      this.statusBarEl.setText("ATProto: E2EE locked");
      return;
    }
    const pending = Object.keys(this.settings.operations).length;
    const prefix = this.settings.e2eeEnabled ? "ATProto (E2EE)" : "ATProto";
    this.statusBarEl.setText(
      pending > 0 ? `${prefix}: ${pending} pending` : `${prefix}: Idle`
    );
  }

  private canAutoPushNow(): boolean {
    return (
      this.settings.autoPush &&
      !this.syncing &&
      this.auth?.isAuthenticated() &&
      !(this.settings.e2eeEnabled && !this.e2eeKeys) &&
      Object.keys(this.settings.operations).length > 0
    );
  }

  private async flushAutoPush(reason: string): Promise<void> {
    if (this.autoPushTimer !== null) {
      window.clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
    }
    if (this.leafFlushTimer !== null) {
      window.clearTimeout(this.leafFlushTimer);
      this.leafFlushTimer = null;
    }
    if (!this.canAutoPushNow()) {
      return;
    }
    this.dirtyEditorPaths.clear();
    try {
      await push(this, { skipConfirmation: true });
    } catch (err) {
      console.error(`[ATProto Spaces Sync] ${reason} flush failed:`, err);
    }
  }

  scheduleAutoPush(): void {
    if (this.autoPushTimer !== null) {
      window.clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
    }
    if (
      !this.settings.autoPush ||
      !this.auth?.isAuthenticated() ||
      (Object.keys(this.settings.operations).length === 0 &&
        this.dirtyEditorPaths.size === 0)
    ) {
      return;
    }
    const delayMs = Math.max(5, this.settings.autoPushDelaySeconds || 10) * 1000;
    this.autoPushTimer = window.setTimeout(() => {
      this.autoPushTimer = null;
      void this.flushAutoPush("Auto-push");
    }, delayMs);
  }

  async runFullSync(): Promise<void> {
    await this.runAction(async () => {
      const pulled = await pull(this);
      if (!pulled) return false;
      if (Object.keys(this.settings.operations).length > 0) {
        await push(this, { skipConfirmation: true });
      } else {
        new Notice("Vault is up to date with ATProto Space.");
      }
      return true;
    }, "Sync");
  }

  private async runAction(
    fn: () => Promise<boolean>,
    label: string
  ): Promise<void> {
    try {
      await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`${label} failed: ${msg}`);
    }
  }

  private registerVaultWatchers(): void {
    const configDir = this.app.vault.configDir;

    const isTracked = (path: string): boolean => {
      const norm = normalizePath(path);
      if (this.suppressedPaths.has(norm)) {
        return false;
      }
      return !shouldIgnorePath(
        norm,
        this.settings.ignorePatterns,
        configDir,
        this.settings.syncConfigFiles
      );
    };

    const onLocalChange = () => {
      this.updateStatusBar();
      this.debouncedSave();
      this.scheduleAutoPush();
      this.scheduler?.notifyActivity();
    };

    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (!isTracked(file.path)) return;
        recordCreate(
          this.settings.operations,
          file.path,
          file instanceof TFile
        );
        onLocalChange();
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (!isTracked(file.path)) return;
        recordDelete(this.settings.operations, file.path);
        onLocalChange();
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (!(file instanceof TFile) || !isTracked(file.path)) return;
        recordModify(this.settings.operations, file.path);
        onLocalChange();
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        const normOld = normalizePath(oldPath);
        const normNew = normalizePath(file.path);
        const oldIgnored =
          this.suppressedPaths.has(normOld) ||
          shouldIgnorePath(
            normOld,
            this.settings.ignorePatterns,
            configDir,
            this.settings.syncConfigFiles
          );
        const newIgnored =
          this.suppressedPaths.has(normNew) ||
          shouldIgnorePath(
            normNew,
            this.settings.ignorePatterns,
            configDir,
            this.settings.syncConfigFiles
          );

        if (oldIgnored && newIgnored) return;

        if (oldIgnored) {
          recordCreate(
            this.settings.operations,
            normNew,
            file instanceof TFile
          );
        } else if (newIgnored) {
          recordDelete(this.settings.operations, normOld);
          delete this.settings.renamedRkeys[normOld];
        } else {
          recordRenameWithTid(
            this.settings.operations,
            this.settings.renamedRkeys,
            this.settings.syncedIndex,
            normOld,
            normNew,
            file instanceof TFile
          );
        }
        onLocalChange();
      })
    );
  }

  private registerLazyAttachmentLoader(): void {
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (!(file instanceof TFile) || file.extension.toLowerCase() !== "md") {
          return;
        }
        if (
          !this.auth.isAuthenticated() ||
          (this.settings.e2eeEnabled && !this.e2eeKeys)
        ) {
          return;
        }
        const hasDeferred = Object.values(this.settings.syncedIndex).some(
          (m) => m.deferred
        );
        if (!hasDeferred) return;

        void this.app.vault
          .cachedRead(file)
          .then((content) =>
            materializeReferencedAttachments(this, file.path, content)
          )
          .catch((err) => {
            console.error(
              "[ATProto Spaces Sync] Lazy attachment load failed:",
              err
            );
          });
      })
    );
  }

  private registerAdaptiveSyncAndFocusHooks(): void {
    this.scheduler = new AdaptiveSyncScheduler({
      getMinDelayMs: () => Math.max(2, this.settings.pollMinSeconds || 10) * 1000,
      getMaxDelayMs: () => Math.max(10, this.settings.pollMaxSeconds || 60) * 1000,
      isEnabled: () => this.settings.adaptivePolling,
      onPoll: async () => {
        if (
          this.syncing ||
          !this.auth.isAuthenticated() ||
          (this.settings.e2eeEnabled && !this.e2eeKeys)
        ) {
          return false;
        }
        let changed = false;
        await pull(this, {
          silenceNotices: true,
          onChangesDetected: () => {
            changed = true;
          }
        });
        return changed || Object.keys(this.settings.operations).length > 0;
      }
    });
    this.scheduler.start();

    const flushOnBlur = () => {
      if (!this.settings.autoPush) {
        return;
      }
      if (
        Object.keys(this.settings.operations).length === 0 &&
        this.dirtyEditorPaths.size > 0
      ) {
        if (this.leafFlushTimer !== null) {
          window.clearTimeout(this.leafFlushTimer);
        }
        this.leafFlushTimer = window.setTimeout(() => {
          this.leafFlushTimer = null;
          void this.flushAutoPush("Blur");
        }, 350);
        return;
      }
      void this.flushAutoPush("Blur");
    };

    const scheduleFlushAfterLeavingNote = () => {
      const activeFile = this.app.workspace.getActiveFile();
      const currentPath = activeFile ? normalizePath(activeFile.path) : null;
      const prevPath = this.lastActiveFilePath;
      this.lastActiveFilePath = currentPath;

      if (!prevPath || prevPath === currentPath || !this.settings.autoPush) {
        return;
      }
      const prevWasEdited =
        Object.prototype.hasOwnProperty.call(this.settings.operations, prevPath) ||
        this.dirtyEditorPaths.has(prevPath);
      if (!prevWasEdited) {
        return;
      }
      if (this.leafFlushTimer !== null) {
        window.clearTimeout(this.leafFlushTimer);
      }
      this.leafFlushTimer = window.setTimeout(() => {
        this.leafFlushTimer = null;
        void this.flushAutoPush("Note switch/close");
      }, 350);
    };

    const initialActive = this.app.workspace.getActiveFile();
    this.lastActiveFilePath = initialActive
      ? normalizePath(initialActive.path)
      : null;

    this.registerEvent(
      this.app.workspace.on("editor-change", (_editor, info) => {
        const filePath = info.file ? normalizePath(info.file.path) : null;
        if (filePath) {
          this.dirtyEditorPaths.add(filePath);
          this.lastActiveFilePath = filePath;
        }
        if (this.settings.autoPush) {
          this.scheduleAutoPush();
        }
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", scheduleFlushAfterLeavingNote)
    );
    this.registerEvent(
      this.app.workspace.on("layout-change", scheduleFlushAfterLeavingNote)
    );
    this.registerEvent(
      this.app.workspace.on("quit", (tasks) => {
        if (
          !this.settings.autoPush ||
          !this.auth.isAuthenticated() ||
          (this.settings.e2eeEnabled && !this.e2eeKeys)
        ) {
          return;
        }
        if (
          Object.keys(this.settings.operations).length > 0 ||
          this.dirtyEditorPaths.size > 0
        ) {
          tasks.add(async () => {
            if (
              Object.keys(this.settings.operations).length === 0 &&
              this.dirtyEditorPaths.size > 0
            ) {
              await new Promise((resolve) => window.setTimeout(resolve, 250));
            }
            await this.flushAutoPush("Quit");
          });
        }
      })
    );

    const pullOnFocus = () => {
      if (
        !this.settings.adaptivePolling ||
        this.syncing ||
        !this.auth.isAuthenticated() ||
        (this.settings.e2eeEnabled && !this.e2eeKeys)
      ) {
        return;
      }
      this.scheduler?.notifyActivity();
      void pull(this, {
        silenceNotices: true,
        onChangesDetected: () => this.scheduler?.notifyActivity()
      }).catch((err) => {
        console.error("[ATProto Spaces Sync] Focus pull failed:", err);
      });
    };

    if (typeof window !== "undefined") {
      this.registerDomEvent(window, "blur", flushOnBlur);
      this.registerDomEvent(window, "focus", pullOnFocus);
    }
    if (typeof activeDocument !== "undefined") {
      this.registerDomEvent(activeDocument, "visibilitychange", () => {
        if (activeDocument.visibilityState === "hidden") {
          flushOnBlur();
        } else if (activeDocument.visibilityState === "visible") {
          pullOnFocus();
        }
      });
    }
  }

  private async withEchoSuppression<T>(
    path: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const normPath = normalizePath(path);
    const hadPrev = Object.prototype.hasOwnProperty.call(
      this.settings.operations,
      normPath
    );
    const prevOp = this.settings.operations[normPath];
    this.suppressedPaths.add(normPath);
    try {
      return await fn();
    } finally {
      if (hadPrev && prevOp !== undefined) {
        this.settings.operations[normPath] = prevOp;
      } else {
        delete this.settings.operations[normPath];
      }
      this.suppressedPaths.delete(normPath);
    }
  }

  private async ensureParentFolders(filePath: string): Promise<void> {
    const norm = normalizePath(filePath);
    const lastSlash = norm.lastIndexOf("/");
    if (lastSlash <= 0) return;
    const parentPath = norm.slice(0, lastSlash);
    await this.createFolder(parentPath);
  }

  async createFolder(path: string): Promise<TFolder | null> {
    const norm = normalizePath(path);
    if (!norm) return null;

    const parts = norm.split("/");
    let current = "";
    let lastFolder: TFolder | null = null;

    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (existing instanceof TFolder) {
        lastFolder = existing;
        continue;
      }

      if (isConfigPath(current, this.app.vault.configDir)) {
        if (!(await this.app.vault.adapter.exists(current))) {
          await this.withEchoSuppression(current, () =>
            this.app.vault.adapter.mkdir(current)
          );
        }
      } else if (!existing) {
        lastFolder = await this.withEchoSuppression(current, () =>
          this.app.vault.createFolder(current)
        );
      }
    }

    return lastFolder;
  }

  async createFile(
    path: string,
    data: ArrayBuffer | string,
    mtime?: number
  ): Promise<TFile | null> {
    const norm = normalizePath(path);
    await this.ensureParentFolders(norm);
    const writeOpts = mtime !== undefined ? { mtime } : undefined;

    if (isConfigPath(norm, this.app.vault.configDir)) {
      await this.withEchoSuppression(norm, async () => {
        if (typeof data === "string") {
          await this.app.vault.adapter.write(norm, data, writeOpts);
        } else {
          await this.app.vault.adapter.writeBinary(
            norm,
            toArrayBuffer(data),
            writeOpts
          );
        }
      });
      return null;
    }

    return await this.withEchoSuppression(norm, async () => {
      if (typeof data === "string") {
        return await this.app.vault.create(norm, data, writeOpts);
      }
      return await this.app.vault.createBinary(
        norm,
        toArrayBuffer(data),
        writeOpts
      );
    });
  }

  async modifyFile(
    file: TFile,
    data: ArrayBuffer | string,
    mtime?: number
  ): Promise<void> {
    const writeOpts = mtime !== undefined ? { mtime } : undefined;
    await this.withEchoSuppression(file.path, async () => {
      if (typeof data === "string") {
        await this.app.vault.process(file, () => data, writeOpts);
      } else {
        await this.app.vault.modifyBinary(
          file,
          toArrayBuffer(data),
          writeOpts
        );
      }
    });
  }

  async upsertFile(
    path: string,
    data: ArrayBuffer | string,
    mtime?: number
  ): Promise<TFile | null> {
    const norm = normalizePath(path);
    const existing = this.app.vault.getAbstractFileByPath(norm);
    if (existing instanceof TFile) {
      await this.modifyFile(existing, data, mtime);
      return existing;
    }
    return await this.createFile(norm, data, mtime);
  }

  async deleteFile(fileOrPath: TAbstractFile | string): Promise<boolean> {
    const normPath = normalizePath(
      typeof fileOrPath === "string" ? fileOrPath : fileOrPath.path
    );
    if (!normPath) return false;

    const target =
      typeof fileOrPath === "string"
        ? this.app.vault.getAbstractFileByPath(normPath)
        : fileOrPath;

    if (target) {
      await this.withEchoSuppression(normPath, () =>
        this.app.fileManager.trashFile(target)
      );
      return true;
    }

    if (isConfigPath(normPath, this.app.vault.configDir)) {
      const stat = await this.app.vault.adapter.stat(normPath);
      if (!stat) return false;
      await this.withEchoSuppression(normPath, async () => {
        if (stat.type === "folder") {
          await this.app.vault.adapter.rmdir(normPath, true);
        } else {
          await this.app.vault.adapter.remove(normPath);
        }
      });
      return true;
    }

    return false;
  }

  async renameFile(oldPath: string, newPath: string): Promise<boolean> {
    const normOld = normalizePath(oldPath);
    const normNew = normalizePath(newPath);
    if (!normOld || !normNew || normOld === normNew) return false;

    const target = this.app.vault.getAbstractFileByPath(normOld);
    if (!target) return false;

    await this.ensureParentFolders(normNew);

    const hadOld = Object.prototype.hasOwnProperty.call(
      this.settings.operations,
      normOld
    );
    const prevOld = this.settings.operations[normOld];
    const hadNew = Object.prototype.hasOwnProperty.call(
      this.settings.operations,
      normNew
    );
    const prevNew = this.settings.operations[normNew];

    this.suppressedPaths.add(normOld);
    this.suppressedPaths.add(normNew);
    try {
      await this.app.fileManager.renameFile(target, normNew);
      return true;
    } finally {
      if (hadOld && prevOld !== undefined) {
        this.settings.operations[normOld] = prevOld;
      } else {
        delete this.settings.operations[normOld];
      }
      if (hadNew && prevNew !== undefined) {
        this.settings.operations[normNew] = prevNew;
      } else {
        delete this.settings.operations[normNew];
      }
      this.suppressedPaths.delete(normOld);
      this.suppressedPaths.delete(normNew);
    }
  }

  async deleteFilesMinimumOperations(paths: string[]): Promise<void> {
    // Sort shallowest paths first so parent folder trash covers descendants
    const sorted = Array.from(
      new Set(paths.map((p) => normalizePath(p)).filter(Boolean))
    ).sort((a, b) => {
      const depthDiff = a.split("/").length - b.split("/").length;
      return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
    });

    const deletedRoots: string[] = [];
    for (const p of sorted) {
      const coveredByParent = deletedRoots.some(
        (root) => p === root || p.startsWith(`${root}/`)
      );
      if (coveredByParent) {
        continue;
      }
      const deleted = await this.deleteFile(p);
      if (deleted) {
        deletedRoots.push(p);
      }
    }
  }
}
