// Fetches specs as a fallback and hands them to the viewer through session
// storage. Only one spec is kept at a time; the viewer deletes it as soon as
// it has loaded it, so storage never piles up big specs.
const SPEC_PREFIX = 'spec:';

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'specpeek:fetch') {
    (async () => {
      let origin;
      try {
        origin = new URL(msg.url).origin;
      } catch {
        throw new Error('Invalid URL');
      }
      if (origin !== 'https://github.com') throw new Error('Only https://github.com URLs can be fetched');
      const res = await fetch(msg.url, { credentials: 'include' });
      sendResponse({ ok: res.ok, status: res.status, url: res.url, text: await res.text() });
    })().catch((err) => sendResponse({ ok: false, status: 0, error: String(err?.message || err) }));
    return true;
  }

  if (msg?.type === 'specpeek:store') {
    (async () => {
      const id = crypto.randomUUID();
      await clearSpecs();
      await chrome.storage.session.set({ [`${SPEC_PREFIX}${id}`]: { ...msg.payload, id } });
      sendResponse({ ok: true, id });
    })().catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true; // keep the channel open for the async response
  }

  if (msg?.type === 'specpeek:delete') {
    (async () => {
      if (typeof msg.id === 'string' && msg.id) {
        await chrome.storage.session.remove(`${SPEC_PREFIX}${msg.id}`);
      }
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  return false;
});

async function clearSpecs() {
  const all = await chrome.storage.session.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith(SPEC_PREFIX));
  if (keys.length) await chrome.storage.session.remove(keys);
}
