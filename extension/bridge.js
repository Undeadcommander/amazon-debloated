// Runs only on Bare's own origin. Relays the page's window.postMessage requests to the extension and
// posts each answer back. The page never gets extension APIs, and the extension never trusts page data
// without validating it in the worker.
(() => {
  const CHANNEL = 'bare-bridge';
  const TYPES = new Set(['ping', 'suggest', 'search', 'product', 'cart:open']);
  const reply = message => window.postMessage({ channel: CHANNEL, ...message }, location.origin);

  window.addEventListener('message', event => {
    const message = event.data;
    if (event.source !== window || event.origin !== location.origin || message?.channel !== CHANNEL ||
        message.direction !== 'request' || typeof message.id !== 'string' || message.id.length > 100) return;
    const { id, type, payload } = message;
    if (!TYPES.has(type)) return reply({ direction: 'response', id, ok: false, error: 'bad-request' });
    let sent;
    try {
      sent = chrome.runtime.sendMessage({ type: 'bare:request', request: { type, payload: payload ?? {} } });
    } catch {
      return reply({ direction: 'response', id, ok: false, error: 'no-bridge' });
    }
    Promise.resolve(sent).then(
      result => reply(result?.ok ? { direction: 'response', id, ok: true, data: result.data }
        : { direction: 'response', id, ok: false, error: result?.error ?? 'unavailable' }),
      () => reply({ direction: 'response', id, ok: false, error: 'no-bridge' }),
    );
  });

  reply({ direction: 'announce', version: chrome.runtime.getManifest().version });
})();
