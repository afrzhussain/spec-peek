import { renderSpec } from './renderer.js';
import { parseSpec, diffSpecs, buildFilteredSpec, specToText } from './diff.js';

const $ = (id) => document.getElementById(id);

const state = {
  data: null,
  headSpec: null,
  diff: null,
  filteredText: null,
  scope: 'changes',
};

async function main() {
  const id = new URLSearchParams(location.search).get('id');
  const key = `spec:${id}`;
  const data = id ? (await chrome.storage.session.get(key))[key] : null;

  if (!data) {
    showStatus('This spec is no longer available. Go back to the pull request and click "View rendered" again.', true);
    return;
  }

  state.data = data;
  fillHeader(data);
  wireTabs();
  wireScope();

  $('source').textContent = data.text;

  if (!looksLikeOpenApi(data.text)) {
    showStatus(`${data.path} has no top-level "openapi" or "swagger" key, so it may not render. The Source tab shows the file as fetched.`, true);
  }

  try {
    state.headSpec = parseSpec(data.text);
  } catch (err) {
    console.warn('[Spec Peek] Could not parse spec for diffing:', err);
    state.headSpec = null;
  }

  if (state.headSpec) {
    computeDiff(data, state.headSpec);
  }

  renderCurrent();
}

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
    state.scope = 'changes';
    $('scope-toggle').hidden = false;
    renderChangesPanel(diff);
    updateScopeButtons();
  } catch (err) {
    console.warn('[Spec Peek] Could not diff specs:', err);
  }
}

function renderCurrent() {
  stopDecorating();
  const data = state.data;
  const diff = state.diff;
  const isChanges = Boolean(diff) && state.scope === 'changes';

  updateScopeButtons();

  if (isChanges && !diff.hasChanges) {
    $('rendered').replaceChildren();
    showStatus('No endpoint or schema changes in this pull request.');
    return;
  }

  const text = isChanges ? state.filteredText : data.text;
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
    if (isChanges) {
      // Filtering produced something the renderer rejected: fall back to full.
      console.warn('[Spec Peek] Falling back to full spec after renderer error.');
      state.scope = 'full';
      renderCurrent();
      return;
    }
    showStatus(`The renderer could not display this spec: ${err?.message || err}. The Source tab shows the file as fetched.`, true);
  }
}

/* ---------- Changes summary ---------- */

const ICONS = {
  added: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.25v9.5M3.25 8h9.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  updated: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11.1 2.2a1.6 1.6 0 0 1 2.7 1.7l-.5.7-2.1-1.5.5-.7Zm-1.2 1.5 2.1 1.5-6.3 8.7-2.8.8.8-2.8 6.2-8.2Z" fill="currentColor"/></svg>',
  removed: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.25 8h9.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
};

const KIND_LABELS = { added: 'Added', updated: 'Updated', removed: 'Removed' };
const KIND_ORDER = { added: 0, updated: 1, removed: 2 };

function changeIcon(kind) {
  const span = document.createElement('span');
  span.className = `change-icon ${kind}`;
  span.innerHTML = ICONS[kind];
  span.title = KIND_LABELS[kind];
  span.setAttribute('aria-label', KIND_LABELS[kind]);
  return span;
}

function methodPill(method) {
  const span = document.createElement('span');
  span.className = `method-pill ${method}`;
  span.textContent = method.toUpperCase();
  return span;
}

function renderChangesPanel(diff) {
  const panel = $('changes');
  panel.replaceChildren();
  panel.hidden = false;

  const head = document.createElement('div');
  head.className = 'changes-head';

  const title = document.createElement('div');
  title.className = 'changes-title';
  title.textContent = 'Changes in this PR';
  head.appendChild(title);

  const counts = document.createElement('div');
  counts.className = 'changes-counts';
  for (const kind of ['added', 'updated', 'removed']) {
    const n = diff.counts[kind];
    if (!n) continue;
    const chip = document.createElement('span');
    chip.className = `count-chip ${kind}`;
    chip.appendChild(changeIcon(kind));
    chip.appendChild(document.createTextNode(`${n} ${KIND_LABELS[kind].toLowerCase()}`));
    counts.appendChild(chip);
  }
  if (!counts.childElementCount) {
    const none = document.createElement('span');
    none.className = 'count-chip none';
    none.textContent = 'No changes';
    counts.appendChild(none);
  }
  head.appendChild(counts);
  panel.appendChild(head);

  if (!diff.hasChanges) return;

  const groups = document.createElement('div');
  groups.className = 'changes-groups';

  const endpointOps = [...diff.operations].sort((a, b) => {
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (kindDiff) return kindDiff;
    return a.path.localeCompare(b.path) || a.method.localeCompare(b.method);
  });
  const schemas = [...diff.schemas].sort((a, b) => {
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (kindDiff) return kindDiff;
    return a.name.localeCompare(b.name);
  });

  if (endpointOps.length) {
    groups.appendChild(changeGroup('Endpoints', endpointOps, (entry) => {
      const li = document.createElement('button');
      li.type = 'button';
      li.className = `change-item ${entry.kind}`;
      li.dataset.key = entry.key;
      li.title = `${KIND_LABELS[entry.kind]} ${entry.method.toUpperCase()} ${entry.path}`;
      li.appendChild(methodPill(entry.method));
      const text = document.createElement('span');
      text.className = 'change-text';
      const path = document.createElement('span');
      path.className = 'change-name';
      path.textContent = entry.path;
      text.appendChild(path);
      if (entry.summary || (entry.operationId && entry.operationId !== entry.path)) {
        const sub = document.createElement('span');
        sub.className = 'change-sub';
        sub.textContent = entry.summary || entry.operationId;
        text.appendChild(sub);
      }
      li.appendChild(text);
      if (entry.kind === 'removed') li.disabled = true;
      else li.addEventListener('click', () => scrollToKey(entry.key));
      return li;
    }));
  }

  if (schemas.length) {
    groups.appendChild(changeGroup('Schemas', schemas, (entry) => {
      const li = document.createElement('button');
      li.type = 'button';
      li.className = `change-item ${entry.kind}`;
      li.dataset.key = entry.key;
      li.title = `${KIND_LABELS[entry.kind]} schema ${entry.name}`;
      const text = document.createElement('span');
      text.className = 'change-text';
      const name = document.createElement('span');
      name.className = 'change-name';
      name.textContent = entry.name;
      text.appendChild(name);
      li.appendChild(text);
      if (entry.kind === 'removed') li.disabled = true;
      else li.addEventListener('click', () => scrollToKey(entry.key));
      return li;
    }));
  }

  panel.appendChild(groups);
}

function changeGroup(label, items, makeItem) {
  const group = document.createElement('div');
  group.className = 'change-group';
  const heading = document.createElement('div');
  heading.className = 'change-group-title';
  heading.textContent = label;
  const count = document.createElement('span');
  count.className = 'change-group-count';
  count.textContent = String(items.length);
  heading.appendChild(count);
  group.appendChild(heading);

  const list = document.createElement('div');
  list.className = 'change-list';
  for (const entry of items) {
    const row = document.createElement('div');
    row.className = `change-row ${entry.kind}`;
    row.appendChild(changeIcon(entry.kind));
    row.appendChild(makeItem(entry));
    list.appendChild(row);
  }
  group.appendChild(list);
  return group;
}

function wireScope() {
  $('scope-changes').addEventListener('click', () => {
    if (!state.diff || state.scope === 'changes') return;
    state.scope = 'changes';
    renderCurrent();
  });
  $('scope-full').addEventListener('click', () => {
    if (!state.diff || state.scope === 'full') return;
    state.scope = 'full';
    renderCurrent();
  });
}

function updateScopeButtons() {
  const toggle = $('scope-toggle');
  toggle.hidden = !state.diff;
  $('scope-changes').setAttribute('aria-pressed', String(state.scope === 'changes'));
  $('scope-full').setAttribute('aria-pressed', String(state.scope === 'full'));
}

/* ---------- Decorating the rendered document ---------- */

const MARKS = {
  added: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  updated: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11.1 2.2a1.6 1.6 0 0 1 2.7 1.7l-.5.7-2.1-1.5.5-.7Zm-1.2 1.5 2.1 1.5-6.3 8.7-2.8.8.8-2.8 6.2-8.2Z" fill="currentColor"/></svg>',
};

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
    const root = el.shadowRoot;
    if (!root) return;
    injectStyles(root);
    decorateRoot(root, diff, pending);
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
    .specpeek-toc-mark { margin-right: 6px; }
    .specpeek-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 8px;
      border-radius: 999px;
      border: 1px solid transparent;
      font-size: 11px;
      font-weight: 600;
      line-height: 18px;
      letter-spacing: 0;
      text-transform: none;
      white-space: nowrap;
    }
    .specpeek-pill .specpeek-pill-icon { width: 12px; height: 12px; display: inline-flex; }
    .specpeek-pill svg { width: 100%; height: 100%; display: block; }
    .specpeek-pill.added { color: #1a7f37; background: #dafbe1; border-color: #7ee787; }
    .specpeek-pill.updated { color: #9a6700; background: #fff8c5; border-color: #e3b341; }
    [data-specpeek-change="added"] { box-shadow: inset 3px 0 0 #2da44e; }
    [data-specpeek-change="updated"] { box-shadow: inset 3px 0 0 #bf8700; }
  `;
  root.appendChild(style);
}

function cleanText(el) {
  return (el?.textContent || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
}

function makeMark(kind, extraClass = '') {
  const span = document.createElement('span');
  span.className = `specpeek-mark ${kind} ${extraClass}`.trim();
  span.innerHTML = MARKS[kind];
  span.title = KIND_LABELS[kind];
  return span;
}

function makePill(kind) {
  const span = document.createElement('span');
  span.className = `specpeek-pill ${kind}`;
  span.innerHTML = `<span class="specpeek-pill-icon">${MARKS[kind]}</span>${KIND_LABELS[kind]}`;
  return span;
}

function decorateRoot(root, diff, pending) {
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
    if (!(link.matches?.('a[data-testid="node-item-title-link"]'))) continue;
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
    link.dataset.specpeekKey = entry.key;
    link.dataset.specpeekChange = entry.kind;
    link.insertBefore(makeMark(entry.kind, 'specpeek-toc-mark'), link.firstChild);
    pending.delete(entry.key);
  }

  // Operation sections in the document.
  for (const op of all) {
    if (op.dataset?.specpeekDecorated) continue;
    if (!op.matches?.('.http-operation')) continue;
    const path = cleanText(op.querySelector('.endpoint-path'));
    const method = cleanText(op.querySelector('.http-operation-server-endpoint .method-badge')).toLowerCase();
    if (!path || !method) continue;
    const entry = opsByMethodPath.get(`${method}:${path}`);
    if (!entry) continue;
    op.dataset.specpeekDecorated = '1';
    op.dataset.specpeekKey = entry.key;
    op.dataset.specpeekChange = entry.kind;
    const header = op.querySelector('.http-operation-header .page-header-title');
    if (header && !header.querySelector('.specpeek-pill')) {
      header.appendChild(makePill(entry.kind));
    }
    pending.delete(entry.key);
  }

  // Schema sections in the document.
  for (const model of all) {
    if (model.dataset?.specpeekDecorated) continue;
    if (!model.matches?.('.http-model')) continue;
    const title = cleanText(model.querySelector('.http-model-header .page-header-title h2'));
    if (!title) continue;
    const entry = schemasByName.get(title);
    if (!entry) continue;
    model.dataset.specpeekDecorated = '1';
    model.dataset.specpeekKey = entry.key;
    model.dataset.specpeekChange = entry.kind;
    const header = model.querySelector('.http-model-header .page-header-title');
    if (header && !header.querySelector('.specpeek-pill')) {
      header.appendChild(makePill(entry.kind));
    }
    pending.delete(entry.key);
  }
}

function scrollToKey(key) {
  const el = $('rendered').querySelector('kong-spec-renderer');
  const target = el?.shadowRoot?.querySelector(`[data-specpeek-key="${cssEscape(key)}"]`);
  if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function cssEscape(value) {
  if (window.CSS?.escape) return window.CSS.escape(value);
  return value.replace(/["\\]/g, '\\$&');
}

/* ---------- Header / tabs ---------- */

function fillHeader(d) {
  const shortRef = /^[0-9a-f]{40}$/.test(d.ref) ? d.ref.slice(0, 7) : d.ref;
  const encPath = d.path.split('/').map(encodeURIComponent).join('/');

  document.title = `${d.path.split('/').pop()} (#${d.number}) – Spec Peek`;
  $('pr-link').textContent = `${d.owner}/${d.repo} #${d.number}`;
  $('pr-link').href = `${d.prUrl}/files`;
  $('path').textContent = d.path;
  $('ref').textContent = `at ${shortRef}`;
  $('ref').title = d.ref;
  $('blob-link').href = `https://github.com/${d.owner}/${d.repo}/blob/${d.ref}/${encPath}`;
  $('raw-link').href = d.rawUrl;
}

function wireTabs() {
  const tabs = { rendered: $('tab-rendered'), source: $('tab-source') };
  const show = (name) => {
    for (const [k, btn] of Object.entries(tabs)) {
      const on = k === name;
      btn.setAttribute('aria-selected', String(on));
      $(k).hidden = !on;
    }
  };
  tabs.rendered.addEventListener('click', () => show('rendered'));
  tabs.source.addEventListener('click', () => show('source'));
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

main();
