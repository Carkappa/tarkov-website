// Key details, key -> maps index and the hideout facility list.
// Ported from upstream main.js (keyInfo / ensureEconIndex / ensureNeedsIndex / hideoutFacilityList);
// the desktop app built these indexes in its main process, here they are built lazily in the page.
import { loadJson } from './data.js';
import { buildEconIndex } from './lib/econ-index.js';
import { taskNeedsFor, buildHideoutIndex, hideoutNeedsFor, filterHideoutNeeds, filterTaskNeeds } from './lib/ocr-needs.js';
import { hideoutName } from './lib/hideout-names.js';
import { buildUsageIndex, usageFor, groupByMap, mapNamesByKey, KEY_ACQUIRE_NOTES, KEY_ACQUIRE_SPOTS } from './lib/key-usage.js';
import { buildKeySpawnResult, spawnsFor, groupSpawnsByMap } from './lib/key-spawns.js';
import { isMode, recipeMode, questSlice, hideoutSlice } from './lib/game-mode.js';
import { foldText } from './lib/search-fold.js';

let econ = null;        // { byId, keyIds, traders }
let needs = null;       // { reqDump, hideoutIndex, hideoutModules, barterByReward }
let keyUsage = null;
let keySpawn = null;    // { index, chance }
let keyLocations = null;
let questTasks = null;

async function ensureEcon() {
  if (econ) return econ;
  const dump = await loadJson('data/economy-dump.json');
  const built = buildEconIndex(dump);
  econ = { byId: built.byId, keyIds: built.keyIds, traders: (dump && dump.traders) || {} };
  return econ;
}

async function ensureNeeds() {
  if (needs) return needs;
  const [reqDump, mkt] = await Promise.all([
    loadJson('data/requirements-dump.json').catch(() => null),
    loadJson('data/market-dump.json').catch(() => null),
  ]);
  const hideoutModules = (mkt && mkt.hideout && mkt.hideout.modules) || [];
  const barterByReward = new Map();
  for (const b of (mkt && mkt.barters) || []) {
    for (const rw of (b && b.reward) || []) {
      if (!rw || !rw.item) continue;
      const arr = barterByReward.get(rw.item);
      if (arr) arr.push(b);
      else barterByReward.set(rw.item, [b]);
    }
  }
  needs = { reqDump, hideoutModules, hideoutIndex: buildHideoutIndex(hideoutModules), barterByReward };
  return needs;
}

async function ensureMaps() {
  const dump = await loadJson('data/maps.json');
  return (dump && dump.maps) || [];
}

async function ensureKeyUsage() {
  if (!keyUsage) keyUsage = buildUsageIndex(await ensureMaps());
  return keyUsage;
}

async function ensureKeySpawn() {
  if (keySpawn) return keySpawn;
  const e = await ensureEcon();
  const keyIds = new Set(e.keyIds || []);
  for (const it of e.byId.values()) {
    if (it && Array.isArray(it.types) && it.types.includes('keys') && it.id) keyIds.add(it.id);
  }
  keySpawn = buildKeySpawnResult(await ensureMaps(), keyIds);
  return keySpawn;
}

async function ensureKeyLocations() {
  if (keyLocations) return keyLocations;
  keyLocations = new Map();
  try {
    const j = await loadJson('data/key-locations.json');
    for (const [id, v] of Object.entries((j && j.keys) || {})) keyLocations.set(id, v);
  } catch (e) {
    console.warn('[keys] key-locations.json failed to load', e);
  }
  return keyLocations;
}

async function ensureQuestTasks() {
  if (!questTasks) {
    const dump = await loadJson('data/quests.json').catch(() => null);
    questTasks = (dump && Array.isArray(dump.tasks)) ? dump.tasks : [];
  }
  return questTasks;
}

async function doneTaskNames(settings, mode) {
  const ids = questSlice(settings, mode).done;
  if (!ids.length) return new Set();
  const byId = new Map((await ensureQuestTasks()).map((t) => [t.id, t]));
  const names = new Set();
  for (const id of ids) {
    const t = byId.get(id);
    if (t && t.name) names.add(foldText(t.name));
  }
  return names;
}

function traderName(id) {
  const t = econ && econ.traders && econ.traders[id];
  return t && t.name ? t.name : String(id == null ? '' : id);
}

function econName(id) {
  const it = econ ? econ.byId.get(id) : null;
  return (it && it.name) || String(id == null ? '' : id);
}

function bartersFor(itemId, mode, limit = 4) {
  if (!needs) return [];
  const rm = recipeMode(mode);
  const list = (needs.barterByReward.get(itemId) || []).filter((b) => !b.mode || b.mode === rm);
  return list.slice(0, limit).map((b) => {
    const t = econ && econ.traders && econ.traders[b.traderId];
    return {
      trader: (t && t.name) || (b.trader ? String(b.trader) : 'Trader'),
      level: Number(b.level) || 0,
      taskUnlock: b.taskUnlock ? econName(b.taskUnlock) : null,
      require: (b.require || []).map((r) => ({ name: econName(r.item), count: Number(r.count) || 0 })),
    };
  });
}

/**
 * Key details: where it's used (grouped by map), how to get it, spawn points,
 * and which quests / hideout upgrades still need it.
 * @param {string} id key item id
 * @param {string} modeArg price mode (the library can view another mode than the one in settings)
 * @param {object} ctx { settings, mode } current settings and active game mode
 */
export async function keyInfo(id, modeArg, ctx) {
  const mode = isMode(modeArg) ? modeArg : ctx.mode;
  const [e, n, usageIdx, spawn, locs, mapsIndex] = await Promise.all([
    ensureEcon(), ensureNeeds(), ensureKeyUsage(), ensureKeySpawn(), ensureKeyLocations(),
    loadJson('data/maps-index.json').catch(() => ({ list: [] })),
  ]);
  const mapNames = new Map((mapsIndex.list || []).map((m) => [m.id, m.name]));
  const usage = usageFor(usageIdx, id);
  const item = e.byId.get(id) || null;
  const p = item && item.p ? (item.p[mode] || item.p.regular) : null;
  const buy = ((p && p.buy) || []).filter((b) => b && b.p != null);
  const spawnList = spawnsFor(spawn.index, id);
  const loc = locs.get(id) || {};
  const done = await doneTaskNames(ctx.settings, ctx.mode);
  return {
    mode,
    name: (item && item.name) || null,
    usage,
    groups: groupByMap(usage),
    locations: loc.locations || [],
    spawnLocations: loc.spawns || [],
    spawns: (() => {
      const pts = loc.points || [];
      if (!pts.length) return groupSpawnsByMap(spawnList);
      // Same shape as groupSpawnsByMap ({mapId, mapName, count, points}). Upstream left out
      // count / mapName here, so cards showed "undefined" for keys with wiki spawn points.
      const byMap = new Map();
      for (const pt of pts) {
        if (!pt || !pt.mapId) continue;
        if (!byMap.has(pt.mapId)) {
          byMap.set(pt.mapId, { mapId: pt.mapId, map: pt.map || null, mapName: mapNames.get(pt.mapId) || pt.map || null, count: 0, points: [] });
        }
        const g = byMap.get(pt.mapId);
        g.count += 1;
        g.points.push({ x: pt.x, z: pt.z, floor: pt.floor || null });
      }
      return [...byMap.values()];
    })(),
    lootChance: !!(spawn.chance && spawn.chance.has(id)),
    chanceSpots: (spawn.chance && spawn.chance.get(id)) || [],
    acquire: {
      traders: buy.map((b) => ({ name: traderName(b.t), p: b.p })).sort((a, b) => a.p - b.p),
      flea: p ? (p.last != null ? p.last : (p.avg != null ? p.avg : null)) : null,
      avg24: p && p.avg != null ? p.avg : null,
      barters: bartersFor(id, mode),
      note: KEY_ACQUIRE_NOTES[id] || null,
      spots: KEY_ACQUIRE_SPOTS[id] || [],
    },
    tasks: n.reqDump ? filterTaskNeeds(taskNeedsFor(n.reqDump, recipeMode(mode), id), done) : [],
    hideout: filterHideoutNeeds(hideoutNeedsFor(n.hideoutIndex, id), hideoutSlice(ctx.settings, ctx.mode))
      .map((h) => ({ ...h, module: hideoutName(h.module) })),
  };
}

/** key id -> names of the maps where it opens something (lets the library filter keys by map) */
export async function keyMapIndex() {
  const out = {};
  for (const [k, names] of mapNamesByKey(await ensureKeyUsage())) out[k] = names;
  return out;
}

/** Hideout facilities for the settings page: [{ key, name, maxLevel }] */
export async function hideoutFacilities() {
  const n = await ensureNeeds();
  return (n.hideoutModules || []).map((m) => {
    const key = String((m && m.normalizedName) || '');
    const max = ((m && m.levels) || []).reduce((acc, lv) => Math.max(acc, Number(lv && lv.level) || 0), 0);
    return { key, name: hideoutName(key), maxLevel: max };
  }).filter((m) => m.key && m.maxLevel > 0);
}

/** Drop cached indexes after prices are refreshed. */
export function resetEconomy() {
  econ = null;
  needs = null;
  keySpawn = null;
}
