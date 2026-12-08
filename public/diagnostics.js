// The #/diagnostics page. Local only: bridge status, a request log without queries or ASINs, and cache size.
const megabytes = bytes => `${(bytes / 1048576).toFixed(1)} MB`;

export function diagnosticsHtml({ ping, entries, estimate, persistent, log }, esc) {
  const usage = estimate?.usage != null ? `${megabytes(estimate.usage)}${estimate.quota ? ` of ${megabytes(estimate.quota)}` : ''}` : 'Not available in this browser';
  const rows = [['Bridge', ping?.ready ? 'Connected' : 'Not detected'], ['Extension version', ping?.version ? String(ping.version) : '—'], ['Cached Amazon pages', `${entries} of 300 · ${persistent ? 'saved on this device' : 'this session only'}`], ['Storage used', usage]];
  return `<div class="page-head"><div><div class="eyebrow muted">Under the hood</div><h1>Diagnostics.</h1><p>Everything here stays in this browser. No searches or product numbers are listed.</p></div></div>
    <dl class="diag">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
    <div class="catalog-tools"><button class="button secondary" data-action="clear-cache">Clear cached Amazon data</button></div>
    <h2 class="diag-title">Recent bridge requests <span class="muted">(last 20)</span></h2>
    ${log.length ? `<table class="specs"><thead><tr><th scope="col">Request</th><th scope="col">Time</th><th scope="col">Result</th></tr></thead><tbody>${[...log].reverse().map(r => `<tr><td>${esc(r.type)}</td><td>${r.ms} ms</td><td>${esc(r.result)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">None yet this session.</p>'}`;
}
