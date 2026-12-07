#!/usr/bin/env node
// Translates the Chinese user-facing strings in a JavaScript source file.
//
// Works on tokens (acorn), not on text search: every string literal and template-literal
// chunk that contains Chinese is listed, and replaced by position. Comments are left alone.
//
//   node tools/i18n-code.mjs extract <file.js>            -> prints a JSON table to fill in
//   node tools/i18n-code.mjs apply <file.js> <table.json> -> replaces strings found in the table
//   node tools/i18n-code.mjs check <file.js>              -> lists Chinese strings still in the file
//
// A table maps the raw source text of a string (inside its quotes) or template chunk to its
// English raw text: { "撤离点": "Extract", "个任务 · ": " quests · " }. When applying, a quote
// character that matches the string's own quotes is escaped automatically.
import fs from 'node:fs';
import * as acorn from 'acorn';

const CJK = /[㐀-鿿＀-￯　-〿]/;
const [cmd, file, tablePath] = process.argv.slice(2);
if (!cmd || !file) {
  console.error('usage: node tools/i18n-code.mjs extract|apply|check <file.js> [table.json]');
  process.exit(1);
}
const src = fs.readFileSync(file, 'utf-8');

function cjkTokens() {
  const out = [];
  for (const t of acorn.tokenizer(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true })) {
    if (t.type.label !== 'string' && t.type.label !== 'template') continue;
    const whole = src.slice(t.start, t.end);
    if (!CJK.test(whole)) continue;
    const isString = t.type.label === 'string';
    const quote = isString ? whole[0] : '`';
    const raw = isString ? whole.slice(1, -1) : whole;
    const start = isString ? t.start + 1 : t.start;
    const end = isString ? t.end - 1 : t.end;
    out.push({ raw, quote, start, end, line: t.loc.start.line });
  }
  return out;
}

const lines = src.split('\n');

if (cmd === 'extract' || cmd === 'check') {
  const seen = new Map();
  for (const t of cjkTokens()) {
    if (seen.has(t.raw)) continue;
    seen.set(t.raw, t);
  }
  if (cmd === 'check') {
    for (const t of seen.values()) console.log(`${t.line}: ${t.raw.slice(0, 100)}`);
    console.log(`${seen.size} Chinese strings left in ${file}`);
  } else {
    // one line per string: "<line>|<raw>|<context>" for translating, then a JSON skeleton
    for (const t of seen.values()) {
      const ctx = lines[t.line - 1].trim().slice(0, 140);
      console.log(`${t.line}\t${JSON.stringify(t.raw)}\t${ctx}`);
    }
  }
} else if (cmd === 'apply') {
  const table = JSON.parse(fs.readFileSync(tablePath, 'utf-8'));
  let out = src;
  let replaced = 0;
  const missing = new Set();
  for (const t of cjkTokens().sort((a, b) => b.start - a.start)) {
    if (!Object.prototype.hasOwnProperty.call(table, t.raw)) { missing.add(t.raw); continue; }
    let en = String(table[t.raw]);
    if (t.quote === '`') en = en.replace(/(^|[^\\])`/g, '$1\\`');
    else en = en.replace(new RegExp(`(^|[^\\\\])${t.quote}`, 'g'), `$1\\${t.quote}`);
    out = out.slice(0, t.start) + en + out.slice(t.end);
    replaced++;
  }
  // make sure the result still parses
  acorn.parse(out, { ecmaVersion: 'latest', sourceType: 'module' });
  fs.writeFileSync(file, out);
  console.log(`${file}: replaced ${replaced} strings; ${missing.size} not in the table`);
  for (const m of missing) console.log(`  missing: ${JSON.stringify(m).slice(0, 120)}`);
} else {
  console.error(`unknown command ${cmd}`);
  process.exit(1);
}
