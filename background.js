// Background service worker for Spec Peek.
//
// Two jobs:
//   1. Fetch raw specs from github.com as a fallback when the content script's
//      page-context fetch fails (host permissions are needed for redirects).
//   2. Hand one fetched spec at a time to the viewer iframe via session storage,
//      because content scripts cannot pass large strings through a URL.
//
// Session storage is cleared when the browser closes. The viewer removes its
// copy as soon as it loads, and the content script removes it on unmount, so
// specs never pile up.
const SPEC_PREFIX = 'spec:';

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'specpeek:fetch') {
    (async () => {
      let url;
      try {
        url = new URL(msg.url);
      } catch {
        throw new Error('Invalid URL');
      }
      // Only plain https://github.com URLs (no other host, port or userinfo);
      // prevents the extension being used as a proxy for arbitrary origins.
      if (url.origin !== 'https://github.com' || url.username || url.password) {
        throw new Error('Only https://github.com URLs can be fetched');
      }
      const res = await fetch(url.href, { credentials: 'include' });
      sendResponse({ ok: res.ok, status: res.status, text: res.ok ? await res.text() : '' });
    })().catch((err) => sendResponse({ ok: false, status: 0, error: errorMessage(err) }));
    return true; // keep the message channel open for the async response
  }

  if (msg?.type === 'specpeek:store') {
    (async () => {
      if (!msg.payload || typeof msg.payload.text !== 'string') {
        throw new Error('Nothing to store');
      }
      const id = crypto.randomUUID();
      await clearSpecs(); // only one spec is kept at a time
      await chrome.storage.session.set({ [`${SPEC_PREFIX}${id}`]: { ...msg.payload, id } });
      sendResponse({ ok: true, id });
    })().catch((err) => sendResponse({ ok: false, error: errorMessage(err) }));
    return true;
  }

  if (msg?.type === 'specpeek:delete') {
    (async () => {
      // Validate the id before using it as a storage key.
      if (isUuid(msg.id)) {
        await chrome.storage.session.remove(`${SPEC_PREFIX}${msg.id}`);
      }
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: errorMessage(err) }));
    return true;
  }

  return false;
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

// Turn Chrome API/runtime errors into messages that make sense in the UI.
function errorMessage(err) {
  const msg = String(err?.message || err || 'Unknown error');
  if (/quota|QUOTA_BYTES/i.test(msg)) return 'This spec is too large for extension storage.';
  if (/context invalidated/i.test(msg)) return 'Spec Peek was updated or reloaded. Refresh the page and try again.';
  return msg;
}

// Remove every spec:* entry so an old spec can never linger next to a new one.
async function clearSpecs() {
  const all = await chrome.storage.session.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith(SPEC_PREFIX));
  if (keys.length) await chrome.storage.session.remove(keys);
}
