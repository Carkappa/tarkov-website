#!/usr/bin/env node
// Builds the publishable site into dist/ (what GitHub Pages serves).
//
//  - bundles + minifies the two page scripts (and the folder worker) with esbuild,
//  - minifies the CSS,
//  - copies the pages, favicon and the data the site loads at runtime,
//  - leaves out build-only inputs (raw dumps and overlay files already merged by build-data.mjs).
//
// Usage: npm run dist      (then `npm run serve -- --root=dist` to preview it)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(REPO, 'dist');

// Data files that only feed tools/build-data.mjs (merged into data/maps.json / data/quests.json).
const BUILD_ONLY = new Set([
  'maps-dump.json', 'quests-dump.json', 'quests-overlay.json',
  'bosses-live.json', 'boss-fixes.json', 'boss-points.json',
  'manual-extracts.json', 'extract-fixes.json', 'extract-conditions.json', 'floor-fixes.json',
  'quest-conflicts.json', 'quest-requires.json', 'storylines-branches.src.json',
  // Storyline guide: Chinese-only, so the English site has no Story button (kept in the repo, not published).
  'storylines.json', 'storylines-branches.json', 'story-point-fixes.json', 'storyline-images', 'storyline-icons',
]);

const t0 = Date.now();
fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(path.join(DIST, 'renderer'), { recursive: true });

// ---- scripts ----
await esbuild.build({
  entryPoints: {
    map: path.join(REPO, 'renderer', 'map.js'),
    library: path.join(REPO, 'renderer', 'library.js'),
    'folder-worker': path.join(REPO, 'backend', 'folder-worker.js'),
  },
  outdir: path.join(DIST, 'renderer'),
  bundle: true,
  format: 'esm',
  minify: true,
  target: ['chrome110', 'edge110', 'firefox115', 'safari16'],
  legalComments: 'none',
  logLevel: 'warning',
});
// game-folders.js loads the worker as new URL('./folder-worker.js', import.meta.url): inside the
// bundle import.meta.url is dist/renderer/map.js, so the worker must sit next to it (it does).
fs.copyFileSync(path.join(REPO, 'renderer', 'library-redirect.js'), path.join(DIST, 'renderer', 'library-redirect.js'));

// ---- styles ----
for (const css of ['fonts.css', 'map.css', 'library.css']) {
  const out = await esbuild.transform(fs.readFileSync(path.join(REPO, 'renderer', css), 'utf-8'), { loader: 'css', minify: true });
  fs.writeFileSync(path.join(DIST, 'renderer', css), out.code);
}

// ---- pages and small files ----
for (const f of ['index.html', 'library.html', 'favicon.svg', 'LICENSE']) {
  fs.copyFileSync(path.join(REPO, f), path.join(DIST, f));
}
// fonts.css points at ../fonts/ (self-hosted IBM Plex; the CSP blocks font CDNs).
fs.cpSync(path.join(REPO, 'fonts'), path.join(DIST, 'fonts'), { recursive: true });
fs.writeFileSync(path.join(DIST, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
fs.writeFileSync(path.join(DIST, '.nojekyll'), '');   // serve files as-is (no Jekyll processing)

// ---- data ----
let files = 0;
let bytes = 0;
fs.cpSync(path.join(REPO, 'data'), path.join(DIST, 'data'), {
  recursive: true,
  filter: (src) => {
    const rel = path.relative(path.join(REPO, 'data'), src);
    if (!rel.includes(path.sep) && BUILD_ONLY.has(rel)) return false;
    if (/\.(tmp|bak)$/i.test(src)) return false;
    const st = fs.statSync(src);
    if (st.isFile()) { files++; bytes += st.size; }
    return true;
  },
});

console.log(`dist/ built in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${files} data files, ${(bytes / 1024 / 1024).toFixed(0)} MB of data`);
for (const f of ['map.js', 'library.js', 'folder-worker.js']) {
  console.log(`  renderer/${f}: ${(fs.statSync(path.join(DIST, 'renderer', f)).size / 1024).toFixed(0)} KB`);
}
