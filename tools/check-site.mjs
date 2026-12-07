#!/usr/bin/env node
// Smoke test: serves the site, opens it in the installed Chrome (or Edge) with playwright-core,
// and reports page errors, console errors and failed requests. Saves screenshots to .tmp/.
//
// Usage: npm run check [-- --url=/index.html] [-- --wait=4000] [-- --script=path/to/steps.mjs]
//   --script: an ES module whose default export is `async (page, helpers) => {}` for extra steps.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, dflt) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : dflt;
};
const PORT = Number(arg('port', 8137));
const ROOT = arg('root', '.');
const URL_PATH = arg('url', '/index.html');
const WAIT = Number(arg('wait', 4000));
const SCRIPT = arg('script', '');
const OUT = path.join(REPO, '.tmp');
fs.mkdirSync(OUT, { recursive: true });

const CHANNELS = ['chrome', 'msedge'];

const server = spawn(process.execPath, [path.join(REPO, 'tools', 'serve.mjs'), `--port=${PORT}`, `--root=${ROOT}`], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((resolve) => server.stdout.once('data', resolve));

let browser;
for (const channel of CHANNELS) {
  try { browser = await chromium.launch({ channel, headless: true }); break; } catch (e) { if (channel === CHANNELS.at(-1)) throw e; }
}

const problems = [];
const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}\n${(e.stack || '').split('\n').slice(1, 4).join('\n')}`));
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`console.${m.type()}: ${m.text()}`); });
page.on('requestfailed', (r) => problems.push(`requestfailed: ${r.url()} ${r.failure() && r.failure().errorText}`));
page.on('response', (r) => { if (r.status() >= 400) problems.push(`http ${r.status()}: ${r.url()}`); });

const base = `http://127.0.0.1:${PORT}`;
await page.goto(base + URL_PATH, { waitUntil: 'load' });
await page.waitForTimeout(WAIT);
await page.screenshot({ path: path.join(OUT, 'check.png') });

if (SCRIPT) {
  const mod = await import(pathToFileURL(path.resolve(SCRIPT)).href);
  await mod.default(page, {
    base,
    shot: (name) => page.screenshot({ path: path.join(OUT, `${name}.png`) }),
    log: (...a) => console.log(...a),
  });
}

console.log(problems.length ? problems.join('\n') : 'no errors');
console.log(`screenshot: ${path.join(OUT, 'check.png')}`);
await browser.close();
server.kill();
process.exit(0);
