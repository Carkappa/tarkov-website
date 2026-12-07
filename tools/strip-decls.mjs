#!/usr/bin/env node
// Removes top-level declarations (functions / const / let) by name from an ES module, together
// with the comment block directly above each one. Used while converting the desktop UI code:
// deleting whole features by brace-matching by hand in 8000-line files is error-prone.
//
// Usage: node tools/strip-decls.mjs <file> [--stmt=<regex>]... <name> [name...]
//   --stmt=<regex>  also remove top-level statements (not declarations) whose source matches
// Prints every remaining reference to a removed name so the call sites can be fixed next.
import fs from 'node:fs';
import * as acorn from 'acorn';

const args = process.argv.slice(2);
const file = args.shift();
const stmtRes = args.filter((a) => a.startsWith('--stmt=')).map((a) => new RegExp(a.slice(7)));
const names = args.filter((a) => !a.startsWith('--'));
if (!file || (!names.length && !stmtRes.length)) {
  console.error('usage: node tools/strip-decls.mjs <file> [--stmt=<regex>]... <name> [name...]');
  process.exit(1);
}
const src = fs.readFileSync(file, 'utf-8');
const comments = [];
const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', onComment: comments });
const want = new Set(names);

const declName = (node) => {
  if (node.type === 'FunctionDeclaration') return [node.id.name];
  if (node.type === 'VariableDeclaration') return node.declarations.map((d) => d.id && d.id.name).filter(Boolean);
  if (node.type === 'ClassDeclaration') return [node.id.name];
  return [];
};

const ranges = [];
const found = new Set();
let stmts = 0;
for (const node of ast.body) {
  const ns = declName(node);
  const isDecl = ns.length > 0 || node.type === 'ImportDeclaration' || node.type.startsWith('Export');
  const stmtHit = !isDecl && stmtRes.some((re) => re.test(src.slice(node.start, node.end)));
  if (stmtHit) {
    stmts++;
  } else if (!ns.length || !ns.every((n) => want.has(n))) {
    if (ns.some((n) => want.has(n))) console.warn(`skipped (declares other names too): ${ns.join(', ')}`);
    continue;
  }
  ns.forEach((n) => found.add(n));
  // Pull in the comments that sit directly above (only whitespace between them), but only
  // comments on their own lines: a trailing "code; // note" comment belongs to the line above.
  let start = node.start;
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    if (c.end > start) continue;
    const lineStart = src.lastIndexOf('\n', c.start - 1) + 1;
    const ownLine = /^\s*$/.test(src.slice(lineStart, c.start));
    if (ownLine && /^\s*$/.test(src.slice(c.end, start))) start = c.start;
    else break;
  }
  // Extend to whole lines.
  while (start > 0 && src[start - 1] !== '\n') start--;
  let end = node.end;
  while (end < src.length && src[end] !== '\n') end++;
  ranges.push([start, end + 1]);
}

let out = src;
for (const [s, e] of ranges.sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + out.slice(e);
out = out.replace(/\n{3,}/g, '\n\n');
fs.writeFileSync(file, out);

const missing = names.filter((n) => !found.has(n));
if (missing.length) console.warn(`not found at top level: ${missing.join(', ')}`);
console.log(`removed ${found.size} declarations and ${stmts} statements from ${file}`);

const lines = out.split('\n');
for (const n of found) {
  const re = new RegExp(`\\b${n}\\b`);
  lines.forEach((l, i) => { if (re.test(l)) console.log(`  still referenced: ${n} @ ${i + 1}: ${l.trim().slice(0, 110)}`); });
}
