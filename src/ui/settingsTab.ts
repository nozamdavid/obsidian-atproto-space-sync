import { App, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import { exportVaultKeysToCache } from "../atproto/e2ee";
import {
  isLoopbackClientId,
  isLoopbackServerSupported
} from "../atproto/loopbackServer";
import { buildSpaceUri, sanitizeSpaceKey } from "../atproto/recordCodec";
import { SyncPluginContext } from "../sync/context";
import { materializeAllDeferred } from "../sync/materialize";
import {
  migrateSpaceToEncrypted,
  migrateSpaceToPlaintext
} from "../sync/migrateE2ee";
import { pull } from "../sync/pull";
import { push } from "../sync/push";
import { reset } from "../sync/reset";
import {
  AuthMode,
  ConflictStrategy,
  DEFAULT_OAUTH_REDIRECT_URI,
  SPACE_TYPE_NSID
} from "../types";
import { ConfirmE2eeMigrationModal, OAuthCallbackModal } from "./modals";

export interface SyncPluginWithCommands extends SyncPluginContext {
  runFullSync(): Promise<void>;
  scheduleAutoPush(): void;
  refreshScheduler(): void;
  startDesktopLoopbackOAuth(
    handleOrDid: string,
    onSignedIn?: () => void
  ): Promise<{ authorizeUrl: string; redirectUri: string }>;
  enableOrUnlockE2ee(passphrase: string): Promise<"initialized" | "unlocked">;
  lockE2ee(clearRememberedKey?: boolean): Promise<void>;
  disableE2ee(): Promise<void>;
}

export class AtprotoSpaceSyncSettingTab extends PluginSettingTab {
  private readonly plugin: SyncPluginWithCommands;
  private pdsPassword = "";
  private e2eePassphrase = "";
  private lastAuthorizeUrl = "";

  constructor(app: App, plugin: SyncPluginWithCommands) {
    super(app, plugin as unknown as Plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    this.renderStatusBanner(containerEl);
    this.renderAuthSection(containerEl);
    this.renderSpaceSection(containerEl);
    this.renderE2eeSection(containerEl);
    this.renderSyncBehaviorSection(containerEl);
    this.renderMaintenanceSection(containerEl);
  }

  private renderStatusBanner(containerEl: HTMLElement): void {
    const { auth, settings } = this.plugin;
    const isAuth = auth.isAuthenticated();
    const banner = containerEl.createDiv({
      cls: `atproto-callout ${isAuth ? "is-success" : "is-info"}`
    });

    if (isAuth) {
      const identity = settings.handle
        ? `@${settings.handle.replace(/^@/, "")} (${settings.did})`
        : settings.did;
      banner.createEl("strong", {
        text: `Connected (${settings.authMode === "oauth" ? "OAuth 2.0" : "PDS Session"})`
      });
      banner.createEl("div", {
        text: `Account: ${identity} • PDS: ${settings.pdsUrl}`
      });
    } else {
      banner.createEl("strong", { text: "Not signed in" });
      banner.createEl("div", {
        text: "Sign in with ATProto OAuth 2.0 (recommended) or a legacy PDS session below to sync your vault."
      });
    }
  }

  private renderAuthSection(containerEl: HTMLElement): void {
    const { settings, auth, space } = this.plugin;

    new Setting(containerEl).setName("Authentication").setHeading();

    new Setting(containerEl)
      .setName("Authentication mode")
      .setDesc("OAuth 2.0 (PKCE + DPoP) is recommended for scoped Space access.")
      .addDropdown((dd) =>
        dd
          .addOption("oauth", "OAuth 2.0 (PKCE + DPoP) — Recommended")
          .addOption("pds-session", "PDS Session (Handle + Password)")
          .setValue(settings.authMode)
          .onChange(async (val) => {
            settings.authMode = val as AuthMode;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    new Setting(containerEl)
      .setName("Handle or DID")
      .setDesc("Your ATProto handle (e.g. alice.bsky.social) or DID.")
      .addText((text) =>
        text
          .setPlaceholder("alice.bsky.social")
          .setValue(settings.handle || settings.did)
          .onChange(async (val) => {
            const trimmed = val.trim();
            if (trimmed.startsWith("did:")) {
              settings.did = trimmed;
            } else {
              settings.handle = trimmed.replace(/^@/, "");
            }
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("PDS URL")
      .setDesc("Your Personal Data Server URL (resolved automatically when signing in).")
      .addText((text) =>
        text
          .setPlaceholder("https://bsky.social")
          .setValue(settings.pdsUrl)
          .onChange(async (val) => {
            settings.pdsUrl = val.trim() || "https://bsky.social";
            await this.plugin.saveSettings();
          })
      );

    if (settings.authMode === "oauth") {
      const loopbackAvailable = isLoopbackServerSupported();
      const customClientId = isLoopbackClientId(settings.oauthClientId)
        ? ""
        : settings.oauthClientId;
      const usingLoopback = loopbackAvailable && !customClientId.trim();

      new Setting(containerEl)
        .setName("OAuth Client ID (optional on desktop)")
        .setDesc(
          loopbackAvailable
            ? "Leave blank on desktop for automatic zero-config localhost loopback OAuth. Enter a hosted HTTPS client-metadata.json URL to use a custom client."
            : "URL to your hosted HTTPS OAuth client-metadata.json document (required on mobile)."
        )
        .addText((text) =>
          text
            .setPlaceholder(
              loopbackAvailable
                ? "Automatic (desktop localhost loopback)"
                : "https://example.com/client-metadata.json"
            )
            .setValue(customClientId)
            .onChange(async (val) => {
              settings.oauthClientId = val.trim();
              await this.plugin.saveSettings();
            })
        );

      if (!usingLoopback) {
        new Setting(containerEl)
          .setName("OAuth Redirect URI")
          .setDesc(
            `Deep link registered in Obsidian (${DEFAULT_OAUTH_REDIRECT_URI}). Must match your client metadata.`
          )
          .addText((text) =>
            text
              .setPlaceholder(DEFAULT_OAUTH_REDIRECT_URI)
              .setValue(
                settings.oauthRedirectUri.startsWith("http://127.0.0.1:")
                  ? DEFAULT_OAUTH_REDIRECT_URI
                  : settings.oauthRedirectUri
              )
              .onChange(async (val) => {
                settings.oauthRedirectUri =
                  val.trim() || DEFAULT_OAUTH_REDIRECT_URI;
                await this.plugin.saveSettings();
              })
          );
      }

      new Setting(containerEl)
        .setName("OAuth Sign-In")
        .setDesc(
          usingLoopback
            ? "Starts a temporary local callback server on 127.0.0.1, opens your browser to authorize, and completes sign-in automatically."
            : "Opens your browser to authorize Obsidian Space Sync, then returns via your configured redirect URI."
        )
        .addButton((btn) =>
          btn
            .setButtonText("Sign in with ATProto")
            .setCta()
            .onClick(async () => {
              const handleOrDid = (settings.handle || settings.did).trim();
              if (!handleOrDid) {
                new Notice("Please enter your ATProto handle or DID first.");
                return;
              }

              const activeCustomClientId = isLoopbackClientId(
                settings.oauthClientId
              )
                ? ""
                : settings.oauthClientId.trim();
              const shouldUseLoopback =
                isLoopbackServerSupported() && !activeCustomClientId;

              if (!shouldUseLoopback && !activeCustomClientId) {
                new Notice(
                  "Please enter a hosted HTTPS OAuth Client ID (localhost loopback OAuth is desktop-only)."
                );
                return;
              }

              btn.setDisabled(true);
              try {
                let authorizeUrl: string;
                if (shouldUseLoopback) {
                  const res = await this.plugin.startDesktopLoopbackOAuth(
                    handleOrDid,
                    () => this.display()
                  );
                  authorizeUrl = res.authorizeUrl;
                } else {
                  const res = await auth.startOAuthFlow({
                    handleOrDid,
                    clientId: activeCustomClientId,
                    redirectUri:
                      settings.oauthRedirectUri.trim() ||
                      DEFAULT_OAUTH_REDIRECT_URI,
                    spaceType: settings.spaceType
                  });
                  authorizeUrl = res.authorizeUrl;
                  await this.plugin.saveSettings();
                }

                this.lastAuthorizeUrl = authorizeUrl;

                if (
                  typeof window !== "undefined" &&
                  typeof window.open === "function"
                ) {
                  window.open(authorizeUrl, "_blank");
                }
                new Notice(
                  shouldUseLoopback
                    ? "Browser opened for ATProto OAuth. Complete login there — Obsidian will finish signing in automatically."
                    : "Browser opened for ATProto OAuth. If Obsidian does not auto-redirect, use 'Complete OAuth manually'."
                );
                this.display();
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                new Notice(`Failed to start OAuth flow: ${msg}`);
              } finally {
                btn.setDisabled(false);
              }
            })
        )
        .addButton((btn) =>
          btn.setButtonText("Complete OAuth manually").onClick(() => {
            new OAuthCallbackModal(this.app, this.plugin, () => {
              this.display();
            }).open();
          })
        );

      if (this.lastAuthorizeUrl) {
        const linkBox = containerEl.createDiv({ cls: "atproto-callout is-info" });
        linkBox.createSpan({ text: "Authorization URL: " });
        linkBox.createEl("a", {
          text: this.lastAuthorizeUrl,
          href: this.lastAuthorizeUrl
        });
      }
    } else {
      new Setting(containerEl)
        .setName("Account Password (Legacy Session)")
        .setDesc(
          "Used only to create a PDS session and never written to data.json. Note: per the ATProto Spaces spec, PDSes reject app passwords for Space endpoints — use OAuth 2.0 for production accounts."
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("Account password")
            .setValue(this.pdsPassword)
            .onChange((val) => {
              this.pdsPassword = val;
            });
        })
        .addButton((btn) =>
          btn
            .setButtonText("Sign in")
            .setCta()
            .onClick(async () => {
              const identifier = (settings.handle || settings.did).trim();
              if (!identifier || !this.pdsPassword) {
                new Notice("Enter both your handle/DID and password.");
                return;
              }
              btn.setDisabled(true);
              try {
                const res = await auth.loginWithPdsPassword({
                  identifier,
                  password: this.pdsPassword,
                  pdsUrl: settings.pdsUrl
                });
                settings.did = res.did;
                settings.handle = res.handle;
                settings.pdsUrl = res.pdsUrl;
                this.pdsPassword = "";
                await this.plugin.saveSettings();
                this.plugin.updateStatusBar();
                new Notice(`Signed in as @${res.handle}.`);
                this.display();
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                new Notice(`Sign-in failed: ${msg}`);
              } finally {
                btn.setDisabled(false);
              }
            })
        );
    }

    new Setting(containerEl)
      .setName("Connection actions")
      .addButton((btn) =>
        btn.setButtonText("Test connection").onClick(async () => {
          btn.setDisabled(true);
          try {
            const ok = await space.checkConnection();
            new Notice(
              ok
                ? "ATProto connection healthy."
                : "Connection check failed. Please sign in again."
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            new Notice(`Connection error: ${msg}`);
          } finally {
            btn.setDisabled(false);
          }
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Sign out")
          .setWarning()
          .onClick(async () => {
            auth.logout();
            this.plugin.e2eeKeys = null;
            this.pdsPassword = "";
            this.e2eePassphrase = "";
            await this.plugin.saveSettings();
            this.plugin.updateStatusBar();
            new Notice("Signed out of ATProto.");
            this.display();
          })
      );
  }

  private renderSpaceSection(containerEl: HTMLElement): void {
    const { settings, space } = this.plugin;
    const defaultKey = sanitizeSpaceKey(this.app.vault.getName());
    const effectiveKey = settings.spaceKey.trim() || defaultKey;
    const effectiveType = settings.spaceType.trim() || SPACE_TYPE_NSID;
    const computedUri =
      settings.spaceUri ||
      (settings.did ? buildSpaceUri(settings.did, effectiveType, effectiveKey) : "(sign in to resolve DID)");

    new Setting(containerEl).setName("Space Configuration").setHeading();

    new Setting(containerEl)
      .setName("Space Key (skey)")
      .setDesc(
        `Unique key for this vault's ATProto Space. Defaults to sanitized vault name (${defaultKey}).`
      )
      .addText((text) =>
        text
          .setPlaceholder(defaultKey)
          .setValue(settings.spaceKey)
          .onChange(async (val) => {
            settings.spaceKey = val.trim();
            settings.spaceUri = settings.did
              ? buildSpaceUri(
                  settings.did,
                  settings.spaceType || SPACE_TYPE_NSID,
                  settings.spaceKey || defaultKey
                )
              : "";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Space Type NSID")
      .setDesc(`Lexicon NSID for the Space (default: ${SPACE_TYPE_NSID}).`)
      .addText((text) =>
        text
          .setPlaceholder(SPACE_TYPE_NSID)
          .setValue(settings.spaceType)
          .onChange(async (val) => {
            settings.spaceType = val.trim() || SPACE_TYPE_NSID;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Space URI")
      .setDesc(computedUri)
      .addButton((btn) =>
        btn
          .setButtonText("Create / Verify Space")
          .setCta()
          .onClick(async () => {
            if (!this.plugin.auth.isAuthenticated()) {
              new Notice("Please sign in first.");
              return;
            }
            btn.setDisabled(true);
            try {
              const skey = settings.spaceKey.trim() || defaultKey;
              const uri = await space.ensureSpace(
                settings.spaceType || SPACE_TYPE_NSID,
                skey
              );
              settings.spaceKey = skey;
              settings.spaceUri = uri;
              await this.plugin.saveSettings();
              new Notice(`Space verified: ${uri}`);
              this.display();
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              new Notice(`Failed to verify Space: ${msg}`);
            } finally {
              btn.setDisabled(false);
            }
          })
      );
  }

  private renderE2eeSection(containerEl: HTMLElement): void {
    const { settings } = this.plugin;
    const isUnlocked = Boolean(this.plugin.e2eeKeys);

    new Setting(containerEl)
      .setName("End-to-End Encryption (Optional)")
      .setHeading();

    const statusText = !settings.e2eeEnabled
      ? "Disabled — files are stored privately in your ATProto Space without client-side encryption."
      : isUnlocked
        ? "Enabled and unlocked (AES-256-GCM). Note contents, attachments, and file/folder paths are encrypted before leaving this device."
        : "Enabled but locked — enter your passphrase below to unlock syncing.";

    const callout = containerEl.createDiv({
      cls: `atproto-callout ${
        !settings.e2eeEnabled
          ? "is-info"
          : isUnlocked
            ? "is-success"
            : "is-warning"
      }`
    });
    callout.createEl("div", { text: statusText });

    new Setting(containerEl)
      .setName("Enable End-to-End Encryption")
      .setDesc(
        "Optional client-side AES-256-GCM encryption so even your PDS host cannot read your vault. If you lose your passphrase, encrypted remote notes cannot be recovered."
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.e2eeEnabled).onChange(async (val) => {
          if (!val) {
            await this.plugin.disableE2ee();
            this.e2eePassphrase = "";
            new Notice("End-to-end encryption disabled.");
          } else {
            settings.e2eeEnabled = true;
            await this.plugin.saveSettings();
            this.plugin.updateStatusBar();
          }
          this.display();
        })
      );

    if (settings.e2eeEnabled) {
      new Setting(containerEl)
        .setName("Encryption Passphrase")
        .setDesc(
          "Used with PBKDF2-SHA256 (600,000 iterations) + HKDF to derive encryption keys. The passphrase itself is never saved."
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("Enter vault encryption passphrase")
            .setValue(this.e2eePassphrase)
            .onChange((val) => {
              this.e2eePassphrase = val;
            });
        })
        .addButton((btn) =>
          btn
            .setButtonText(isUnlocked ? "Re-verify / Unlock" : "Unlock / Initialize")
            .setCta()
            .onClick(async () => {
              if (!this.e2eePassphrase) {
                new Notice("Enter an E2EE passphrase first.");
                return;
              }
              btn.setDisabled(true);
              try {
                const mode = await this.plugin.enableOrUnlockE2ee(
                  this.e2eePassphrase
                );
                this.e2eePassphrase = "";
                new Notice(
                  mode === "initialized"
                    ? "E2EE initialized for this ATProto Space."
                    : "E2EE unlocked successfully."
                );
                this.display();
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                new Notice(`E2EE unlock failed: ${msg}`);
              } finally {
                btn.setDisabled(false);
              }
            })
        );

      new Setting(containerEl)
        .setName("Remember derived key on this device")
        .setDesc(
          "Store derived key bytes locally in this plugin's unsynced data.json so you don't need to unlock on every restart."
        )
        .addToggle((toggle) =>
          toggle.setValue(settings.e2eeRememberKey).onChange(async (val) => {
            settings.e2eeRememberKey = val;
            if (!val) {
              settings.e2eeKeyCache = undefined;
            } else if (this.plugin.e2eeKeys) {
              settings.e2eeKeyCache = exportVaultKeysToCache(
                this.plugin.e2eeKeys
              );
            }
            await this.plugin.saveSettings();
          })
        );

      if (isUnlocked) {
        new Setting(containerEl)
          .setName("Migrate existing Space records")
          .setDesc(
            "Re-encrypt older plaintext records already in this Space, or decrypt everything back to plaintext and disable E2EE."
          )
          .addButton((btn) =>
            btn
              .setButtonText("Re-encrypt Existing Space")
              .setCta()
              .onClick(async () => {
                const confirmed = await ConfirmE2eeMigrationModal.prompt(
                  this.app,
                  "encrypt"
                );
                if (!confirmed) return;
                btn.setDisabled(true);
                try {
                  await migrateSpaceToEncrypted(this.plugin);
                  this.display();
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  new Notice(`Space re-encryption failed: ${msg}`);
                } finally {
                  btn.setDisabled(false);
                }
              })
          )
          .addButton((btn) =>
            btn
              .setButtonText("Decrypt & Disable E2EE")
              .setWarning()
              .onClick(async () => {
                const confirmed = await ConfirmE2eeMigrationModal.prompt(
                  this.app,
                  "decrypt"
                );
                if (!confirmed) return;
                btn.setDisabled(true);
                try {
                  await migrateSpaceToPlaintext(this.plugin);
                  this.e2eePassphrase = "";
                  this.display();
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  new Notice(`Space decryption failed: ${msg}`);
                } finally {
                  btn.setDisabled(false);
                }
              })
          );

        new Setting(containerEl)
          .setName("Lock vault encryption")
          .setDesc("Clear the unlocked key from memory (and local device cache).")
          .addButton((btn) =>
            btn
              .setButtonText("Lock Now")
              .setWarning()
              .onClick(async () => {
                await this.plugin.lockE2ee(true);
                new Notice("Vault E2EE locked.");
                this.display();
              })
          );
      }
    }
  }

  private renderSyncBehaviorSection(containerEl: HTMLElement): void {
    const { settings } = this.plugin;

    new Setting(containerEl).setName("Sync Behavior").setHeading();

    new Setting(containerEl)
      .setName("Auto-push changes")
      .setDesc("Automatically push local changes after a short debounce delay.")
      .addToggle((toggle) =>
        toggle.setValue(settings.autoPush).onChange(async (val) => {
          settings.autoPush = val;
          await this.plugin.saveSettings();
          if (val) {
            this.plugin.scheduleAutoPush();
          }
        })
      );

    new Setting(containerEl)
      .setName("Auto-push delay (seconds)")
      .setDesc("Wait time after the last local edit before auto-pushing (minimum 5s).")
      .addText((text) =>
        text
          .setPlaceholder("60")
          .setValue(String(settings.autoPushDelaySeconds))
          .onChange(async (val) => {
            const parsed = Number.parseInt(val, 10);
            if (!Number.isNaN(parsed) && parsed >= 5) {
              settings.autoPushDelaySeconds = parsed;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName(`Sync ${this.app.vault.configDir} config files`)
      .setDesc(
        "Sync Obsidian settings, themes, and whitelisted plugin files (never syncs this plugin's auth tokens)."
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.syncConfigFiles).onChange(async (val) => {
          settings.syncConfigFiles = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Adaptive background polling & focus/blur sync")
      .setDesc(
        "Polls starting at 10s (backing off to 60s when idle), pulls when focusing Obsidian, and flushes pending edits on blur when auto-push is enabled."
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.adaptivePolling).onChange(async (val) => {
          settings.adaptivePolling = val;
          await this.plugin.saveSettings();
          this.plugin.refreshScheduler();
        })
      );

    new Setting(containerEl)
      .setName("Observed deletes only (deletion safety)")
      .setDesc(
        "Only propagate deletions observed live in Obsidian. Files merely missing during a scan are restored instead of deleted from your Space."
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.observedDeletesOnly).onChange(async (val) => {
          settings.observedDeletesOnly = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Lazy-load large attachments")
      .setDesc(
        "Defer downloading large remote attachments during sync and fetch them automatically when you open a note that embeds or links to them."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(settings.lazyAttachmentsEnabled)
          .onChange(async (val) => {
            settings.lazyAttachmentsEnabled = val;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (settings.lazyAttachmentsEnabled) {
      const currentMb = Math.max(
        1,
        Math.round(settings.lazyAttachmentThresholdBytes / (1024 * 1024))
      );
      new Setting(containerEl)
        .setName("Lazy attachment size threshold (MB)")
        .setDesc("Remote attachments larger than this size are deferred until opened.")
        .addText((text) =>
          text
            .setPlaceholder("5")
            .setValue(String(currentMb))
            .onChange(async (val) => {
              const parsed = Number.parseFloat(val);
              if (!Number.isNaN(parsed) && parsed >= 0.5) {
                settings.lazyAttachmentThresholdBytes = Math.round(
                  parsed * 1024 * 1024
                );
                await this.plugin.saveSettings();
              }
            })
        );
    }

    new Setting(containerEl)
      .setName("Conflict resolution")
      .setDesc(
        "Non-overlapping text edits are automatically 3-way merged first. This fallback applies only to overlapping edits or binary files."
      )
      .addDropdown((dd) =>
        dd
          .addOption("keep-both", "Keep both (conflict copy)")
          .addOption("keep-local", "Keep local")
          .addOption("keep-remote", "Keep remote")
          .setValue(settings.conflictStrategy)
          .onChange(async (val) => {
            settings.conflictStrategy = val as ConflictStrategy;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Ignore patterns")
      .setDesc("Paths or glob patterns to exclude from sync (one per line).")
      .addTextArea((area) =>
        area
          .setPlaceholder(".DS_Store\nThumbs.db\n.trash/")
          .setValue(settings.ignorePatterns.join("\n"))
          .onChange(async (val) => {
            settings.ignorePatterns = val
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          })
      );
  }

  private renderMaintenanceSection(containerEl: HTMLElement): void {
    const { settings } = this.plugin;

    new Setting(containerEl).setName("Maintenance & Diagnostics").setHeading();

    const lastSyncedText = settings.lastSyncedAt
      ? new Date(settings.lastSyncedAt).toLocaleString()
      : "Never";
    const pendingCount = Object.keys(settings.operations).length;
    const trackedCount = Object.keys(settings.syncedIndex).length;
    const deferredCount = Object.values(settings.syncedIndex).filter(
      (m) => m.deferred
    ).length;

    const statsEl = containerEl.createDiv({ cls: "atproto-status-summary" });
    statsEl.createEl("div", {
      text: `Last synced: ${lastSyncedText}`
    });
    statsEl.createEl("div", {
      text: `Repo revision: ${settings.lastRepoRev || "(none)"} • Tracked items: ${trackedCount} • Pending local ops: ${pendingCount}${deferredCount > 0 ? ` • Deferred attachments: ${deferredCount}` : ""}`
    });

    if (deferredCount > 0) {
      new Setting(containerEl)
        .setName("Deferred attachments")
        .setDesc(
          `${deferredCount} large attachment(s) are deferred and will download when opened, or you can fetch them all now.`
        )
        .addButton((btn) =>
          btn.setButtonText("Download All Deferred").onClick(async () => {
            btn.setDisabled(true);
            try {
              await materializeAllDeferred(this.plugin);
              this.display();
            } catch (err) {
              new Notice(
                `Download failed: ${err instanceof Error ? err.message : String(err)}`
              );
            } finally {
              btn.setDisabled(false);
            }
          })
        );
    }

    new Setting(containerEl)
      .setName("Manual sync actions")
      .addButton((btn) =>
        btn
          .setButtonText("Sync Now")
          .setCta()
          .onClick(async () => {
            await this.plugin.runFullSync();
            this.display();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Pull").onClick(async () => {
          try {
            await pull(this.plugin);
          } catch (err) {
            new Notice(`Pull failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          this.display();
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Push").onClick(async () => {
          try {
            await push(this.plugin);
          } catch (err) {
            new Notice(`Push failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          this.display();
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Full Resync").onClick(async () => {
          try {
            await pull(this.plugin, { forceFullSync: true });
          } catch (err) {
            new Notice(`Full resync failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          this.display();
        })
      );

    new Setting(containerEl)
      .setName("Reset local vault")
      .setDesc("Discard unpushed local changes and match the remote ATProto Space.")
      .addButton((btn) =>
        btn
          .setButtonText("Reset Local Vault")
          .setWarning()
          .onClick(async () => {
            try {
              await reset(this.plugin);
            } catch (err) {
              new Notice(`Reset failed: ${err instanceof Error ? err.message : String(err)}`);
            }
            this.display();
          })
      );

    if (settings.recentConflicts.length > 0) {
      const conflictsBox = containerEl.createDiv({ cls: "atproto-callout is-warning" });
      conflictsBox.createEl("strong", {
        text: `Recent conflicts (${settings.recentConflicts.length})`
      });
      const list = conflictsBox.createEl("ul");
      for (const c of settings.recentConflicts.slice(0, 10)) {
        const when = new Date(c.detectedAt).toLocaleString();
        const detail = c.conflictCopyPath
          ? `${c.path} → ${c.conflictCopyPath} (${c.strategy}, ${when})`
          : `${c.path} (${c.strategy}, ${when})`;
        list.createEl("li", { text: detail });
      }
      new Setting(containerEl).addButton((btn) =>
        btn.setButtonText("Clear conflict log").onClick(async () => {
          settings.recentConflicts = [];
          await this.plugin.saveSettings();
          this.display();
        })
      );
    }
  }
}
