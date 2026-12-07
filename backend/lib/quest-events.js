// Quest progress from the game's notification logs.
//
// Port of upstream Aquamap src/quest-events.js (the parsing and merging parts; file reading lives in
// backend/folder-worker.js because the browser reads folders through File System Access handles).
//
// The game writes every chat notification to `push-notifications_*.log` as pretty-printed JSON
// (the same events are copied into output_*.log, so only that one is read when it exists):
//
//   { "type": "new_message", "eventId": "...", "dialogId": "<trader id>",
//     "message": { "type": 10, "dt": 1796610851, "text": "quest started",
//                  "templateId": "5936d90786f7742b1420ba5b description", ... } }
//
// message.type: 10 = quest started, 12 = completed, 11 = failed. message.text is always
// "quest started", so it can't be used. The first 24 hex characters of templateId are the quest id;
// the word after it says which quest text the message carries (description / successMessageText /
// failMessageText), which tells a quest message apart from other trader mail of the same type.
//
// Pure functions, no I/O: usable in the worker, the page and Node tests.
import { modeFromSessionToken, modeFromGatewayHost } from './game-mode.js';
import { detectPrestige } from './prestige.js';

const QUEST_ID_RE = /^([0-9a-f]{24})\b/i;
const STATUS_BY_TYPE = { 10: 'started', 12: 'completed', 11: 'failed' };
const SUFFIX_BY_STATUS = { started: /^description\b/i, completed: /^successMessageText\b/i, failed: /^failMessageText\b/i };

/** "started" notices older than this many game sessions don't track a quest (see buildQuestLogProgress). */
const STARTED_MAX_SESSIONS = 12;
const MAX_OBJECTS = 200000;

/** Index just past the `}` that closes the object starting at `start` (a `{`), or -1 if it never closes. */
function objectEndAt(text, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Every JSON object in `text` that contains `"type": "new_message"` (objects may span many lines).
 *
 * The enclosing `{` is not always the nearest one before the match: some servers write "type" last,
 * after nested objects that already closed. So walk back to the `{` whose object actually ends past
 * the match. The search position only ever moves forward, so a strange log can't loop forever.
 */
function extractNewMessageObjects(text, stats) {
  const out = [];
  const needle = /"type"\s*:\s*"new_message"/g;
  let m;
  while ((m = needle.exec(text))) {
    if (out.length >= MAX_OBJECTS) break;
    const at = m.index;
    let start = text.lastIndexOf('{', at);
    let end = -1;
    let tries = 0;
    while (start >= 0 && tries++ < 256) {
      end = objectEndAt(text, start);
      if (end > at) break;
      end = -1;
      start = text.lastIndexOf('{', start - 1);
    }
    if (end < 0 || start < 0) {
      // Cut off: the game is still writing it, or the read window starts mid-object.
      if (stats) stats.truncated += 1;
      if (needle.lastIndex <= at) needle.lastIndex = at + 1;
      continue;
    }
    try { out.push(JSON.parse(text.slice(start, end))); } catch { if (stats) stats.badJson += 1; }
    needle.lastIndex = Math.max(needle.lastIndex, end);
  }
  return out;
}

/** Unix seconds or milliseconds -> milliseconds (0 when missing). */
function toMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

/** One notification -> a quest event, or null when it isn't a quest message. `dt` is in milliseconds. */
function questEventFromNotification(obj) {
  if (!obj || obj.type !== 'new_message') return null;
  const msg = obj.message || {};
  const type = Number(msg.type);
  const status = STATUS_BY_TYPE[type];
  if (!status) return null;
  const templateId = String(msg.templateId || '');
  const qm = templateId.match(QUEST_ID_RE);
  if (!qm) return null;
  if (!SUFFIX_BY_STATUS[status].test(templateId.slice(qm[0].length).trim())) return null;
  return {
    eventId: String(obj.eventId || msg._id || ''),
    questId: qm[1].toLowerCase(),
    status,
    traderId: obj.dialogId ? String(obj.dialogId) : null,
    dt: toMs(msg.dt),
  };
}

/**
 * Quest events in a piece of log text, without duplicates (by eventId).
 * @param {string} text
 * @param {{seen?:Set<string>, stats?:{truncated:number,badJson:number}}} [opts]
 *   seen: event ids already handled (checked and added to, so a caller can share it across reads)
 */
function parseQuestEvents(text, opts = {}) {
  const seen = opts.seen || new Set();
  const stats = opts.stats || { truncated: 0, badJson: 0 };
  const out = [];
  for (const obj of extractNewMessageObjects(String(text || ''), stats)) {
    const ev = questEventFromNotification(obj);
    if (!ev) continue;
    if (ev.eventId) {
      if (seen.has(ev.eventId)) continue;
      seen.add(ev.eventId);
    }
    out.push(ev);
  }
  return out;
}

/**
 * Events -> current state, applied in time order; the latest event for a quest wins
 * (a quest failed and then accepted again is in progress, not failed).
 * @returns {{checked:Set<string>, done:Set<string>, failed:Set<string>, lastAt:number}}
 */
function mergeQuestProgress(events) {
  const checked = new Set();
  const done = new Set();
  const failed = new Set();
  let lastAt = 0;
  const sorted = [...(events || [])].filter((ev) => ev && ev.questId)
    .map((ev, i) => ({ ev, i }))
    .sort((a, b) => (a.ev.dt || 0) - (b.ev.dt || 0) || a.i - b.i)
    .map((x) => x.ev);
  for (const ev of sorted) {
    const id = ev.questId;
    if (ev.dt > lastAt) lastAt = ev.dt;
    if (ev.status === 'started') {
      checked.add(id); done.delete(id); failed.delete(id);
    } else if (ev.status === 'completed') {
      checked.delete(id); failed.delete(id); done.add(id);
    } else if (ev.status === 'failed') {
      checked.delete(id); done.delete(id); failed.add(id);
    }
  }
  return { checked, done, failed, lastAt };
}

/** Time at the start of a log line ("2026-12-06 20:28:42.147|...", local time) -> epoch ms. */
function logLineEpoch(line) {
  const m = String(line).match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)\|/);
  if (!m) return null;
  const t = new Date(`${m[1]}T${m[2]}`).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * Which mode was played when, from an application log's "Session mode: Pve" lines.
 * One game session can switch between PVE and PVP, so each event gets the mode in force at its time.
 * @returns {Array<{ts:number, mode:string}>} oldest first
 */
function modeTimelineFromText(text) {
  const out = [];
  const seen = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const mm = line.match(/Session mode:\s*([A-Za-z0-9_-]+)/);
    if (!mm) continue;
    const ts = logLineEpoch(line);
    const mode = modeFromSessionToken(mm[1]);
    if (ts == null || !mode) continue;
    const k = `${ts}|${mode}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ts, mode });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/** Fallback for logs without "Session mode": the most used game server host in backend logs. */
function modeFromBackendText(text) {
  const hosts = new Map();
  for (const m of String(text || '').matchAll(/https:\/\/(gw-[a-z0-9-]+\.escapefromtarkov\.com)/gi)) {
    const h = m[1].toLowerCase();
    hosts.set(h, (hosts.get(h) || 0) + 1);
  }
  const top = [...hosts.entries()].sort((a, b) => b[1] - a[1])[0];
  return top ? modeFromGatewayHost(top[0]) : null;
}

/** Mode at time `dt` (ms): the last timeline entry not after it; before the first entry, the first one. */
function modeAt(timeline, dt) {
  if (!Array.isArray(timeline) || !timeline.length) return 'unknown';
  let mode = timeline[0].mode;
  for (const e of timeline) {
    if (dt && e.ts > dt) break;
    mode = e.mode;
  }
  return normalizeMode(mode);
}

function normalizeMode(raw) {
  const s = String(raw || '').toLowerCase();
  if (s === 'pve') return 'pve';
  if (s === 'pvps') return 'pvps';
  if (s === 'pvp' || s === 'regular') return 'regular';
  return 'unknown';
}

/**
 * What the page needs: per game mode, which quests the logs say are in progress / done / failed,
 * plus the prestige / new-wipe check.
 *
 * - cutoffs[mode] (ms): ignore that mode's events before it (set after a prestige or wipe, or by
 *   "Clear all quests").
 * - A "started" notice only tracks a quest when it's from one of the newest STARTED_MAX_SESSIONS game
 *   sessions (`ev.rank`, 0 = newest). Completed and failed count from every session the game kept.
 *
 * @param {Array<object>} events quest events with mode, rank, dt (ms)
 * @param {{cutoffs?:object, names?:(id:string)=>string, now?:number}} [opts]
 */
function buildQuestLogProgress(events, opts = {}) {
  const cutoffs = opts.cutoffs && typeof opts.cutoffs === 'object' ? opts.cutoffs : {};
  const byMode = {};
  for (const ev of events || []) {
    const m = ev.mode || 'unknown';
    (byMode[m] || (byMode[m] = [])).push(ev);
  }
  const modes = {};
  for (const [m, evs] of Object.entries(byMode)) {
    const cut = Number(cutoffs[m]);
    const hasCut = Number.isFinite(cut) && cut > 0;
    const usable = hasCut ? evs.filter((ev) => !(ev.dt > 0 && ev.dt < cut)) : evs;
    // Checked on what's left after the cutoff: a reset found here is newer than the last one handled.
    let prestige = null;
    try { prestige = detectPrestige(usable, opts.names); } catch { prestige = null; }
    const p = mergeQuestProgress(usable.filter((ev) => ev.status !== 'started' || !(ev.rank >= STARTED_MAX_SESSIONS)));
    modes[m] = {
      checked: [...p.checked],
      done: [...p.done],
      failed: [...p.failed],
      lastAt: p.lastAt || null,
      events: usable.length,
      prestige,
      cutoff: hasCut ? cut : null,
    };
  }
  return { at: opts.now || Date.now(), count: (events || []).length, modes };
}

export {
  QUEST_ID_RE,
  STARTED_MAX_SESSIONS,
  objectEndAt,
  extractNewMessageObjects,
  questEventFromNotification,
  parseQuestEvents,
  mergeQuestProgress,
  logLineEpoch,
  modeTimelineFromText,
  modeFromBackendText,
  modeAt,
  normalizeMode,
  buildQuestLogProgress,
  toMs,
};
