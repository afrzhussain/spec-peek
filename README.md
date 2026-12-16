# Spec Peek

Spec Peek is a Chrome extension (Manifest V3) for reviewing OpenAPI / Swagger
changes in GitHub pull requests. It adds a **View rendered** button next to
**Viewed** for spec files in a PR diff. Clicking it fetches the file at the PR's
head commit and the base version of the same file, then renders **only the
endpoints and schemas that were added or updated** inline with Kong's spec
renderer. Click **View diff** to go back to the normal diff.

## What it does

- Detects OpenAPI/Swagger files (`*openapi*` / `*swagger*` with `.yaml`, `.yml`,
  or `.json`) in GitHub PR file headers, supporting both classic and newer
  React diff views.
- Fetches the head file and the base file using the signed-in GitHub session, so
  private repositories work **without a personal access token**.
- Semantically diffs the two specs:
  - endpoints by `path + HTTP method` → added / updated / removed
  - component schemas (or Swagger 2 `definitions`) → added / updated / removed
- Builds a filtered spec containing only added/updated operations and schemas,
  plus any components they reference via local `$ref`, so the rendered document
  stays self-contained.
- Renders the filtered spec with Kong's `@kong/spec-renderer` and adds a small
  colored `+` (added) or pencil (updated) icon to changed TOC entries and
  rendered operation/schema headers.
- Falls back to rendering the full spec when the base version cannot be fetched
  or parsed, or when a file is new and has no base version.
- Detects GitHub login/SSO HTML responses and shows a clear message instead of
  trying to render a login page.

## What it enables

- Reviewing API changes in a PR at a glance without reading YAML diffs.
- Seeing the effect of a spec change as rendered documentation, restricted to
  what changed in that PR.
- Private-repo PR reviews without configuring tokens or external services.
- No backend, no accounts, no build step for users: install the release zip and
  load it unpacked in Chrome.

## Install

1. Download the latest `spec-peek.zip` from
   [Releases](../../releases/latest) and unzip it (or clone this repo).
2. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
3. Click **Load unpacked** and choose the unzipped folder (the one containing
   `manifest.json`).
4. Open a GitHub PR that changes an OpenAPI/Swagger file and click
   **View rendered** next to **Viewed**.

## Privacy and permissions

- **`storage`** — used only for `chrome.storage.session` to pass one fetched
  spec from the content script to the viewer iframe. Session storage is cleared
  when the browser closes, and each spec is deleted as soon as the viewer loads
  it or the rendered panel is closed.
- **Host permissions `https://github.com/*` and
  `https://raw.githubusercontent.com/*`** — used to fetch raw spec files from
  GitHub, including the redirect to `raw.githubusercontent.com` for private
  repositories.
- **No telemetry, analytics, or third-party requests.** The extension only talks
  to GitHub.
- **No tokens or secrets stored.** Authentication relies on the GitHub session
  cookie. The page-context fetch uses `credentials: 'same-origin'`, so the
  cookie is only sent to `github.com`. If that fetch fails, the background worker
  retries with host permissions, but only after validating that the URL is
  exactly `https://github.com` (no other origin, port, or userinfo).
- **No remote code.** Everything, including Kong's spec renderer and its
  language highlighter chunks, is bundled in `assets/`; Manifest V3's default
  content security policy applies.
- **No HTML injection from spec content.** The extension writes untrusted text
  (paths, schema names, status messages) with `textContent`; the only
  `innerHTML` uses are static icon SVGs. Rendering of spec markdown/descriptions
  is handled by the bundled renderer.
- **Minimal stored payload.** Only the head/base text, file path, and PR number
  are passed to the viewer; URLs containing redirect tokens are not stored.

## How it works

1. `content.js` runs on `github.com`, watches for diff file headers, and adds
   the button next to **Viewed** for matching spec paths (edit `isSpecPath()` to
   change which files are eligible).
2. On click it resolves the head ref (commit URL, embedded PR payload, or
   fallback `refs/pull/<n>/head`) and the base ref (commit range, embedded PR
   payload, classic hidden inputs, or base branch fallback). It fetches
   `github.com/<owner>/<repo>/raw/<ref>/<path>` for both versions.
3. `background.js` stores the payload in `chrome.storage.session`. The content
   script embeds `viewer.html` in an iframe directly after the diff header and
   hides the diff, toggling the button to **View diff**.
4. The viewer parses both specs (`yaml`), computes the diff (`src/diff.js`),
   renders the filtered spec with Kong's renderer, and decorates changed items
   with icons.

### Memory handling

The spec renderer bundle and parsed model are relatively heavy, so Spec Peek
keeps only **one live rendered viewer at a time**:

- Opening another file, clicking **View diff**, navigating in GitHub's SPA, or
  leaving the PR page unmounts the iframe (navigates it to `about:blank` and
  removes it), restores the diff, and deletes the stored spec.
- The viewer deletes its stored spec immediately after loading it and clears its
  rendered DOM/state on `pagehide`.
- The background worker clears previous specs before storing a new one, so
  session storage never accumulates specs.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3: `storage` permission, GitHub host permissions, content script, service worker |
| `content.js` | Finds file headers, injects the button, fetches head/base specs, manages the single inline viewer |
| `content.css` | Button and inline panel styles |
| `background.js` | Host-permission fetch fallback and session-storage handoff for one spec |
| `viewer.html` | Built viewer page embedded in the iframe |
| `assets/` | Prebuilt viewer bundle (diff logic, viewer UI, Kong spec renderer) |
| `src/` | Viewer source: `viewer.js`, `diff.js`, `renderer.js`, `viewer.css`, `viewer.html` |
| `scripts/postbuild.mjs` | Copies built viewer and extension files into root/`dist/` |

## Development

The extension files (`manifest.json`, `content.js`, `background.js`,
`content.css`, `viewer.html`, `assets/`) are committed prebuilt, so installing
needs no tooling. To change the viewer:

```bash
npm install     # this repo uses npm (package-lock.json), not pnpm
npm run build   # rebuilds viewer.html + assets/ and refreshes dist/
```

After building, reload the extension at `chrome://extensions` and refresh the
GitHub PR tab. Changes to `content.js`, `background.js`, `manifest.json`, or
`content.css` at the repo root also only need an extension reload. Both the repo
root and `dist/` are loadable unpacked extensions after a build.

## Releasing

Tag a version (`git tag v0.2.0 && git push --tags`). The workflow in
`.github/workflows/release.yml` zips the extension files (`manifest.json`,
`background.js`, `content.js`, `content.css`, `viewer.html`, `assets/`) into
`spec-peek.zip` and attaches it to the GitHub release.

## Error handling and known limits

- **GitHub DOM changes.** All selectors live in `findFileHeaders()`. If the
  button stops appearing, inspect a file header and update that function.
- **SSO / login responses.** GitHub may return an HTML login page instead of a
  file; Spec Peek detects this and asks you to reload and sign in again.
- **Base not available.** If the base commit/ref cannot be determined or fetched,
  the full head spec is rendered instead of a changes-only view.
- **Multi-file specs.** Relative `$ref`s to other files are not fetched; only
  the single file is rendered (local `#/...` refs are resolved).
- **No changes.** If a PR changes only metadata/descriptions, the viewer shows
  “No endpoint or schema changes in this pull request.” The **View diff** button
  still returns to the diff.
- **Renderer failures.** If the filtered spec cannot be rendered, the viewer
  falls back to rendering the full spec; other errors are shown in the viewer
  status message instead of failing silently.
