#!/usr/bin/env node
// Converts a pure CommonJS module from upstream Aquamap's src/ into an ES module under backend/lib/,
// so the browser can import it. Use it when merging upstream changes to these modules.
//
// Usage: node tools/port-module.mjs <upstream-src-dir> <name> [name...]
//   e.g. node tools/port-module.mjs ../Aquamap/src game-mode key-usage
//
// Only handles the patterns upstream uses: `const {a, b} = require('./x')`, `const x = require('./x')`
// and a single `module.exports = { ... }`. Modules that need Node (fs, path, crypto) are refused.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [srcDir, ...names] = process.argv.slice(2);
if (!srcDir || !names.length) {
  console.error('usage: node tools/port-module.mjs <upstream-src-dir> <name> [name...]');
  process.exit(1);
}

const NODE_BUILTINS = new Set(['fs', 'path', 'crypto', 'os', 'child_process', 'worker_threads', 'http', 'https', 'zlib', 'url']);

function convert(name, text) {
  let out = text.replace(/^\s*'use strict';\s*\n/m, '');
  // const { a, b: c } = require('./x');   (may span lines)
  out = out.replace(/const\s*\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\);?/g, (_m, names_, mod) => {
    if (NODE_BUILTINS.has(mod)) throw new Error(`${name}: requires Node module '${mod}'`);
    const list = names_.split(',').map((s) => s.trim()).filter(Boolean)
      .map((s) => s.replace(/^(\w+)\s*:\s*(\w+)$/, '$1 as $2'));
    return `import { ${list.join(', ')} } from '${mod.replace(/\.js$/, '')}.js';`;
  });
  // const x = require('./x');
  out = out.replace(/const\s+(\w+)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\);?/g, (_m, id, mod) => {
    if (NODE_BUILTINS.has(mod)) throw new Error(`${name}: requires Node module '${mod}'`);
    return `import * as ${id} from '${mod.replace(/\.js$/, '')}.js';`;
  });
  if (/\brequire\(/.test(out)) throw new Error(`${name}: has a require() the converter can't handle`);
  // module.exports = { a, b: c, ... };
  out = out.replace(/module\.exports\s*=\s*\{([\s\S]*?)\};?\s*$/m, (_m, body) => {
    const items = body.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join(' ')
      .split(',').map((s) => s.trim()).filter(Boolean)
      .map((s) => {
        const m = /^(\w+)\s*:\s*(\w+)$/.exec(s);
        return m ? (m[1] === m[2] ? m[1] : `${m[2]} as ${m[1]}`) : s;
      });
    return `export {\n  ${items.join(',\n  ')},\n};\n`;
  });
  if (/module\.exports/.test(out)) throw new Error(`${name}: has a module.exports the converter can't handle`);
  return `// Ported from upstream Aquamap src/${name}.js (CommonJS -> ES module) by tools/port-module.mjs.\n${out}`;
}

const dest = path.join(REPO, 'backend', 'lib');
fs.mkdirSync(dest, { recursive: true });
for (const n of names) {
  const text = fs.readFileSync(path.join(srcDir, `${n}.js`), 'utf-8');
  fs.writeFileSync(path.join(dest, `${n}.js`), convert(n, text));
  console.log(`ported ${n}.js`);
}
