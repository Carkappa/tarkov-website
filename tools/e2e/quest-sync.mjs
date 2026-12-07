// Quest sync from the game's notification logs: a made-up Logs folder (OPFS) with two game sessions,
// PVP and PVE in the same session, your own skips, filling in earlier quests, live notifications,
// a new wipe / prestige, "Clear all quests" and the pause switch.
// Run with: node tools/check-site.mjs --script=tools/e2e/quest-sync.mjs

const Q = {
  debut: '5936d90786f7742b1420ba5b',
  cans: '657315df034d76585f032e01',          // Shooting Cans
  search: '5fd9fad9c1ce6b1a3b486d00',        // Search Mission
  firstInLine: '657315ddab5a49b71f098853',
  delivery: '59674eb386f774539f14813a',      // Delivery From the Past
  background: '5936da9e86f7742d65037edf',    // Background Check
  punisher1: '59c512ad86f7741f0d09de9b',
  punisher2: '59c50a9e86f7745fef66f4ff',
  punisher3: '59c50c8886f7745fed3193bf',     // requires Part 2 completed, which requires Part 1
  postman1: '59675ea386f77414b32bded2',
  postman2: '596760e186f7741e11214d58',      // only requires Part 1 *accepted*
};

export default async function questSync(page, { shot, log }) {
  const failures = [];
  const check = async (name, fn) => {
    try { await fn(); log(`ok   ${name}`); } catch (e) { failures.push(name); log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
  };
  page.on('dialog', (d) => d.accept());   // the "Clear all quests?" confirm

  await page.waitForFunction(() => window.__quest && window.__quest.dump && window.__quest.byMode, null, { timeout: 20000 });

  // Helpers in the page: build sessions and notification text like the game writes them.
  const injectHelpers = () => page.evaluate((Q) => {
    const pad = (n, l = 2) => String(n).padStart(l, '0');
    const VER = '1.3.5.1.48982';
    const stamp = (ms) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
    };
    const dirStamp = (ms) => {
      const d = new Date(ms);
      return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}_${d.getHours()}-${pad(d.getMinutes())}-${pad(d.getSeconds())}_${VER}`;
    };
    let seq = 0;
    const hex = () => (Date.now().toString(16) + (++seq).toString(16).padStart(6, '0') + 'a'.repeat(24)).slice(0, 24);
    const TYPE = { started: [10, 'description'], completed: [12, 'successMessageText'], failed: [11, 'failMessageText'] };
    const note = (status, id, ms) => {
      const [type, suffix] = TYPE[status];
      const body = {
        type: 'new_message', eventId: hex(), dialogId: '54cb50c76803fa8b248b4571',
        message: { _id: hex(), uid: '54cb50c76803fa8b248b4571', type, dt: Math.floor(ms / 1000), text: 'quest started',
          templateId: `${id} ${suffix}`, hasRewards: false, maxStorageTime: 604800 },
      };
      return `${stamp(ms)}|${VER}|Info|push-notifications|Got notification | ChatMessageReceived\n${JSON.stringify(body, null, 2)}\n`
        + `${stamp(ms)}|${VER}|Info|push-notifications|NotificationMessageProcessor.ProcessMessage | Received notification: Type: ChatMessageReceived\n`;
    };
    const modeLine = (mode, ms) => `${stamp(ms)}|${VER}|Info|application|Session mode: ${mode}\n`;
    async function logsDir() {
      const root = await navigator.storage.getDirectory();
      return (await root.getDirectoryHandle('Escape from Tarkov', { create: true })).getDirectoryHandle('Logs', { create: true });
    }
    async function writeFile(session, kind, text, append) {
      const dir = await (await logsDir()).getDirectoryHandle(`log_${session}`, { create: true });
      const fh = await dir.getFileHandle(`${session} ${kind}_000.log`, { create: true });
      const size = append ? (await fh.getFile()).size : 0;
      const w = await fh.createWritable({ keepExistingData: Boolean(append) });
      if (append) await w.seek(size);
      await w.write(text);
      await w.close();
    }
    window.__qs = { Q, note, modeLine, dirStamp, writeFile, logsDir };
  }, Q);
  await injectHelpers();

  const now = Date.now();
  const A = now - 2 * 24 * 3600e3;   // older session: PVP
  const B = now - 3600e3;            // newest session: PVE, then PVP
  const sessions = await page.evaluate(async ({ A, B }) => {
    const { Q, note, modeLine, dirStamp, writeFile } = window.__qs;
    const root = await navigator.storage.getDirectory();
    for await (const name of root.keys()) await root.removeEntry(name, { recursive: true });
    const sa = dirStamp(A);
    const sb = dirStamp(B);
    const s = 1000;
    await writeFile(sa, 'application', modeLine('Regular', A + 5 * s));
    await writeFile(sa, 'push-notifications', [
      note('started', Q.debut, A + 60 * s), note('completed', Q.debut, A + 600 * s),
      note('started', Q.cans, A + 601 * s), note('completed', Q.cans, A + 900 * s),
      note('started', Q.punisher3, A + 1000 * s), note('started', Q.postman2, A + 1100 * s),
    ].join(''));
    await writeFile(sb, 'application', modeLine('Pve', B + 5 * s) + modeLine('Regular', B + 1200 * s));
    await writeFile(sb, 'push-notifications', [
      note('started', Q.firstInLine, B + 60 * s), note('completed', Q.delivery, B + 120 * s),
      note('started', Q.search, B + 1300 * s), note('failed', Q.search, B + 1400 * s),
      note('started', Q.background, B + 1500 * s),
    ].join(''));
    // You skipped Shooting Cans yourself (PVP) before connecting: the logs must not undo that.
    window.__quest.byMode.regular.ignored.add(Q.cans);
    window.__lastState = null;
    window.__aquamapApi.onState((st) => { window.__lastState = st; });
    const r = await window.__aquamapApi.connectFolderHandle('logs', await window.__qs.logsDir());
    return { sa, sb, r };
  }, { A, B });
  log(`     sessions ${sessions.sa} / ${sessions.sb}`);

  const pvp = () => page.evaluate(() => {
    const p = window.__quest.byMode.regular;
    return { checked: [...p.checked], done: [...p.done], ignored: [...p.ignored], skip: [...p.doneSkip] };
  });

  await check('logs read: PVP detected and quest messages from both sessions', async () => {
    if (!sessions.r || !sessions.r.ok) throw new Error(JSON.stringify(sessions.r));
    await page.waitForFunction(() => {
      const s = window.__lastState;
      return s && s.gameMode === 'regular' && s.questLogProgress && s.questLogProgress.count >= 11
        && window.__quest.progressMode === 'regular';
    }, null, { timeout: 20000 });
    const p = await page.evaluate(() => window.__lastState.questLogProgress);
    log(`     ${p.count} messages, ${p.info.sessions} sessions, modes ${Object.keys(p.modes).join(', ')}`);
    if (!p.modes.regular || !p.modes.pve) throw new Error('modes missing');
  });

  await check('PVP: started -> tracked, completed -> Done, failed -> Skipped', async () => {
    await page.waitForFunction((Q) => window.__quest.byMode.regular.done.has(Q.debut), Q, { timeout: 8000 });
    const p = await pvp();
    const bad = [];
    for (const id of [Q.punisher3, Q.postman2]) if (!p.checked.includes(id)) bad.push(`not tracked ${id}`);
    if (!p.done.includes(Q.debut)) bad.push('Debut not done');
    if (!p.ignored.includes(Q.search) || p.checked.includes(Q.search)) bad.push('Search Mission not skipped');
    if (p.checked.includes(Q.debut)) bad.push('Debut still tracked');
    if (bad.length) throw new Error(bad.join('; '));
  });

  await check('the newest session switches PVE -> PVP: each message lands in its own mode', async () => {
    const r = await page.evaluate((Q) => {
      const pve = window.__quest.byMode.pve;
      const pvp = window.__quest.byMode.regular;
      return {
        pveTracked: pve.checked.has(Q.firstInLine), pveDone: pve.done.has(Q.delivery),
        pvpHasPve: pvp.checked.has(Q.firstInLine) || pvp.done.has(Q.delivery),
        pveHasPvp: pve.checked.has(Q.background) || pve.ignored.has(Q.search),
        pvpBackground: pvp.checked.has(Q.background),
      };
    }, Q);
    if (!r.pveTracked || !r.pveDone || r.pvpHasPve || r.pveHasPvp || !r.pvpBackground) throw new Error(JSON.stringify(r));
  });

  await check('a quest you skipped yourself stays skipped', async () => {
    const p = await pvp();
    if (!p.ignored.includes(Q.cans) || p.done.includes(Q.cans)) throw new Error(JSON.stringify({ ignored: p.ignored.includes(Q.cans), done: p.done.includes(Q.cans) }));
  });

  await check('earlier quests are filled in (only "must be completed" requirements)', async () => {
    const p = await pvp();
    const r = { p1: p.done.includes(Q.punisher1), p2: p.done.includes(Q.punisher2), postman1: p.done.includes(Q.postman1) };
    if (!r.p1 || !r.p2 || r.postman1) throw new Error(JSON.stringify(r));
    const notice = await page.$eval('#quest-notice', (e) => e.textContent);
    log(`     notice: ${notice}`);
  });

  await check('Settings shows the sync switch and what was read', async () => {
    await page.click('#btn-settings');
    await page.waitForFunction(() => /Last read .* PVP: \d+ done, \d+ in progress/.test(document.querySelector('#set-log-state').textContent), null, { timeout: 5000 });
    const r = await page.evaluate(() => ({ on: document.querySelector('#set-log-sync').checked, text: document.querySelector('#set-log-state').textContent }));
    log(`     ${r.text}`);
    if (!r.on) throw new Error('switch off');
    await page.evaluate(() => document.querySelector('#set-log-sync').scrollIntoView({ block: 'center' }));
    await shot('quest-sync-settings');
  });

  await check('Read again reads every session again', async () => {
    const before = await page.evaluate(() => window.__lastState.questLogProgress.at);
    await page.click('#set-log-refresh');
    await page.waitForFunction((b) => window.__lastState.questLogProgress.at > b && !document.querySelector('#set-log-refresh').disabled, before, { timeout: 10000 });
    await page.click('#settings-close');
  });

  await check('a quest handed in while the page is open: Done right away, with a message', async () => {
    await page.evaluate(async ({ sb, at }) => {
      const { Q, note, writeFile } = window.__qs;
      await writeFile(sb, 'push-notifications', note('completed', Q.background, at), true);
    }, { sb: sessions.sb, at: Date.now() - 10 * 60e3 });
    await page.waitForFunction((Q) => window.__quest.byMode.regular.done.has(Q.background), Q, { timeout: 8000 });
    const r = await page.evaluate((Q) => ({
      tracked: window.__quest.byMode.regular.checked.has(Q.background),
      notice: document.querySelector('#quest-notice').textContent,
      shown: !document.querySelector('#quest-notice').classList.contains('hidden'),
    }), Q);
    log(`     notice: ${r.notice}`);
    if (r.tracked || !r.shown || !/Completed: Background Check/.test(r.notice)) throw new Error(JSON.stringify(r));
  });

  await check('new wipe: a completed quest accepted again asks, then only newer messages count', async () => {
    await page.evaluate(async ({ sb, at }) => {
      const { Q, note, writeFile } = window.__qs;
      await writeFile(sb, 'push-notifications', note('started', Q.debut, at), true);
    }, { sb: sessions.sb, at: Date.now() });
    await page.waitForFunction(() => document.querySelector('#prestige-dialog').open, null, { timeout: 10000 });
    const r = await page.evaluate(() => ({
      title: document.querySelector('#prestige-title').textContent,
      text: document.querySelector('#prestige-text').textContent,
      time: document.querySelector('#prestige-time').value,
    }));
    log(`     ${r.title} | ${r.time}`);
    if (!/New wipe or prestige in PVP/.test(r.title) || !/Debut was accepted again/.test(r.text) || !r.time) throw new Error(JSON.stringify(r));
    await shot('quest-sync-wipe');
    await page.click('#prestige-dialog button[value="cutoff"]');
    await page.waitForFunction((Q) => {
      const p = window.__quest.byMode.regular;
      return p.checked.has(Q.debut) && !p.done.has(Q.debut) && !p.done.has(Q.punisher1);
    }, Q, { timeout: 8000 });
    const after = await page.evaluate((Q) => {
      const p = window.__quest.byMode.regular;
      const pve = window.__quest.byMode.pve;
      return { checked: p.checked.size, done: p.done.size, ignored: p.ignored.size, pveKept: pve.checked.has(Q.firstInLine) };
    }, Q);
    if (after.checked !== 1 || after.done || after.ignored || !after.pveKept) throw new Error(JSON.stringify(after));
  });

  await check('the same wipe is not asked about again after a reload', async () => {
    await page.waitForTimeout(700);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__quest && window.__quest.dump && window.__aquamapApi, null, { timeout: 20000 });
    await injectHelpers();
    await page.evaluate(async () => {
      window.__lastState = await window.__aquamapApi.getState();
      window.__aquamapApi.onState((st) => { window.__lastState = st; });
    });
    await page.waitForFunction(() => /^Last read/.test(document.querySelector('#set-log-state').textContent) && window.__quest.progressMode === 'regular', null, { timeout: 20000 });
    await page.waitForTimeout(2500);
    const r = await page.evaluate((Q) => ({
      open: document.querySelector('#prestige-dialog').open,
      debut: window.__quest.byMode.regular.checked.has(Q.debut),
      oldDone: window.__quest.byMode.regular.done.has(Q.punisher1),
    }), Q);
    if (r.open || !r.debut || r.oldDone) throw new Error(JSON.stringify(r));
  });

  await check('Clear all quests: older log entries stop counting for that mode', async () => {
    await page.click('#btn-settings');
    await page.click('#quest-reset');
    await page.click('#settings-close');
    await page.waitForTimeout(1500);
    const r = await page.evaluate(() => ({
      tracked: window.__quest.byMode.regular.checked.size,
      cutoff: (window.__lastState.config.questLogCutoff || {}).regular,
      pve: window.__quest.byMode.pve.checked.size,
    }));
    if (r.tracked || !(r.cutoff > Date.now() - 60e3) || !r.pve) throw new Error(JSON.stringify(r));
  });

  await check('paused: new messages wait; switching it back on applies them', async () => {
    await page.click('#btn-settings');
    await page.click('#set-log-sync');
    await page.evaluate(async ({ sb, at }) => {
      const { Q, note, writeFile } = window.__qs;
      await writeFile(sb, 'push-notifications', note('started', Q.search, at), true);
    }, { sb: sessions.sb, at: Date.now() });
    await page.waitForFunction((Q) => (window.__lastState.questLogProgress.modes.regular.checked || []).includes(Q.search), Q, { timeout: 8000 });
    await page.waitForTimeout(400);
    const paused = await page.evaluate((Q) => ({
      tracked: window.__quest.byMode.regular.checked.has(Q.search),
      state: document.querySelector('#set-log-state').textContent,
    }), Q);
    if (paused.tracked || !/^Paused/.test(paused.state)) throw new Error(JSON.stringify(paused));
    await page.click('#set-log-sync');
    await page.waitForFunction((Q) => window.__quest.byMode.regular.checked.has(Q.search), Q, { timeout: 8000 });
    await page.click('#settings-close');
  });

  log(failures.length ? `${failures.length} check(s) failed` : 'all quest sync checks passed');
}
