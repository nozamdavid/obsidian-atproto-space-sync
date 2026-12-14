# Installing ATProto Space Sync (Desktop, iOS & Android)

ATProto Space Sync is cross-platform (`isDesktopOnly: false`) and can be installed on macOS, Windows, Linux, iOS, and Android via **BRAT** (Beta Reviewers Auto-update Tester).

## 1. Deploy the OAuth callback site to wisp.place (needed for mobile OAuth)

Desktop Obsidian uses a built-in zero-config `127.0.0.1` loopback OAuth callback server and needs no external hosting.

Mobile Obsidian (iOS / Android) cannot run a local HTTP server, and ATProto OAuth requires HTTPS `client-metadata.json` with a same-origin HTTPS `redirect_uri` (which then bounces back to `obsidian://atproto-space-sync?...`).

The standalone static site lives in [`oauth-site/`](./oauth-site/):

```text
oauth-site/
├── index.html
└── oauth/
    ├── client-metadata.json
    └── callback.html
```

Deploy it with [`wispctl`](https://wisp.place) (served at `https://sites.wisp.place/noz.am/atproto-space-sync`):

```bash
npm install -g wispctl@latest
wispctl deploy noz.am --path ./oauth-site --site atproto-space-sync
```

Verify both endpoints return HTTP 200 over HTTPS:

```bash
curl -sI https://sites.wisp.place/noz.am/atproto-space-sync/oauth/client-metadata.json
curl -sI https://sites.wisp.place/noz.am/atproto-space-sync/oauth/callback.html
```

> **Using a different handle, site name, or custom domain?**
> 1. Update `client_id`, `client_uri`, and `redirect_uris` in `oauth-site/oauth/client-metadata.json` to match your exact HTTPS URL.
> 2. Re-deploy `oauth-site/` with `wispctl`.
> 3. In Obsidian → **Settings → ATProto Space Sync**, paste your `client-metadata.json` URL into **OAuth client ID** (the sibling `callback.html` redirect URI is derived automatically).

## 2. Publish a GitHub Release for BRAT

BRAT fetches `manifest.json`, `main.js`, `styles.css`, and `versions.json` directly from your repository's latest GitHub Release.

1. Push the repository and tag matching `manifest.json` (no `v` prefix, e.g. `0.1.0`):

```bash
git push -u origin master
git push origin 0.1.0
```

2. [`.github/workflows/release.yml`](./.github/workflows/release.yml) automatically runs lint, tests, and build, then creates the `0.1.0` GitHub Release with `main.js`, `manifest.json`, `styles.css`, and `versions.json` attached.

## 3. Install via BRAT (iOS, Android, or Desktop)

1. In Obsidian, open **Settings → Community plugins → Browse**, install and enable **BRAT** (`TfTHacker/obsidian42-brat`).
2. Open **Settings → BRAT → Add Beta plugin**.
3. Enter your GitHub repository URL (e.g. `https://github.com/nozamdavid/obsidian-atproto-space-sync`) and tap **Add Plugin**.
4. Go to **Settings → Community plugins** and enable **ATProto Space Sync**.

## 4. Sign in & Sync

1. Open **Settings → ATProto Space Sync**.
2. Enter your ATProto handle (e.g. `noz.am` or `alice.bsky.social`).
3. Leave **OAuth client ID** blank:
   - **Desktop**: automatically starts a temporary `127.0.0.1` loopback server and completes OAuth in the background.
   - **iOS / Android**: automatically uses `https://sites.wisp.place/noz.am/atproto-space-sync/oauth/client-metadata.json`, opens Safari/Chrome to authorize, and bounces back into Obsidian via `obsidian://atproto-space-sync`.
   - If your mobile browser does not redirect back automatically, tap **Copy callback URL** on the callback page, return to Obsidian, and tap **Complete OAuth manually**.
4. Tap **Create / verify Space**, then run **Sync (Pull & Push) with ATProto Space** from the command palette or ribbon icon.
5. *(Optional)* Enable **End-to-end encryption** in Settings and enter the same passphrase on each device.
