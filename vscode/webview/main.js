// Webview controller for the Spec Peek VS Code preview.
//
// The extension host sends the active editor's text plus its git HEAD version
// via postMessage. This script renders one of three tabs:
//   - full: the complete current spec, with added/updated icons vs HEAD
//   - diff: only changed endpoints/schemas (plus referenced components)
//   - raw:  the current editor source
// While a spec is temporarily invalid mid-edit, the last valid render is kept
// on screen and a warning is shown instead of blanking the preview.
import './viewer.css';
import { renderSpec } from '../../src/renderer.js';
import { parseSpec, diffSpecs, buildFilteredSpec, specToText } from '../../src/diff.js';
import { decorateWhenReady } from '../../src/decorate.js';

// Avoid crashing when opened outside VS Code's webview host (e.g. tests).
const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
const $ = (id) => document.getElementById(id);
const MODES = ['full', 'diff', 'raw'];
const TAB_IDS = { full: 'tab-full', diff: 'tab-diff', raw: 'tab-raw' };

const state = {
  payload: null, // latest update from the extension host
  documentKey: null, // uri/path of the document the preview is showing
  mode: 'full', // active tab: 'full' | 'diff' | 'raw'
  lastValid: null, // parsed result for the last valid spec
  invalidMessage: '', // parse/spec error for the current buffer, if any
  decorateCleanup: null, // active change-icon observer cleanup
  renderedMode: null, // which rendered tab is currently mounted
  renderedText: null, // text currently mounted in the renderer
  scrollCleanup: null, // pending scroll-restore watcher
};

// Remember the active tab across webview reloads (e.g. hide/show).
const saved = vscode?.getState?.();
if (saved && MODES.includes(saved.mode)) state.mode = saved.mode;

function stopDecorating() {
  if (state.decorateCleanup) {
    state.decorateCleanup();
    state.decorateCleanup = null;
  }
  if (state.scrollCleanup) {
    state.scrollCleanup();
    state.scrollCleanup = null;
  }
}

// Parse the spec and compute the diff against git HEAD. The webview does the
// parsing so YAML/JSON errors are caught before touching the renderer.
function analyzeText(payload) {
  let headSpec;
  try {
    headSpec = parseSpec(payload.text);
  } catch (err) {
    return { error: `Invalid YAML/JSON: ${err?.message || err}` };
  }
  if (!headSpec || typeof headSpec !== 'object' || Array.isArray(headSpec)) {
    return { error: 'This file is empty or not an OpenAPI/Swagger spec.' };
  }
  if (!Object.prototype.hasOwnProperty.call(headSpec, 'openapi') && !Object.prototype.hasOwnProperty.call(headSpec, 'swagger')) {
    return { error: 'This file has no top-level "openapi" or "swagger" key.' };
  }

  let diff = null;
  let filteredText = null;
  let note = '';

  if (payload.baseUnavailable) {
    note = 'No git baseline available for this file — showing the full spec.';
  } else if (payload.baseIsNew) {
    try {
      diff = diffSpecs(null, headSpec);
      const filtered = buildFilteredSpec(headSpec, diff);
      filteredText = filtered ? specToText(filtered) : null;
      note = 'New file — every endpoint and schema is marked as added.';
    } catch (err) {
      console.warn('[Spec Peek] Could not build new-file diff:', err);
      diff = null;
      filteredText = null;
      note = 'Could not build the diff for this new file — showing the full spec.';
    }
  } else if (typeof payload.baseText === 'string') {
    let baseSpec = null;
    try {
      baseSpec = parseSpec(payload.baseText);
    } catch (err) {
      console.warn('[Spec Peek] Could not parse git HEAD spec:', err);
    }
    if (!baseSpec) {
      note = 'Could not parse the git HEAD version — showing the full spec.';
    } else {
      try {
        diff = diffSpecs(baseSpec, headSpec);
        const filtered = buildFilteredSpec(headSpec, diff);
        filteredText = filtered ? specToText(filtered) : null;
      } catch (err) {
        console.warn('[Spec Peek] Could not diff specs:', err);
        diff = null;
        filteredText = null;
        note = 'Could not compute the diff — showing the full spec.';
      }
    }
  } else {
    note = 'No git baseline available for this file — showing the full spec.';
  }

  return {
    valid: {
      text: payload.text,
      diff,
      filteredText,
      note,
      baseIsNew: Boolean(payload.baseIsNew),
    },
  };
}

// Latest update from the extension host.
function handleUpdate(payload) {
  const docKey = payload.uri || payload.path || payload.fileName || '';
  const docChanged = state.documentKey !== docKey;
  if (docChanged) {
    // Switching to another file starts fresh: don't show the previous file's
    // preview or carry over its scroll position when the new file is invalid.
    state.documentKey = docKey;
    state.lastValid = null;
    state.invalidMessage = '';
    clearRendered($('rendered'));
    window.scrollTo(0, 0);
  }

  state.payload = payload;
  fillHeader(payload);
  syncTabs();

  const result = analyzeText(payload);
  if (result.error) {
    state.invalidMessage = result.error;
    // Keep state.lastValid and the previous preview; only raw mode changes.
    renderCurrent({ preserve: !docChanged });
    return;
  }

  state.invalidMessage = '';
  state.lastValid = result.valid;
  renderCurrent({ preserve: !docChanged });
}

function renderCurrent({ preserve = false } = {}) {
  const payload = state.payload;
  const rendered = $('rendered');
  const raw = $('raw');

  if (!payload) {
    showStatus('Loading spec…');
    return;
  }

  // Raw view always shows the latest buffer, even while it is invalid.
  if (state.mode === 'raw') {
    stopDecorating();
    rendered.replaceChildren();
    rendered.hidden = true;
    state.renderedMode = null;
    state.renderedText = null;
    raw.textContent = payload.text;
    raw.hidden = false;
    if (state.invalidMessage) showStatus(`${state.invalidMessage} Showing raw source.`, 'warn');
    else hideStatus();
    return;
  }

  raw.hidden = true;
  raw.textContent = '';
  rendered.hidden = false;

  const lastValid = state.lastValid;
  if (!lastValid) {
    clearRendered(rendered);
    if (state.invalidMessage) showStatus(`${state.invalidMessage} No preview yet.`, 'error');
    else showStatus('Loading spec…');
    return;
  }

  // Mid-edit invalid spec: leave the existing preview untouched and just warn.
  if (
    state.invalidMessage &&
    preserve &&
    state.renderedMode === state.mode &&
    rendered.querySelector('kong-spec-renderer')
  ) {
    showStatus(`${state.invalidMessage} Showing the last valid preview.`, 'warn');
    return;
  }

  if (state.mode === 'full') {
    if (state.invalidMessage) showStatus(`${state.invalidMessage} Showing the last valid preview.`, 'warn');
    else hideStatus();
    renderView(lastValid.text, lastValid.diff, preserve);
    return;
  }

  // Diff tab: only added/updated items are rendered; removed items don't
  // exist in the head spec, so a removal-only change has nothing to show.
  const diff = lastValid.diff;
  if (!diff) {
    if (state.invalidMessage) showStatus(`${state.invalidMessage} Showing the last valid preview.`, 'warn');
    else showStatus(lastValid.note || 'No git baseline available for this file — showing the full spec.', 'warn');
    renderView(lastValid.text, null, preserve);
    return;
  }
  if (!diff.hasChanges) {
    clearRendered(rendered);
    showStatus('No changes since HEAD.');
    return;
  }
  if (diff.counts.added + diff.counts.updated === 0) {
    clearRendered(rendered);
    showStatus('Changes since HEAD only remove items; removed items are not shown in the head spec.');
    return;
  }
  if (state.invalidMessage) showStatus(`${state.invalidMessage} Showing the last valid preview.`, 'warn');
  else if (lastValid.note) showStatus(lastValid.note, 'info');
  else hideStatus();
  renderView(lastValid.filteredText || lastValid.text, diff, preserve);
}

// Mount a renderer for `text` and decorate it with `diff` icons when present.
// When `preserve` is true, keep the selected section and scroll position from
// the previous render so live updates don't jump back to the top.
function renderView(text, diff, preserve) {
  const rendered = $('rendered');
  const prev =
    preserve && state.renderedMode === state.mode && state.renderedText ? captureView(rendered) : null;

  stopDecorating();
  let el;
  try {
    // navigation-type=hash + control-address-bar=false keeps the webview URL
    // stable while the TOC still highlights the section in view.
    el = renderSpec(rendered, text, {
      'navigation-type': 'hash',
      'control-address-bar': 'false',
    });
  } catch (err) {
    console.error('[Spec Peek]', err);
    showStatus(`The renderer could not display this spec: ${err?.message || err}.`, 'error');
    return;
  }

  state.renderedMode = state.mode;
  state.renderedText = text;
  if (diff) state.decorateCleanup = decorateWhenReady(el, diff);

  if (preserve && prev && (prev.scroll > 0 || (prev.activeHref && prev.activeHref !== '#/'))) {
    state.scrollCleanup = restoreView(el, prev);
  }
}

// Remember the current scroll offset and the section highlighted in the TOC
// (the renderer exposes selection only in its shadow DOM, not as a property).
function captureView() {
  const el = $('rendered').querySelector('kong-spec-renderer');
  const active = el?.shadowRoot?.querySelector('a[data-testid="node-item-title-link"].active');
  return {
    scroll: window.scrollY,
    activeHref: active?.getAttribute('href') || '',
  };
}

// Re-apply the manually highlighted TOC item. The renderer only updates its
// own active item from user scroll events, so programmatic scroll restoration
// would otherwise leave Overview highlighted.
function restoreActiveToc(root, activeHref) {
  if (!activeHref || activeHref === '#/') return true;
  const links = root.querySelectorAll('a[data-testid="node-item-title-link"]');
  let target = null;
  for (const link of links) {
    if (link.getAttribute('href') === activeHref) {
      target = link;
      break;
    }
  }
  if (!target) return false;
  if (target.classList.contains('active')) return true;
  for (const link of links) {
    if (!link.classList.contains('active')) continue;
    link.classList.remove('active');
    link.closest('li[data-testid="node-item"]')?.removeAttribute('data-spec-renderer-toc-active');
  }
  target.classList.add('active');
  target.closest('li[data-testid="node-item"]')?.setAttribute('data-spec-renderer-toc-active', 'true');
  return true;
}

// The renderer mounts asynchronously and its content grows in stages (and
// virtualizes sections). Re-apply the previous scroll offset after each
// mutation until the page is tall enough and the offset sticks, or until the
// user starts scrolling themselves. Also keeps the restored TOC highlight.
function restoreView(el, { scroll, activeHref }) {
  let stopped = false;
  let observer = null;
  let timer = null;
  const startedAt = Date.now();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timer);
    observer?.disconnect();
    observer = null;
    window.removeEventListener('wheel', stop);
    window.removeEventListener('touchstart', stop);
    window.removeEventListener('mousedown', stop);
    window.removeEventListener('keydown', stop);
  };

  const apply = () => {
    timer = null;
    if (stopped) return;
    const root = el.shadowRoot;
    if (root) {
      restoreActiveToc(root, activeHref);
      if (scroll > 0) {
        const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
        const desired = Math.min(scroll, max);
        // Only scroll when actually off target: once the offset sticks, leave
        // scroll events alone so the renderer can settle its own state.
        if (Math.abs(window.scrollY - desired) > 2) window.scrollTo(0, desired);
      }
    }
    if (Date.now() - startedAt > 2500) {
      stop();
      return;
    }
    timer = window.setTimeout(apply, 80);
  };
  const schedule = () => {
    if (stopped || timer) return;
    apply();
  };

  window.addEventListener('wheel', stop, { passive: true });
  window.addEventListener('touchstart', stop, { passive: true });
  window.addEventListener('mousedown', stop, { passive: true });
  window.addEventListener('keydown', stop);

  const attach = () => {
    if (stopped) return;
    const root = el.shadowRoot;
    if (!root) {
      timer = window.setTimeout(attach, 50);
      return;
    }
    observer = new MutationObserver(schedule);
    observer.observe(root, { childList: true, subtree: true });
    apply();
  };
  attach();
  return stop;
}

function clearRendered(rendered) {
  stopDecorating();
  rendered.replaceChildren();
  state.renderedMode = null;
  state.renderedText = null;
}

function fillHeader(d) {
  const label = d.path || d.fileName || 'Spec';
  $('path').textContent = label;
  document.title = `${String(label).split('/').pop()} – Spec Peek`;
}

function syncTabs() {
  for (const [mode, id] of Object.entries(TAB_IDS)) {
    $(id).setAttribute('aria-selected', String(mode === state.mode));
  }
}

// Wire the Full / Diff / Raw tabs. Switching tabs re-renders and updates
// aria-selected for accessibility.
function wireTabs() {
  for (const [mode, id] of Object.entries(TAB_IDS)) {
    $(id).addEventListener('click', () => {
      if (state.mode === mode) return;
      state.mode = mode;
      vscode?.setState?.({ ...(vscode.getState?.() || {}), mode });
      syncTabs();
      renderCurrent({ preserve: false });
    });
  }
}

function showStatus(msg, kind = 'info') {
  const el = $('status');
  el.textContent = msg;
  el.hidden = false;
  el.classList.toggle('warn', kind === 'warn');
  el.classList.toggle('error', kind === 'error');
}

function hideStatus() {
  const el = $('status');
  el.hidden = true;
  el.classList.remove('warn', 'error');
}

// Listen for updates from the extension host.
window.addEventListener('message', (event) => {
  const message = event.data;
  if (message && message.type === 'update' && message.payload) {
    handleUpdate(message.payload);
  }
});

// Drop the renderer and observers when the webview is unloaded.
window.addEventListener('pagehide', () => {
  stopDecorating();
  $('rendered')?.replaceChildren();
  const raw = $('raw');
  if (raw) raw.textContent = '';
  state.payload = null;
  state.documentKey = null;
  state.lastValid = null;
});

wireTabs();
syncTabs();
renderCurrent();
vscode?.postMessage({ type: 'ready' });
