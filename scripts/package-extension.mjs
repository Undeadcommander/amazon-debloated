// Packages every file in extension/ into public/bare-cart-helper.zip (no external zip tool needed).
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { crc32, deflateRawSync } from 'node:zlib';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../extension/', import.meta.url));
const out = fileURLToPath(new URL('../public/bare-cart-helper.zip', import.meta.url));

async function walk(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else files.push(path);
  }
  return files.sort();
}

export async function packageExtension() {
  const locals = [];
  const centrals = [];
  let offset = 0;
  // Fixed DOS timestamp (1980-01-01) keeps the archive byte-for-byte reproducible.
  const time = 0, date = (0 << 9) | (1 << 5) | 1;
  for (const path of await walk(root)) {
    const name = Buffer.from(relative(root, path).split(sep).join('/'));
    const data = await readFile(path);
    const packed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x0800, 6);
    header.writeUInt16LE(8, 8); header.writeUInt16LE(time, 10); header.writeUInt16LE(date, 12);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(packed.length, 18); header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(header, name, packed);
    centrals.push(central, name);
    offset += header.length + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  const count = centrals.length / 2;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  const zip = Buffer.concat([...locals, directory, end]);
  await writeFile(out, zip);
  return { files: count, bytes: zip.length };
}

// Local development copy: identical files, but the bridge also runs on http://127.0.0.1 and http://localhost
// (any port). Never ship this manifest: any local web server could then drive the extension.
export async function writeDevExtension(target = fileURLToPath(new URL('../.dev/extension/', import.meta.url))) {
  await rm(target, { recursive: true, force: true });
  await cp(root, target, { recursive: true });
  const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  manifest.name += ' (dev)';
  const bridge = manifest.content_scripts.find(script => script.js.includes('bridge.js'));
  bridge.matches.push('http://127.0.0.1/*', 'http://localhost/*');
  await writeFile(join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return target;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv.includes('--dev')) {
    console.log(`Development extension written to ${await writeDevExtension()} (load it unpacked)`);
  } else {
    const { files, bytes } = await packageExtension();
    console.log(`Packaged ${files} extension files into public/bare-cart-helper.zip (${bytes} bytes)`);
  }
}
