// Walks through the main features. Run with: node tools/check-site.mjs --script=tools/e2e/smoke.mjs
// Screenshots land in .tmp/ (map-customs.png, key-card.png, settings.png, library.png, quest-card.png).
export default async function smoke(page, { shot, log }) {
  const errors = [];
  const step = async (name, fn) => {
    try { await fn(); log(`ok   ${name}`); } catch (e) { errors.push(name); log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
  };

  await step('switch to Customs', async () => {
    const id = await page.evaluate(() => [...document.querySelectorAll('#map-select option')].find((o) => o.textContent.startsWith('Customs')).value);
    await page.selectOption('#map-select', id);
    await page.waitForFunction(() => /Customs/.test(document.querySelector('#st-map').textContent), null, { timeout: 15000 });
    await page.waitForTimeout(1500);
  });

  await step('position from a screenshot name', async () => {
    // A real Tarkov screenshot name: date[time]_x, y, z_qx, qy, qz, qw_zoom (0).png
    await page.evaluate(() => window.__aquamapApi.positionFromScreenshotName('2026-12-07[20-15]_-310.5, 1.2, -170.3_0.0, 0.7, 0.0, 0.7_12.34 (0).png'));
    await page.waitForFunction(() => /Position: -?\d/.test(document.querySelector('#st-pos').textContent), null, { timeout: 5000 });
    await shot('map-customs');
  });

  await step('key card from a locked door', async () => {
    const opened = await page.evaluate(() => {
      const m = (window.__view.markerCache || []).find((x) => x.group === 'lock' && x.keyId);
      if (!m) return false;
      window.__view.onMarkerClick(m);
      return true;
    });
    if (!opened) throw new Error('no lock marker');
    await page.waitForFunction(() => /How to get it|Where it's used/.test(document.querySelector('#info-card').textContent), null, { timeout: 15000 });
    await shot('key-card');
  });

  await step('settings dialog', async () => {
    await page.click('#btn-settings');
    await page.waitForFunction(() => document.querySelector('#set-hideout-levels select'), null, { timeout: 15000 });
    await shot('settings');
    await page.click('#settings-close');
  });

  await step('library panel + keys tab', async () => {
    await page.click('#btn-library');
    const frame = await (await page.waitForSelector('#library-panel iframe')).contentFrame();
    await frame.waitForFunction(() => document.querySelectorAll('#list-host tr').length > 5, null, { timeout: 45000 });
    await shot('library');
    await frame.evaluate(() => [...document.querySelectorAll('#tabs button')].find((b) => /Keys/.test(b.textContent)).click());
    await frame.waitForFunction(() => document.querySelectorAll('#list-host tr').length > 5, null, { timeout: 45000 });
    await frame.evaluate(() => document.querySelector('#list-host tbody tr').click());
    await frame.waitForFunction(() => /Where it's used|How to get it/.test(document.querySelector('#detail').textContent), null, { timeout: 15000 });
    await shot('library-key');
    await page.click('.library-panel-close');
  });

  await step('quest card', async () => {
    await page.evaluate(() => document.querySelector('.quest-row .quest-detail-btn, .quest-row button')?.click());
    await page.waitForTimeout(800);
    const btn = await page.$('#quest-list button');
    if (!btn) throw new Error('no quest row button');
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('#quest-list button')].find((x) => x.textContent.trim() === 'Details');
      if (b) b.click();
    });
    await page.waitForTimeout(800);
    await shot('quest-card');
  });

  log(errors.length ? `${errors.length} step(s) failed: ${errors.join(', ')}` : 'all steps passed');
}
