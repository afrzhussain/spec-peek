# Spec Peek

A Chrome extension that adds a **View rendered** button to OpenAPI/Swagger files
in GitHub pull requests. Clicking it fetches the file at the PR's head commit and
renders it inline with Kong's spec renderer, right where the diff is. Click again
to toggle back to **View diff**.

By default the rendered view is **changes-only**: it diffs the PR head against
the base version of the file and shows just the endpoints and schemas that were
added or updated, with small added/updated/removed icons and a summary panel
(including removed items). A **Full spec** toggle shows everything.

## Install

1. Download the latest `spec-peek.zip` from
   [Releases](../../releases/latest) and unzip it (or clone this repo).
2. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
3. Click **Load unpacked** and choose the unzipped folder (the one containing
   `manifest.json`).

Open any GitHub PR that touches an `openapi*.yaml`, `openapi*.json`,
`swagger*.yaml`, etc., and look for **View rendered** next to **Viewed**.

## How it works

1. `content.js` runs on `github.com`, watches for diff file headers, and adds the
   button next to **Viewed** for files whose name contains `openapi` or
   `swagger` and ends in `.yaml`, `.yml` or `.json` (edit `isSpecPath()`).
2. On click it finds the head SHA (from the URL when viewing a commit, from the
   page's embedded data, or falls back to `refs/pull/<n>/head`) and fetches
   `github.com/<owner>/<repo>/raw/<ref>/<path>` with your GitHub session, so
   private repos work without a token.
   It also fetches the base version of the file (a 404 means the file is new),
   so the viewer can diff the two.
3. `background.js` stores the text in `chrome.storage.session`, and the content
   script embeds `viewer.html` in an iframe right where the diff is, hiding the
   diff. The button then toggles between **View rendered** and **View diff**.
4. `src/diff.js` compares operations (path + method) and component schemas,
   builds a filtered spec containing only added/updated items plus referenced
   `$ref` dependencies, and the viewer renders it with the bundled Kong spec
   renderer. A **Source** tab shows the full fetched file as a fallback.

## Development

The extension files (`manifest.json`, `content.js`, `background.js`,
`content.css`, `viewer.html`, `assets/`) are committed prebuilt, so installing
needs no tooling. To change the viewer:

```bash
npm install
npm run build   # rebuilds viewer.html + assets/ from src/
```

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3, `storage` permission + `github.com` and `raw.githubusercontent.com` host access |
| `content.js` | Finds file headers, injects the button, fetches head + base specs, toggles the inline viewer |
| `content.css` | Button and inline panel styles |
| `background.js` | Fetches as fallback and stores specs in session storage |
| `viewer.html` | Viewer page embedded in the iframe |
| `assets/` | Prebuilt viewer bundle (including Kong's spec renderer) |
| `src/` | Viewer source (diffing, rendering, styles); only needed when rebuilding |

## Auth

- The fetch uses your GitHub session cookie, sent only to `github.com`
  (`credentials: 'same-origin'`). For private repos GitHub redirects to
  `raw.githubusercontent.com/...?token=...`; that token authorizes the second
  host, so no cookie or PAT is sent there.
- If the page-context fetch fails (e.g. CORS on the redirect), the content script
  asks `background.js` to retry using the extension's host permissions. The
  worker only accepts `https://github.com` URLs.
- If your org's SAML SSO session has expired, GitHub returns a login page instead
  of the file. Spec Peek detects the HTML and tells you to reload the PR page and
  sign in again. A 404 on a private file usually means the same thing.

## Known limits

- **GitHub's DOM changes.** All selectors live in `findFileHeaders()`. If the
  button stops appearing, inspect a file header and update that function.
- **Multi-file specs.** Relative `$ref`s to other files won't resolve; only the
  single file is fetched.
- **Size.** Session storage holds about 10 MB in total; the last 10 specs are kept.

## Releasing

Tag a version (`git tag v0.1.0 && git push --tags`). The workflow in
`.github/workflows/release.yml` zips the extension files and attaches
`spec-peek.zip` to the GitHub release.
