// Client for the Bare Bridge extension (see docs/bridge-protocol.md).
const CHANNEL = 'bare-bridge';
const fail = code => Object.assign(new Error(code), { code });

export function createBridge(win = window, { pingTimeout = 700 } = {}) {
  const pending = new Map();
  const announceListeners = new Set();
  let availability;

  win.addEventListener('message', event => {
    if (event.source !== win || event.origin !== win.location.origin) return;
    const m = event.data;
    if (!m || m.channel !== CHANNEL) return;
    // Firefox injects content scripts into already-open tabs when the extension is installed, so a bridge
    // can appear after the first ping said "no extension". Its one-time announce flips availability.
    if (m.direction === 'announce') {
      availability = Promise.resolve(true);
      announceListeners.forEach(listener => listener());
      return;
    }
    if (m.direction !== 'response') return;
    const entry = pending.get(m.id);
    if (!entry) return;
    pending.delete(m.id);
    win.clearTimeout(entry.timer);
    if (m.ok === true) entry.resolve(m.data); else entry.reject(fail(typeof m.error === 'string' ? m.error : 'unavailable'));
  });

  function send(type, payload, timeout) {
    return new Promise((resolve, reject) => {
      const id = win.crypto.randomUUID();
      const timer = win.setTimeout(() => { pending.delete(id); reject(fail('unavailable')); }, timeout);
      pending.set(id, { resolve, reject, timer });
      win.postMessage({ channel: CHANNEL, direction: 'request', id, type, payload }, win.location.origin === 'null' ? '*' : win.location.origin);
    });
  }

  // Resolves true when the extension answers a ping, false after ~700 ms of silence. Asked once.
  const available = () => availability ??= send('ping', {}, pingTimeout).then(data => data?.ready === true, () => false);

  async function request(type, payload = {}, { timeout = 15000 } = {}) {
    if (!(await available())) throw fail('no-bridge');
    return send(type, payload, timeout);
  }

  const onAnnounce = listener => { announceListeners.add(listener); };

  return { available, request, onAnnounce };
}
