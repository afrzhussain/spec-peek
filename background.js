// Holds the fetched spec in session storage and opens the viewer tab.
// Session storage is cleared when the browser closes; quota is ~10 MB.
const MAX_KEPT = 10;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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
      await chrome.storage.session.set({ [`spec:${id}`]: { ...msg.payload, id } });
      await pruneOld();
      sendResponse({ ok: true, id });
    })().catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  if (msg?.type !== 'specpeek:open') return false;

  (async () => {
    const id = crypto.randomUUID();
    await chrome.storage.session.set({ [`spec:${id}`]: { ...msg.payload, id } });
    await pruneOld();
    await chrome.tabs.create({
      url: chrome.runtime.getURL(`viewer.html?id=${id}`),
      index: sender.tab ? sender.tab.index + 1 : undefined,
      openerTabId: sender.tab?.id,
    });
    sendResponse({ ok: true });
  })().catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));

  return true; // keep the channel open for the async response
});

async function pruneOld() {
  const all = await chrome.storage.session.get(null);
  const entries = Object.entries(all)
    .filter(([k]) => k.startsWith('spec:'))
    .sort(([, a], [, b]) => (b.fetchedAt || 0) - (a.fetchedAt || 0));
  const stale = entries.slice(MAX_KEPT).map(([k]) => k);
  if (stale.length) await chrome.storage.session.remove(stale);
}
