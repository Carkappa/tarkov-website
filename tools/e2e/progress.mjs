// Progress page. Run with: node tools/check-site.mjs --script=tools/e2e/progress.mjs
export default async function progress(page, { shot, log }) {
  const failures = [];
  const check = async (name, fn) => {
    try { await fn(); log(`ok   ${name}`); } catch (e) { failures.push(name); log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
  };
  const count = () => page.$eval('#pg-av-count', (e) => Number(e.textContent) || 0);

  await check('opens with headline bars, traders and available quests', async () => {
    await page.click('#btn-progress');
    await page.waitForFunction(() => document.querySelectorAll('#pg-av-list .pg-row').length > 0, null, { timeout: 15000 });
    const bars = await page.$$eval('#pg-bars .pg-bar-label span:first-child', (els) => els.map((e) => e.textContent));
    const traders = await page.$$eval('#pg-traders .pg-trader-name', (els) => els.length);
    log(`     bars: ${bars.join(' | ')} · ${traders} traders · ${await count()} available`);
    if (!bars.includes('All quests')) throw new Error('no "All quests" bar');
    if (traders < 5) throw new Error('too few traders');
    await shot('progress-open');
  });

  let before = 0;
  await check('level, faction and loyalty narrow "Available now"', async () => {
    before = await count();
    await page.fill('#pg-level', '5');   // applies after a short typing delay
    await page.waitForTimeout(500);
    await page.selectOption('#pg-faction', 'BEAR');
    const prapor = await page.$$eval('#pg-traders .pg-trader', (rows) => {
      const r = rows.find((x) => x.querySelector('.pg-trader-name').textContent === 'Prapor');
      return r ? r.querySelector('.pg-ll').dataset.pgLl : null;
    });
    if (prapor) await page.selectOption(`.pg-ll[data-pg-ll="${prapor}"]`, '1');
    const after = await count();
    log(`     available: ${before} → ${after}`);
    if (!(after < before)) throw new Error('count did not go down');
  });

  await check('clicking a trader filters the list to their quests', async () => {
    await page.click('#pg-traders .pg-trader-name');
    const tag = await page.$eval('#pg-av-filter', (e) => e.textContent.trim());
    if (!/only/.test(tag)) throw new Error('no filter tag');
    await page.click('#pg-av-filter button');
  });

  await check('tracking a quest adds it to the quest panel and puts it first', async () => {
    const id = await page.$eval('#pg-av-list [data-pg-check]', (e) => e.dataset.pgCheck);
    await page.click(`#pg-av-list [data-pg-check="${id}"]`);
    await page.waitForTimeout(300);
    const active = await page.$eval('#pg-av-list .pg-row', (r) => r.classList.contains('active'));
    if (!active) throw new Error('tracked quest not first / not marked');
    const inPanel = await page.evaluate((tid) => !!document.querySelector(`#quest-list .quest-row.checked[data-task-id="${tid}"]`) || window.__aquamapApi.getConfig().then((c) => {
      const m = c.quests.byMode; return Object.values(m).some((x) => (x.checked || []).includes(tid));
    }), id);
    if (!inPanel) throw new Error('not checked in the quest panel');
  });

  await check('"Done" raises the completed count', async () => {
    const doneBefore = await page.$eval('#pg-bars .pg-bar b', (e) => Number(e.textContent.split('/')[0]));
    await page.click('#pg-av-list [data-pg-done]');
    await page.waitForTimeout(300);
    const doneAfter = await page.$eval('#pg-bars .pg-bar b', (e) => Number(e.textContent.split('/')[0]));
    log(`     done: ${doneBefore} → ${doneAfter}`);
    if (!(doneAfter > doneBefore)) throw new Error('not raised');
    await shot('progress-after');
  });

  await check('clicking a quest name opens it on its map', async () => {
    const target = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('#pg-av-list .pg-map')];
      const other = rows.find((m) => !/Ground Zero|Any map/.test(m.querySelector('.pg-map-head span').textContent));
      return other ? { map: other.querySelector('.pg-map-head span').textContent, id: other.querySelector('[data-pg-show]').dataset.pgShow } : null;
    });
    if (!target) throw new Error('no quest on another map');
    await page.click(`#pg-av-list [data-pg-show="${target.id}"]`);
    await page.waitForFunction((m) => document.querySelector('#st-map').textContent.includes(m), target.map, { timeout: 15000 });
    await page.waitForFunction(() => !document.querySelector('#info-card').classList.contains('hidden'), null, { timeout: 5000 });
    const open = await page.$eval('#progress-dialog', (d) => d.open);
    const card = await page.$eval('#info-card', (c) => !c.classList.contains('hidden'));
    if (open || !card) throw new Error(`dialog open=${open}, card shown=${card}`);
    log(`     switched to ${target.map}`);
  });

  await check('level / faction / loyalty are remembered after a reload', async () => {
    await page.waitForTimeout(600);
    log('     saved before reload: ' + await page.evaluate(() => JSON.stringify(JSON.parse(localStorage.getItem('aquamap.settings')).quests.profileByMode)));
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelectorAll('#quest-list .quest-row').length > 0, null, { timeout: 15000 });
    await page.click('#btn-progress');
    await page.waitForFunction(() => document.querySelectorAll('#pg-av-list .pg-row').length > 0, null, { timeout: 15000 });
    const lvl = await page.$eval('#pg-level', (e) => e.value);
    const fac = await page.$eval('#pg-faction', (e) => e.value);
    if (lvl !== '5' || fac !== 'BEAR') throw new Error(`level=${lvl} faction=${fac}`);
  });

  log(failures.length ? `${failures.length} check(s) failed` : 'all progress checks passed');
}
