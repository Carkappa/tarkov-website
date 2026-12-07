// "By map" quest grouping (Settings → Quest list). Run with: node tools/check-site.mjs --script=tools/e2e/quests-by-map.mjs
export default async function questsByMap(page, { shot, log }) {
  const failures = [];
  const check = async (name, fn) => {
    try { await fn(); log(`ok   ${name}`); } catch (e) { failures.push(name); log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
  };
  const setGrouping = async (value) => {
    await page.click('#btn-settings');
    await page.waitForFunction(() => document.querySelector('#settings-dialog').open, null, { timeout: 5000 });
    await page.selectOption('#quest-group', value);
    await page.click('#settings-close');
    await page.waitForTimeout(300);
  };

  await page.waitForFunction(() => document.querySelectorAll('#quest-list .quest-row').length > 0, null, { timeout: 15000 });

  await check('"This map" off + By map: one section per map, "Any map" last', async () => {
    await page.evaluate(() => { if (document.querySelector('#qc-map').classList.contains('active')) document.querySelector('#qc-map').click(); });
    await setGrouping('map');
    const heads = await page.$$eval('#quest-list .quest-trader-name', (els) => els.map((e) => e.textContent));
    log(`     sections: ${heads.join(', ')}`);
    if (heads.length < 8) throw new Error(`only ${heads.length} sections`);
    if (heads[0] !== 'Ground Zero') throw new Error(`current map should be first, got ${heads[0]}`);
    if (heads[heads.length - 1] !== 'Any map') throw new Error('"Any map" should be last');
  });

  await check('a multi-map quest is listed under each map and tracking it updates every copy', async () => {
    const id = await page.evaluate(() => {
      const counts = new Map();
      for (const r of document.querySelectorAll('#quest-list .quest-row')) counts.set(r.dataset.taskId, (counts.get(r.dataset.taskId) || 0) + 1);
      return [...counts].find(([, n]) => n > 1)?.[0] || null;
    });
    if (!id) throw new Error('no quest listed twice');
    const track = `#quest-list .quest-row[data-task-id="${id}"] .qr-track`;
    await page.evaluate((sel) => document.querySelector(sel).click(), track);
    const states = await page.$$eval(track, (els) => els.map((e) => e.getAttribute('aria-pressed') === 'true' && e.closest('.quest-row').classList.contains('checked')));
    if (!states.every(Boolean)) throw new Error(`copies not in sync: ${states}`);
    await page.evaluate((sel) => document.querySelector(sel).click(), track);
  });

  await check('"This map" on + By map: only the current map (and Any map)', async () => {
    await page.click('#qc-map');
    await page.waitForTimeout(300);
    const heads = await page.$$eval('#quest-list .quest-trader-name', (els) => els.map((e) => e.textContent));
    log(`     sections: ${heads.join(', ')}`);
    if (heads.some((h) => h !== 'Ground Zero' && h !== 'Any map')) throw new Error(heads.join(', '));
    await shot('quests-by-map');
  });

  await check('grouping is remembered after a reload', async () => {
    await page.waitForTimeout(600);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelectorAll('#quest-list .quest-row').length > 0, null, { timeout: 15000 });
    const v = await page.$eval('#quest-group', (e) => e.value);
    if (v !== 'map') throw new Error(`got ${v}`);
  });

  log(failures.length ? `${failures.length} check(s) failed` : 'all quest grouping checks passed');
}
