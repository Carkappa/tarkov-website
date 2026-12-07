// Tests the game-folder watching (screenshots -> position, logs -> map switch + game mode) without
// the folder picker: fake Screenshots / Logs folders are built in the browser's private storage
// (OPFS) and handed to the same code path a picked folder uses.
// Run with: node tools/check-site.mjs --script=tools/e2e/folders.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export default async function folders(page, { shot, log }) {
  const sample = fs.readFileSync(path.join(HERE, 'fixtures', 'sample-application.log'), 'utf-8');
  const failures = [];
  const check = async (name, fn) => {
    try { await fn(); log(`ok   ${name}`); } catch (e) { failures.push(name); log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
  };
  const SESSION = 'log_2026.12.07_20-00-00_1.1.0.1.46911';
  const LOGFILE = '2026.12.07_20-00-00_1.1.0.1.46911 application_000.log';

  await page.evaluate(async ({ sample, SESSION, LOGFILE }) => {
    const root = await navigator.storage.getDirectory();
    for await (const name of root.keys()) await root.removeEntry(name, { recursive: true });
    // Pick the game folder on purpose: the code should find build/Logs inside it.
    const game = await root.getDirectoryHandle('Escape from Tarkov', { create: true });
    const build = await game.getDirectoryHandle('build', { create: true });
    const logs = await build.getDirectoryHandle('Logs', { create: true });
    const sess = await logs.getDirectoryHandle(SESSION, { create: true });
    const w = await (await sess.getFileHandle(LOGFILE, { create: true })).createWritable();
    await w.write(sample);
    await w.close();
    const shots = await root.getDirectoryHandle('Screenshots', { create: true });
    await (await (await shots.getFileHandle('2026-12-07[19-00]_1.0, 2.0, 3.0_0.0, 0.0, 0.0, 1.0_1.00 (0).png', { create: true })).createWritable()).close();
    const api = window.__aquamapApi;
    window.__lastState = null;
    api.onState((s) => { window.__lastState = s; });
    const a = await api.connectFolderHandle('logs', game);
    const b = await api.connectFolderHandle('screenshots', shots);
    window.__connectResults = [a, b];
  }, { sample, SESSION, LOGFILE });

  await check('logs folder found inside the game folder', async () => {
    const r = await page.evaluate(() => window.__connectResults);
    if (!r[0] || !r[0].ok || r[0].name !== 'Logs') throw new Error(JSON.stringify(r[0]));
    if (!r[1] || !r[1].ok) throw new Error(JSON.stringify(r[1]));
  });

  await check('map switched to Factory from the log', async () => {
    await page.waitForFunction(() => window.__lastState && window.__lastState.mapKey === 'factory' && window.__lastState.lastMapSource === 'logs', null, { timeout: 10000 });
  });

  await check('game mode detected as PVE from "Session mode: Pve"', async () => {
    await page.waitForFunction(() => window.__lastState && window.__lastState.gameMode === 'pve' && window.__lastState.gameModeSource === 'logs', null, { timeout: 10000 });
  });

  await check('an old screenshot is ignored', async () => {
    await page.waitForTimeout(1500);
    const pos = await page.evaluate(() => window.__lastState && window.__lastState.position);
    if (pos) throw new Error('position set from a screenshot that existed before connecting');
  });

  await check('a new screenshot sets the position', async () => {
    await page.evaluate(async () => {
      const shots = await (await navigator.storage.getDirectory()).getDirectoryHandle('Screenshots');
      await (await (await shots.getFileHandle('2026-12-07[20-05]_12.5, 1.1, -20.25_0.0, 0.70711, 0.0, 0.70711_1.00 (0).png', { create: true })).createWritable()).close();
    });
    await page.waitForFunction(() => window.__lastState && window.__lastState.position && Math.abs(window.__lastState.position.x - 12.5) < 0.01, null, { timeout: 5000 });
  });

  await check('a new raid in the log switches to Customs', async () => {
    await page.evaluate(async ({ SESSION, LOGFILE }) => {
      const root = await navigator.storage.getDirectory();
      const dir = await (await (await (await root.getDirectoryHandle('Escape from Tarkov')).getDirectoryHandle('build')).getDirectoryHandle('Logs')).getDirectoryHandle(SESSION);
      const fh = await dir.getFileHandle(LOGFILE);
      const size = (await fh.getFile()).size;
      const w = await fh.createWritable({ keepExistingData: true });
      await w.seek(size);
      const d = new Date();
      const pad = (n, l = 2) => String(n).padStart(l, '0');
      const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
      await w.write(`${ts}|1.1.0.1.46911|Info|application|scene preset path:maps/customs_preset.bundle rcid:bigmap.scenespreset.asset\n`);
      await w.close();
    }, { SESSION, LOGFILE });
    await page.waitForFunction(() => window.__lastState && window.__lastState.mapKey === 'customs', null, { timeout: 8000 });
    // a new raid clears the last raid's position
    const pos = await page.evaluate(() => window.__lastState.position);
    if (pos) throw new Error('position not cleared on new raid');
  });

  await check('status bar shows both folders connected', async () => {
    await page.waitForFunction(() => /Logs: log_/.test(document.querySelector('#st-log').textContent) && /Screenshots: connected/.test(document.querySelector('#st-shot').textContent), null, { timeout: 5000 });
    await shot('folders');
  });

  await check('picking one session folder explains to pick Logs instead', async () => {
    const r = await page.evaluate(async (SESSION) => {
      const root = await navigator.storage.getDirectory();
      const sess = await (await (await (await root.getDirectoryHandle('Escape from Tarkov')).getDirectoryHandle('build')).getDirectoryHandle('Logs')).getDirectoryHandle(SESSION);
      return window.__aquamapApi.connectFolderHandle('logs', sess);
    }, SESSION);
    if (!r || !r.error || !/is one game session/.test(r.error)) throw new Error(JSON.stringify(r));
  });

  // Launcher installs keep sessions in <game>\Logs, not <game>\build\Logs.
  await check('logs folder found directly under the game folder', async () => {
    const r = await page.evaluate(async (SESSION) => {
      const root = await navigator.storage.getDirectory();
      const game = await root.getDirectoryHandle('EFT launcher install', { create: true });
      const sess = await (await game.getDirectoryHandle('Logs', { create: true })).getDirectoryHandle(SESSION, { create: true });
      await (await (await sess.getFileHandle('application_000.log', { create: true })).createWritable()).close();
      return window.__aquamapApi.connectFolderHandle('logs', game);
    }, SESSION);
    if (!r || !r.ok || r.name !== 'Logs') throw new Error(JSON.stringify(r));
  });

  await check('Disconnect buttons show for connected folders', async () => {
    const hidden = await page.evaluate(() => [document.querySelector('#set-shots-forget').hidden, document.querySelector('#set-logs-forget').hidden]);
    if (hidden[0] || hidden[1]) throw new Error(`hidden: ${hidden}`);
  });

  await check('disconnecting screenshots stops position updates', async () => {
    const before = await page.evaluate(() => JSON.stringify(window.__lastState.position));
    await page.evaluate(() => document.querySelector('#set-shots-forget').click());
    await page.waitForFunction(() => /Screenshots: not connected/.test(document.querySelector('#st-shot').textContent)
      && document.querySelector('#set-shots-forget').hidden
      && /Not connected/.test(document.querySelector('#set-shots-status').textContent), null, { timeout: 5000 });
    await page.evaluate(async () => {
      const shots = await (await navigator.storage.getDirectory()).getDirectoryHandle('Screenshots');
      await (await (await shots.getFileHandle('2026-12-07[21-00]_50.0, 2.0, 60.0_0.0, 0.0, 0.0, 1.0_1.00 (0).png', { create: true })).createWritable()).close();
    });
    await page.waitForTimeout(2500);
    const after = await page.evaluate(() => JSON.stringify(window.__lastState.position));
    if (after !== before) throw new Error(`position changed after disconnect: ${after}`);
  });

  await check('disconnecting logs clears the log status and the folder is forgotten', async () => {
    await page.evaluate(() => document.querySelector('#set-logs-forget').click());
    await page.waitForFunction(() => /Logs: not connected/.test(document.querySelector('#st-log').textContent), null, { timeout: 5000 });
    const src = await page.evaluate(() => window.__lastState.gameModeSource);
    if (src === 'logs') throw new Error('game mode still comes from the logs');
    const stored = await page.evaluate(() => new Promise((resolve) => {
      const req = indexedDB.open('aquamap');
      req.onsuccess = () => {
        const tx = req.result.transaction('folders', 'readonly');
        const all = tx.objectStore('folders').getAllKeys();
        all.onsuccess = () => resolve(all.result);
        all.onerror = () => resolve(['error']);
      };
      req.onerror = () => resolve(['error']);
    }));
    if (stored.length) throw new Error(`still stored: ${JSON.stringify(stored)}`);
  });

  log(failures.length ? `${failures.length} check(s) failed` : 'all folder checks passed');
}
