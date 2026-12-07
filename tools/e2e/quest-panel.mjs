// Tests the quest panel: header + four chips, quest cards (Track / name / map pills / facts / Done),
// opening a quest (numbered steps, key line, Show on map / Guide / Wiki / Skip), the Done list,
// the "Has a key" and "Tracked" filters and the Settings → Quest list card.
// Run with: node tools/check-site.mjs --script=tools/e2e/quest-panel.mjs

export default async function questPanel(page, { shot, log }) {
  const failures = [];
  const check = async (name, fn) => {
    try { await fn(); log(`ok   ${name}`); } catch (e) { failures.push(name); log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
  };
  const search = async (q) => {
    await page.fill('#quest-q', q);
    await page.waitForTimeout(400);
  };
  const rowSel = (id) => `#quest-list .quest-row[data-task-id="${id}"]`;
  const DFTP = '59674eb386f774539f14813a';   // Delivery From the Past: Customs + Factory, one key

  await page.waitForFunction(() => document.querySelectorAll('#quest-list .quest-row').length > 0, null, { timeout: 15000 });

  await check('header: title, Quest lines, search and exactly the four chips', async () => {
    const r = await page.evaluate(() => ({
      title: document.querySelector('.quest-title').textContent,
      lines: Boolean(document.querySelector('.quest-head #questline-open')),
      placeholder: document.querySelector('#quest-q').placeholder,
      chips: [...document.querySelectorAll('.quest-chips .chip')].map((c) => c.textContent),
      old: ['#quest-trader', '#quest-level', '#qc-loc', '#qc-kill', '#qc-ignored'].filter((s) => document.querySelector(s)),
    }));
    if (r.title !== 'Quests' || !r.lines) throw new Error(JSON.stringify(r));
    if (r.placeholder !== 'Search quests, items, maps') throw new Error(r.placeholder);
    if (r.chips.join('|') !== 'This map|Tracked|Has a key|Done') throw new Error(r.chips.join('|'));
    if (r.old.length) throw new Error(`old controls still there: ${r.old}`);
  });

  await check('quest names use Barlow Condensed (served by the site)', async () => {
    await page.evaluate(() => document.fonts.ready);
    const r = await page.evaluate(() => ({
      family: getComputedStyle(document.querySelector('#quest-list .qr-name')).fontFamily,
      loaded: document.fonts.check('600 20px "Barlow Condensed"'),
    }));
    if (!/Barlow Condensed/.test(r.family) || !r.loaded) throw new Error(JSON.stringify(r));
  });

  await check('a quest card says where and what in plain words', async () => {
    await search('Delivery From the Past');
    const r = await page.$eval(rowSel(DFTP), (row) => ({
      name: row.querySelector('.qr-name').textContent,
      maps: [...row.querySelectorAll('.qr-map')].map((m) => m.textContent),
      facts: row.querySelector('.qr-facts').textContent,
    }));
    log(`     ${r.name}: ${r.maps.join(', ')} · ${r.facts}`);
    if (r.maps.join(',') !== 'Customs,Factory') throw new Error(`maps ${r.maps}`);
    if (!/\b2 steps\b/.test(r.facts) || !/\b1 key\b/.test(r.facts)) throw new Error(`facts "${r.facts}"`);
  });

  await check('Track toggles the round button, the row and the saved progress', async () => {
    await page.click(`${rowSel(DFTP)} .qr-track`);
    await page.waitForTimeout(600);
    const on = await page.$eval(rowSel(DFTP), (row) => row.classList.contains('checked') && row.querySelector('.qr-track').getAttribute('aria-pressed') === 'true');
    const saved = await page.evaluate((id) => window.__quest.checked.has(id), DFTP);
    if (!on || !saved) throw new Error(`row ${on}, saved ${saved}`);
    await page.click(`${rowSel(DFTP)} .qr-track`);
    await page.waitForTimeout(300);
    if (await page.evaluate((id) => window.__quest.checked.has(id), DFTP)) throw new Error('not untracked');
  });

  await check('opening a quest shows numbered steps, the key and the links', async () => {
    await page.click(`${rowSel(DFTP)} .qr-name`);
    const r = await page.$eval(rowSel(DFTP), (row) => ({
      open: row.classList.contains('open'),
      nums: [...row.querySelectorAll('.qd-n')].map((n) => n.textContent),
      bold: [...row.querySelectorAll('.qd-text b')].map((b) => b.textContent),
      need: [...row.querySelectorAll('.qd-need')].map((n) => n.textContent),
      links: [...row.querySelectorAll('.qd-links .qd-link, .qd-links .qd-nomark')].map((l) => l.textContent),
      wiki: row.querySelector('.qd-links a').href,
      doneLabel: getComputedStyle(row.querySelector('.qr-done-label')).display,
    }));
    log(`     steps ${r.nums.join(',')} · bold ${r.bold.join(',')} · needs ${r.need.join(' / ')} · links ${r.links.join(' | ')}`);
    if (!r.open || r.nums.join(',') !== '1,2') throw new Error(JSON.stringify(r));
    if (!r.bold.includes('Customs') || !r.bold.includes('Factory')) throw new Error(`map names not bold: ${r.bold}`);
    if (!r.need.some((n) => /key/i.test(n))) throw new Error('no key line');
    if (!/^(Show on map|Go to .+)$/.test(r.links[0]) || r.links.slice(1).join('|') !== 'Guide|Wiki|Skip') throw new Error(r.links.join('|'));
    if (!/fandom\.com\/wiki\/Delivery_From_the_Past/.test(r.wiki)) throw new Error(r.wiki);
    if (r.doneLabel === 'none') throw new Error('opened quest should show the "Done" label');
    await shot('quest-panel-open');
  });

  await check('"Go to <map>" switches the map and tracks the quest', async () => {
    const label = await page.$eval(`${rowSel(DFTP)} .qd-show`, (b) => b.textContent);
    if (label === 'Show on map') { log('     already on its map; skipped'); return; }
    const map = label.replace(/^Go to /, '');
    await page.click(`${rowSel(DFTP)} .qd-show`);
    await page.waitForFunction((m) => document.querySelector('#st-map').textContent.includes(m), map, { timeout: 15000 });
    if (!await page.evaluate((id) => window.__quest.checked.has(id), DFTP)) throw new Error('not tracked');
    await page.waitForTimeout(800);
    const after = await page.$eval(`${rowSel(DFTP)} .qd-show`, (b) => b.textContent).catch(() => null);
    log(`     now on ${map}; link reads "${after}"`);
    if (after !== 'Show on map') throw new Error(`link after switching: ${after}`);
  });

  await check('a step\'s eye hides it on the map and back', async () => {
    const eye = `${rowSel(DFTP)} .qd-eye`;
    if (!await page.$(eye)) throw new Error('no eye button on a located step');
    await page.click(eye);
    const hidden = await page.evaluate(() => window.__quest.hiddenObjectives.size);
    const cls = await page.$eval(eye, (b) => b.closest('.qd-step').classList.contains('obj-hidden'));
    await page.click(eye);
    const after = await page.evaluate(() => window.__quest.hiddenObjectives.size);
    if (hidden !== 1 || !cls || after !== 0) throw new Error(`hidden ${hidden}, class ${cls}, after ${after}`);
  });

  await check('Done moves the quest to the Done list, Undo brings it back', async () => {
    await page.click(`${rowSel(DFTP)} .qr-done`);
    await page.waitForTimeout(500);
    if (await page.$(rowSel(DFTP))) throw new Error('still in the list');
    await page.click('#qc-done');
    await page.waitForTimeout(400);
    const r = await page.$eval(rowSel(DFTP), (row) => ({ status: row.querySelector('.qr-status').textContent, btn: row.querySelector('.qr-done').textContent.trim() }));
    if (r.status !== 'Done' || r.btn !== 'Undo') throw new Error(JSON.stringify(r));
    await shot('quest-panel-done');
    await page.click(`${rowSel(DFTP)} .qr-done`);
    await page.waitForTimeout(400);
    await page.click('#qc-done');
    await page.waitForTimeout(400);
    if (!await page.$(rowSel(DFTP))) throw new Error('not back in the list');
  });

  await check('Skip moves it to the Done list as "Skipped", Unskip restores it', async () => {
    if (!await page.$(`${rowSel(DFTP)}.open`)) await page.click(`${rowSel(DFTP)} .qr-name`);
    await page.click(`${rowSel(DFTP)} .qd-skip`);
    await page.waitForTimeout(400);
    if (await page.$(rowSel(DFTP))) throw new Error('still in the list');
    await page.click('#qc-done');
    await page.waitForTimeout(400);
    const status = await page.$eval(`${rowSel(DFTP)} .qr-status`, (s) => s.textContent);
    if (status !== 'Skipped') throw new Error(status);
    if (!await page.$(`${rowSel(DFTP)}.open`)) await page.click(`${rowSel(DFTP)} .qr-name`);
    await page.click(`${rowSel(DFTP)} .qd-skip`);
    await page.waitForTimeout(400);
    await page.click('#qc-done');
    await page.waitForTimeout(400);
    if (!await page.$(rowSel(DFTP))) throw new Error('not back in the list');
  });

  await check('"Has a key" lists only quests that need a key', async () => {
    await search('');
    await page.click('#qc-key');
    await page.waitForTimeout(400);
    const facts = await page.$$eval('#quest-list .qr-facts', (els) => els.map((e) => e.textContent));
    log(`     ${facts.length} quests need a key`);
    if (!facts.length || facts.some((f) => !/\bkeys?\b/.test(f))) throw new Error(facts.find((f) => !/\bkeys?\b/.test(f)) || 'empty');
    await page.click('#qc-key');
  });

  await check('"Tracked" lists tracked quests, with a hint when there are none', async () => {
    await page.click('#qc-checked');
    await page.waitForTimeout(400);
    const tracked = await page.evaluate(() => window.__quest.checked.size);
    const r = await page.evaluate(() => ({
      rows: [...document.querySelectorAll('#quest-list .quest-row')].map((r) => r.classList.contains('checked')),
      empty: document.querySelector('#quest-list .quest-empty')?.textContent || '',
    }));
    if (tracked ? (!r.rows.length || !r.rows.every(Boolean)) : !/not tracking any quests/.test(r.empty)) throw new Error(JSON.stringify(r));
    await page.click('#qc-checked');
  });

  await check('Settings → Quest list: kill objectives, grouping, clear all', async () => {
    await page.click('#btn-settings');
    await page.waitForFunction(() => document.querySelector('#settings-dialog').open, null, { timeout: 5000 });
    const has = await page.evaluate(() => ['#quest-group', '#set-quest-kill', '#quest-reset'].every((s) => document.querySelector(`#set-quest-list ${s}`)));
    if (!has) throw new Error('controls missing');
    await page.click('#set-quest-kill');
    const on = await page.evaluate(() => window.__quest.ui.showKill);
    await page.click('#set-quest-kill');
    const off = await page.evaluate(() => window.__quest.ui.showKill);
    await shot('quest-panel-settings');
    await page.click('#settings-close');
    if (on !== true || off !== false) throw new Error(`kill ${on} → ${off}`);
  });

  await shot('quest-panel');
  log(failures.length ? `${failures.length} check(s) failed` : 'all quest panel checks passed');
}
