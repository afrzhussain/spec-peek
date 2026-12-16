import { renderSpec } from './renderer.js';
import { parseSpec, diffSpecs, buildFilteredSpec, specToText } from './diff.js';

const $ = (id) => document.getElementById(id);

const state = {
  data: null,
  headSpec: null,
  diff: null,
  filteredText: null,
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
  document.title = `${String(data.path || 'Spec').split('/').pop()} (#${data.number}) – Spec Peek`;

  if (!looksLikeOpenApi(data.text)) {
    showStatus(`${data.path} has no top-level "openapi" or "swagger" key, so it may not render.`, true);
  }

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
  state.data = null;
  state.headSpec = null;
  state.diff = null;
  state.filteredText = null;
});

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

function renderCurrent() {
  stopDecorating();
  const data = state.data;
  const diff = state.diff;

  if (diff && !diff.hasChanges) {
    $('rendered').replaceChildren();
    showStatus('No endpoint or schema changes in this pull request.');
    return;
  }

  const text = diff && state.filteredText ? state.filteredText : data.text;
  if (!text) {
    showStatus('This spec is no longer available. Go back to the pull request and click "View rendered" again.', true);
    return;
  }


  if (looksLikeOpenApi(data.text)) hideStatus();

  try {
    const el = renderSpec($('rendered'), text);
    if (diff) decorateWhenReady(el, diff);
  } catch (err) {
    console.error('[Spec Peek]', err);
    if (diff && state.filteredText) {
      // Filtering produced something the renderer rejected: fall back to full.
      state.diff = null;
      state.filteredText = null;
      renderCurrent();
      return;
    }
    showStatus(`The renderer could not display this spec: ${err?.message || err}.`, true);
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

function decorateWhenReady(el, diff) {
  const pending = new Map();
  for (const entry of [...diff.operations, ...diff.schemas]) {
    if (entry.kind === 'removed') continue;
    pending.set(entry.key, entry);
  }
  if (!pending.size) return;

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
