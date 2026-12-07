#!/usr/bin/env node
// Reports Chinese (CJK) text left in data files or source files, grouped by JSON path pattern.
// Usage: node tools/find-cjk.mjs [file...]   (default: every data/*.json)
//        --strings   print every distinct Chinese string instead of a summary
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CJK = /[㐀-鿿＀-￯　-〿]/;
const args = process.argv.slice(2);
const listStrings = args.includes('--strings');
let files = args.filter((a) => !a.startsWith('--'));
if (!files.length) {
  files = fs.readdirSync(path.join(REPO, 'data')).filter((f) => f.endsWith('.json')).map((f) => path.join('data', f));
}

for (const rel of files) {
  const full = path.resolve(REPO, rel);
  const text = fs.readFileSync(full, 'utf-8');
  if (!full.endsWith('.json')) {
    const lines = text.split('\n').filter((l) => CJK.test(l));
    console.log(`${rel}: ${lines.length} lines with Chinese`);
    continue;
  }
  const hits = new Map();
  const strings = new Set();
  const walk = (o, p) => {
    if (typeof o === 'string') {
      if (CJK.test(o)) {
        const k = p.replace(/\[\d+\]/g, '[]').replace(/\.[0-9a-f]{24}\b/g, '.<id>');
        const h = hits.get(k) || { n: 0, sample: o };
        h.n++;
        hits.set(k, h);
        strings.add(o);
      }
      return;
    }
    if (Array.isArray(o)) o.forEach((v, i) => walk(v, `${p}[${i}]`));
    else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) {
      if (CJK.test(k)) { strings.add(k); const kk = `${p}.{key}`; const h = hits.get(kk) || { n: 0, sample: k }; h.n++; hits.set(kk, h); }
      walk(v, `${p}.${k}`);
    }
  };
  walk(JSON.parse(text), '');
  if (!hits.size) continue;
  console.log(`${rel}: ${strings.size} distinct Chinese strings`);
  if (listStrings) { for (const s of strings) console.log(`  ${s}`); continue; }
  for (const [k, h] of [...hits].sort((a, b) => b[1].n - a[1].n).slice(0, 12)) {
    console.log(`  ${String(h.n).padStart(5)}  ${k}   e.g. ${h.sample.slice(0, 50).replace(/\n/g, ' ')}`);
  }
}
