// Spec Peek content script.
// Finds OpenAPI/Swagger files in a PR's diff and adds a "View rendered" button
// next to the "Viewed" control. GitHub's DOM changes often, so every selector
// lives in findFileHeaders() and is written to degrade gracefully.

(() => {
  const BTN_CLASS = 'specpeek-btn';
  const PR_RE = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/(files|changes|commits)(?:\/([^?#]*))?)?/;
  const BIDI_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
  const PATH_RE = /^[^\s]+\.(ya?ml|json)$/i;

  // Which files get a button. Edit to match your repos' conventions.
  function isSpecPath(path) {
    const base = path.split('/').pop() || '';
    return /\.(ya?ml|json)$/i.test(base) && /(openapi|swagger)/i.test(base);
  }

  // Parses the current URL into PR owner/repo/number. Returns null outside a PR.
  function prContext() {
    const m = location.pathname.match(PR_RE);
    if (!m) return null;
    return { owner: m[1], repo: m[2], number: m[3], tab: m[4] || '', rest: m[5] || '' };
  }

  // Strip invisible bidi/formatting marks GitHub sometimes embeds in labels.
  const clean = (s) => (s || '').replace(BIDI_MARKS, '').trim();

  // ---------- Finding file headers ----------

  // Returns [{ header, path, anchor }] where the button is inserted before `anchor`.
  function findFileHeaders() {
    const found = [];
    const seen = new Set();

    // Classic diff view: <div class="file-header" data-path="...">
    document.querySelectorAll('.file-header[data-path]').forEach((header) => {
      const path = clean(header.getAttribute('data-path'));
      const actions = header.querySelector('.file-actions');
      const viewed = findViewedControl(header);
      const anchor = viewed || actions?.firstElementChild;
      if (path && anchor && !seen.has(header)) {
        seen.add(header);
        found.push({ header, path, anchor });
      }
    });

    // New "Files changed" experience (React): anchor on the "Viewed" control,
    // then climb to the smallest ancestor that also contains the file path.
    document.querySelectorAll('button, label').forEach((el) => {
      if (clean(el.textContent) !== 'Viewed') return;
      let node = el.parentElement;
      for (let i = 0; node && i < 10; i += 1, node = node.parentElement) {
        if (countViewed(node) > 1) break; // climbed into a multi-file container
        const path = findPathIn(node);
        if (path) {
          if (!seen.has(node)) {
            seen.add(node);
            found.push({ header: node, path, anchor: el });
          }
          break;
        }
      }
    });

    return found;
  }

  // The diff body that belongs to the file header containing `btn`: the first
  // following sibling found while climbing out of the header (GitHub's markup
  // puts the diff in a sibling of the header wrapper). Returns null if absent.
  function findDiffBody(btn) {
    let node = btn.parentElement;
    for (let i = 0; node && i < 8; i += 1, node = node.parentElement) {
      if (node.classList?.contains('file-header')) {
        return node.parentElement?.querySelector('.js-file-content, .data') || null;
      }
      const next = node.nextElementSibling;
      if (next && !next.classList.contains(BTN_CLASS) && next.tagName === 'DIV' && next.offsetHeight > 0) {
        return next;
      }
    }
    return null;
  }

  function findViewedControl(root) {
    for (const el of root.querySelectorAll('button, label')) {
      if (clean(el.textContent) === 'Viewed') return el;
    }
    return null;
  }

  function countViewed(root) {
    let n = 0;
    for (const el of root.querySelectorAll('button, label')) {
      if (clean(el.textContent) === 'Viewed') n += 1;
      if (n > 1) break;
    }
    return n;
  }

  function findPathIn(root) {
    // Copy-path buttons often carry the path as a value.
    const copy = root.querySelector('clipboard-copy[value]');
    if (copy && PATH_RE.test(clean(copy.getAttribute('value')))) return clean(copy.getAttribute('value'));

    // Otherwise the deepest element whose text is exactly a file path.
    for (const el of root.querySelectorAll('h3, h2, a, code, span')) {
      if (el.children.length > 2) continue;
      const text = clean(el.textContent);
      if (PATH_RE.test(text)) return text;
    }
    return null;
  }

  // ---------- Injection ----------

  // Insert a "View rendered" button before "Viewed" on every spec file header
  // that doesn't already have one. Safe to call repeatedly.
  function inject() {
    if (!prContext()) return;
    for (const { header, path, anchor } of findFileHeaders()) {
      if (!isSpecPath(path)) continue;
      if (header.querySelector(`.${BTN_CLASS}`)) continue;
      const btn = makeButton(path);
      anchor.parentElement?.insertBefore(btn, anchor);
    }
  }

  function makeButton(path) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = BTN_CLASS;
    btn.title = `Open a rendered view of ${path}`;
    btn.innerHTML = `${ICON}<span>View rendered</span>`;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation(); // don't collapse the file
      openRendered(btn, path);
    });
    return btn;
  }

  const ICON =
    '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">' +
    '<path d="M8 3C4.4 3 1.7 5.6.6 7.6a.8.8 0 0 0 0 .8C1.7 10.4 4.4 13 8 13s6.3-2.6 7.4-4.6a.8.8 0 0 0 0-.8C14.3 5.6 11.6 3 8 3Zm0 8.5A3.5 3.5 0 1 1 8 4.5a3.5 3.5 0 0 1 0 7Zm0-5.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z"/>' +
    '</svg>';

  // ---------- Fetching and opening ----------

  // Only one rendered viewer exists at a time so the spec renderer's bundle,
  // parsed model and DOM can be freed as soon as it is hidden/replaced.
  const activeViewers = new Set();

  // Ask the background worker to remove the spec from session storage.
  function deleteSpec(id) {
    if (!id) return;
    try {
      chrome.runtime.sendMessage({ type: 'specpeek:delete', id }).catch(() => {});
    } catch {
      // extension context may be gone
    }
  }

  // Button click handler: resolve refs, fetch head + base specs, store them for
  // the viewer iframe, then mount the iframe and hide the GitHub diff.
  async function openRendered(btn, path) {
    const ctx = prContext();
    if (!ctx) return;

    // Already rendered: hide it and unmount the iframe.
    if (btn._specpeek) {
      closeViewer(btn);
      return;
    }
    if (btn.disabled) return;
    setState(btn, 'busy', 'Loading…');

    let storeId = null;
    try {
      // Start fetching the base spec in parallel with the head spec.
      const fallbackRef = `refs/pull/${ctx.number}/head`;
      const ref = resolveHeadRef(ctx) || fallbackRef;
      const baseRef = resolveBaseRef(ctx);
      const basePromise = baseRef ? fetchText(rawUrl(ctx, baseRef, path)) : Promise.resolve(null);

      let res = await fetchText(rawUrl(ctx, ref, path));
      if (!res.ok && ref !== fallbackRef) {
        res = await fetchText(rawUrl(ctx, fallbackRef, path));
      }
      if (!res.ok) throw new Error(describeFailure(res, path));

      const text = res.text;
      if (looksLikeHtml(text)) {
        throw new Error(
          'GitHub returned a web page instead of the file. Your GitHub SSO session has probably expired: reload the PR page and sign in again.'
        );
      }

      // Base version of the same file, used by the viewer to show only what
      // changed in this PR. A 404 with a known base ref means the file is new.
      let baseText = null;
      let baseIsNew = false;
      let baseUnavailable = false;
      if (baseRef) {
        const baseRes = await basePromise;
        if (baseRes && baseRes.ok && !looksLikeHtml(baseRes.text)) baseText = baseRes.text;
        else if (baseRes && baseRes.status === 404) baseIsNew = true;
        else baseUnavailable = true;
      } else {
        baseUnavailable = true;
      }

      // Only the text and display metadata are stored; URLs are not persisted.
      const reply = await chrome.runtime.sendMessage({
        type: 'specpeek:store',
        payload: {
          text,
          baseText,
          baseIsNew,
          baseUnavailable,
          path,
          number: ctx.number,
        },
      });
      if (!reply?.ok) throw new Error(reply?.error || 'Could not open the viewer');
      storeId = reply.id;

      // Header may have been replaced or navigated away while we were fetching.
      if (!btn.isConnected || !prContext()) {
        deleteSpec(storeId);
        return;
      }

      // Keep only one live viewer: close any currently mounted one first.
      unmountAll();

      const body = findDiffBody(btn);
      const panel = document.createElement('div');
      panel.className = 'specpeek-panel';
      const frame = document.createElement('iframe');
      frame.className = 'specpeek-frame';
      frame.title = `Rendered ${path}`;
      frame.src = chrome.runtime.getURL(`viewer.html?id=${storeId}`);
      panel.appendChild(frame);

      // Mount the iframe right after the diff body and hide the diff so the
      // viewer takes its place. If no diff body is found, fall back to placing
      // it after the header wrapper.
      if (body) {
        body.insertAdjacentElement('afterend', panel);
        body.style.display = 'none';
      } else {
        btn.closest('div')?.parentElement?.insertAdjacentElement('afterend', panel);
      }
      if (!panel.isConnected) {
        // GitHub replaced the DOM while we were inserting; abort cleanly.
        frame.src = 'about:blank';
        frame.remove();
        deleteSpec(storeId);
        throw new Error('Could not place the rendered view. Try again.');
      }

      const controller = { btn, body, panel, frame, storeId, path };
      btn._specpeek = controller;
      activeViewers.add(controller);
      setState(btn, 'idle', 'View diff');
    } catch (err) {
      if (storeId) deleteSpec(storeId);
      console.error('[Spec Peek]', err);
      const msg = String(err?.message || err);
      setState(
        btn,
        'error',
        'Retry render',
        /context invalidated/i.test(msg)
          ? 'Spec Peek was updated or reloaded. Refresh this page and try again.'
          : msg
      );
    }
  }

  // Hide the rendered view, remove the iframe (which drops its JS context and
  // renderer DOM) and delete the stored spec.
  function closeViewer(btn) {
    const st = btn?._specpeek;
    if (!st) return;
    activeViewers.delete(st);
    try {
      st.frame.src = 'about:blank';
    } catch {
      // ignore
    }
    st.frame.remove();
    st.panel.remove();
    if (st.body) st.body.style.display = '';
    deleteSpec(st.storeId);
    btn._specpeek = null;
    setState(btn, 'idle', 'View rendered');
    btn.title = `Open a rendered view of ${st.path}`;
  }

  // Close every mounted viewer (used before opening a new one and on navigation).
  function unmountAll() {
    for (const st of [...activeViewers]) closeViewer(st.btn);
  }

  // Unmount viewers whose header/panel GitHub removed (SPA navigation, filter
  // changes, etc.) or when we leave a PR page.
  function sweep() {
    if (!prContext()) {
      unmountAll();
      return;
    }
    for (const st of [...activeViewers]) {
      if (!st.btn.isConnected || !st.panel.isConnected || (st.body && !st.body.isConnected)) {
        closeViewer(st.btn);
      }
    }
  }

  // Fetch with the session cookie sent only to github.com ('same-origin'); for
  // private repos GitHub redirects to raw.githubusercontent.com with a token in
  // the URL, which authorizes that host. If the page-context fetch fails (e.g.
  // CORS on the redirect), the background worker retries with host permissions.
  async function fetchText(url) {
    const abs = new URL(url, location.origin).href;
    try {
      const res = await fetch(abs, { credentials: 'same-origin' });
      if (res.ok) {
        return { ok: true, status: res.status, text: await res.text() };
      }
    } catch (err) {
      // fall through to the background worker
    }
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'specpeek:fetch', url: abs });
      if (reply && typeof reply.ok === 'boolean') return reply;
      return { ok: false, status: 0, error: 'No response from the Spec Peek background worker' };
    } catch (err) {
      return { ok: false, status: 0, error: String(err?.message || err) };
    }
  }

  function describeFailure(result, path) {
    if (result.status === 404) {
      return `GitHub returned 404 for ${path}. For private repos this usually means GitHub doesn't see you as signed in: reload the PR page and try again.`;
    }
    if (result.status) return `GitHub returned ${result.status} for ${path}`;
    return `Could not fetch ${path}: ${result.error || 'unknown error'}`;
  }

  function looksLikeHtml(text) {
    return /^\s*<(!doctype html|html)/i.test(text || '');
  }

  // Head commit SHA, most specific source first.
  function resolveHeadRef(ctx) {
    // Viewing a specific commit or range: /pull/1/files/<a>..<b> or /commits/<sha>
    const shas = ctx.rest.match(/[0-9a-f]{40}/g);
    if (shas?.length) return shas[shas.length - 1];

    // Embedded React payloads on the PR page.
    const patterns = [/"headRefOid"\s*:\s*"([0-9a-f]{40})"/, /"headSha"\s*:\s*"([0-9a-f]{40})"/];
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      const txt = s.textContent || '';
      for (const re of patterns) {
        const m = txt.match(re);
        if (m) return m[1];
      }
    }

    // Classic view hidden inputs.
    const input = document.querySelector('input[name="head_sha"], input[name="comparison_end_oid"]');
    if (input?.value && /^[0-9a-f]{40}$/.test(input.value)) return input.value;

    return null;
  }

  // Base commit/ref to fetch the pre-PR version of the spec from. Returns null
  // when it cannot be determined; the viewer then falls back to the full spec.
  function resolveBaseRef(ctx) {
    // Viewing a commit range: /pull/1/files/<base>..<head> or /commits/<base>..<head>
    const shas = ctx.rest.match(/[0-9a-f]{40}/g);
    if (shas?.length >= 2) return shas[0];

    const patterns = [
      /"baseRefOid"\s*:\s*"([0-9a-f]{40})"/,
      /"baseOid"\s*:\s*"([0-9a-f]{40})"/,
      /"baseSha"\s*:\s*"([0-9a-f]{40})"/,
      /"comparison_start_oid"\s*:\s*"([0-9a-f]{40})"/,
    ];
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      const txt = s.textContent || '';
      for (const re of patterns) {
        const m = txt.match(re);
        if (m) return m[1];
      }
    }

    const input = document.querySelector('input[name="base_sha"], input[name="comparison_start_oid"]');
    if (input?.value && /^[0-9a-f]{40}$/.test(input.value)) return input.value;

    // Fallback: the PR's base branch name, if the embedded payload exposes it.
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      const txt = s.textContent || '';
      const m = txt.match(/"baseRefName"\s*:\s*"([^"]+)"/);
      if (m) return `refs/heads/${m[1]}`;
    }

    return null;
  }

  // Build github.com/<owner>/<repo>/raw/<ref>/<path>, encoding each path
  // segment (but not the "/" separators) so special characters stay valid.
  function rawUrl(ctx, ref, path) {
    const encPath = path.split('/').map(encodeURIComponent).join('/');
    const encRef = ref.split('/').map(encodeURIComponent).join('/');
    return `/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/raw/${encRef}/${encPath}`;
  }

  // Update button label/disabled/busy state; optional title overrides tooltip.
  function setState(btn, state, label, title) {
    btn.dataset.state = state;
    btn.setAttribute('aria-busy', state === 'busy' ? 'true' : 'false');
    btn.disabled = state === 'busy';
    btn.querySelector('span').textContent = label;
    if (title) btn.title = title;
  }

  // ---------- Keep up with GitHub's client-side navigation ----------

  // Batch DOM rescans into one per animation frame (GitHub mutates the DOM a
  // lot); each pass unmounts stale viewers and injects missing buttons.
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      sweep();
      inject();
    });
  };

  // Watch for diff headers being added/removed by GitHub's React/turbo views.
  new MutationObserver((mutations) => {
    if (mutations.some((m) => m.addedNodes.length || m.removedNodes.length)) schedule();
  }).observe(document.body, { childList: true, subtree: true });

  document.addEventListener('turbo:load', schedule);
  document.addEventListener('turbo:before-render', unmountAll);
  window.addEventListener('popstate', schedule);
  window.addEventListener('pagehide', unmountAll);
  schedule();
})();
