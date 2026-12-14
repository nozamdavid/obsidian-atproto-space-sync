import { App, Modal, Notice, Setting } from "obsidian";
import { isLoopbackServerSupported } from "../atproto/loopbackServer";
import {
  decodeFileRecordMeta,
  decodeRecordToBytes,
  sanitizeSpaceKey
} from "../atproto/recordCodec";
import { SyncPluginContext } from "../sync/context";
import { resolveActiveE2eeKeys } from "../sync/helpers";
import { findSyncedByPath } from "../sync/operations";
import {
  DEFAULT_HOSTED_OAUTH_CLIENT_ID,
  DEFAULT_HOSTED_OAUTH_REDIRECT_URI,
  LocalOperationType,
  VaultFileRecord
} from "../types";

function bindClick(el: HTMLElement, handler: () => void | Promise<void>): void {
  if (typeof (el as { addEventListener?: unknown }).addEventListener === "function") {
    el.addEventListener("click", () => {
      void handler();
    });
  } else {
    (el as unknown as { onclick: (() => void) | null }).onclick = () => {
      void handler();
    };
  }
}

export function parseOAuthCallbackInput(rawUrl: string): {
  code: string;
  state: string;
  iss?: string;
} | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let query = "";
  const qIndex = trimmed.indexOf("?");
  if (qIndex >= 0) {
    query = trimmed.slice(qIndex + 1);
  } else if (trimmed.includes("code=") && trimmed.includes("state=")) {
    query = trimmed;
  }

  if (!query) return null;
  const hashIndex = query.indexOf("#");
  if (hashIndex >= 0) {
    query = query.slice(0, hashIndex);
  }

  const params = new URLSearchParams(query);
  const code = params.get("code")?.trim() ?? "";
  const state = params.get("state")?.trim() ?? "";
  const iss = params.get("iss")?.trim() || undefined;

  if (!code || !state) {
    return null;
  }

  return { code, state, iss };
}

export class ConfirmUndoModal extends Modal {
  private readonly ctx: SyncPluginContext;
  private readonly path: string;
  private readonly op: LocalOperationType;
  private readonly onUndone: () => void | Promise<void>;

  constructor(
    app: App,
    ctx: SyncPluginContext,
    path: string,
    op: LocalOperationType,
    onUndone: () => void | Promise<void>
  ) {
    super(app);
    this.ctx = ctx;
    this.path = path;
    this.op = op;
    this.onUndone = onUndone;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("Undo local change");

    const message =
      this.op === "create"
        ? `Undo local creation of "${this.path}"? The file or folder will be moved to trash.`
        : `Undo local ${this.op} of "${this.path}"? It will be restored from your ATProto Space.`;

    contentEl.createEl("p", { text: message });

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => {
          this.close();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Undo change")
          .setDestructive()
          .onClick(async () => {
            btn.setDisabled(true);
            try {
              await this.executeUndo();
              new Notice(`Reverted "${this.path}".`);
              await this.onUndone();
              this.close();
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              new Notice(`Failed to undo "${this.path}": ${errMsg}`);
              btn.setDisabled(false);
            }
          })
      );
  }

  async executeUndo(): Promise<void> {
    if (this.op === "create") {
      await this.ctx.deleteFile(this.path);
      delete this.ctx.settings.operations[this.path];
    } else {
      const meta = findSyncedByPath(this.ctx.settings.syncedIndex, this.path);
      if (meta) {
        if (meta.kind === "folder") {
          await this.ctx.createFolder(this.path);
        } else {
          const remote = await this.ctx.space.getRecord<VaultFileRecord>(
            meta.collection,
            meta.rkey
          );
          if (!remote) {
            throw new Error(
              `Remote record not found in Space (${meta.collection}/${meta.rkey}).`
            );
          }
          const e2ee = await resolveActiveE2eeKeys(this.ctx);
          const hydrated = await decodeFileRecordMeta(
            remote.value,
            meta.rkey,
            e2ee
          );
          const bytes = await decodeRecordToBytes(
            hydrated,
            (cid) => this.ctx.space.getBlob(cid),
            { rkey: meta.rkey, e2ee }
          );
          await this.ctx.upsertFile(this.path, bytes, hydrated.mtime);
        }
      }
      delete this.ctx.settings.operations[this.path];
    }

    await this.ctx.saveSettings();
    this.ctx.updateStatusBar();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class ConfirmPushModal extends Modal {
  private readonly ctx: SyncPluginContext;
  private readonly onResolve: (confirmed: boolean) => void;
  private resolved = false;
  private listContainer?: HTMLElement;
  private summaryEl?: HTMLElement;

  constructor(
    app: App,
    ctx: SyncPluginContext,
    onResolve: (confirmed: boolean) => void
  ) {
    super(app);
    this.ctx = ctx;
    this.onResolve = onResolve;
  }

  static prompt(ctx: SyncPluginContext): Promise<boolean> {
    return new Promise((resolve) => {
      const modal = new ConfirmPushModal(ctx.app, ctx, resolve);
      modal.open();
    });
  }

  private resolveOnce(value: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.onResolve(value);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("Push changes to ATProto Space");

    this.summaryEl = contentEl.createEl("p", {
      cls: "atproto-modal-summary"
    });
    this.listContainer = contentEl.createDiv({ cls: "atproto-op-list" });
    this.renderList();

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => {
          this.resolveOnce(false);
          this.close();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Push changes")
          .setCta()
          .onClick(() => {
            this.resolveOnce(true);
            this.close();
          })
      );
  }

  private renderList(): void {
    if (!this.listContainer || !this.summaryEl) return;
    this.listContainer.empty();

    const entries = Object.entries(this.ctx.settings.operations).sort(
      ([pathA, opA], [pathB, opB]) => {
        if (opA !== opB) return opA.localeCompare(opB);
        return pathA.localeCompare(pathB);
      }
    );

    if (entries.length === 0) {
      this.summaryEl.setText("All pending local changes have been undone.");
      return;
    }

    this.summaryEl.setText(
      `Review ${entries.length} pending ${entries.length === 1 ? "change" : "changes"} to push:`
    );

    for (const [path, op] of entries) {
      const row = this.listContainer.createDiv({ cls: "atproto-op-row" });

      const badge = row.createSpan({
        cls: `atproto-op-badge is-${op}`,
        text: op.toUpperCase()
      });
      void badge;

      row.createSpan({
        cls: "atproto-op-path",
        text: path
      });

      const undoBtn = row.createEl("button", {
        cls: "atproto-op-undo",
        text: "Undo"
      });
      bindClick(undoBtn, () => {
        const undoModal = new ConfirmUndoModal(
          this.app,
          this.ctx,
          path,
          op,
          () => {
            this.renderList();
          }
        );
        undoModal.open();
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolveOnce(false);
  }
}

export class ConfirmResetModal extends Modal {
  private readonly onResolve: (confirmed: boolean) => void;
  private resolved = false;

  constructor(
    app: App,
    _ctx: SyncPluginContext,
    onResolve: (confirmed: boolean) => void
  ) {
    super(app);
    this.onResolve = onResolve;
  }

  static prompt(ctx: SyncPluginContext): Promise<boolean> {
    return new Promise((resolve) => {
      const modal = new ConfirmResetModal(ctx.app, ctx, resolve);
      modal.open();
    });
  }

  private resolveOnce(value: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.onResolve(value);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("Reset local vault to ATProto Space");

    const callout = contentEl.createDiv({ cls: "atproto-callout is-warning" });
    callout.createEl("p", {
      text: "Warning: This will discard all unpushed local changes and restore your local vault to match the remote ATProto Space."
    });
    callout.createEl("p", {
      text: "Files created only locally will be moved to trash, and locally modified files will be overwritten with remote versions."
    });

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => {
          this.resolveOnce(false);
          this.close();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Reset local vault")
          .setDestructive()
          .onClick(() => {
            this.resolveOnce(true);
            this.close();
          })
      );
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolveOnce(false);
  }
}

export class OAuthCallbackModal extends Modal {
  private readonly ctx: SyncPluginContext;
  private readonly onCompleted?: () => void;

  private callbackUrl = "";
  private code = "";
  private state = "";
  private iss = "";

  constructor(
    app: App,
    ctx: SyncPluginContext,
    onCompleted?: () => void
  ) {
    super(app);
    this.ctx = ctx;
    this.onCompleted = onCompleted;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("Complete ATProto OAuth sign-in");

    contentEl.createEl("p", {
      text: "If Obsidian did not automatically open from the browser callback, paste the full callback URL (obsidian://atproto-space-sync?...) or enter the code and state parameters below."
    });

    new Setting(contentEl)
      .setName("Callback URL")
      .setDesc("Full redirect URL copied from the browser address bar")
      .addText((text) =>
        text
          .setPlaceholder("obsidian://atproto-space-sync?code=...&state=...")
          .setValue(this.callbackUrl)
          .onChange((value) => {
            this.callbackUrl = value;
            const parsed = parseOAuthCallbackInput(value);
            if (parsed) {
              this.code = parsed.code;
              this.state = parsed.state;
              this.iss = parsed.iss ?? "";
            }
          })
      );

    new Setting(contentEl)
      .setName("Authorization code")
      .setDesc("Optional if full Callback URL is pasted above")
      .addText((text) =>
        text
          .setPlaceholder("code")
          .setValue(this.code)
          .onChange((value) => {
            this.code = value.trim();
          })
      );

    new Setting(contentEl)
      .setName("State")
      .setDesc("Optional if full Callback URL is pasted above")
      .addText((text) =>
        text
          .setPlaceholder("state")
          .setValue(this.state)
          .onChange((value) => {
            this.state = value.trim();
          })
      );

    new Setting(contentEl)
      .setName("Issuer (iss)")
      .setDesc("Optional OAuth issuer URL")
      .addText((text) =>
        text
          .setPlaceholder("https://bsky.social")
          .setValue(this.iss)
          .onChange((value) => {
            this.iss = value.trim();
          })
      );

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => {
          this.close();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Complete sign-in")
          .setCta()
          .onClick(async () => {
            const parsed = parseOAuthCallbackInput(this.callbackUrl);
            const code = parsed?.code || this.code;
            const state = parsed?.state || this.state;
            const iss = parsed?.iss || this.iss || undefined;

            if (!code || !state) {
              new Notice("Please provide both an OAuth code and state.");
              return;
            }

            btn.setDisabled(true);
            try {
              await this.ctx.auth.completeOAuthCallback({ code, state, iss });
              await this.ctx.saveSettings();
              this.ctx.updateStatusBar();
              new Notice("Signed in to ATProto successfully.");
              this.onCompleted?.();
              this.close();
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              new Notice(`OAuth callback failed: ${msg}`);
              btn.setDisabled(false);
            }
          })
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class ConfirmE2eeMigrationModal extends Modal {
  private readonly direction: "encrypt" | "decrypt";
  private readonly onResolve: (confirmed: boolean) => void;
  private resolved = false;

  constructor(
    app: App,
    direction: "encrypt" | "decrypt",
    onResolve: (confirmed: boolean) => void
  ) {
    super(app);
    this.direction = direction;
    this.onResolve = onResolve;
  }

  static prompt(
    app: App,
    direction: "encrypt" | "decrypt"
  ): Promise<boolean> {
    return new Promise((resolve) => {
      new ConfirmE2eeMigrationModal(app, direction, resolve).open();
    });
  }

  private resolveOnce(value: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.onResolve(value);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    if (this.direction === "encrypt") {
      this.setTitle("Re-encrypt existing ATProto Space");
      const callout = contentEl.createDiv({ cls: "atproto-callout is-info" });
      callout.createEl("p", {
        text: "This will read all unencrypted notes, folders, and attachments in your ATProto Space, re-upload them encrypted with AES-256-GCM under opaque keys, and delete the old plaintext records."
      });
      callout.createEl("p", {
        text: "Note: For maximum privacy (zero historical plaintext in your PDS operation log), consider switching to a fresh Space Key instead."
      });
    } else {
      this.setTitle("Decrypt Space & disable E2EE");
      const callout = contentEl.createDiv({
        cls: "atproto-callout is-warning"
      });
      callout.createEl("p", {
        text: "Warning: This will decrypt every encrypted note, folder, and attachment in your ATProto Space back to plaintext, delete the encrypted records and E2EE header, and turn off E2EE."
      });
      callout.createEl("p", {
        text: "Afterward, records will still be private to your Personal Space access policy, but will no longer be end-to-end encrypted."
      });
    }

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => {
          this.resolveOnce(false);
          this.close();
        })
      )
      .addButton((btn) => {
        btn.setButtonText(
          this.direction === "encrypt"
            ? "Re-encrypt Space"
            : "Decrypt & disable E2EE"
        );
        if (this.direction === "decrypt") {
          btn.setDestructive();
        } else {
          btn.setCta();
        }
        btn.onClick(() => {
          this.resolveOnce(true);
          this.close();
        });
      });
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolveOnce(false);
  }
}

export class UnlockE2eeModal extends Modal {
  private readonly onUnlock: (passphrase: string) => Promise<void>;
  private passphrase = "";
  private submitting = false;

  constructor(app: App, onUnlock: (passphrase: string) => Promise<void>) {
    super(app);
    this.onUnlock = onUnlock;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("Unlock encrypted vault");

    contentEl.createEl("p", {
      text: "This ATProto Space is end-to-end encrypted. Enter your vault passphrase to unlock encryption and pull your notes."
    });

    let submitBtn: { setDisabled: (disabled: boolean) => void } | null = null;

    const submit = async () => {
      if (this.submitting) return;
      if (!this.passphrase) {
        new Notice("Enter your vault encryption passphrase first.");
        return;
      }
      this.submitting = true;
      submitBtn?.setDisabled(true);
      try {
        await this.onUnlock(this.passphrase);
        this.passphrase = "";
        this.close();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        new Notice(`E2EE unlock failed: ${msg}`);
      } finally {
        this.submitting = false;
        submitBtn?.setDisabled(false);
      }
    };

    new Setting(contentEl).setName("Encryption passphrase").addText((text) => {
      text.inputEl.type = "password";
      text
        .setPlaceholder("Enter vault encryption passphrase")
        .setValue(this.passphrase)
        .onChange((val) => {
          this.passphrase = val;
        });
      text.inputEl.addEventListener("keydown", (evt) => {
        if (evt.key === "Enter") {
          evt.preventDefault();
          void submit();
        }
      });
    });

    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Later").onClick(() => {
          this.close();
        })
      )
      .addButton((btn) => {
        submitBtn = btn;
        btn
          .setButtonText("Unlock & pull")
          .setCta()
          .onClick(() => {
            void submit();
          });
      });
  }

  onClose(): void {
    this.passphrase = "";
    this.contentEl.empty();
  }
}

export interface SignInModalHost extends SyncPluginContext {
  startDesktopLoopbackOAuth(
    handleOrDid: string,
    onSignedIn?: () => void
  ): Promise<{ authorizeUrl: string; redirectUri: string }>;
  onSignedIn(): Promise<void>;
}

export class SignInModal extends Modal {
  private readonly plugin: SignInModalHost;
  private readonly onDismiss?: () => void;
  private handleInput = "";
  private spaceKeyInput = "";
  private showLegacyPassword = false;
  private pdsUrlInput = "";
  private pdsPassword = "";
  private authorizeUrl = "";
  private busy = false;
  private completed = false;

  constructor(app: App, plugin: SignInModalHost, onDismiss?: () => void) {
    super(app);
    this.plugin = plugin;
    this.onDismiss = onDismiss;
    this.handleInput = plugin.settings.handle || plugin.settings.did || "";
    this.spaceKeyInput =
      plugin.settings.spaceKey || sanitizeSpaceKey(app.vault.getName());
    this.pdsUrlInput = plugin.settings.pdsUrl || "https://bsky.social";
  }

  markCompletedAndClose(): void {
    this.completed = true;
    this.close();
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("Connect ATProto Spaces Sync");

    contentEl.createEl("p", {
      cls: "atproto-modal-summary",
      text: "Sign in with your AT Protocol account to sync this vault to your private Personal Space."
    });

    const loopbackAvailable = isLoopbackServerSupported();

    const startOAuth = async () => {
      if (this.busy) return;
      const handleOrDid = this.handleInput.trim();
      if (!handleOrDid) {
        new Notice("Enter your ATProto handle or DID first.");
        return;
      }

      if (handleOrDid.startsWith("did:")) {
        this.plugin.settings.did = handleOrDid;
      } else {
        this.plugin.settings.handle = handleOrDid.replace(/^@/, "");
      }
      const trimmedSpaceKey = this.spaceKeyInput.trim();
      if (trimmedSpaceKey) {
        this.plugin.settings.spaceKey = trimmedSpaceKey;
      }
      this.plugin.settings.authMode = "oauth";
      this.plugin.settings.onboardingDismissed = true;
      await this.plugin.saveSettings();

      this.busy = true;
      this.render();
      try {
        let nextAuthorizeUrl: string;
        if (loopbackAvailable) {
          const res = await this.plugin.startDesktopLoopbackOAuth(
            handleOrDid,
            () => {
              this.markCompletedAndClose();
            }
          );
          nextAuthorizeUrl = res.authorizeUrl;
        } else {
          const res = await this.plugin.auth.startOAuthFlow({
            handleOrDid,
            clientId: DEFAULT_HOSTED_OAUTH_CLIENT_ID,
            redirectUri: DEFAULT_HOSTED_OAUTH_REDIRECT_URI,
            spaceType: this.plugin.settings.spaceType
          });
          nextAuthorizeUrl = res.authorizeUrl;
          await this.plugin.saveSettings();
        }

        this.authorizeUrl = nextAuthorizeUrl;
        if (
          typeof window !== "undefined" &&
          typeof window.open === "function"
        ) {
          window.open(nextAuthorizeUrl, "_blank");
        }
        new Notice(
          loopbackAvailable
            ? "Browser opened for ATProto OAuth. Complete sign-in there — this dialog will close automatically."
            : "Browser opened for ATProto OAuth. Approve access there to return to Obsidian."
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        new Notice(`Failed to start OAuth sign-in: ${msg}`);
      } finally {
        this.busy = false;
        if (this.contentEl.isConnected && !this.completed) {
          this.render();
        }
      }
    };

    new Setting(contentEl)
      .setName("Handle or DID")
      .setDesc("For example, alice.bsky.social or did:plc:...")
      .addText((text) => {
        text
          .setPlaceholder("alice.bsky.social")
          .setValue(this.handleInput)
          .onChange((val) => {
            this.handleInput = val;
          });
        text.inputEl.addEventListener("keydown", (evt) => {
          if (evt.key === "Enter") {
            evt.preventDefault();
            void startOAuth();
          }
        });
      });

    new Setting(contentEl)
      .setName("Space key")
      .setDesc("Use the same key across devices to sync into the same Space.")
      .addText((text) => {
        text
          .setPlaceholder(sanitizeSpaceKey(this.app.vault.getName()))
          .setValue(this.spaceKeyInput)
          .onChange((val) => {
            this.spaceKeyInput = val;
          });
      });

    new Setting(contentEl)
      .setName("ATProto OAuth")
      .setDesc(
        loopbackAvailable
          ? "Approve scoped Space access in your browser via a local callback."
          : "Approve scoped Space access in your browser and return automatically."
      )
      .addButton((btn) => {
        btn
          .setButtonText(this.busy ? "Opening browser..." : "Sign in with ATProto")
          .setCta()
          .setDisabled(this.busy)
          .onClick(() => {
            void startOAuth();
          });
      });

    if (this.authorizeUrl && this.plugin.settings.pendingOAuth) {
      const linkBox = contentEl.createDiv({ cls: "atproto-callout is-info" });
      linkBox.createDiv({
        text: "Waiting for browser authorization. If your browser did not open, use this link:"
      });
      linkBox.createEl("a", {
        text: this.authorizeUrl,
        href: this.authorizeUrl
      });

      new Setting(contentEl).addButton((btn) =>
        btn.setButtonText("Complete OAuth manually").onClick(() => {
          new OAuthCallbackModal(this.app, this.plugin, () => {
            this.markCompletedAndClose();
            void this.plugin.onSignedIn();
          }).open();
        })
      );
    }

    if (this.showLegacyPassword) {
      new Setting(contentEl)
        .setName("PDS URL")
        .setDesc("Personal Data Server URL for a legacy PDS session.")
        .addText((text) =>
          text
            .setPlaceholder("https://bsky.social")
            .setValue(this.pdsUrlInput)
            .onChange((val) => {
              this.pdsUrlInput = val;
            })
        );

      new Setting(contentEl)
        .setName("Account password")
        .setDesc(
          "Used once to create a session and never saved. PDSes reject app passwords for Spaces."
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
            .setDisabled(this.busy)
            .onClick(async () => {
              const identifier = this.handleInput.trim();
              if (!identifier || !this.pdsPassword) {
                new Notice("Enter both your handle/DID and password.");
                return;
              }
              this.busy = true;
              this.render();
              try {
                const res = await this.plugin.auth.loginWithPdsPassword({
                  identifier,
                  password: this.pdsPassword,
                  pdsUrl: this.pdsUrlInput.trim() || "https://bsky.social"
                });
                this.plugin.settings.did = res.did;
                this.plugin.settings.handle = res.handle;
                this.plugin.settings.pdsUrl = res.pdsUrl;
                const trimmedKey = this.spaceKeyInput.trim();
                if (trimmedKey) {
                  this.plugin.settings.spaceKey = trimmedKey;
                }
                this.plugin.settings.onboardingDismissed = true;
                this.pdsPassword = "";
                await this.plugin.saveSettings();
                this.plugin.updateStatusBar();
                new Notice(`Signed in as @${res.handle}.`);
                this.markCompletedAndClose();
                await this.plugin.onSignedIn();
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                new Notice(`Sign-in failed: ${msg}`);
              } finally {
                this.busy = false;
                if (this.contentEl.isConnected && !this.completed) {
                  this.render();
                }
              }
            })
        );
    }

    const footer = new Setting(contentEl);
    footer.addButton((btn) =>
      btn
        .setButtonText(
          this.showLegacyPassword
            ? "Hide legacy PDS login"
            : "Use legacy PDS password"
        )
        .onClick(() => {
          this.showLegacyPassword = !this.showLegacyPassword;
          this.render();
        })
    );
    footer.addButton((btn) =>
      btn.setButtonText("Not now").onClick(() => {
        this.close();
      })
    );
  }

  onClose(): void {
    this.pdsPassword = "";
    this.contentEl.empty();
    if (!this.completed) {
      this.onDismiss?.();
    }
  }
}
