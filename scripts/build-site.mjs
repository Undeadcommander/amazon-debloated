// Builds dist/, what Cloudflare Pages serves: public/ with its scripts and styles in /v/<version>/, a folder named after
// their contents. Browsers keep that folder for good, so a repeat visit only checks the HTML, and one page never mixes
// scripts from two versions. Runs last in `npm run package:extension`, the end of the Pages build. Local dev uses public/.
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = path => fileURLToPath(new URL(`../${path}/`, import.meta.url));

// The parts loaded on first use are fetched once the page has settled: a tab still open after the next deploy, when this
// folder is gone, already has them. As <link>s in the HTML they made a first visit on 4G about 0.1 s slower.
const fetchLater = names => `
addEventListener('load', () => setTimeout(() => {
  if (!navigator.connection?.saveData) for (const name of ${JSON.stringify(names)}) document.head.append(Object.assign(document.createElement('link'), { rel: 'modulepreload', href: new URL(name, import.meta.url) }));
}, 2000));
`;

export async function buildSite({ from = at('public'), to = at('dist') } = {}) {
  await rm(to, { recursive: true, force: true });
  await cp(from, to, { recursive: true });
  const names = (await readdir(from)).filter(name => /\.(js|css)$/.test(name)).sort();
  const index = await readFile(join(from, 'index.html'), 'utf8');
  const later = names.filter(name => name.endsWith('.js') && !index.includes(`"./${name}"`));
  const files = new Map(), hash = createHash('sha256');
  for (const name of names) {
    let text = await readFile(join(from, name), 'utf8');
    if (name.endsWith('.css')) text = text.replaceAll('url("./', 'url("../../'); // fonts/ stays where it is
    if (name === 'app.js') text += fetchLater(later);
    files.set(name, text);
    hash.update(`${name}\0${text}\0`);
  }
  const folder = `v/${hash.digest('hex').slice(0, 16)}`;
  await mkdir(join(to, folder), { recursive: true });
  for (const [name, text] of files) { await writeFile(join(to, folder, name), text); await rm(join(to, name)); }

  for (const page of ['index.html', 'privacy.html']) {
    let html = await readFile(join(from, page), 'utf8');
    html = html.replace(/(src|href)="\.\/([\w-]+\.(?:js|css))"/g, (_, attr, name) => {
      if (!files.has(name)) throw new Error(`${page} asks for ${name}, which is not in public/`);
      return `${attr}="./${folder}/${name}"`;
    });
    await writeFile(join(to, page), html);
  }
  // Without this, Pages answers a missing script with index.html and a 200.
  await writeFile(join(to, 'v/404.html'), '<!doctype html><title>Not found</title><p>Not found. <a href="/">Open Bare</a></p>\n');
  // Only this exact folder is kept for good, so a request for a folder that is gone is never remembered.
  await writeFile(join(to, '_headers'), `${(await readFile(join(from, '_headers'), 'utf8')).trimEnd()}\n\n/${folder}/*\n  Cache-Control: public, max-age=31536000, immutable\n`);
  return { folder, files: names };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { folder, files } = await buildSite();
  console.log(`Built dist/ with ${files.length} scripts and styles in ${folder}/`);
}
