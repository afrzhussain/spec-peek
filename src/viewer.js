// Viewer iframe shown inside the GitHub PR page.
//
// Reads the head/base spec payload from chrome.storage.session (stored by the
// content script), diffs the two specs, and renders one of three views:
//   - diff: only added/updated endpoints/schemas, with change icons (default)
//   - full: the complete rendered head spec, still with change icons
//   - raw:  the head spec text
// Only one <kong-spec-renderer> is mounted at a time; switching tabs or
// unmounting clears it to keep memory usage low.
import { renderSpec } from './renderer.js';
import { decorateWhenReady } from './decorate.js';
import { parseSpec, diffSpecs, buildFilteredSpec, specToText } from './diff.js';

const $ = (id) => document.getElementById(id);

// Cleanup for the active decoration observer (see decorate.js).
let decorateCleanup = null;

function stopDecorating() {
  if (decorateCleanup) {
    decorateCleanup();
    decorateCleanup = null;
  }
}

// Parsed specs/diff text are temporary; dropped after setup or on pagehide.
const state = {
  data: null,
  headSpec: null,
  diff: null,
  filteredText: null,
  mode: 'diff',
  invalidOpenApi: false,
};

async function main() {
  const id = new URLSearchParams(location.search).get('id');
  const key = `spec:${id}`;
  const data = id ? (await chrome.storage.session.get(key))[key] : null;

  if (!data) {
    showStatus('This spec is no longer available. Go back to the pull request and click "View rendered" again.', true);
    return;
  }

  // Free the session-storage copy as soon as it is in memory here; the iframe
  // keeps everything it needs, and content.js also deletes it on unmount.
  try {
    await chrome.storage.session.remove(key);
  } catch {
    // ignore
  }

  state.data = data;
  state.invalidOpenApi = !looksLikeOpenApi(data.text);
  fillHeader(data);
  wireTabs();

  try {
    state.headSpec = parseSpec(data.text);
  } catch (err) {
    console.warn('[Spec Peek] Could not parse spec for diffing:', err);
    state.headSpec = null;
  }

  if (state.headSpec) computeDiff(data, state.headSpec);
  state.headSpec = null;
  data.baseText = null;

  renderCurrent();
}

// Drop everything when the iframe is unloaded/navigated away so the renderer's
// DOM and parsed model can be freed immediately.
window.addEventListener('pagehide', () => {
  stopDecorating();
  $('rendered')?.replaceChildren();
  const raw = $('raw');
  if (raw) raw.textContent = '';
  state.data = null;
  state.headSpec = null;
  state.diff = null;
  state.filteredText = null;
});

// Parse the base spec and compute the semantic diff. Leaves state.diff null
// when there is no usable base (new file, base unavailable, or parse error),
// in which case the Diff view falls back to rendering the full head spec.
function computeDiff(data, headSpec) {
  let baseSpec = null;
  if (data.baseIsNew) {
    baseSpec = null;
  } else if (typeof data.baseText === 'string') {
    try {
      baseSpec = parseSpec(data.baseText);
    } catch (err) {
      console.warn('[Spec Peek] Could not parse base spec:', err);
      return;
    }
    if (!baseSpec) return;
  } else {
    return;
  }

  try {
    const diff = diffSpecs(baseSpec, headSpec);
    const filtered = buildFilteredSpec(headSpec, diff);
    state.diff = diff;
    state.filteredText = filtered ? specToText(filtered) : null;
  } catch (err) {
    console.warn('[Spec Peek] Could not diff specs:', err);
  }
}

// Re-render the active tab. Always tears down the previous renderer first so
// the shadow DOM, parsed model and icons are not kept around in the background.
function renderCurrent() {
  stopDecorating();
  const data = state.data;
  const diff = state.diff;
  const rendered = $('rendered');
  const raw = $('raw');

  if (!data) return;

  if (state.invalidOpenApi) {
    showStatus(`${data.path} has no top-level "openapi" or "swagger" key, so it may not render.`, true);
  } else {
    hideStatus();
  }

  // Raw view: unmount the renderer and only keep the text in the <pre>.
  if (state.mode === 'raw') {
    rendered.replaceChildren();
    rendered.hidden = true;
    raw.textContent = data.text;
    raw.hidden = false;
    return;
  }

  // Rendered views: drop the raw text and show the renderer container.
  raw.hidden = true;
  raw.textContent = '';
  rendered.hidden = false;

  if (state.mode === 'diff' && diff && !diff.hasChanges) {
    rendered.replaceChildren();
    showStatus('No endpoint or schema changes in this pull request.');
    return;
  }

  const text = state.mode === 'diff' && diff && state.filteredText ? state.filteredText : data.text;
  if (!text) {
    showStatus('This spec is no longer available. Go back to the pull request and click "View rendered" again.', true);
    return;
  }

  try {
    const el = renderSpec(rendered, text);
    if (diff) decorateCleanup = decorateWhenReady(el, diff);
  } catch (err) {
    console.error('[Spec Peek]', err);
    if (state.mode === 'diff' && diff && state.filteredText) {
      // Filtering produced something the renderer rejected: fall back to full.
      state.diff = null;
      state.filteredText = null;
      renderCurrent();
      return;
    }
    showStatus(`The renderer could not display this spec: ${err?.message || err}.`, true);
  }
}

// Header shows only data available in the stored payload (no URLs/tokens).
function fillHeader(d) {
  $('path').textContent = d.path || 'Spec';
  $('pr').textContent = d.number ? `PR #${d.number}` : '';
  document.title = `${String(d.path || 'Spec').split('/').pop()} (#${d.number}) – Spec Peek`;
}

// Wire the Diff / Full / Raw tabs. Switching tabs re-renders and updates
// aria-selected for accessibility.
function wireTabs() {
  const tabs = { diff: $('tab-diff'), full: $('tab-full'), raw: $('tab-raw') };
  for (const [mode, btn] of Object.entries(tabs)) {
    btn.addEventListener('click', () => {
      if (state.mode === mode) return;
      state.mode = mode;
      for (const [m, b] of Object.entries(tabs)) {
        b.setAttribute('aria-selected', String(m === mode));
      }
      renderCurrent();
    });
  }
}

function looksLikeOpenApi(text) {
  return /^\s*["']?(openapi|swagger)["']?\s*:/m.test(text);
}

function showStatus(msg, isWarning = false) {
  const el = $('status');
  el.textContent = msg;
  el.hidden = false;
  el.classList.toggle('warn', isWarning);
}

function hideStatus() {
  $('status').hidden = true;
}

main().catch((err) => {
  console.error('[Spec Peek]', err);
  const msg = String(err?.message || err);
  showStatus(
    /context invalidated/i.test(msg)
      ? 'Spec Peek was updated or reloaded. Refresh the PR page and try again.'
      : `Could not open this spec: ${msg}`,
    true
  );
});
