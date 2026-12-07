// Polls the game's Screenshots and Logs folders (File System Access handles) in a worker.
//
// A worker instead of the page: Chrome slows timers in background tabs to once a minute,
// and the tab *is* in the background while you play. Worker timers keep running.
//
// Ports of upstream src/screenshot-watcher.js and src/log-watcher.js (fs -> directory handles),
// plus the "which mode am I playing" scan from main.js (detectGameModeUncached).
//
// In:  {type:'watch', kind, handle, autoDelete?} | {type:'unwatch', kind} | {type:'auto-delete', on}
//      {type:'detect-mode', id}
// Out: {type:'status', kind, status} | {type:'position', pos} | {type:'log-event', ev}
//      {type:'mode', id, mode, detail}
import { parseScreenshotFilename, parseLogLine } from './lib/parsers.js';
import { SESSION_DIR_RE } from './lib/constants.js';
import { resolveModeSignals } from './lib/game-mode.js';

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
  } catch (err) {
    post({ type: 'status', kind: msg.kind || 'logs', status: { state: 'error', error: String((err && err.message) || err) } });
  }
});
