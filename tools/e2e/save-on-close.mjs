// Quest marks survive closing the tab right after a click (saves wait 0.4 s; leaving the page writes them at once).
// Run with: node tools/check-site.mjs --script=tools/e2e/save-on-close.mjs

export default async function saveOnClose(page, { log }) {
  const failures = [];
  const check = async (name, fn) => {
    try { await fn(); log(`ok   ${name}`); } catch (e) { failures.push(name); log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
  };
  const ready = () => page.waitForFunction(() => document.querySelectorAll('#quest-list .quest-row').length > 0 && window.__quest && window.__quest.byMode, null, { timeout: 20000 });

  await ready();

  await check('a quest tracked just before a reload is still tracked', async () => {
    const id = await page.evaluate(() => {
      const row = document.querySelector('#quest-list .quest-row:not(.checked)');
      row.querySelector('.qr-track').click();
      return row.dataset.id || [...window.__quest.checked][0];
    });
    const tracked = await page.evaluate(() => [...window.__quest.checked]);
    await page.reload({ waitUntil: 'load' });   // well inside the 0.4 s save delay
    await ready();
    const after = await page.evaluate(() => [...window.__quest.checked]);
    log(`     tracked ${tracked.join(', ')} -> after reload ${after.join(', ')}`);
    if (!tracked.length || tracked.some((x) => !after.includes(x))) throw new Error(`lost: ${tracked.filter((x) => !after.includes(x))}`);
    if (!id) throw new Error('no quest id');
  });

  await check('a quest marked Done just before a reload is still done', async () => {
    const id = await page.evaluate(() => {
      const row = document.querySelector('#quest-list .quest-row');
      row.querySelector('.qr-done').click();
      return [...window.__questLine.done];
    });
    await page.reload({ waitUntil: 'load' });
    await ready();
    const after = await page.evaluate(() => [...window.__questLine.done]);
    if (!id.length || id.some((x) => !after.includes(x))) throw new Error(`before ${id.length}, after ${after.length}`);
  });

  log(failures.length ? `${failures.length} check(s) failed` : 'all save-on-close checks passed');
}
