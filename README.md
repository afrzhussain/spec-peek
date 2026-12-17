# Spec Peek

<img src="icons/icon128.png" alt="Spec Peek icon" width="72" align="right" />

Spec Peek renders OpenAPI / Swagger specs with Kong's spec renderer in two
places:

- **Chrome extension** — review spec changes in GitHub pull requests inline,
  showing only the endpoints and schemas that changed.
- **VS Code extension** — live side-by-side preview while you edit a spec,
  with a diff against git `HEAD`.

## Chrome extension

![Chrome extension demo](media/chrome-demo.gif)

The Chrome extension adds a **View rendered** button next to **Viewed** for
spec files in a GitHub PR diff. Clicking it fetches the file at the PR's head
commit and the base version of the same file, then renders **only the endpoints
and schemas that were added or updated** inline. Use the header tabs to switch
between **Diff** (changes only), **Full** (the complete rendered spec), and
**Raw** (the YAML/JSON source). Click **View diff** to go back to the normal
GitHub diff.

### What it does

- Detects OpenAPI/Swagger files (`*openapi*` / `*swagger*` with `.yaml`, `.yml`,
  or `.json`) in GitHub PR file headers.
- Fetches the head and base versions using your signed-in GitHub session, so
  private repositories work **without a personal access token**.
- Semantically diffs the two specs:
  - endpoints by `path + HTTP method` → added / updated / removed
  - component schemas (or Swagger 2 `definitions`) → added / updated / removed
- Renders only added/updated operations and schemas (plus anything they
  reference via local `$ref`), and adds a small `+` (added) or pencil (updated)
  icon to changed TOC entries and rendered headers.
- Falls back to rendering the full spec when the base version cannot be fetched
  or parsed, or when the file is new.

### What it enables

- Reviewing API changes in a PR at a glance without reading YAML diffs.
- Seeing the effect of a spec change as rendered documentation, restricted to
  what changed in that PR.
- Private-repo PR reviews without configuring tokens or external services.
- No backend, no accounts, and no build step for users: install the release zip
  and load it unpacked in Chrome.

### Install

1. Go to the [latest release](https://github.com/afrzhussain/spec-peek/releases/latest).
2. Under **Assets**, click **spec-peek.zip** to download it.
3. Unpack the zip:
   - **macOS / Windows:** double-click the downloaded file (or right-click and
     choose **Extract All** on Windows) to extract it.
   - **Terminal:** run `unzip spec-peek.zip -d spec-peek`.
4. Open `chrome://extensions` in Chrome and turn on **Developer mode**
   (top-right).
5. Click **Load unpacked** and select the unpacked folder — the one containing
   `manifest.json`, `content.js`, `viewer.html`, and `assets/`.
6. Open a GitHub PR that changes an OpenAPI/Swagger file and click
   **View rendered** next to **Viewed**.

That's it — no build step or dependencies needed to install and use the
extension.

## VS Code extension

![VS Code extension demo](media/vscode-demo.gif)

The repo also includes a VS Code extension in [`vscode/`](vscode/) for
previewing a spec while you edit it. **Spec Peek: Open Preview** opens a live
side-by-side panel with **Full**, **Diff** (changes since git `HEAD`) and
**Raw** tabs. The preview updates as you type, preserves scroll position and
the active TOC item, and uses your VS Code theme. Try It stays enabled, and
invalid edits keep the last valid preview on screen with a warning until the
spec parses again.

Diff compares the current editor buffer with git `HEAD` and marks added or
updated endpoints and schemas with `+` or pencil icons. New or untracked files
are treated as all added, and files outside a git repo show the full spec.
Specs are currently limited to a single file. Try It requests are sent from
the webview, so the API server must allow CORS for responses to be readable.

### Install

The latest release includes both extension downloads:

1. Go to the [latest release](https://github.com/afrzhussain/spec-peek/releases/latest)
   and download **spec-peek-vscode.vsix** from **Assets**.
2. In VS Code, open **Extensions**, click the **`…`** menu, and choose
   **Install from VSIX…**. Select `spec-peek-vscode.vsix`.
3. Reload VS Code if prompted, open an OpenAPI/Swagger `.yaml`, `.yml`, or
   `.json` file, and click the preview icon in the editor title bar or run
   **Spec Peek: Open Preview** from the Command Palette.

See [`vscode/README.md`](vscode/README.md) for settings, source-run steps, and
packaging details.

## Privacy and permissions

- **`storage`** — used only for `chrome.storage.session` to pass one fetched
  spec from the content script to the viewer iframe. Only one spec is kept at a
  time and it is deleted as soon as the viewer loads it or the panel closes.
- **Host permissions `https://github.com/*` and
  `https://raw.githubusercontent.com/*`** — used to fetch raw spec files from
  GitHub, including the redirect to `raw.githubusercontent.com` for private
  repositories.
- **No telemetry, analytics, or third-party requests.** The extension only talks
  to GitHub.
- **No tokens or secrets stored.** Authentication relies on your GitHub session
  cookie. The background fetch fallback only accepts `https://github.com` URLs.
- **No remote code.** Everything, including Kong's spec renderer, is bundled in
  `assets/`; Manifest V3's default CSP applies.
- **VS Code extension** — no telemetry or background network requests. The
  renderer is bundled in the extension; diff mode reads `HEAD` from your local
  git repository, and network traffic only comes from Try It requests you
  initiate.

## Contributing

Contributions are welcome — fork the repo or open a PR with your changes.

### Fork and build

```bash
# fork the repository on GitHub, then:
git clone https://github.com/<your-username>/spec-peek.git
cd spec-peek

npm install          # this repo uses npm (package-lock.json), not pnpm
npm run build        # rebuilds viewer.html + assets/ and refreshes dist/
npm run build:vscode # rebuilds the VS Code webview into vscode/media/
```

`npm install` only needs to be run once. `viewer.html`, `assets/`, and
`vscode/media/` are generated by the builds and are not tracked in git. Run
`npm run build` after cloning and whenever you change anything under `src/`,
and `npm run build:vscode` whenever you change anything under `src/` or
`vscode/` (or use `npm run dev:vscode` to rebuild on change). Once built,
changes to `content.js`, `background.js`, `manifest.json`, or `content.css`
don't require a rebuild.

### Test locally

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the repo root (or `dist/` after a build).
3. For changes to `src/`, rebuild, click the reload icon on the extension, and
   refresh the GitHub PR tab.
4. For the VS Code extension, open the repo in VS Code and press **F5** to
   launch the Extension Development Host (see
   [`vscode/README.md`](vscode/README.md)).

### Release

Pushing a `v*` tag runs the release workflow, which builds both extensions and
attaches `spec-peek.zip` (Chrome) and `spec-peek-vscode.vsix` (VS Code) to the
GitHub release.

### Opening a PR

1. Create a branch from `main` and commit your source changes. Generated files
   (`viewer.html`, `assets/`, `dist/`, `vscode/media/`, `*.vsix`) don't need to
   be committed — the build scripts regenerate them.
2. Push to your fork and open a pull request describing what changed and how
   you tested it.
