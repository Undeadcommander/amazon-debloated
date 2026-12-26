import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../scripts/build-site.mjs';

const source = fileURLToPath(new URL('../public/', import.meta.url));

test('the built site keeps scripts in a folder named after their contents, and every link leads somewhere', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bare-build-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const from = join(dir, 'public'), to = join(dir, 'dist');
  await cp(source, from, { recursive: true });
  const { folder } = await buildSite({ from, to });
  assert.match(folder, /^v\/[0-9a-f]{16}$/);
  for (const page of ['index.html', 'privacy.html']) {
    const html = await readFile(join(to, page), 'utf8');
    assert.doesNotMatch(html, /(src|href)="\.\/[\w-]+\.(js|css)"/, `${page} has no unversioned link`);
    for (const [, path] of html.matchAll(/(?:src|href)="\.\/([^"#]+\.(?:js|css|svg|woff2))"/g)) assert.ok((await stat(join(to, path))).isFile(), path);
  }
  const css = await readFile(join(to, folder, 'styles.css'), 'utf8');
  for (const [, path] of css.matchAll(/url\("(\.[^"]+)"\)/g)) assert.ok((await stat(join(to, folder, path))).isFile(), path);
  const app = await readFile(join(to, folder, 'app.js'), 'utf8');
  for (const [, name] of app.matchAll(/(?:from|import\()\s*'\.\/([\w-]+\.js)'/g)) assert.ok((await stat(join(to, folder, name))).isFile(), name);
  const later = JSON.parse(app.match(/const name of (\[.*?\])\)/)[1]);
  for (const [, name] of app.matchAll(/import\('\.\/([\w-]+\.js)'/g)) assert.ok(later.includes(name), `${name} is fetched once the page has settled`);
  await assert.rejects(stat(join(to, 'app.js')), 'no second, unversioned copy');

  const headers = await readFile(join(to, '_headers'), 'utf8');
  assert.match(headers, /frame-ancestors 'none'/);
  assert.ok(headers.includes(`\n/${folder}/*\n  Cache-Control: public, max-age=31536000, immutable\n`));
  assert.doesNotMatch(headers, /^\/v\/\*/m, 'folders that are gone are never kept');
  assert.ok((await stat(join(to, 'v/404.html'))).isFile());

  assert.equal((await buildSite({ from, to })).folder, folder, 'the same contents, the same folder');
  await writeFile(join(from, 'core.js'), `${await readFile(join(from, 'core.js'), 'utf8')}\n// changed\n`);
  assert.notEqual((await buildSite({ from, to })).folder, folder);
});
