import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extname, join, relative, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
};
const publicDir = fileURLToPath(new URL('./public/', import.meta.url));

// Serve every allowlisted file type under public/, so new assets never need a route table entry.
async function publicFiles(dir = publicDir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue; // _headers, _routes.json: Pages config, not content
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await publicFiles(path));
    else if (Object.hasOwn(types, extname(entry.name))) found.push(path);
  }
  return found;
}

// Reuse the Cloudflare Pages `_headers` rules for "/*" so local and production security headers match.
async function edgeHeaders() {
  const headers = [];
  let inGlobalBlock = false;
  for (const line of (await readFile(join(publicDir, '_headers'), 'utf8')).split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) { inGlobalBlock = line.trim() === '/*'; continue; }
    const at = line.indexOf(':');
    if (inGlobalBlock && at > 0) headers.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
  }
  return headers;
}

export async function createAppServer() {
  const securityHeaders = await edgeHeaders();
  const files = new Map();
  for (const file of await publicFiles()) {
    const body = await readFile(file);
    const path = '/' + relative(publicDir, file).split(sep).join('/');
    const type = types[extname(file)];
    const entry = { body, compressed: gzipSync(body), type, etag: `W/"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"` };
    files.set(path, entry);
    if (path === '/index.html') files.set('/', entry);
  }
  return createServer((req, res) => {
    for (const [name, value] of securityHeaders) res.setHeader(name, value);
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }
    let path;
    try { path = new URL(req.url, 'http://localhost').pathname; } catch { res.writeHead(400); res.end(); return; }
    const file = files.get(path);
    if (!file) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(req.method === 'HEAD' ? undefined : 'Not found'); return; }
    res.setHeader('Content-Type', file.type);
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    res.setHeader('ETag', file.etag);
    res.setHeader('Vary', 'Accept-Encoding');
    if (req.headers['if-none-match'] === file.etag) { res.writeHead(304); res.end(); return; }
    const gzip = /(?:^|,)\s*gzip\s*(?:,|$)/.test(req.headers['accept-encoding'] || '');
    const body = gzip ? file.compressed : file.body;
    if (gzip) res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', body.length);
    res.writeHead(200);
    res.end(req.method === 'HEAD' ? undefined : body);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await createAppServer();
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  server.on('error', error => { console.error(`Could not start Bare: ${error.message}`); process.exitCode = 1; });
  server.listen(port, host, () => console.log(`Bare is ready at http://${host}:${port}`));
}
