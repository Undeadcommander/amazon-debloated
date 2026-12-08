// Chromium only: the service worker has no DOMParser, so it hands fetch+parse jobs to this offscreen page.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== 'bare-offscreen' || sender.id !== chrome.runtime.id || sender.tab) return;
  globalThis.BareData.fetchAndParse(message.kind, message.params).then(
    data => respond({ ok: true, data }),
    error => respond({ ok: false, error: error?.code ?? 'unavailable' }),
  );
  return true;
});
