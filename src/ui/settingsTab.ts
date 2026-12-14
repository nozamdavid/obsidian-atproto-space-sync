import {
  App,
  Notice,
  Plugin,
  PluginSettingTab,
  type SettingDefinitionItem
} from "obsidian";
import { resolveHostedOAuthConfig } from "../atproto/auth";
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
  DEFAULT_HOSTED_OAUTH_CLIENT_ID,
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

  onAuthStateChanged(): void {
    if (!this.plugin.settings.pendingOAuth) {
      this.lastAuthorizeUrl = "";
    }
    if (this.containerEl.isConnected) {
      this.update();
    }
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const { settings, auth, space } = this.plugin;
    const defaultKey = sanitizeSpaceKey(this.app.vault.getName());
    const loopbackAvailable = isLoopbackServerSupported();

    const isOAuth = () => settings.authMode === "oauth";
    const isUsingLoopback = () => {
      const custom = isLoopbackClientId(settings.oauthClientId)
        ? ""
        : settings.oauthClientId.trim();
      return loopbackAvailable && !custom;
    };

    return [
      {
        name: "Connection status",
        searchable: false,
        render: (setting) => {
          setting.settingEl.empty();
          const isAuth = auth.isAuthenticated();
          const banner = setting.settingEl.createDiv({
            cls: `atproto-callout ${isAuth ? "is-success" : "is-info"}`
          });

          if (isAuth) {
            const identity = settings.handle
              ? `@${settings.handle.replace(/^@/, "")} (${settings.did})`
              : settings.did;
            banner.createEl("strong", {
              text: `Connected (${settings.authMode === "oauth" ? "OAuth 2.0" : "PDS Session"})`
            });
            banner.createDiv({
              text: `Account: ${identity} • PDS: ${settings.pdsUrl}`
            });
          } else {
            banner.createEl("strong", { text: "Not signed in" });
            banner.createDiv({
              text: "Sign in with ATProto OAuth 2.0 (recommended) or a legacy PDS session below to sync your vault."
            });
          }
        }
      },
      {
        type: "group",
        heading: "Authentication",
        items: [
          {
            name: "Authentication mode",
            desc: "OAuth 2.0 (PKCE + DPoP) is recommended for scoped Space access.",
            render: (setting) => {
              setting.addDropdown((dd) =>
                dd
                  .addOption("oauth", "OAuth 2.0 (PKCE + DPoP) — Recommended")
                  .addOption("pds-session", "PDS session (handle + password)")
                  .setValue(settings.authMode)
                  .onChange(async (val) => {
                    settings.authMode = val as AuthMode;
                    await this.plugin.saveSettings();
                    this.update();
                  })
              );
            }
          },
          {
            name: "Handle or DID",
            desc: "Your ATProto handle (e.g. alice.bsky.social) or DID.",
            render: (setting) => {
              setting.addText((text) =>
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
            }
          },
          {
            name: "PDS URL",
            desc: "Your Personal Data Server URL (resolved automatically when signing in).",
            render: (setting) => {
              setting.addText((text) =>
                text
                  .setPlaceholder("https://bsky.social")
                  .setValue(settings.pdsUrl)
                  .onChange(async (val) => {
                    settings.pdsUrl = val.trim() || "https://bsky.social";
                    await this.plugin.saveSettings();
                  })
              );
            }
          },
          {
            name: "OAuth client ID (optional)",
            desc: loopbackAvailable
              ? "Leave blank on desktop for automatic localhost loopback OAuth. Enter a hosted HTTPS client-metadata.json URL to use a hosted client."
              : `Leave blank to use the default hosted wisp.place client (${DEFAULT_HOSTED_OAUTH_CLIENT_ID}), or enter your own HTTPS client-metadata.json URL.`,
            visible: isOAuth,
            render: (setting) => {
              const customClientId = isLoopbackClientId(settings.oauthClientId)
                ? ""
                : settings.oauthClientId;
              setting.addText((text) =>
                text
                  .setPlaceholder(
                    loopbackAvailable
                      ? "Automatic (desktop localhost loopback)"
                      : DEFAULT_HOSTED_OAUTH_CLIENT_ID
                  )
                  .setValue(customClientId)
                  .onChange(async (val) => {
                    settings.oauthClientId = val.trim();
                    await this.plugin.saveSettings();
                    this.update();
                  })
              );
            }
          },
          {
            name: "OAuth redirect URI (optional)",
            desc: "HTTPS callback page that bounces back to Obsidian (obsidian://atproto-space-sync). Leave blank to auto-derive callback.html next to your client metadata.",
            visible: () => isOAuth() && !isUsingLoopback(),
            render: (setting) => {
              const resolved = resolveHostedOAuthConfig(
                settings.oauthClientId,
                settings.oauthRedirectUri
              );
              const displayedRedirect =
                settings.oauthRedirectUri.trim() === "" ||
                settings.oauthRedirectUri.startsWith("http://127.0.0.1:") ||
                settings.oauthRedirectUri.startsWith("http://localhost:") ||
                settings.oauthRedirectUri.trim() ===
                  "obsidian://atproto-space-sync"
                  ? ""
                  : settings.oauthRedirectUri;
              setting.addText((text) =>
                text
                  .setPlaceholder(resolved.redirectUri)
                  .setValue(displayedRedirect)
                  .onChange(async (val) => {
                    settings.oauthRedirectUri = val.trim();
                    await this.plugin.saveSettings();
                  })
              );
            }
          },
          {
            name: "OAuth sign-in",
            desc: loopbackAvailable
              ? "Starts a temporary local callback server on desktop (or uses your custom client metadata), opens your browser to authorize, and completes sign-in."
              : "Opens your browser to authorize via the hosted HTTPS OAuth callback page and returns to Obsidian automatically.",
            visible: isOAuth,
            render: (setting) => {
              setting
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

                      btn.setDisabled(true);
                      try {
                        let authorizeUrl: string;
                        if (shouldUseLoopback) {
                          const res = await this.plugin.startDesktopLoopbackOAuth(
                            handleOrDid,
                            () => {
                              this.lastAuthorizeUrl = "";
                              this.update();
                            }
                          );
                          authorizeUrl = res.authorizeUrl;
                        } else {
                          const hosted = resolveHostedOAuthConfig(
                            settings.oauthClientId,
                            settings.oauthRedirectUri
                          );
                          const res = await auth.startOAuthFlow({
                            handleOrDid,
                            clientId: hosted.clientId,
                            redirectUri: hosted.redirectUri,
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
                            ? "Browser opened for ATProto OAuth. Complete login there — sign-in will finish automatically."
                            : "Browser opened for ATProto OAuth. If Obsidian does not reopen automatically, copy the callback URL and use 'Complete OAuth manually'."
                        );
                        this.update();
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
                      this.lastAuthorizeUrl = "";
                      this.update();
                    }).open();
                  })
                );
            }
          },
          {
            name: "Authorization link",
            searchable: false,
            visible: () =>
              isOAuth() &&
              Boolean(this.lastAuthorizeUrl) &&
              Boolean(settings.pendingOAuth),
            render: (setting) => {
              setting.settingEl.empty();
              const linkBox = setting.settingEl.createDiv({
                cls: "atproto-callout is-info"
              });
              linkBox.createSpan({ text: "Authorization URL: " });
              linkBox.createEl("a", {
                text: this.lastAuthorizeUrl,
                href: this.lastAuthorizeUrl
              });
            }
          },
          {
            name: "Account password (legacy session)",
            desc: "Used only to create a PDS session and never written to data.json. Note: per the ATProto Spaces spec, PDSes reject app passwords for Space endpoints — use OAuth 2.0 for production accounts.",
            visible: () => !isOAuth(),
            render: (setting) => {
              setting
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
                        this.update();
                      } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        new Notice(`Sign-in failed: ${msg}`);
                      } finally {
                        btn.setDisabled(false);
                      }
                    })
                );
            }
          },
          {
            name: "Connection actions",
            render: (setting) => {
              setting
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
                    .setDestructive()
                    .onClick(async () => {
                      auth.logout();
                      this.plugin.e2eeKeys = null;
                      this.pdsPassword = "";
                      this.e2eePassphrase = "";
                      this.lastAuthorizeUrl = "";
                      await this.plugin.saveSettings();
                      this.plugin.updateStatusBar();
                      new Notice("Signed out of ATProto.");
                      this.update();
                    })
                );
            }
          }
        ]
      },
      {
        type: "group",
        heading: "Space configuration",
        items: [
          {
            name: "Space key (skey)",
            desc: `Unique key for this vault's ATProto Space. Defaults to sanitized vault name (${defaultKey}).`,
            render: (setting) => {
              setting.addText((text) =>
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
            }
          },
          {
            name: "Space type NSID",
            desc: `Lexicon NSID for the Space (default: ${SPACE_TYPE_NSID}).`,
            render: (setting) => {
              setting.addText((text) =>
                text
                  .setPlaceholder(SPACE_TYPE_NSID)
                  .setValue(settings.spaceType)
                  .onChange(async (val) => {
                    settings.spaceType = val.trim() || SPACE_TYPE_NSID;
                    await this.plugin.saveSettings();
                  })
              );
            }
          },
          {
            name: "Space URI",
            render: (setting) => {
              const effectiveKey = settings.spaceKey.trim() || defaultKey;
              const effectiveType = settings.spaceType.trim() || SPACE_TYPE_NSID;
              const computedUri =
                settings.spaceUri ||
                (settings.did
                  ? buildSpaceUri(settings.did, effectiveType, effectiveKey)
                  : "(sign in to resolve DID)");
              setting.setDesc(computedUri).addButton((btn) =>
                btn
                  .setButtonText("Create / verify Space")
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
                      this.update();
                    } catch (err) {
                      const msg = err instanceof Error ? err.message : String(err);
                      new Notice(`Failed to verify Space: ${msg}`);
                    } finally {
                      btn.setDisabled(false);
                    }
                  })
              );
            }
          }
        ]
      },
      {
        type: "group",
        heading: "End-to-end encryption (optional)",
        items: [
          {
            name: "Encryption status",
            searchable: false,
            render: (setting) => {
              setting.settingEl.empty();
              const isUnlocked = Boolean(this.plugin.e2eeKeys);
              const statusText = !settings.e2eeEnabled
                ? "Disabled — files are stored privately in your ATProto Space without client-side encryption."
                : isUnlocked
                  ? "Enabled and unlocked (AES-256-GCM). Note contents, attachments, and file/folder paths are encrypted before leaving this device."
                  : "Enabled but locked — enter your passphrase below to unlock syncing.";
              const callout = setting.settingEl.createDiv({
                cls: `atproto-callout ${
                  !settings.e2eeEnabled
                    ? "is-info"
                    : isUnlocked
                      ? "is-success"
                      : "is-warning"
                }`
              });
              callout.createDiv({ text: statusText });
            }
          },
          {
            name: "Enable end-to-end encryption",
            desc: "Optional client-side AES-256-GCM encryption so even your PDS host cannot read your vault. If you lose your passphrase, encrypted remote notes cannot be recovered.",
            render: (setting) => {
              setting.addToggle((toggle) =>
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
                  this.update();
                })
              );
            }
          },
          {
            name: "Encryption passphrase",
            desc: "Used with PBKDF2-SHA256 (600,000 iterations) + HKDF to derive encryption keys. The passphrase itself is never saved.",
            visible: () => settings.e2eeEnabled,
            render: (setting) => {
              const isUnlocked = Boolean(this.plugin.e2eeKeys);
              setting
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
                    .setButtonText(
                      isUnlocked ? "Re-verify / unlock" : "Unlock / initialize"
                    )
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
                        this.update();
                      } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        new Notice(`E2EE unlock failed: ${msg}`);
                      } finally {
                        btn.setDisabled(false);
                      }
                    })
                );
            }
          },
          {
            name: "Remember derived key on this device",
            desc: "Store derived key bytes locally in this plugin's unsynced data.json so you don't need to unlock on every restart.",
            visible: () => settings.e2eeEnabled,
            render: (setting) => {
              setting.addToggle((toggle) =>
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
            }
          },
          {
            name: "Migrate existing Space records",
            desc: "Re-encrypt older plaintext records already in this Space, or decrypt everything back to plaintext and disable E2EE.",
            visible: () => settings.e2eeEnabled && Boolean(this.plugin.e2eeKeys),
            render: (setting) => {
              setting
                .addButton((btn) =>
                  btn
                    .setButtonText("Re-encrypt existing Space")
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
                        this.update();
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
                    .setButtonText("Decrypt & disable E2EE")
                    .setDestructive()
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
                        this.update();
                      } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        new Notice(`Space decryption failed: ${msg}`);
                      } finally {
                        btn.setDisabled(false);
                      }
                    })
                );
            }
          },
          {
            name: "Lock vault encryption",
            desc: "Clear the unlocked key from memory (and local device cache).",
            visible: () => settings.e2eeEnabled && Boolean(this.plugin.e2eeKeys),
            render: (setting) => {
              setting.addButton((btn) =>
                btn
                  .setButtonText("Lock now")
                  .setDestructive()
                  .onClick(async () => {
                    await this.plugin.lockE2ee(true);
                    new Notice("Vault E2EE locked.");
                    this.update();
                  })
              );
            }
          }
        ]
      },
      {
        type: "group",
        heading: "Sync behavior",
        items: [
          {
            name: "Auto-push changes",
            desc: "Automatically push local changes after a short debounce delay.",
            render: (setting) => {
              setting.addToggle((toggle) =>
                toggle.setValue(settings.autoPush).onChange(async (val) => {
                  settings.autoPush = val;
                  await this.plugin.saveSettings();
                  if (val) {
                    this.plugin.scheduleAutoPush();
                  }
                })
              );
            }
          },
          {
            name: "Auto-push delay (seconds)",
            desc: "Wait time after the last local edit before auto-pushing (minimum 5s).",
            render: (setting) => {
              setting.addText((text) =>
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
            }
          },
          {
            name: `Sync ${this.app.vault.configDir} config files`,
            desc: "Sync settings, themes, and whitelisted plugin files (never syncs this plugin's auth tokens).",
            render: (setting) => {
              setting.addToggle((toggle) =>
                toggle.setValue(settings.syncConfigFiles).onChange(async (val) => {
                  settings.syncConfigFiles = val;
                  await this.plugin.saveSettings();
                })
              );
            }
          },
          {
            name: "Adaptive background polling & focus/blur sync",
            desc: "Polls starting at 10s (backing off to 60s when idle), pulls on window focus, and flushes pending edits on blur when auto-push is enabled.",
            render: (setting) => {
              setting.addToggle((toggle) =>
                toggle.setValue(settings.adaptivePolling).onChange(async (val) => {
                  settings.adaptivePolling = val;
                  await this.plugin.saveSettings();
                  this.plugin.refreshScheduler();
                })
              );
            }
          },
          {
            name: "Observed deletes only (deletion safety)",
            desc: "Only propagate deletions observed live in Obsidian. Files merely missing during a scan are restored instead of deleted from your Space.",
            render: (setting) => {
              setting.addToggle((toggle) =>
                toggle
                  .setValue(settings.observedDeletesOnly)
                  .onChange(async (val) => {
                    settings.observedDeletesOnly = val;
                    await this.plugin.saveSettings();
                  })
              );
            }
          },
          {
            name: "Lazy-load large attachments",
            desc: "Defer downloading large remote attachments during sync and fetch them automatically when you open a note that embeds or links to them.",
            render: (setting) => {
              setting.addToggle((toggle) =>
                toggle
                  .setValue(settings.lazyAttachmentsEnabled)
                  .onChange(async (val) => {
                    settings.lazyAttachmentsEnabled = val;
                    await this.plugin.saveSettings();
                    this.update();
                  })
              );
            }
          },
          {
            name: "Lazy attachment size threshold (MB)",
            desc: "Remote attachments larger than this size are deferred until opened.",
            visible: () => settings.lazyAttachmentsEnabled,
            render: (setting) => {
              const currentMb = Math.max(
                1,
                Math.round(settings.lazyAttachmentThresholdBytes / (1024 * 1024))
              );
              setting.addText((text) =>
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
          },
          {
            name: "Conflict resolution",
            desc: "Non-overlapping text edits are automatically 3-way merged first. This fallback applies only to overlapping edits or binary files.",
            render: (setting) => {
              setting.addDropdown((dd) =>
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
            }
          },
          {
            name: "Ignore patterns",
            desc: "Paths or glob patterns to exclude from sync (one per line).",
            render: (setting) => {
              setting.addTextArea((area) =>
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
          }
        ]
      },
      {
        type: "group",
        heading: "Maintenance & diagnostics",
        items: [
          {
            name: "Sync summary",
            searchable: false,
            render: (setting) => {
              setting.settingEl.empty();
              const lastSyncedText = settings.lastSyncedAt
                ? new Date(settings.lastSyncedAt).toLocaleString()
                : "Never";
              const pendingCount = Object.keys(settings.operations).length;
              const trackedCount = Object.keys(settings.syncedIndex).length;
              const deferredCount = Object.values(settings.syncedIndex).filter(
                (m) => m.deferred
              ).length;

              const statsEl = setting.settingEl.createDiv({
                cls: "atproto-status-summary"
              });
              statsEl.createDiv({
                text: `Last synced: ${lastSyncedText}`
              });
              statsEl.createDiv({
                text: `Repo revision: ${settings.lastRepoRev || "(none)"} • Tracked items: ${trackedCount} • Pending local ops: ${pendingCount}${deferredCount > 0 ? ` • Deferred attachments: ${deferredCount}` : ""}`
              });
            }
          },
          {
            name: "Deferred attachments",
            desc: "Download all large attachments that were deferred during sync.",
            visible: () =>
              Object.values(settings.syncedIndex).some((m) => m.deferred),
            render: (setting) => {
              setting.addButton((btn) =>
                btn.setButtonText("Download all deferred").onClick(async () => {
                  btn.setDisabled(true);
                  try {
                    await materializeAllDeferred(this.plugin);
                    this.update();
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
          },
          {
            name: "Manual sync actions",
            render: (setting) => {
              setting
                .addButton((btn) =>
                  btn
                    .setButtonText("Sync now")
                    .setCta()
                    .onClick(async () => {
                      await this.plugin.runFullSync();
                      this.update();
                    })
                )
                .addButton((btn) =>
                  btn.setButtonText("Pull").onClick(async () => {
                    try {
                      await pull(this.plugin);
                    } catch (err) {
                      new Notice(
                        `Pull failed: ${err instanceof Error ? err.message : String(err)}`
                      );
                    }
                    this.update();
                  })
                )
                .addButton((btn) =>
                  btn.setButtonText("Push").onClick(async () => {
                    try {
                      await push(this.plugin);
                    } catch (err) {
                      new Notice(
                        `Push failed: ${err instanceof Error ? err.message : String(err)}`
                      );
                    }
                    this.update();
                  })
                )
                .addButton((btn) =>
                  btn.setButtonText("Full resync").onClick(async () => {
                    try {
                      await pull(this.plugin, { forceFullSync: true });
                    } catch (err) {
                      new Notice(
                        `Full resync failed: ${err instanceof Error ? err.message : String(err)}`
                      );
                    }
                    this.update();
                  })
                );
            }
          },
          {
            name: "Reset local vault",
            desc: "Discard unpushed local changes and match the remote ATProto Space.",
            render: (setting) => {
              setting.addButton((btn) =>
                btn
                  .setButtonText("Reset local vault")
                  .setDestructive()
                  .onClick(async () => {
                    try {
                      await reset(this.plugin);
                    } catch (err) {
                      new Notice(
                        `Reset failed: ${err instanceof Error ? err.message : String(err)}`
                      );
                    }
                    this.update();
                  })
              );
            }
          },
          {
            name: "Recent conflicts",
            searchable: false,
            visible: () => settings.recentConflicts.length > 0,
            render: (setting) => {
              setting.settingEl.empty();
              const conflictsBox = setting.settingEl.createDiv({
                cls: "atproto-callout is-warning"
              });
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
              setting.addButton((btn) =>
                btn.setButtonText("Clear conflict log").onClick(async () => {
                  settings.recentConflicts = [];
                  await this.plugin.saveSettings();
                  this.update();
                })
              );
            }
          }
        ]
      }
    ];
  }
}
