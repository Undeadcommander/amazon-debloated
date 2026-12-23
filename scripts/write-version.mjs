// Writes public/version.json, naming the commit a build came from, so anyone can check what the live site is running.
// Runs as part of `npm run package:extension`, the last step of the Cloudflare Pages build. Generated, never committed.
import { writeFile } from 'node:fs/promises';

const commit = process.env.CF_PAGES_COMMIT_SHA || 'local';
await writeFile(new URL('../public/version.json', import.meta.url), `${JSON.stringify({ commit })}\n`);
console.log(`Wrote public/version.json (${commit})`);
