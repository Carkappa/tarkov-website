// Keyboard shortcuts: default keys, the "Keyboard shortcuts" window (docs + changing keys),
// conflicts, reserved keys, saving, reset, windows and the library page.
// Run with: node tools/check-site.mjs --script=tools/e2e/shortcuts.mjs

export default async function shortcuts(page, { shot, log }) {
  const failures = [];
  const check = async (name, fn) => {
    try { await fn(); log(`ok   ${name}`); } catch (e) { failures.push(name); log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
  };
  const questOpen = () => page.evaluate(() => !document.querySelector('#quest-panel').classList.contains('collapsed'));
  const legendOpen = () => page.evaluate(() => !document.querySelector('#legend-panel').classList.contains('collapsed'));
  const dialogOpen = (id) => page.evaluate((i) => Boolean(document.getElementById(i)?.open), id);
  const mapName = () => page.$eval('#st-map', (e) => e.textContent);
  const keysOf = (id) => page.$$eval(`#sc-body .sc-row[data-id="${id}"] .sc-key:not(.sc-add)`, (els) => els.map((e) => e.textContent.replace(/\s+/g, '')));
  const msg = () => page.$eval('#sc-msg', (e) => e.textContent);
  const blur = () => page.evaluate(() => document.activeElement && document.activeElement.blur());

  await page.waitForFunction(() => document.querySelectorAll('#quest-list .quest-row').length > 0, null, { timeout: 15000 });
  await blur();

  await check('buttons show their shortcut in the tooltip', async () => {
    const r = await page.evaluate(() => ({
      quests: document.querySelector('#btn-quests').title,
      aria: document.querySelector('#btn-quests').getAttribute('aria-keyshortcuts'),
      help: document.querySelector('#btn-shortcuts').title,
      undo: document.querySelector('#anno-undo').title,
    }));
    if (!/Shortcut: Q$/.test(r.quests) || r.aria !== 'Q') throw new Error(JSON.stringify(r));
    if (!/Shortcut: \?$/.test(r.help) || !/Shortcut: Ctrl\+Z$/.test(r.undo)) throw new Error(JSON.stringify(r));
  });

  await check('Q toggles the quest panel, L the legend', async () => {
    const q0 = await questOpen();
    await page.keyboard.press('q');
    const q1 = await questOpen();
    await page.keyboard.press('q');
    const l0 = await legendOpen();
    await page.keyboard.press('l');
    const l1 = await legendOpen();
    await page.keyboard.press('l');
    if (q1 === q0 || (await questOpen()) !== q0 || l1 === l0 || (await legendOpen()) !== l0) throw new Error(`quests ${q0}->${q1}, legend ${l0}->${l1}`);
  });

  await check('Ctrl+F opens the search; letters typed there don\'t trigger shortcuts', async () => {
    await page.keyboard.press('q');   // close the panel first
    await page.keyboard.press('Control+f');
    const focused = await page.evaluate(() => document.activeElement && document.activeElement.id);
    if (!(await questOpen()) || focused !== 'quest-q') throw new Error(`open ${await questOpen()}, focus ${focused}`);
    await page.keyboard.type('ql/');
    const r = { open: await questOpen(), legend: await legendOpen(), value: await page.$eval('#quest-q', (e) => e.value) };
    if (!r.open || r.value !== 'ql/') throw new Error(JSON.stringify(r));
    await page.fill('#quest-q', '');
    await page.dispatchEvent('#quest-q', 'input');
    await blur();
  });

  await check('? opens the shortcuts window: every shortcut with what it does', async () => {
    await page.keyboard.press('?');
    if (!await dialogOpen('shortcuts-dialog')) throw new Error('not open');
    const r = await page.evaluate(() => ({
      rows: document.querySelectorAll('#sc-body .sc-row[data-id]').length,
      docs: [...document.querySelectorAll('#sc-body .sc-row[data-id] .sc-doc')].filter((d) => d.textContent.trim().length > 15).length,
      groups: [...document.querySelectorAll('#sc-body h3')].map((h) => h.textContent),
      fixed: document.querySelectorAll('#sc-body .sc-fixed .sc-row').length,
    }));
    log(`     ${r.rows} shortcuts, groups: ${r.groups.join(', ')}`);
    if (r.rows !== 20 || r.docs !== 20 || r.fixed < 4) throw new Error(JSON.stringify(r));
    await shot('shortcuts');
  });

  await check('a key can be changed: Quest panel -> K', async () => {
    await page.click('#sc-body .sc-row[data-id="quests"] .sc-key');
    const rec = await page.$eval('#sc-body .sc-row[data-id="quests"] .sc-key', (b) => b.classList.contains('recording'));
    await page.keyboard.press('k');
    const keys = await keysOf('quests');
    log(`     ${await msg()}`);
    if (!rec || keys.join() !== 'K') throw new Error(`recording ${rec}, keys ${keys}`);
    await page.keyboard.press('?');   // close the window
    if (await dialogOpen('shortcuts-dialog')) throw new Error('? did not close the window');
    const before = await questOpen();
    await page.keyboard.press('q');
    const afterQ = await questOpen();
    await page.keyboard.press('k');
    const afterK = await questOpen();
    await page.keyboard.press('k');
    if (afterQ !== before || afterK === before) throw new Error(`Q changed it: ${afterQ !== before}, K changed it: ${afterK !== before}`);
    const title = await page.$eval('#btn-quests', (b) => b.title);
    if (!/Shortcut: K$/.test(title)) throw new Error(title);
  });

  await check('taking a key from another shortcut says so and clears it there', async () => {
    await page.keyboard.press('?');
    await page.click('#sc-body .sc-row[data-id="quests"] .sc-add');
    await page.keyboard.press('m');
    const m = await msg();
    log(`     ${m}`);
    if (!/taken off "Next map"/.test(m)) throw new Error(m);
    if ((await keysOf('quests')).join() !== 'K,M' || (await keysOf('nextMap')).length) throw new Error(`${await keysOf('quests')} / ${await keysOf('nextMap')}`);
  });

  await check('Esc cancels a change without closing the window; reserved keys are refused', async () => {
    await page.click('#sc-body .sc-row[data-id="legend"] .sc-key');
    await page.keyboard.press('Tab');
    const refused = await msg();
    const still = await page.$eval('#sc-body .sc-row[data-id="legend"] .sc-key', (b) => b.classList.contains('recording'));
    await page.keyboard.press('Escape');
    const open = await dialogOpen('shortcuts-dialog');
    if (!/Tab moves/.test(refused) || !still || !open || (await keysOf('legend')).join() !== 'L') throw new Error(`${refused} / recording ${still} / open ${open}`);
  });

  await check('Backspace removes a key; Reset puts the default back', async () => {
    await page.click('#sc-body .sc-row[data-id="zoomIn"] .sc-key[data-slot="1"]');
    await page.keyboard.press('Backspace');
    if ((await keysOf('zoomIn')).join() !== '=') throw new Error(String(await keysOf('zoomIn')));
    await page.click('#sc-body .sc-row[data-id="zoomIn"] [data-reset]');
    if ((await keysOf('zoomIn')).join() !== '=,+') throw new Error(String(await keysOf('zoomIn')));
    await page.click('#sc-close');
  });

  await check('changed keys are remembered after a reload', async () => {
    await page.waitForTimeout(600);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelectorAll('#quest-list .quest-row').length > 0, null, { timeout: 15000 });
    await blur();
    const before = await questOpen();
    await page.keyboard.press('k');
    const after = await questOpen();
    await page.keyboard.press('k');
    if (after === before) throw new Error('K does nothing after reload');
  });

  await check('Reset all puts every key back', async () => {
    await page.click('#btn-shortcuts');
    await page.click('#sc-reset-all');
    const r = { quests: await keysOf('quests'), next: await keysOf('nextMap'), changed: await page.$$eval('#sc-body .sc-changed', (e) => e.length) };
    await page.click('#sc-close');
    if (r.quests.join() !== 'Q' || r.next.join() !== 'M' || r.changed) throw new Error(JSON.stringify(r));
  });

  await check('window keys: P, then I swaps to the library, I inside the library closes it', async () => {
    await blur();
    await page.keyboard.press('p');
    if (!await dialogOpen('progress-dialog')) throw new Error('P did not open Progress');
    await page.keyboard.press('q');   // map keys do nothing while a window is open
    await page.keyboard.press('i');
    await page.waitForFunction(() => document.querySelector('#library-panel')?.open, null, { timeout: 5000 });
    if (await dialogOpen('progress-dialog')) throw new Error('Progress still open');
    await page.waitForFunction(() => {
      const f = document.querySelector('#library-panel iframe');
      return f && f.contentDocument && /library\.html/.test(f.contentWindow.location.href) && f.contentDocument.readyState === 'complete';
    }, null, { timeout: 20000 });
    const frame = await (await page.$('#library-panel iframe')).contentFrame();
    await page.waitForTimeout(500);
    await frame.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur());
    await page.keyboard.press('i');
    await page.waitForTimeout(300);
    if (await dialogOpen('library-panel')) throw new Error('I inside the library did not close it');
    await page.keyboard.press(',');
    const s1 = await dialogOpen('settings-dialog');
    await page.keyboard.press(',');
    if (!s1 || await dialogOpen('settings-dialog')) throw new Error('comma did not toggle Settings');
  });

  await check('map keys: M / Shift+M switch maps, = zooms, R ruler, D drawing tools', async () => {
    await page.evaluate(() => { for (const d of document.querySelectorAll('dialog[open]')) if (d.id !== 'questline-dialog') d.close(); });
    await blur();
    const m0 = await mapName();
    await page.keyboard.press('m');
    await page.waitForFunction((m) => document.querySelector('#st-map').textContent !== m, m0, { timeout: 15000 });
    const m1 = await mapName();
    await page.keyboard.press('Shift+M');
    await page.waitForFunction((m) => document.querySelector('#st-map').textContent === m, m0, { timeout: 15000 });
    log(`     ${m0} -> ${m1} -> back`);
    await page.waitForTimeout(800);
    const z0 = await page.evaluate(() => window.__view.getViewport().scale);
    await page.keyboard.press('=');
    await page.waitForTimeout(200);
    const z1 = await page.evaluate(() => window.__view.getViewport().scale);
    if (!(z1 > z0)) throw new Error(`zoom ${z0} -> ${z1}`);
    await page.keyboard.press('r');
    const ruler = await page.$eval('#btn-measure', (b) => b.classList.contains('active'));
    await page.keyboard.press('r');
    await page.keyboard.press('d');
    const draw = await page.$eval('#anno-bar', (b) => !b.classList.contains('hidden'));
    await page.keyboard.press('d');
    if (!ruler || !draw) throw new Error(`ruler ${ruler}, draw ${draw}`);
  });

  log(failures.length ? `${failures.length} check(s) failed` : 'all shortcut checks passed');
}
