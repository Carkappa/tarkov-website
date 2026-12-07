// Settings: what the desktop app kept in Aquamap_data/settings.json now lives in localStorage.
// Defaults and the merge rules come from upstream main.js (loadSettings / 'config:set').
import { migrateQuestFilters } from './lib/quest-filters.js';

const STORAGE_KEY = 'aquamap.settings';

export function defaultSettings() {
  return {
    mapRenderMode: 'svg',
    mapOpacity: 1.0,
    rotateWithHeading: false,
    followPlayer: true,
    autoZoom: false,
    showAllMarkers: false,
    lastMapId: '',
    offFloorStyle: 'ghost',
    autoFloor: true,
    sound: true,
    alertLeadSec: 3,
    autoShowMap: true,
    goonAlert: false,
    gameMode: 'auto',
    gameModeDefaultRev: 2,
    markerScale: 0.5,
    markerGroupScales: {},
    markerMinSize: 4,
    markerMaxSize: 13,
    labelScale: 0.8,
    markerLabelScale: 1,
    markerToggles: {
      spawn_pmc: false, spawn_scav: false, spawn_all: false,
      boss: false, extract_shared: true, transit: true,
      extract_scav: true, label: false,
      'loot:medbag-smu06': false, 'loot:medcase': false, 'loot:wooden-ammo-box': false,
      switch: false, hazard: false, weapon: false,
      'season:technical': false, 'season:test': false,
      'loot:pc-block': false, 'loot:drawer': false, 'loot:technical-supply-crate': false,
      'loot:pmc-body': false, 'loot:dead-scav': false, 'loot:duffle-bag': false,
      'loot:weapon-box': false, 'loot:wooden-crate': false, 'loot:toolbox': false,
      'loot:grenade-box': false, 'loot:buried-barrel-cache': false,
      'loot:civilian-body': false, 'loot:jacket': false, 'loot:ration-supply-crate': false,
      'loot:ground-cache': false, 'loot:medical-supply-crate': false,
      'loot:safe': true, 'loot:shturmans-stash': false,
      loose: false, extract_pmc: true,
      lock: true, btrStop: true,
      'quest:zone': true, 'quest:spot': true,
      player: true, trail: true, anno: true,
      'season:finances': false, 'season:project': false,
      'loot:cash-register': false, 'loot:plastic-suitcase': false,
      'season:blueprints': false, 'loot:scav-body': false,
      'loot:lab-technician-body': false, 'season:medical': false,
      'season:employee': false, 'season:pmc': false,
      'loot:medbag': false, 'loot:bank-cash-register': false,
    },
    labelToggles: {
      'g-loot': false, 'g-season': false, 'g-hazard': false,
      'g-access': false, 'g-threat': false, 'g-extract': true,
    },
    quests: {
      byMode: {
        regular: { checked: [], done: [], doneSkip: [], ignored: [] },
        pve: { checked: [], done: [], doneSkip: [], ignored: [] },
        pvps: { checked: [], done: [], doneSkip: [], ignored: [] },
      },
      open: true,
      mapOnly: false,
      locationOnly: false,
      checkedOnly: false,
      taskColors: false,
      logSync: true,
      logSyncNotice: { seen: 0, never: false },
      logCutoff: {},
      filtersRev: 2,
      showKill: false,
      showDone: false,
      trader: '',
      levelMax: 0,
      opacity: 0.48,
      carryOpen: true,
      showIgnored: false,
      lineExpanded: [],
      lineAutoHide: true,
      lineSingle: false,
      lineView: 'list',
    },
    story: { checked: [], choices: {}, byMode: {} },
    hideoutLevelsByMode: { regular: {}, pve: {}, pvps: {} },
  };
}

function isGroupScale(n) {
  return n === 0.5 || (Number.isInteger(n) && n >= 1 && n <= 4);
}

function cleanGroupScales(src) {
  const clean = {};
  if (src && typeof src === 'object') {
    for (const [k, v] of Object.entries(src)) {
      const n = Number(v);
      if (isGroupScale(n)) clean[k] = n;
    }
  }
  return clean;
}

function cleanHideoutLevels(raw) {
  const out = {};
  for (const mode of ['regular', 'pve', 'pvps']) {
    const one = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw[mode] : null;
    const clean = {};
    if (one && typeof one === 'object' && !Array.isArray(one)) {
      for (const [k, v] of Object.entries(one)) {
        if (!/^[a-z0-9-]{2,40}$/i.test(String(k))) continue;
        const n = Math.round(Number(v));
        if (!Number.isFinite(n) || n <= 0) continue;
        clean[k] = Math.min(10, n);
      }
    }
    out[mode] = clean;
  }
  return out;
}

function normalizeOffFloor(s) {
  const style = s.offFloorStyle;
  s.offFloorStyle = (style === 'ghost' || style === 'hide' || style === 'all')
    ? style
    : (s.showAllMarkers === false ? 'hide' : 'all');
  s.showAllMarkers = s.offFloorStyle === 'all';
}

export function loadSettings() {
  const defaults = defaultSettings();
  let raw = {};
  try { raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; } catch { raw = {}; }
  const s = {
    ...defaults,
    ...raw,
    markerToggles: { ...defaults.markerToggles, ...(raw.markerToggles || {}) },
    labelToggles: { ...defaults.labelToggles, ...(raw.labelToggles || {}) },
  };
  normalizeOffFloor(s);
  s.markerGroupScales = cleanGroupScales(s.markerGroupScales);
  s.quests = migrateQuestFilters({ ...defaults.quests, ...(s.quests || {}) }, defaults.quests);
  s.hideoutLevelsByMode = cleanHideoutLevels(s.hideoutLevelsByMode);
  return s;
}

let saveTimer = null;
let pendingSave = null;
export function saveSettings(settings) {
  // Coalesce bursts (dragging a slider fires dozens of patches).
  clearTimeout(saveTimer);
  pendingSave = settings;
  saveTimer = setTimeout(() => saveSettingsNow(settings), 80);
}
/** Write a waiting save right away (the tab is being closed or hidden). */
export function flushSettings() { if (pendingSave) saveSettingsNow(pendingSave); }
addEventListener('pagehide', flushSettings);
addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSettings(); });

export function saveSettingsNow(settings) {
  clearTimeout(saveTimer);
  saveTimer = null;
  pendingSave = null;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (e) {
    console.warn('[settings] could not save', e);
  }
}

/** Same merge rules as upstream 'config:set': toggle maps merge key by key (null deletes). */
export function applyPatch(settings, patch) {
  if (!patch || typeof patch !== 'object') return settings;
  const mergeToggles = (base, p) => {
    if (!p) return base;
    const out = { ...base };
    for (const [k, v] of Object.entries(p)) {
      if (v === null) delete out[k];
      else out[k] = v;
    }
    return out;
  };
  const next = {
    ...settings,
    ...patch,
    markerToggles: mergeToggles(settings.markerToggles, patch.markerToggles),
    labelToggles: mergeToggles(settings.labelToggles, patch.labelToggles),
  };
  if (Object.prototype.hasOwnProperty.call(patch, 'markerGroupScales')) {
    next.markerGroupScales = cleanGroupScales(patch.markerGroupScales);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'offFloorStyle')) normalizeOffFloor(next);
  if (Object.prototype.hasOwnProperty.call(patch, 'hideoutLevelsByMode')) {
    next.hideoutLevelsByMode = cleanHideoutLevels(next.hideoutLevelsByMode);
  }
  return next;
}

/** Export / import, so progress can move between browsers or survive clearing site data. */
export function exportSettings(settings, annotations) {
  return JSON.stringify({ app: 'aquamap-web', version: 1, exportedAt: new Date().toISOString(), settings, annotations }, null, 2);
}

/**
 * Accepts this site's backup files, and also a desktop Aqua Map settings.json
 * (Aquamap_data/settings.json), so quest progress can be carried over from the app.
 */
export function parseImportedSettings(text) {
  const obj = JSON.parse(text);
  if (obj && obj.app === 'aquamap-web') {
    if (!obj.settings || typeof obj.settings !== 'object') throw new Error('The backup has no settings');
    return { settings: obj.settings, annotations: obj.annotations || null };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !(obj.quests || obj.markerToggles)) {
    throw new Error('Not a Raidbook backup or an Aqua Map settings file');
  }
  return { settings: obj, annotations: null };
}
