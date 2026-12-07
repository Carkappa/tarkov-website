// Browser backend: replaces the desktop app's Electron main process (main.js + preload.js).
//
// The pages talk to it through the same `api` object they used before (`api.getState()`,
// `api.onState(cb)`, `api.setConfig(patch)` ...), so map.js / library.js keep their structure.
// What the main process did with the file system, windows and global hotkeys is done here with
// browser features: localStorage for settings, an in-page panel for the library, and the
// File System Access API (game-folders.js) for the game's Screenshots and Logs folders.
//
// The library page runs in an iframe inside the map page and shares this same instance
// (see resolveApi at the bottom), just like the desktop windows shared one main process.
import { loadSettings, saveSettings, saveSettingsNow, flushSettings, applyPatch, exportSettings, parseImportedSettings } from './settings.js';
import * as annotations from './annotations.js';
import { loadJson } from './data.js';
import { keyInfo, keyMapIndex, hideoutFacilities } from './economy.js';
import { isMode, DEFAULT_MODE, migrateLegacyProgress } from './lib/game-mode.js';
import { parseScreenshotFilename } from './lib/parsers.js';
import { quaternionToEuler } from './lib/projection.js';
import { createRaidAlerts } from './lib/raid-alerts.js';
import * as libraryPanel from './library-panel.js';
import { createGameFolders } from './game-folders.js';
import { buildQuestLogProgress } from './lib/quest-events.js';

function createApi() {
  let settings = loadSettings();
  annotations.load();

  const state = {
    mapId: null,
    mapKey: null,
    floor: 'auto',
    position: null,
    quaternion: null,
    headingDeg: null,
    positionAt: null,
    trail: [],
    lastMapSource: null,
    lastFile: null,
    rightPin: null,
    annosAt: null,
    gameMode: DEFAULT_MODE,
    gameModeSource: null,
    gameModeLogs: undefined,
    gameModeDetail: null,
    questLogProgress: null,
    raidAlert: null,
    logSummary: null,
    folders: null,
  };

  // ---- events (replaces ipcRenderer.on) ----
  const listeners = new Map();
  const pending = new Map();   // last event per channel that had no listener yet (e.g. library still loading)
  function on(channel, cb) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(cb);
    if (pending.has(channel)) {
      const payload = pending.get(channel);
      pending.delete(channel);
      queueMicrotask(() => { try { cb(payload); } catch (e) { console.error(e); } });
    }
    return () => listeners.get(channel).delete(cb);
  }
  function emit(channel, payload, { keepIfUnheard = false } = {}) {
    const set = listeners.get(channel);
    if (!set || !set.size) {
      if (keepIfUnheard) pending.set(channel, payload);
      return;
    }
    for (const cb of [...set]) {
      try { cb(payload); } catch (e) { console.error(`[api] ${channel} listener failed`, e); }
    }
  }

  function snapshot() {
    return { ...state, config: settings };
  }

  let broadcastQueued = false;
  function broadcast(patch) {
    Object.assign(state, patch);
    if (patch && patch.mapId && settings.lastMapId !== patch.mapId) {
      settings = { ...settings, lastMapId: patch.mapId };
      saveSettings(settings);
    }
    // Several patches in one tick go out as one state event, like the desktop IPC did.
    if (broadcastQueued) return;
    broadcastQueued = true;
    queueMicrotask(() => {
      broadcastQueued = false;
      const snap = snapshot();
      state.questReset = null;   // a one-off signal: later state events must not clear the quests again
      emit('state', snap);
    });
  }

  // ---- maps ----
  let mapsIndex = null;
  async function ensureMapsIndex() {
    if (!mapsIndex) mapsIndex = await loadJson('data/maps-index.json');
    return mapsIndex;
  }
  function mapById(id) {
    return mapsIndex && mapsIndex.list.find((m) => m.id === id);
  }
  function resolveMap(sel) {
    if (!mapsIndex || !sel) return null;
    const id = sel.key ? mapsIndex.byKey[sel.key] : sel.id;
    if (!id) return null;
    const entry = mapById(id);
    if (entry) return { id: entry.id, key: entry.key };
    // event variants aren't in the picker list but can still be selected by id
    const key = Object.keys(mapsIndex.byKey).find((k) => mapsIndex.byKey[k] === id);
    return key ? { id, key } : null;
  }
  function switchMap(target, source) {
    const changed = target.id !== state.mapId;
    broadcast({
      mapId: target.id, mapKey: target.key, floor: 'auto', lastMapSource: source,
      ...(changed ? { trail: [], position: null, quaternion: null, headingDeg: null, positionAt: null, lastFile: null } : {}),
    });
  }

  // ---- game mode (PVP / PVE / PVP season) ----
  function resolvedGameMode() {
    const cfg = String(settings.gameMode || DEFAULT_MODE);
    if (isMode(cfg)) return { mode: cfg, source: 'config' };
    if (state.gameModeLogs) return { mode: state.gameModeLogs, source: 'logs' };
    return { mode: DEFAULT_MODE, source: null };
  }
  let modeCheckedAt = 0;
  // fromLogs: re-read the mode from the logs (cached 3 s, like the desktop app); force skips the cache
  // (a "Session mode:" line just appeared, so the answer may have changed).
  async function refreshGameMode({ fromLogs = false, force = false } = {}) {
    if (fromLogs && folders.status().logs.state === 'watching' && (force || Date.now() - modeCheckedAt > 3000)) {
      modeCheckedAt = Date.now();
      const det = await folders.detectMode();
      state.gameModeLogs = det.mode;
      if (det.detail) state.gameModeDetail = det.detail;
    }
    const r = resolvedGameMode();
    if (migrateLegacyProgress(settings, r.mode)) saveSettings(settings);
    if (r.mode !== state.gameMode || r.source !== state.gameModeSource) {
      broadcast({ gameMode: r.mode, gameModeSource: r.source, gameModeDetail: state.gameModeDetail });
    }
  }

  // ---- player position ----
  function applyPosition(pos) {
    const headingDeg = pos.quaternion ? quaternionToEuler(pos.quaternion)[0] : null;
    const trail = [...state.trail, { x: pos.x, z: pos.z, at: pos.at, file: pos.file }].slice(-200);
    broadcast({
      position: { x: pos.x, y: pos.y, z: pos.z },
      quaternion: pos.quaternion,
      headingDeg,
      trail,
      positionAt: pos.at || Date.now(),
      lastFile: pos.file,
    });
  }

  function pickFile(accept) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = accept;
      input.addEventListener('change', () => resolve(input.files && input.files[0] ? input.files[0] : null), { once: true });
      input.addEventListener('cancel', () => resolve(null), { once: true });
      input.click();
    });
  }

  /** Read the position out of a game screenshot's filename (the image itself is never uploaded). */
  function positionFromScreenshotName(name) {
    const parsed = parseScreenshotFilename(name);
    if (!parsed) {
      return { error: 'No coordinates in this file name. Use a screenshot taken with the in-game screenshot key (its name contains your position).' };
    }
    applyPosition({ ...parsed, at: Date.now() });
    return parsed;
  }

  // ---- game logs (port of main.js applyLogEvent) ----
  function mapByRaidCode(code) {
    if (!mapsIndex || !code) return null;
    const explicit = mapsIndex.raidCodeToId[code];
    if (explicit && !mapsIndex.variants.includes(explicit)) return resolveMap({ id: explicit });
    let key = mapsIndex.raidCodeToKey[code];
    if (!key) {
      const lower = String(code).toLowerCase();
      const k = Object.keys(mapsIndex.raidCodeToKey).find((x) => x.toLowerCase() === lower);
      key = k ? mapsIndex.raidCodeToKey[k] : null;
    }
    return key ? resolveMap({ key }) : null;
  }

  const raidAlerts = createRaidAlerts({ leadSec: settings.alertLeadSec });
  let raidAlertTimer = null;
  function sendRaidAlerts(list) {
    for (const a of list) broadcast({ raidAlert: { kind: a.kind, at: a.at, remain: a.remain || 0 } });
  }
  function scheduleRaidAlert() {
    clearTimeout(raidAlertTimer);
    const at = raidAlerts.nextAt();
    if (at == null) return;
    raidAlertTimer = setTimeout(() => {
      const due = raidAlerts.due();
      if (due.length) sendRaidAlerts(due);
      scheduleRaidAlert();
    }, Math.max(0, at - Date.now()));
  }

  function applyLogEvent(ev) {
    if (ev.type === 'session-mode') { refreshGameMode({ fromLogs: true, force: true }); return; }
    const immediate = raidAlerts.feed(ev);
    if (immediate.length) sendRaidAlerts(immediate);
    scheduleRaidAlert();
    if (ev.type === 'transit') return;
    const newer = state.positionAt == null || !Number.isFinite(ev.ts) || state.positionAt < ev.ts;
    // Queueing for a new raid: last raid's position and trail no longer apply.
    if ((ev.type === 'matching-start' || ev.type === 'matching-completed') && newer && (state.position || state.trail.length)) {
      broadcast({ trail: [], position: null, quaternion: null, headingDeg: null, positionAt: null, lastFile: null });
    }
    const raidCode = (ev.type === 'scene-preset' || ev.type === 'network-game-create') ? ev.raidCode : null;
    if ((ev.type === 'scene-preset' || ev.type === 'network-game-create') && newer) {
      broadcast({ trail: [], position: null, quaternion: null, headingDeg: null, positionAt: null, lastFile: null, floor: 'auto' });
    }
    if (raidCode) {
      const target = mapByRaidCode(raidCode);
      if (!target) console.warn(`[logs] unknown map code: ${raidCode}`);
      else if (target.id !== state.mapId) broadcast({ mapId: target.id, mapKey: target.key, floor: 'auto', lastMapSource: 'logs' });
      refreshGameMode({ fromLogs: true });   // a new raid may be in another mode (PVE / PVP)
    }
    broadcast({ logSummary: { ...(state.logSummary || {}), lastEvent: ev } });
  }

  // ---- quest sync from the game's notification logs (port of upstream main.js questLog*) ----
  const QUEST_LOG_MAX_EVENTS = 20000;
  const questLog = { events: [], ids: new Set(), info: null, liveSeq: 0, error: null };
  function questLogCutoffs() {
    const c = settings.questLogCutoff;
    return c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  }
  function rebuildQuestLog(live) {
    if (!questLog.info && !questLog.events.length) { broadcast({ questLogProgress: null }); return; }
    const p = buildQuestLogProgress(questLog.events, { cutoffs: questLogCutoffs() });
    p.info = questLog.info;
    p.error = questLog.error;
    if (live && live.length) { p.live = live; p.liveSeq = ++questLog.liveSeq; }
    broadcast({ questLogProgress: p });
  }
  function onQuestEvents(msg) {
    questLog.error = msg.error || null;
    if (msg.reset) {
      questLog.events = (msg.events || []).slice(-QUEST_LOG_MAX_EVENTS);
      questLog.ids = new Set(questLog.events.map((ev) => ev.eventId).filter(Boolean));
      questLog.info = msg.info || null;
      rebuildQuestLog(null);
      return;
    }
    const added = [];
    for (const ev of msg.events || []) {
      if (!ev || !ev.questId) continue;
      if (ev.eventId && questLog.ids.has(ev.eventId)) continue;
      if (ev.eventId) questLog.ids.add(ev.eventId);
      questLog.events.push(ev);
      added.push(ev);
    }
    if (questLog.events.length > QUEST_LOG_MAX_EVENTS) questLog.events.splice(0, questLog.events.length - QUEST_LOG_MAX_EVENTS);
    if (added.length || msg.error) rebuildQuestLog(msg.live ? added : null);
  }
  function clearQuestLog() {
    Object.assign(questLog, { events: [], ids: new Set(), info: null, error: null });
    broadcast({ questLogProgress: null });
  }
  function setQuestLogCutoff(mode, at) {
    const next = { ...questLogCutoffs() };
    if (Number.isFinite(at) && at > 0) next[mode] = at;
    else delete next[mode];
    settings = applyPatch(settings, { questLogCutoff: next });
    saveSettings(settings);
  }

  const folders = createGameFolders({
    onStatus: (f) => {
      const logsJustConnected = f.logs.state === 'watching' && (!state.folders || state.folders.logs.state !== 'watching');
      const logsJustRemoved = f.logs.state === 'none' && state.folders && state.folders.logs.state !== 'none';
      broadcast({ folders: f });
      if (logsJustConnected) refreshGameMode({ fromLogs: true });
      if (logsJustRemoved) {
        clearQuestLog();
        // "Auto" mode falls back to the default once nothing is reading the logs.
        state.gameModeLogs = null;
        state.gameModeDetail = null;
        refreshGameMode();
      }
    },
    onPosition: (pos) => applyPosition(pos),
    onLogEvent: (ev) => applyLogEvent(ev),
    onQuestEvents: (msg) => onQuestEvents(msg),
    getAutoDelete: () => !!settings.autoDeleteScreenshots,
  });

  const api = {
    // state & settings
    getState: async () => snapshot(),
    onState: (cb) => on('state', cb),
    getConfig: async () => settings,
    setConfig: async (patch) => {
      settings = applyPatch(settings, patch);
      saveSettings(settings);
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'gameMode')) refreshGameMode();
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'alertLeadSec')) raidAlerts.setLeadSec(patch.alertLeadSec);
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'autoDeleteScreenshots')) folders.setAutoDelete(patch.autoDeleteScreenshots);
      broadcast({});
      return settings;
    },
    // The page is closing or hidden: write waiting settings to storage now.
    flushSaves: () => flushSettings(),
    exportData: () => exportSettings(settings, annotations.get()),
    importData: async (text) => {
      const imported = parseImportedSettings(text);
      settings = applyPatch(loadSettings(), imported.settings);
      saveSettingsNow(settings);
      if (imported.annotations) annotations.set(imported.annotations, { now: true });
      refreshGameMode();
      broadcast({ annosAt: Date.now() });
      return settings;
    },
    resetData: () => {
      for (const k of Object.keys(localStorage)) if (k.startsWith('aquamap.')) localStorage.removeItem(k);
      folders.forgetAll();
    },
    logToApp: (msg) => { if (localStorage.getItem('aquamap.debug')) console.debug('[app]', msg); },

    // maps
    listMaps: async () => (await ensureMapsIndex()).list,
    selectMap: async (sel) => {
      await ensureMapsIndex();
      const target = resolveMap(sel);
      if (target) switchMap(target, 'manual');
      return snapshot();
    },
    gotoMap: async (sel) => {
      await ensureMapsIndex();
      const target = sel && sel.id ? resolveMap({ id: sel.id }) : null;
      if (!target) return null;
      libraryPanel.close();
      switchMap(target, 'manual');
      const x = Number(sel.x);
      const z = Number(sel.z);
      if (Number.isFinite(x) && Number.isFinite(z)) {
        // after the state event, so the page has started loading the new map
        queueMicrotask(() => queueMicrotask(() => emit('map:focus', { mapId: target.id, x, z })));
      }
      return snapshot();
    },
    onMapFocus: (cb) => on('map:focus', cb),
    setFloor: async (floor) => { broadcast({ floor }); return snapshot(); },
    setRightPin: async (pin) => {
      const raw = pin && Array.isArray(pin.path) ? pin.path : (pin ? [pin] : []);
      const path = raw
        .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.z))
        .map((p) => ({ x: p.x, z: p.z }))
        .slice(-200);
      state.rightPin = path.length ? { x: path[path.length - 1].x, z: path[path.length - 1].z, path } : null;
      broadcast({});
      return true;
    },
    syncViewport: async () => {},

    // drawings
    getAnnotations: async () => annotations.get(),
    setAnnotations: async (data) => {
      const next = annotations.set(data);
      broadcast({ annosAt: Date.now() });
      return next;
    },

    // position from screenshots
    pickScreenshot: async () => {
      const file = await pickFile('image/png');
      return file ? positionFromScreenshotName(file.name) : null;
    },
    positionFromScreenshotName,

    // library (opens as a panel over the map instead of a second window)
    openLibrary: async (opts) => { libraryPanel.open(opts || {}); emit('library:goto', opts || {}, { keepIfUnheard: true }); return true; },
    closeLibrary: () => libraryPanel.close(),
    onLibraryKey: (fn) => libraryPanel.onFrameKey(fn),
    onLibraryGoto: (cb) => on('library:goto', cb),
    keyInfo: (id, mode) => keyInfo(id, mode, { settings, mode: resolvedGameMode().mode }),
    keyMapIndex: () => keyMapIndex(),
    hideoutFacilities: () => hideoutFacilities(),
    refreshData: async () => ({ pricesUpdated: false, offline: true }),
    onPricesUpdated: (cb) => on('prices:updated', cb),

    // quests
    // "Clear all quests": log entries from before now no longer count for that mode,
    // otherwise quest sync would put everything straight back.
    clearAllQuests: async (opts) => {
      const mode = opts && isMode(opts.mode) ? opts.mode : null;
      if (mode) setQuestLogCutoff(mode, Date.now());
      rebuildQuestLog(null);
      return { ok: true };
    },
    // "Read again": scan every session's notifications again. null = the Logs folder isn't connected.
    questLogSync: async () => {
      const logs = folders.status().logs;
      if (!logs || logs.state !== 'watching') return null;
      await folders.rescanQuests();
      return state.questLogProgress;
    },
    // After a prestige or a new wipe: ignore that mode's notifications before `at` (ms); no `at` = undo.
    // The desktop app could also delete the old log folders; the site only reads the folder.
    questLogCutoff: async (msg) => {
      const mode = msg && isMode(msg.mode) ? msg.mode : null;
      if (!mode) return { ok: false, error: 'Unknown game mode' };
      const at = Number(msg.at);
      const valid = Number.isFinite(at) && at > 0;
      setQuestLogCutoff(mode, valid ? at : null);
      const removed = valid ? questLog.events.filter((ev) => ev.mode === mode && ev.dt > 0 && ev.dt < at).length : 0;
      if (valid) broadcast({ questReset: { mode, at, removed, seq: Date.now() } });
      rebuildQuestLog(null);
      return { ok: true, cutoff: valid ? at : null, deleted: 0, removed };
    },

    // links
    openExternal: async (url) => {
      if (/^https?:\/\//i.test(String(url))) window.open(String(url), '_blank', 'noopener');
      return true;
    },

    // game folders (Chrome / Edge)
    connectFolder: (kind) => folders.connect(kind),
    connectFolderHandle: (kind, handle) => folders.connectHandle(kind, handle),
    disconnectFolder: (kind) => folders.disconnect(kind),
  };

  refreshGameMode();
  folders.init().catch((e) => console.warn('[folders] init failed', e));

  // Startup map: the one viewed last time, Ground Zero on first visit (same rule as the desktop app).
  const ready = ensureMapsIndex().then(() => {
    const start = (settings.lastMapId && resolveMap({ id: settings.lastMapId }))
      || resolveMap({ key: 'ground-zero' })
      || (mapsIndex.list[0] && { id: mapsIndex.list[0].id, key: mapsIndex.list[0].key });
    if (start && !state.mapId) Object.assign(state, { mapId: start.id, mapKey: start.key, lastMapSource: 'startup' });
  }).catch((e) => console.error('[api] maps index failed to load', e));
  api.getState = async () => { await ready; return snapshot(); };

  return api;
}

// The library iframe reuses the map page's instance so both see the same state and settings.
function resolveApi() {
  try {
    if (window.parent !== window && window.parent.__aquamapApi) return window.parent.__aquamapApi;
  } catch { /* cross-origin parent: fall through */ }
  const api = createApi();
  window.__aquamapApi = api;
  return api;
}

export const api = resolveApi();
