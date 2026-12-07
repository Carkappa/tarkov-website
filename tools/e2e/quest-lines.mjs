// Tests the Quest lines window ("next up" list): Done / Track on the next step, opening a line,
// ticking and skipping steps, the To do / In progress / Finished filter, finishing a whole line,
// search and Esc.
// Run with: node tools/check-site.mjs --script=tools/e2e/quest-lines.mjs

export default async function questLines(page, { shot, log }) {
  const failures = [];
  const check = async (name, fn) => {
    try { await fn(); log(`ok   ${name}`); } catch (e) { failures.push(name); log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
  };
  const lineSel = (lineId) => `#ql-list .qn-line[data-line="${lineId}"]`;
  const lineInfo = (lineId) => page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const next = el.querySelector('.qn-next .qn-task');
    const track = el.querySelector('.qn-next .qn-track');
    return {
      count: el.querySelector('.qn-count').textContent,
      next: next ? next.textContent : null,
      track: track ? track.textContent : null,
      cls: el.className,
      steps: el.querySelectorAll('.qn-step').length,
    };
  }, lineSel(lineId));

  await page.waitForFunction(() => window.__aquamapApi, null, { timeout: 15000 });
  await page.click('#questline-open');
  await page.waitForSelector('#ql-list .qn-line', { timeout: 20000 });
  // Two Prapor lines with at least 3 steps to work with.
  const [a, b] = await page.evaluate(() => [...document.querySelectorAll('#ql-list .qn-line')]
    .filter((l) => l.querySelectorAll('.qn-dots i').length >= 3 && l.querySelector('.qn-next .qn-done'))
    .slice(0, 2).map((l) => l.dataset.line));

  await check('window lists lines by trader with a next step each', async () => {
    const r = await page.evaluate(() => ({
      traders: document.querySelectorAll('#ql-list .qn-trader').length,
      lines: document.querySelectorAll('#ql-list .qn-line').length,
      nexts: document.querySelectorAll('#ql-list .qn-next').length,
      graph: Boolean(document.querySelector('#ql-graph, #ql-view-graph')),
    }));
    if (r.traders < 5 || r.lines < 30 || r.nexts < 30) throw new Error(JSON.stringify(r));
    if (r.graph) throw new Error('graph view still present');
    if (!a || !b) throw new Error('no suitable lines');
  });

  await check('Done moves the line to its next step and tracks it', async () => {
    const before = await lineInfo(a);
    await page.click(`${lineSel(a)} .qn-next .qn-done`);
    await page.waitForFunction((sel) => /^1\//.test(document.querySelector(sel + ' .qn-count').textContent), lineSel(a), { timeout: 3000 });
    const after = await lineInfo(a);
    if (after.next === before.next) throw new Error(`next step didn't move: ${after.next}`);
    if (after.track !== 'Tracking') throw new Error(`next step not tracked: ${after.track}`);
    if (!/started/.test(after.cls)) throw new Error('line not marked started');
  });

  await check('Track toggles a quest on and off', async () => {
    await page.click(`${lineSel(b)} .qn-next .qn-track`);
    if ((await lineInfo(b)).track !== 'Tracking') throw new Error('not tracking');
    await page.click(`${lineSel(b)} .qn-next .qn-track`);
    if ((await lineInfo(b)).track !== 'Track') throw new Error('still tracking');
  });

  await check('opening a line lists its steps instead of the Next row', async () => {
    await page.click(`${lineSel(b)} .qn-line-head`);
    const r = await lineInfo(b);
    if (r.steps < 3 || r.next !== null) throw new Error(JSON.stringify(r));
    await shot('quest-lines-open');
  });

  await check('ticking a step marks it done, ticking again undoes it', async () => {
    await page.click(`${lineSel(b)} .qn-step:nth-child(1) .qn-tick`);
    await page.waitForFunction((sel) => document.querySelector(sel + ' .qn-step:nth-child(1)').classList.contains('done'), lineSel(b), { timeout: 3000 });
    await page.click(`${lineSel(b)} .qn-step:nth-child(1) .qn-tick`);
    await page.waitForFunction((sel) => !document.querySelector(sel + ' .qn-step:nth-child(1)').classList.contains('done'), lineSel(b), { timeout: 3000 });
  });

  await check('Skip marks a step skipped', async () => {
    await page.hover(`${lineSel(b)} .qn-step:nth-child(3)`);
    await page.click(`${lineSel(b)} .qn-step:nth-child(3) [data-skip]`);
    await page.waitForFunction((sel) => {
      const s = document.querySelector(sel + ' .qn-step:nth-child(3)');
      return s.classList.contains('skip') && /Skipped/.test(s.textContent);
    }, lineSel(b), { timeout: 3000 });
  });

  await check('"In progress" shows only started lines', async () => {
    await page.click('[data-ql-filter="active"]');
    const r = await page.evaluate(() => [...document.querySelectorAll('#ql-list .qn-line')].map((l) => l.className));
    if (!r.length || r.some((c) => !/started|finished/.test(c))) throw new Error(JSON.stringify(r));
  });

  await check('finishing a whole line moves it to "Finished"', async () => {
    await page.click('[data-ql-filter="todo"]');
    await page.click(`${lineSel(a)} .qn-line-head`);
    await page.click(`${lineSel(a)} [data-line-done]`);
    await page.waitForFunction((sel) => !document.querySelector(sel), lineSel(a), { timeout: 5000 });
    await page.click('[data-ql-filter="done"]');
    await page.waitForSelector(lineSel(a), { timeout: 3000 });
    const r = await page.evaluate(() => document.querySelector('#ql-count').textContent);
    if (!/1 finished/.test(r)) throw new Error(r);
  });

  await check('search finds a line and opens it, whatever the filter', async () => {
    await page.fill('#ql-q', 'punisher');
    await page.waitForFunction(() => {
      const lines = document.querySelectorAll('#ql-list .qn-line');
      return lines.length === 1 && lines[0].querySelectorAll('.qn-step').length >= 6;
    }, null, { timeout: 3000 });
    const dimmed = await page.evaluate(() => document.querySelector('#questline-dialog .qn-tools').classList.contains('searching'));
    if (!dimmed) throw new Error('filter not shown as on hold');
    await shot('quest-lines-search');
  });

  await check('Esc clears the search, then closes the window', async () => {
    await page.focus('#ql-q');
    await page.keyboard.press('Escape');
    if (await page.inputValue('#ql-q')) throw new Error('search not cleared');
    await page.keyboard.press('Escape');
    if (await page.evaluate(() => document.querySelector('#questline-dialog').open)) throw new Error('still open');
  });

  log(failures.length ? `${failures.length} check(s) failed` : 'all quest line checks passed');
}
