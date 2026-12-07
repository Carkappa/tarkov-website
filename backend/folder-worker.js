// Polls the game's Screenshots and Logs folders (File System Access handles) in a worker.
//
// A worker instead of the page: Chrome slows timers in background tabs to once a minute,
// and the tab *is* in the background while you play. Worker timers keep running.
//
// Ports of upstream src/screenshot-watcher.js and src/log-watcher.js (fs -> directory handles),
// plus the "which mode am I playing" scan from main.js (detectGameModeUncached).
//
// In:  {type:'watch', kind, handle, autoDelete?} | {type:'unwatch', kind} | {type:'auto-delete', on}
//      {type:'detect-mode', id} | {type:'quest-rescan', id}
// Out: {type:'status', kind, status} | {type:'position', pos} | {type:'log-event', ev}
//      {type:'mode', id, mode, detail}
//      {type:'quest-events', events, reset?, info?, live?, id?}  (quest notifications, see lib/quest-events.js)
import { parseScreenshotFilename, parseLogLine } from './lib/parsers.js';
import { SESSION_DIR_RE } from './lib/constants.js';
import { resolveModeSignals } from './lib/game-mode.js';
import { parseQuestEvents, modeTimelineFromText, modeFromBackendText, modeAt } from './lib/quest-events.js';

const SHOT_POLL_MS = 1000;
const LOG_POLL_MS = 700;
const SESSION_RESCAN_MS = 5000;
const BACKFILL_BYTES = 2 * 1024 * 1024;
const SYNC_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_READ = 512 * 1024;
const APP_LOG_RE = / application_\d+\.log$/i;

const post = (msg) => self.postMessage(msg);

// ---------------------------------------------------------------------------
// Screenshots
// ---------------------------------------------------------------------------
const shots = { handle: null, timer: null, seen: new Set(), autoDelete: false, busy: false, deleteQueue: new Map() };

async function listPngs(dir) {
  const names = [];
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'file' && name.toLowerCase().endsWith('.png')) names.push(name);
  }
  return names;
}

async function scanShots(initial) {
  if (shots.busy || !shots.handle) return;
  shots.busy = true;
  try {
    const names = await listPngs(shots.handle);
    const fresh = [];
    for (const name of names) {
      if (shots.seen.has(name)) continue;
      shots.seen.add(name);
      if (!initial) fresh.push(name);
    }
    // Several new files in one poll: newest last (names start with a timestamp).
    fresh.sort();
    for (const name of fresh) {
      const parsed = parseScreenshotFilename(name);
      if (!parsed) continue;
      post({ type: 'position', pos: { ...parsed, at: Date.now() } });
      if (shots.autoDelete) shots.deleteQueue.set(name, Date.now() + 3000);
    }
    // Keep the seen set bounded to what's actually in the folder.
    if (shots.seen.size > names.length + 500) shots.seen = new Set(names);
    await flushDeletes();
  } catch (e) {
    post({ type: 'status', kind: 'screenshots', status: { state: 'error', name: shots.handle.name, error: String((e && e.message) || e) } });
  } finally {
    shots.busy = false;
  }
}

// Deleting right away can race the game still writing the file: wait a few seconds.
async function flushDeletes() {
  const now = Date.now();
  for (const [name, at] of shots.deleteQueue) {
    if (at > now) continue;
    shots.deleteQueue.delete(name);
    try { await shots.handle.removeEntry(name); } catch { /* no write permission or still in use */ }
  }
}

async function watchShots(handle, autoDelete) {
  unwatchShots();
  shots.handle = handle;
  shots.autoDelete = !!autoDelete;
  shots.seen = new Set();
  await scanShots(true);
  shots.timer = setInterval(() => scanShots(false), SHOT_POLL_MS);
  post({ type: 'status', kind: 'screenshots', status: { state: 'watching', name: handle.name } });
}

function unwatchShots() {
  clearInterval(shots.timer);
  Object.assign(shots, { handle: null, timer: null, seen: new Set(), deleteQueue: new Map() });
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------
const logs = {
  handle: null, timer: null, busy: false,
  sessions: [], sessionsAt: 0,
  current: null,          // { name, handle, version, timestamp }
  tails: new Map(),       // file name -> { handle, pos, rest, decoder }
  sawMapEvent: false,
  needSync: false,
};

function sessionTime(name) {
  const m = String(name || '').match(SESSION_DIR_RE);
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m[1].split(/[._-]/).map(Number);
  return { timestamp: Date.UTC(y, mo - 1, d, h, mi, se), version: m[2] };
}

async function listSessions(root) {
  const out = [];
  for await (const [name, h] of root.entries()) {
    if (h.kind !== 'directory') continue;
    const t = sessionTime(name);
    if (t) out.push({ name, handle: h, ...t });
  }
  out.sort((a, b) => b.timestamp - a.timestamp || b.name.localeCompare(a.name));
  return out;
}

async function appLogs(dir) {
  const files = [];
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'file' && APP_LOG_RE.test(name)) files.push({ name, handle: h });
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

function handleLine(line) {
  const ev = parseLogLine(line);
  if (!ev) return;
  if ((ev.type === 'scene-preset' || ev.type === 'network-game-create') && ev.raidCode) logs.sawMapEvent = true;
  post({ type: 'log-event', ev });
}

async function openSession(session, backfill) {
  logs.tails = new Map();
  for (const f of await appLogs(session.handle)) {
    const file = await f.handle.getFile();
    const pos = backfill ? Math.max(0, file.size - BACKFILL_BYTES) : file.size;
    logs.tails.set(f.name, { handle: f.handle, pos, rest: '', decoder: new TextDecoder('utf-8') });
  }
}

async function openMissing(session) {
  let added = false;
  for (const f of await appLogs(session.handle)) {
    if (logs.tails.has(f.name)) continue;
    // A new log file inside the current session: read it from the start.
    logs.tails.set(f.name, { handle: f.handle, pos: 0, rest: '', decoder: new TextDecoder('utf-8') });
    added = true;
  }
  return added;
}

async function readTails() {
  for (const t of logs.tails.values()) {
    const file = await t.handle.getFile();
    if (file.size < t.pos) { t.pos = 0; t.rest = ''; t.decoder = new TextDecoder('utf-8'); }
    if (file.size <= t.pos) continue;
    const end = Math.min(file.size, t.pos + MAX_READ);
    const buf = await file.slice(t.pos, end).arrayBuffer();
    t.pos = end;
    const text = t.rest + t.decoder.decode(buf, { stream: true });
    const lines = text.split('\n');
    t.rest = lines.pop();
    for (const line of lines) if (line.trim()) handleLine(line);
  }
}

// After switching to a session whose backfill had no map line: find the last map loaded.
async function syncLastMap(session) {
  let best = null;
  for (const f of await appLogs(session.handle)) {
    const file = await f.handle.getFile();
    const from = Math.max(0, file.size - SYNC_SCAN_BYTES);
    const text = new TextDecoder('utf-8').decode(await file.slice(from).arrayBuffer());
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const ev = parseLogLine(lines[i]);
      if (!ev || (ev.type !== 'scene-preset' && ev.type !== 'network-game-create')) continue;
      if (ev.raidCode && (!best || (ev.ts || 0) >= (best.ts || 0))) best = ev;
      break;
    }
  }
  if (best) post({ type: 'log-event', ev: best });
}

async function scanLogs() {
  if (logs.busy || !logs.handle) return;
  logs.busy = true;
  try {
    const now = Date.now();
    if (!logs.current || now - logs.sessionsAt > SESSION_RESCAN_MS) {
      logs.sessions = await listSessions(logs.handle);
      logs.sessionsAt = now;
    }
    const latest = logs.sessions[0];
    if (!latest) {
      if (logs.current) logs.current = null;
      post({ type: 'status', kind: 'logs', status: { state: 'watching', name: logs.handle.name, session: null, note: 'No game sessions in this folder yet' } });
      return;
    }
    if (!logs.current || logs.current.name !== latest.name) {
      logs.current = latest;
      await openSession(latest, true);
      logs.sawMapEvent = false;
      logs.needSync = true;
      post({ type: 'status', kind: 'logs', status: { state: 'watching', name: logs.handle.name, session: latest.name, version: latest.version } });
    }
    if (await openMissing(logs.current)) { logs.needSync = true; logs.sawMapEvent = false; }
    await readTails();
    if (logs.needSync) {
      logs.needSync = false;
      if (!logs.sawMapEvent) await syncLastMap(logs.current);
    }
    if (!qlog.started) {
      qlog.started = true;
      runQuestHistory(null);
    }
    await tailQuestNotes();
  } catch (e) {
    post({ type: 'status', kind: 'logs', status: { state: 'error', name: logs.handle && logs.handle.name, error: String((e && e.message) || e) } });
  } finally {
    logs.busy = false;
  }
}

async function watchLogs(handle) {
  unwatchLogs();
  logs.handle = handle;
  await scanLogs();
  logs.timer = setInterval(scanLogs, LOG_POLL_MS);
}

function unwatchLogs() {
  clearInterval(logs.timer);
  Object.assign(logs, { handle: null, timer: null, sessions: [], sessionsAt: 0, current: null, tails: new Map() });
  resetQuestLog();
}

// ---------------------------------------------------------------------------
// Quest notifications (push-notifications_*.log): history on connect, then the current session live.
// Port of upstream src/quest-events.js scanLogRoot + src/quest-log-watcher.js.
// ---------------------------------------------------------------------------
const QUEST_FILE_CAP = 8 * 1024 * 1024;        // per notification file: its last 8 MB
const QUEST_TOTAL_CAP = 96 * 1024 * 1024;      // all sessions together, newest first
const QUEST_LIVE_CAP = 4 * 1024 * 1024;        // one live read
const QUEST_CARRY = 8 * 1024;                  // text kept from the last live read: a message cut in half
const QUEST_MAX_SESSIONS = 300;
const MODE_HEAD = 2 * 1024 * 1024;
const MODE_TAIL = 2 * 1024 * 1024;

const qlog = {
  gen: 0,                // bumped on unwatch: a scan still running for the old folder throws its result away
  started: false,
  ready: false,          // history read: live reads may start
  scanning: null,        // promise of the running history scan
  seen: new Set(),       // event ids already sent
  live: null,            // { session, file: {name, handle}, pos, carry, decoder, lookedAt }
  timelines: new Map(),  // session name -> { key, timeline }
};

function resetQuestLog() {
  Object.assign(qlog, { gen: qlog.gen + 1, started: false, ready: false, scanning: null, seen: new Set(), live: null, timelines: new Map() });
}

async function notificationFiles(dir) {
  const push = [];
  const out = [];
  for await (const [name, h] of dir.entries()) {
    if (h.kind !== 'file') continue;
    if (/push-notifications_\d+\.log$/i.test(name)) push.push({ name, handle: h });
    else if (/output_\d+\.log$/i.test(name)) out.push({ name, handle: h });
  }
  // output_*.log repeats the same notifications: only read it when there's no push-notifications log.
  return (push.length ? push : out).sort((a, b) => a.name.localeCompare(b.name));
}

async function readText(file, from, to) {
  return new TextDecoder('utf-8').decode(await file.slice(from, to).arrayBuffer());
}

/** When was which mode played in this session ("Session mode:" lines; game server host as fallback). */
async function sessionTimeline(session) {
  const files = [];
  for await (const [name, h] of session.handle.entries()) {
    if (h.kind === 'file' && /(application|backend)_\d+\.log$/i.test(name)) files.push({ name, file: await h.getFile() });
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  const key = files.map((f) => `${f.name}:${f.file.size}`).join('|');
  const hit = qlog.timelines.get(session.name);
  if (hit && hit.key === key) return hit.timeline;
  let timeline = [];
  for (const f of files.filter((x) => /application_\d+\.log$/i.test(x.name))) {
    const size = f.file.size;
    const text = size <= MODE_HEAD + MODE_TAIL
      ? await readText(f.file, 0, size)
      : `${await readText(f.file, 0, MODE_HEAD)}\n${await readText(f.file, size - MODE_TAIL, size)}`;
    timeline.push(...modeTimelineFromText(text));
  }
  timeline.sort((a, b) => a.ts - b.ts);
  if (!timeline.length) {
    for (const f of files.filter((x) => /backend_\d+\.log$/i.test(x.name))) {
      const mode = modeFromBackendText(await readText(f.file, 0, Math.min(f.file.size, 512 * 1024)));
      if (mode) { timeline = [{ ts: 0, mode }]; break; }
    }
  }
  if (qlog.timelines.size > 64) qlog.timelines.clear();
  qlog.timelines.set(session.name, { key, timeline });
  return timeline;
}

/** Every session the game kept, newest first, within the byte budget. */
async function scanQuestHistory(root) {
  const sessions = (await listSessions(root)).slice(0, QUEST_MAX_SESSIONS);
  const seen = new Set();
  const events = [];
  const info = { sessions: sessions.length, read: 0, skipped: 0, cutFiles: 0, truncated: 0, badJson: 0, at: Date.now() };
  let budget = QUEST_TOTAL_CAP;
  for (let rank = 0; rank < sessions.length; rank++) {
    if (budget <= 0) { info.skipped = sessions.length - rank; break; }
    const s = sessions[rank];
    const files = await notificationFiles(s.handle);
    if (!files.length) continue;
    info.read++;
    let timeline = null;
    for (const f of files) {
      const file = await f.handle.getFile();
      const cap = Math.min(QUEST_FILE_CAP, budget);
      const from = Math.max(0, file.size - cap);
      let text = await readText(file, from, file.size);
      budget -= file.size - from;
      if (from > 0) { info.cutFiles++; text = text.slice(text.indexOf('\n') + 1); }
      const stats = { truncated: 0, badJson: 0 };
      const found = parseQuestEvents(text, { seen, stats });
      info.truncated += stats.truncated;
      info.badJson += stats.badJson;
      if (!found.length) continue;
      if (!timeline) timeline = await sessionTimeline(s);
      for (const ev of found) events.push({ ...ev, mode: modeAt(timeline, ev.dt), session: s.name, rank });
    }
  }
  return { events, seen, info };
}

/** Read the history (again) and send it as a fresh list. `id` answers a "read again" request. */
function runQuestHistory(id) {
  const gen = qlog.gen;
  const prev = qlog.scanning || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    if (gen !== qlog.gen || !logs.handle) return;
    qlog.ready = false;
    try {
      const r = await scanQuestHistory(logs.handle);
      if (gen !== qlog.gen) return;
      qlog.seen = r.seen;
      post({ type: 'quest-events', reset: true, events: r.events, info: r.info, id });
    } catch (e) {
      if (gen !== qlog.gen) return;
      post({ type: 'quest-events', reset: false, events: [], error: String((e && e.message) || e), id });
    } finally {
      if (gen === qlog.gen) qlog.ready = true;
    }
  });
  qlog.scanning = run;
  return run;
}

/** New notifications in the current session's push-notifications log. */
async function tailQuestNotes() {
  const cur = logs.current;
  if (!cur || !qlog.ready) return;
  let L = qlog.live;
  if (!L || L.session !== cur.name) L = qlog.live = { session: cur.name, file: null, pos: 0, carry: '', decoder: null, lookedAt: 0 };
  if (!L.file) {
    if (Date.now() - L.lookedAt < 3000) return;
    L.lookedAt = Date.now();
    const f = (await notificationFiles(cur.handle)).find((x) => /push-notifications_/i.test(x.name));
    if (!f) return;
    Object.assign(L, { file: f, pos: 0, carry: '', decoder: new TextDecoder('utf-8') });
  }
  const file = await L.file.handle.getFile();
  if (file.size < L.pos) Object.assign(L, { pos: 0, carry: '', decoder: new TextDecoder('utf-8') });   // rewritten
  if (file.size === L.pos) return;
  let from = L.pos;
  if (file.size - from > QUEST_LIVE_CAP) {
    Object.assign(L, { carry: '', decoder: new TextDecoder('utf-8') });
    from = file.size - QUEST_LIVE_CAP;
  }
  const chunk = L.decoder.decode(await file.slice(from, file.size).arrayBuffer(), { stream: true });
  L.pos = file.size;
  const text = L.carry + chunk;
  L.carry = text.slice(-QUEST_CARRY);
  if (qlog.seen.size > 100000) qlog.seen = new Set();
  const found = parseQuestEvents(text, { seen: qlog.seen });
  if (!found.length) return;
  const timeline = await sessionTimeline(cur);
  post({ type: 'quest-events', live: true, events: found.map((ev) => ({ ...ev, mode: modeAt(timeline, ev.dt), session: cur.name, rank: 0 })) });
}

// ---------------------------------------------------------------------------
// Game mode: "Session mode: Pve" in application logs, gateway host in backend logs.
// ---------------------------------------------------------------------------
async function headTail(fileHandle, headBytes, tailBytes) {
  const file = await fileHandle.getFile();
  const dec = new TextDecoder('utf-8');
  const head = headBytes ? dec.decode(await file.slice(0, Math.min(headBytes, file.size)).arrayBuffer()) : '';
  const tail = tailBytes ? dec.decode(await file.slice(Math.max(0, file.size - tailBytes)).arrayBuffer()) : '';
  return head + '\n' + tail;
}

async function detectMode() {
  if (!logs.handle) return { mode: null, detail: null };
  const sessions = (logs.sessions.length ? logs.sessions : await listSessions(logs.handle)).slice(0, 3);
  for (const s of sessions) {
    const files = [];
    for await (const [name, h] of s.handle.entries()) if (h.kind === 'file') files.push({ name, handle: h });
    let token = null;
    for (const f of files.filter((x) => /application_\d+\.log$/i.test(x.name)).sort((a, b) => b.name.localeCompare(a.name))) {
      const text = await headTail(f.handle, 128 * 1024, 256 * 1024);
      const all = [...text.matchAll(/Session mode:\s*([A-Za-z0-9_-]+)/g)];
      if (all.length) { token = all[all.length - 1][1]; break; }
    }
    let host = '';
    let seasonHost = '';
    for (const f of files.filter((x) => /backend_\d+\.log$/i.test(x.name)).sort((a, b) => b.name.localeCompare(a.name))) {
      const text = await headTail(f.handle, 0, 512 * 1024);
      const counts = new Map();
      for (const m of text.matchAll(/gw-[a-z0-9-]+\.escapefromtarkov\.com/gi)) {
        const h = m[0].toLowerCase();
        counts.set(h, (counts.get(h) || 0) + 1);
        if (!seasonHost && h.includes('season')) seasonHost = h;
      }
      let best = 0;
      for (const [h, c] of counts) if (c > best) { best = c; host = h; }
      if (host) break;
    }
    const mode = resolveModeSignals(token, host);
    if (mode) return { mode, detail: { sessionMode: token || '', gateway: host || '', seasonHost } };
  }
  return { mode: null, detail: null };
}

self.addEventListener('message', async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'watch' && msg.kind === 'screenshots') await watchShots(msg.handle, msg.autoDelete);
    else if (msg.type === 'watch' && msg.kind === 'logs') await watchLogs(msg.handle);
    else if (msg.type === 'unwatch' && msg.kind === 'screenshots') unwatchShots();
    else if (msg.type === 'unwatch' && msg.kind === 'logs') unwatchLogs();
    else if (msg.type === 'auto-delete') shots.autoDelete = !!msg.on;
    else if (msg.type === 'detect-mode') post({ type: 'mode', id: msg.id, ...(await detectMode()) });
    else if (msg.type === 'quest-rescan') {
      if (!logs.handle) post({ type: 'quest-events', reset: false, events: [], error: 'Logs folder not connected', id: msg.id });
      else { qlog.started = true; await runQuestHistory(msg.id); }
    }
  } catch (err) {
    post({ type: 'status', kind: msg.kind || 'logs', status: { state: 'error', error: String((err && err.message) || err) } });
  }
});
