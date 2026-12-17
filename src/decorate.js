// Added/updated icons inside the Kong spec renderer's shadow DOM.
// Shared by the Chrome extension viewer and the VS Code preview webview.
//
// The renderer mounts asynchronously and lazy-renders sections while
// scrolling, so decoration watches its shadow root with a MutationObserver
// until the returned cleanup function is called.

const ICONS = {
  added: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  updated: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11.1 2.2a1.6 1.6 0 0 1 2.7 1.7l-.5.7-2.1-1.5.5-.7Zm-1.2 1.5 2.1 1.5-6.3 8.7-2.8.8.8-2.8 6.2-8.2Z" fill="currentColor"/></svg>',
};

const KIND_LABELS = { added: 'Added', updated: 'Updated' };

// Renderer lives in a shadow root, so page stylesheets cannot style our change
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

// Start decorating `el`'s shadow root with change icons from `diff`.
// Returns a cleanup function (or null when there is nothing visible to mark).
export function decorateWhenReady(el, diff) {
  // Nothing to mark if every change was a removal (removed items aren't in head).
  let hasVisibleChanges = false;
  for (const entry of [...diff.operations, ...diff.schemas]) {
    if (entry.kind === 'removed') continue;
    hasVisibleChanges = true;
    break;
  }
  if (!hasVisibleChanges) return null;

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
      cleanup();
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

  const cleanup = () => {
    stopped = true;
    window.clearTimeout(rootTimer);
    window.clearTimeout(decorateTimer);
    observer?.disconnect();
    observer = null;
  };

  attach();
  return cleanup;
}
