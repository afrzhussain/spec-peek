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

// Header controls can be moved into the renderer's narrow-screen header inside
// its shadow root, so keep direct references rather than re-querying by id.
const barEl = document.querySelector('.bar');
const whereEl = barEl?.querySelector('.where');
const toggleEl = barEl?.querySelector('.toggle');
const pathEl = $('path');
const tabButtons = {
  full: $('tab-full'),
  diff: $('tab-diff'),
  raw: $('tab-raw'),
};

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

// Narrow-screen layout: the renderer hides its sidebar below 1024px and shows
// a sticky "Menu" header inside its shadow root. Move our path + Full/Diff/Raw
// tabs into that header so there is only one header instead of stacking ours
// above it. Raw view has no renderer header, so our bar stays there.
const NARROW_BREAKPOINT = 1023;
let headerSyncTimer = null;
let headerSyncAttempts = 0;

// These rules apply to controls that live inside the renderer's shadow root,
// where the page stylesheet cannot reach them. They mirror the .bar controls.
const MERGED_HEADER_CSS = `
  .spec-renderer-small-screen-header {
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
  }
  .spec-renderer-small-screen-header > .where {
    flex: 1 1 0;
    min-width: 0;
    overflow: hidden;
  }
  .spec-renderer-small-screen-header > .where .path {
    margin: 0;
    font: 600 12px/1.4 var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .spec-renderer-small-screen-header > .toggle {
    display: inline-flex;
    flex: none;
    border: 1px solid var(--line);
    border-radius: 5px;
    overflow: hidden;
  }
  .spec-renderer-small-screen-header .toggle button {
    font: inherit;
    padding: 3px 10px;
    border: 0;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
  }
  .spec-renderer-small-screen-header .toggle button + button {
    border-left: 1px solid var(--line);
  }
  .spec-renderer-small-screen-header .toggle button:hover {
    background: var(--vscode-list-hoverBackground, rgba(127, 127, 127, 0.12));
  }
  .spec-renderer-small-screen-header .toggle button[aria-selected="true"] {
    background: var(--bg);
    color: var(--fg);
    font-weight: 600;
  }
  .spec-renderer-small-screen-header .toggle button:focus-visible {
    outline: 1px solid var(--accent);
    outline-offset: -1px;
  }
`;

function injectHeaderStyles(root) {
  if (root.querySelector('style[data-specpeek-vsc-header]')) return;
  const style = document.createElement('style');
  style.setAttribute('data-specpeek-vsc-header', '');
  style.textContent = MERGED_HEADER_CSS;
  root.appendChild(style);
}

function cancelHeaderSync() {
  if (headerSyncTimer) {
    window.clearTimeout(headerSyncTimer);
    headerSyncTimer = null;
  }
  headerSyncAttempts = 0;
}

function setBarMerged(merged) {
  if (!barEl) return;
  if (barEl.classList.contains('merged') === merged) return;
  barEl.classList.toggle('merged', merged);
  if (merged) {
    document.documentElement.style.setProperty('--specpeek-topbar-height', '0px');
  } else {
    const height = barEl.getBoundingClientRect().height;
    document.documentElement.style.setProperty('--specpeek-topbar-height', `${height}px`);
  }
}

// Put the controls back into our header. Must run before the renderer element
// is replaced/destroyed, or our controls would be removed with its shadow DOM.
function restoreHeaderControls() {
  cancelHeaderSync();
  if (!barEl || !whereEl || !toggleEl) return;
  if (whereEl.parentNode !== barEl || toggleEl.parentNode !== barEl) {
    barEl.append(whereEl, toggleEl);
  }
  setBarMerged(false);
}

function moveHeaderControls(header) {
  if (whereEl.parentNode !== header) header.appendChild(whereEl);
  if (toggleEl.parentNode !== header) header.appendChild(toggleEl);
  setBarMerged(true);
}

function scheduleHeaderSync() {
  if (headerSyncTimer || headerSyncAttempts >= 80) return;
  headerSyncAttempts += 1;
  headerSyncTimer = window.setTimeout(() => {
    headerSyncTimer = null;
    syncHeaderLayout();
  }, 50);
}

function syncHeaderLayout() {
  if (!barEl || !whereEl || !toggleEl) return;
  const rendered = $('rendered');
  if (!rendered || rendered.hidden) {
    restoreHeaderControls();
    return;
  }
  const el = rendered.querySelector('kong-spec-renderer');
  if (!el) {
    restoreHeaderControls();
    return;
  }
  const narrow = rendered.clientWidth > 0 && rendered.clientWidth <= NARROW_BREAKPOINT;
  if (!narrow) {
    restoreHeaderControls();
    return;
  }
  const root = el.shadowRoot;
  const header = root?.querySelector('.spec-renderer-small-screen-header');
  if (!root || !header) {
    // The renderer mounts asynchronously; keep our header until it's ready.
    if (barEl.classList.contains('merged')) restoreHeaderControls();
    scheduleHeaderSync();
    return;
  }
  headerSyncAttempts = 0;
  injectHeaderStyles(root);
  moveHeaderControls(header);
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
    restoreHeaderControls();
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
  restoreHeaderControls();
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
  syncHeaderLayout();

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
  restoreHeaderControls();
  stopDecorating();
  rendered.replaceChildren();
  state.renderedMode = null;
  state.renderedText = null;
}

function fillHeader(d) {
  const label = d.path || d.fileName || 'Spec';
  pathEl.textContent = label;
  document.title = `${String(label).split('/').pop()} – Spec Peek`;
}

function syncTabs() {
  for (const [mode, button] of Object.entries(tabButtons)) {
    button?.setAttribute('aria-selected', String(mode === state.mode));
  }
}

// Wire the Full / Diff / Raw tabs. Switching tabs re-renders and updates
// aria-selected for accessibility.
function wireTabs() {
  for (const [mode, button] of Object.entries(tabButtons)) {
    button?.addEventListener('click', () => {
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
  restoreHeaderControls();
  stopDecorating();
  $('rendered')?.replaceChildren();
  const raw = $('raw');
  if (raw) raw.textContent = '';
  state.payload = null;
  state.documentKey = null;
  state.lastValid = null;
});

// Re-evaluate the narrow-screen header merge whenever the preview width
// changes (e.g. resizing the editor split or the VS Code window).
if (typeof ResizeObserver === 'function') {
  const renderedEl = $('rendered');
  if (renderedEl) new ResizeObserver(() => syncHeaderLayout()).observe(renderedEl);
}
window.addEventListener('resize', () => syncHeaderLayout());

wireTabs();
syncTabs();
renderCurrent();
vscode?.postMessage({ type: 'ready' });
