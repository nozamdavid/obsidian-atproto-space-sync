# ATProto Spaces Sync

Sync your Obsidian vault privately across desktop and mobile devices using **AT Protocol Spaces** (`com.atproto.space.*`) on your own Personal Data Server (PDS).

## Installation & Setup

### Install via BRAT (Desktop, iOS & Android)
1. In Obsidian, open **Settings → Community plugins → Browse**, install and enable **BRAT**.
2. Open **Settings → BRAT → Add Beta plugin**.
3. Enter `https://github.com/nozamdavid/obsidian-atproto-space-sync` and click **Add Plugin**.
4. Go to **Settings → Community plugins** and enable **ATProto Spaces Sync**.

### Manual Install (Desktop)
1. Download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/nozamdavid/obsidian-atproto-space-sync/releases/latest) (or run `npm run build`).
2. Copy those files into `<your-vault>/.obsidian/plugins/atproto-space-sync/`.
3. Enable **ATProto Spaces Sync** in **Settings → Community plugins**.

### Getting Started
1. Open **Settings → ATProto Spaces Sync**, enter your ATProto handle (e.g. `alice.bsky.social`), and click **Sign in with ATProto**.
   - If your vault's ATProto Space already exists and is encrypted, you'll be prompted for your passphrase and synced automatically.
   - If it exists and is unencrypted, it will pull automatically.
   - For a new vault, click **Create / verify Space** and run **Sync now** (auto-push is enabled by default with a 10s debounce and flushes when you switch/close edited notes or leave Obsidian).

*(For self-hosting the mobile OAuth callback site on your own `wisp.place` domain, see [INSTALL.md](./INSTALL.md).)*

## Screenshots

### Authentication & Space Configuration
![Authentication settings](./docs/screenshots/auth.png)

![Space configuration settings](./docs/screenshots/space-config.png)

### Optional End-to-End Encryption (AES-256-GCM)
![End-to-end encryption settings](./docs/screenshots/e2ee.png)

### Sync Behavior & Diagnostics
![Sync behavior settings](./docs/screenshots/sync-behavior.png)

![Maintenance and diagnostics](./docs/screenshots/maintenance.png)

## How It Works

### Vault-Safe Sync Design
- **Zero frontmatter pollution**: Never touches your Markdown YAML properties. Local `create`, `modify`, `delete`, and `rename` vault events are tracked and coalesced in plugin storage (`data.json`).
- **Echo suppression**: File writes performed during `pull` or `reset` preserve/clear local pending ops so remote updates never echo back as pushes.
- **Safe deletions**: Local deletions use Obsidian's trash (`app.fileManager.trashFile`) instead of irreversible hard deletes, and remote deletions never silently wipe files with pending local edits.
- **Cross-platform (`isDesktopOnly: false`)**: Uses Obsidian's `requestUrl`, `Vault` API, and Web Crypto (`crypto.subtle`) so it works on macOS, Windows, Linux, iOS, and Android.
- **Interactive Push Confirmation & Undo**: Review pending creates/modifies/deletes before pushing, with per-item Undo that restores directly from your ATProto Space.

### How ATProto Spaces Are Used (`0016-permissioned-data`)
- **Space Addressing**: Each vault maps to a private personal space:
  `at:space/<your-did>/am.noz.obsidian-atproto-sync.vault/<skey>`
  created with `com.atproto.personalspace.policy` so only your own account and authorized apps can read or write it.
- **Custom Lexicons** (see [`lexicons/am/noz/obsidian-atproto-sync/`](./lexicons/am/noz/obsidian-atproto-sync/)):
  - `am.noz.obsidian-atproto-sync.vault` — Space type declaration (`type: "space"`).
  - `am.noz.obsidian-atproto-sync.file` — Vault file record keyed by permanent 13-character ATProto TID (backwards-compatible with legacy `f-`/`fe-` hashed keys). Small UTF-8 text files (≤ 64 KiB, such as Markdown notes and JSON) are stored inline for single-round-trip incremental sync; larger files and binary attachments (images, PDFs, audio) are uploaded via `com.atproto.repo.uploadBlob` and fetched via `com.atproto.space.getBlob`.
  - `am.noz.obsidian-atproto-sync.folder` — Folder record to preserve empty folders.
  - `am.noz.obsidian-atproto-sync.meta` — Optional vault metadata record (`rkey: "e2ee"`) storing PBKDF2-SHA256 salt, iteration count, and AES-256-GCM passphrase verifier when optional End-to-End Encryption is enabled.
- **Optional Client-Side E2EE (Off by Default)**:
  - Enable in **Settings → End-to-end encryption (optional)** to encrypt note contents, binary attachments, and file/folder paths with AES-256-GCM (PBKDF2-SHA256 600,000 iterations + HKDF domain-separated subkeys) so even your PDS host cannot inspect your vault.
- **Incremental & Self-Healing Sync**:
  - **Pull** calls `com.atproto.space.listRepoOps(since: lastRepoRev)` to fetch only new operations since the last commit revision, automatically falling back to full `com.atproto.space.listRecords` if the oplog is empty, truncated, or uninitialized.
  - **Push** uploads any changed binary/large blobs first, then applies creates, updates, and deletes atomically in batches via `com.atproto.space.applyWrites` (auto-chunked within the PDS 200-write and payload-size limits).
- **Three-Way Line Merge & Conflict Safety**: Stores the last synced UTF-8 ancestor (`baseContent`) so non-overlapping edits from two devices merge silently without conflict markers (`<<<<<<<`), falling back to conflict copies (`keep-both` default), `keep-local`, or `keep-remote` only on genuinely overlapping edits or binaries.
- **Permanent TID Document Identity**: New files and folders receive a permanent 13-character ATProto TID (`rkey`), making renames a single-record path update (reusing unchanged blobs with zero re-upload).
- **Observed-Delete Safety**: Enabled by default so files merely absent on disk during a scan are restored rather than deleting remote records; only deletions observed live in Obsidian propagate.
- **Lazy-Loaded Large Attachments**: Remote blobs over 5 MB (configurable) are deferred during sync and automatically downloaded (and decrypted if E2EE) when you open a note that embeds or links to them.
- **Adaptive Polling & Focus/Blur Sync**: Polls starting at 10s (backing off to 60s when idle, snapping back to 10s on any local or remote change), pulls on window focus, and flushes pending edits on blur when auto-push is enabled.

## Authentication

1. **OAuth 2.0 (PKCE + DPoP) — Recommended**:
   - Requests granular space scopes:
     `atproto space:am.noz.obsidian-atproto-sync.vault?skey=*&collection=am.noz.obsidian-atproto-sync.file&collection=am.noz.obsidian-atproto-sync.folder&collection=am.noz.obsidian-atproto-sync.meta&action=read_self&action=create&action=update&action=delete&manage=create&manage=update blob:*/*`
   - Generates a persistent P-256 DPoP keypair via Web Crypto, supports Pushed Authorization Requests (PAR) and `use_dpop_nonce` retries.
   - **Desktop**: uses a built-in zero-config `127.0.0.1` loopback callback server.
   - **Mobile (iOS & Android)**: uses the static [`oauth-site/`](./oauth-site/) metadata + HTTPS callback bounce page (`https://atproto-sync-obsidian.wisp.place`), returning to Obsidian via `obsidian://atproto-space-sync` (with manual copy/paste fallback).
2. **PDS Session (Handle + Password) — Fallback / Self-Hosted Dev PDS**:
   - Authenticates via `com.atproto.server.createSession` and refreshes with `com.atproto.server.refreshSession`. (Note: per ATProto Spaces spec, PDSes do not accept app passwords for space endpoints; OAuth is strongly recommended for production accounts.)

## Account & Network Disclosures

In accordance with Obsidian's [Developer policies](https://docs.obsidian.md/Developer+policies):

- **Account required**: Syncing requires an AT Protocol account hosted on a PDS that supports AT Protocol Spaces (`com.atproto.space.*`).
- **Network services contacted**:
  - **Your AT Protocol PDS** (resolved from your handle/DID): used for OAuth authorization, token refresh, and syncing your private Space records and blobs.
  - **`https://plc.directory`** (or your `did:web` host): used to resolve your DID document and discover your PDS endpoint.
  - **`https://public.api.bsky.app`**: used only as a fallback to resolve ATProto handles to DIDs if the configured PDS cannot resolve the handle.
  - **`https://atproto-sync-obsidian.wisp.place`**: static OAuth client metadata and HTTPS-to-`obsidian://` redirect page used during mobile OAuth sign-in. No vault contents or tokens ever pass through this site.
- **No telemetry or ads**: This plugin contains zero analytics, tracking, or advertisements.

## Development

```bash
npm install
npm run lint      # ESLint (eslint-plugin-obsidianmd)
npm run typecheck # TypeScript strict check
npm test          # Run Vitest unit suite
npm run build     # Bundle main.js via esbuild
```

## License

MIT — see [LICENSE](./LICENSE).
