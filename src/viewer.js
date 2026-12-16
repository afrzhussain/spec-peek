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
import { parseSpec, diffSpecs, buildFilteredSpec, specToText } from './diff.js';

const $ = (id) => document.getElementById(id);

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
    if (diff) decorateWhenReady(el, diff);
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

/* ---------- Change icons inside the rendered document ---------- */

const ICONS = {
  added: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  updated: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11.1 2.2a1.6 1.6 0 0 1 2.7 1.7l-.5.7-2.1-1.5.5-.7Zm-1.2 1.5 2.1 1.5-6.3 8.7-2.8.8.8-2.8 6.2-8.2Z" fill="currentColor"/></svg>',
};

const KIND_LABELS = { added: 'Added', updated: 'Updated' };

let decorateCleanup = null;

function stopDecorating() {
  if (decorateCleanup) {
    decorateCleanup();
    decorateCleanup = null;
  }
}

// The renderer mounts asynchronously and lazy-renders sections as they scroll
// into view, so keep a MutationObserver on its shadow root. Decoration is
// idempotent (marked via data-specpeek-decorated) and debounced to 60ms.
// `decorateCleanup` tears down timers/observer when re-rendering or unmounting.
function decorateWhenReady(el, diff) {
  // Nothing to mark if every change was a removal (removed items aren't in head).
  let hasVisibleChanges = false;
  for (const entry of [...diff.operations, ...diff.schemas]) {
    if (entry.kind === 'removed') continue;
    hasVisibleChanges = true;
    break;
  }
  if (!hasVisibleChanges) return;

  let stopped = false;
  let rootTimer = null;
  let decorateTimer = null;
  let observer = null;

  const run = () => {
    if (stopped) return;
    try {
      const root = el.shadowRoot;
      if (!root) return;
      injectStyles(root);
      decorateRoot(root, diff);
    } catch (err) {
      console.warn('[Spec Peek] Could not decorate rendered spec:', err);
      stopDecorating();
    }
  };
  const schedule = () => {
    if (stopped || decorateTimer) return;
    decorateTimer = window.setTimeout(() => {
      decorateTimer = null;
      run();
    }, 60);
  };

  const attach = () => {
    if (stopped) return;
    const root = el.shadowRoot;
    if (!root) {
      rootTimer = window.setTimeout(attach, 50);
      return;
    }
    observer = new MutationObserver(schedule);
    observer.observe(root, { childList: true, subtree: true });
    run();
  };

  attach();
  decorateCleanup = () => {
    stopped = true;
    window.clearTimeout(rootTimer);
    window.clearTimeout(decorateTimer);
    observer?.disconnect();
  };
}

// Renderer lives in a shadow root, so viewer.css cannot style our change
// icons. Inject a small stylesheet into that shadow root once per render.
function injectStyles(root) {
  if (root.querySelector('style[data-specpeek-style]')) return;
  const style = document.createElement('style');
  style.setAttribute('data-specpeek-style', '');
  style.textContent = `
    .specpeek-mark {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      padding: 2px;
      border-radius: 50%;
      border: 1px solid transparent;
      box-sizing: border-box;
      flex: none;
      vertical-align: middle;
    }
    .specpeek-mark svg { width: 100%; height: 100%; display: block; }
    .specpeek-mark.added { color: #1a7f37; background: #dafbe1; border-color: #7ee787; }
    .specpeek-mark.updated { color: #9a6700; background: #fff8c5; border-color: #e3b341; }
    a[data-specpeek-decorated] { justify-content: flex-start; }
    a[data-specpeek-decorated] .node-item-title { flex: 1 1 auto; min-width: 0; }
    .specpeek-toc-mark { margin-left: 6px; vertical-align: middle; }
    .specpeek-header-mark { margin-left: 2px; }
  `;
  root.appendChild(style);
}

function cleanText(el) {
  return (el?.textContent || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
}

function makeMark(kind, extraClass = '') {
  const span = document.createElement('span');
  span.className = `specpeek-mark ${kind} ${extraClass}`.trim();
  span.innerHTML = ICONS[kind];
  span.title = KIND_LABELS[kind];
  return span;
}

// Add added/updated icons to matching TOC links, operation headers and schema
// headers. Matching is by method+path for operations and exact title for
// schemas; removed entries are skipped because they don't exist in head.
function decorateRoot(root, diff) {
  const opsByMethodPath = new Map();
  for (const entry of diff.operations) {
    if (entry.kind === 'removed') continue;
    opsByMethodPath.set(`${entry.method}:${entry.path}`, entry);
  }
  const schemasByName = new Map();
  for (const entry of diff.schemas) {
    if (entry.kind === 'removed') continue;
    schemasByName.set(entry.name, entry);
  }

  const all = [...root.querySelectorAll('*')];

  // Table of contents links.
  for (const link of all) {
    if (link.dataset.specpeekDecorated) continue;
    if (!link.matches?.('a[data-testid="node-item-title-link"]')) continue;
    const methodBadge = link.querySelector('.method-badge');
    const titleEl = link.querySelector('[data-testid="node-item-title"]');
    const title = cleanText(titleEl || link);
    let entry = null;
    if (methodBadge) {
      const method = cleanText(methodBadge).toLowerCase();
      const candidates = diff.operations.filter(
        (op) => op.kind !== 'removed' && op.method === method && [op.summary, op.operationId, op.path].includes(title)
      );
      entry = candidates[0] || null;
    } else if (schemasByName.has(title)) {
      entry = schemasByName.get(title);
    }
    if (!entry) continue;
    link.dataset.specpeekDecorated = '1';
    link.appendChild(makeMark(entry.kind, 'specpeek-toc-mark'));
  }

  // Operation headers in the document.
  for (const op of all) {
    if (op.dataset?.specpeekDecorated) continue;
    if (!op.matches?.('.http-operation')) continue;
    const path = cleanText(op.querySelector('.endpoint-path'));
    const method = cleanText(op.querySelector('.http-operation-server-endpoint .method-badge')).toLowerCase();
    if (!path || !method) continue;
    const entry = opsByMethodPath.get(`${method}:${path}`);
    if (!entry) continue;
    op.dataset.specpeekDecorated = '1';
    const header = op.querySelector('.http-operation-header .page-header-title');
    if (header && !header.querySelector('.specpeek-mark')) {
      header.appendChild(makeMark(entry.kind, 'specpeek-header-mark'));
    }
  }

  // Schema headers in the document.
  for (const model of all) {
    if (model.dataset?.specpeekDecorated) continue;
    if (!model.matches?.('.http-model')) continue;
    const title = cleanText(model.querySelector('.http-model-header .page-header-title h2'));
    if (!title) continue;
    const entry = schemasByName.get(title);
    if (!entry) continue;
    model.dataset.specpeekDecorated = '1';
    const header = model.querySelector('.http-model-header .page-header-title');
    if (header && !header.querySelector('.specpeek-mark')) {
      header.appendChild(makeMark(entry.kind, 'specpeek-header-mark'));
    }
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
