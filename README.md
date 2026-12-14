# Obsidian ATProto Space Sync

Sync your Obsidian vault privately across desktop and mobile devices using **AT Protocol Spaces** (`com.atproto.space.*`) on your own Personal Data Server (PDS).

## How It Works

### Design Lessons from Obsidian Google Drive Sync
Inspired by the official Obsidian community plugin [`richardx366/Obsidian-Google-Drive`](https://github.com/richardx366/Obsidian-Google-Drive) (and avoiding the YAML frontmatter mutation pitfalls of older Drive plugins):

- **Zero frontmatter pollution**: Never touches your Markdown YAML properties. Local `create`, `modify`, `delete`, and `rename` vault events are tracked and coalesced in plugin storage (`data.json`).
- **Echo suppression**: File writes performed during `pull` or `reset` preserve/clear local pending ops so remote updates never echo back as pushes.
- **Safe deletions**: Local deletions use Obsidian's trash (`app.fileManager.trashFile`) instead of irreversible hard deletes, and remote deletions never silently wipe files with pending local edits.
- **Cross-platform (`isDesktopOnly: false`)**: Uses Obsidian's `requestUrl`, `vault.adapter`, and Web Crypto (`crypto.subtle`) so it works on macOS, Windows, Linux, iOS, and Android.
- **Interactive Push Confirmation & Undo**: Review pending creates/modifies/deletes before pushing, with per-item Undo that restores directly from your ATProto Space.

### How ATProto Spaces Are Used (`0016-permissioned-data`)
- **Space Addressing**: Each vault maps to a private personal space:
  `at:space/<your-did>/app.obsidianspace.vault/<skey>`
  created with `com.atproto.personalspace.policy` so only your own account and authorized apps can read or write it.
- **Custom Lexicons** (see [`lexicons/app/obsidianspace/`](./lexicons/app/obsidianspace/)):
  - `app.obsidianspace.vault` — Space type declaration (`type: "space"`).
  - `app.obsidianspace.file` — Vault file record keyed by deterministic path hash (`f-<sha256>`). Small UTF-8 text files (≤ 64 KiB, such as Markdown notes and JSON) are stored inline for single-round-trip incremental sync; larger files and binary attachments (images, PDFs, audio) are uploaded via `com.atproto.repo.uploadBlob` and fetched via `com.atproto.space.getBlob`.
  - `app.obsidianspace.folder` — Folder record (`d-<sha256>`) to preserve empty folders.
  - `app.obsidianspace.meta` — Optional vault metadata record (`rkey: "e2ee"`) storing PBKDF2-SHA256 salt, iteration count, and AES-256-GCM passphrase verifier when optional End-to-End Encryption is enabled.
- **Optional Client-Side E2EE (Off by Default)**:
  - Enable in **Settings → End-to-End Encryption (Optional)** to encrypt note contents, binary attachments, and file/folder paths with AES-256-GCM (PBKDF2-SHA256 600,000 iterations + HKDF domain-separated subkeys) and opaque HMAC-SHA256 record keys (`fe-...` / `de-...`), so even your PDS host cannot inspect your vault.
- **Incremental & Self-Healing Sync**:
  - **Pull** calls `com.atproto.space.listRepoOps(since: lastRepoRev)` to fetch only new operations since the last commit revision, automatically falling back to full `com.atproto.space.listRecords` if the oplog is empty, truncated, or uninitialized.
  - **Push** uploads any changed binary/large blobs first, then applies creates, updates, and deletes atomically in batches via `com.atproto.space.applyWrites` (auto-chunked within the PDS 200-write and payload-size limits).
- **Three-Way Line Merge & Conflict Safety**: Stores the last synced UTF-8 ancestor (`baseContent`) so non-overlapping edits from two devices merge silently without conflict markers (`<<<<<<<`), falling back to conflict copies (`keep-both` default), `keep-local`, or `keep-remote` only on genuinely overlapping edits or binaries.
- **Permanent TID Document Identity**: New files and folders receive a permanent 13-character ATProto TID (`rkey`), making renames a single-record path update (reusing unchanged blobs with zero re-upload) while staying backwards-compatible with legacy path-hashed keys.
- **Observed-Delete Safety**: Enabled by default so files merely absent on disk during a scan are restored rather than deleting remote records; only deletions observed live in Obsidian propagate.
- **Lazy-Loaded Large Attachments**: Remote blobs over 5 MB (configurable) are deferred during sync and automatically downloaded (and decrypted if E2EE) when you open a note that embeds or links to them.
- **Adaptive Polling & Focus/Blur Sync**: Polls starting at 10s (backing off to 60s when idle, snapping back to 10s on any local or remote change), pulls on window focus, and flushes pending edits on blur when auto-push is enabled.

## Authentication

1. **OAuth 2.0 (PKCE + DPoP) — Recommended**:
   - Requests granular space scopes:
     `atproto space:app.obsidianspace.vault?skey=*&collection=app.obsidianspace.file&collection=app.obsidianspace.folder&collection=app.obsidianspace.meta&action=read_self&action=create&action=update&action=delete&manage=create&manage=update blob:*/*`
   - Generates a persistent P-256 DPoP keypair via Web Crypto, supports Pushed Authorization Requests (PAR) and `use_dpop_nonce` retries.
   - **Desktop**: uses a built-in zero-config `127.0.0.1` loopback callback server.
   - **Mobile (iOS & Android)**: uses the static [`oauth-site/`](./oauth-site/) metadata + HTTPS callback bounce page (deployable to `wisp.place`), returning to Obsidian via `obsidian://atproto-space-sync` (with manual copy/paste fallback).
2. **PDS Session (Handle + Password) — Fallback / Self-Hosted Dev PDS**:
   - Authenticates via `com.atproto.server.createSession` and refreshes with `com.atproto.server.refreshSession`. (Note: per ATProto Spaces spec, PDSes do not accept app passwords for space endpoints; OAuth is strongly recommended for production accounts.)

## Development

```bash
npm install
npm test          # Run Vitest unit suite
npm run typecheck # TypeScript strict check
npm run build     # Bundle main.js via esbuild
```

## Installing in Obsidian

See **[INSTALL.md](./INSTALL.md)** for full instructions covering **BRAT** installation (Desktop, iOS, and Android) and deploying [`oauth-site/`](./oauth-site/) via `wispctl`.

Manual desktop install:

1. Run `npm run build`.
2. Copy `main.js`, `manifest.json`, and `styles.css` into `<your-vault>/.obsidian/plugins/atproto-space-sync/`.
3. Enable **ATProto Space Sync** in Obsidian Settings → Community Plugins.
