#!/usr/bin/env node
'use strict';

/**
 * 钥匙「开锁地点 / 刷点」索引补录（data/key-locations.json）。
 *
 * 上游 maps-dump 的 `locks` 只有游戏世界坐标、**没有楼层**，而且保险箱/容器那类锁
 * 在图上根本没有锁点（「疗养院西楼 321 房间保险箱钥匙」这种）。eftarkov 有楼层，抓它。
 *
 * 三级来源，逐级兜底（越靠前越准）：
 *   1. **地图页 map-config**（首选）：`/map/<mapId>` 里内嵌 `<script id="map-config">`，
 *      含该图**全部标记**，每条带 `key_item_id` + `floor_key` + 标题。
 *      一张图一次请求，能覆盖这张图上所有钥匙（比逐个物品页省 200+ 次请求）。
 *      标题含「刷点」的是钥匙自己的刷新点，其余是开锁地点。
 *   2. **物品页卡片**：`/item/<id>?tab=key` 的 `.key-map-location-card`
 *      （保险箱/容器那类锁在图上没有标记，只有物品页有）。
 *   3. **上游锁点**：maps-dump 的 `locks`，只有地图、没有楼层/处数。
 *   4. **钥匙列表页**：`/key` 每行的「所属地图」，只写 `approx: true`（只知道在哪张图）。
 *
 * 用法:
 *   node tools/fetch-key-locations.js              # 补缺失 + 升级「没有楼层」的弱条目
 *   node tools/fetch-key-locations.js --all        # 全部重算（会覆盖已有条目）
 *   node tools/fetch-key-locations.js --ids=a,b    # 只处理指定钥匙
 *   node tools/fetch-key-locations.js --refresh    # 忽略 HTML/JSON 缓存
 *
 * 缓存: build/upstream/keys/（map-<mapId>.json / item-<itemId>.html / list.html）
 * 输出: data/key-locations.json
 */

const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const OUT = path.join(REPO, 'data', 'key-locations.json');
const ECON = path.join(REPO, 'data', 'economy-dump.json');
const MAPS = path.join(REPO, 'data', 'maps-dump.json');
const BASE = 'https://www.eftarkov.com';
const UA = 'Mozilla/5.0 (compatible; aquamap/2.6; +https://github.com/Watermiao1/Aquamap)';

const arg = (name, dflt) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}`));
  return a && a.includes('=') ? a.split('=')[1] : dflt;
};
const CACHE = path.resolve(REPO, arg('cache', path.join('build', 'upstream', 'keys')));
const REFRESH = process.argv.includes('--refresh');
const ALL = process.argv.includes('--all');
const ONLY_IDS = (arg('ids', '') || '').split(',').map((s) => s.trim()).filter(Boolean);

const FLOOR_RE = /^(地下\d+层|\d+层)$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf-8'));

async function fetchText(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      last = e;
      await sleep(700 * (i + 1));
    }
  }
  throw new Error(`${url} 失败：${last && last.message}`);
}

/** floor_key（-1/1/2/3）-> 「地下1层 / 1层」 */function floorLabel(key) {
  const s = String(key == null ? '' : key).trim();
  if (!s) return '';
  const under = s.match(/^-(\d+)$/);
  if (under) return `地下${under[1]}层`;
  const above = s.match(/^(\d+)$/);
  return above ? `${above[1]}层` : '';
}

function sortFloors(floors) {
  const val = (f) => {
    const under = f.match(/^地下(\d+)层$/);
    if (under) return -Number(under[1]);
    const above = f.match(/^(\d+)层$/);
    return above ? Number(above[1]) : 0;
  };
  return [...floors].sort((a, b) => val(a) - val(b));
}

/**
 * 这条标记/卡片是不是「刷点」。
 *
 * 上游两种写法都有：`RB-OB钥匙刷点#1`、`RB-OB钥匙刷新点#1`（实测储备站用后者）。
 * 只匹配「刷点」会把「刷新点」漏掉、当成开锁地点，处数直接翻几倍。
 */
function isSpawnTitle(title) {
  return /刷(?:新)?点/.test(String(title || ''));
}

/** 物品页卡片：<a href="/map/<id>?marker=.." class="key-map-location-card">… */
function parseItemCards(html) {
  const out = [];
  const RE = /<a href="\/map\/([0-9a-f]{24})\?marker=([0-9a-f]+)"[^>]*class="key-map-location-card"[\s\S]*?<span>([^<]+)<\/span>\s*<span class="key-map-location-floor">([^<]*)<\/span>\s*<\/div>\s*<div class="key-map-location-title">([^<]*)<\/div>/g;
  let m;
  while ((m = RE.exec(html))) {
    out.push({
      mapId: m[1],
      map: m[3].trim(),
      floor: (m[4] || '').trim(),
      title: (m[5] || '').trim(),
    });
  }
  return out;
}

/** 钥匙列表页：每行 -> {itemId: 所属地图中文名} */
function parseKeyListMaps(html) {
  const out = new Map();
  const rows = [...html.matchAll(/<tr data-sub="[^"]*" data-name="([^"]*)">([\s\S]*?)<\/tr>/g)];
  for (const r of rows) {
    const m = r[2].match(/\/item\/([0-9a-f]{24})[\s\S]*?<small>([^<]*)<\/small>/);
    if (m) out.set(m[1], m[2].trim());
  }
  return out;
}

/** 一组标记 -> [{mapId, map, floors, count}] */
function groupByMap(items) {
  const bag = new Map();
  for (const it of items) {
    if (!bag.has(it.mapId)) bag.set(it.mapId, { mapId: it.mapId, floors: [], count: 0 });
    const g = bag.get(it.mapId);
    g.count += 1;
    if (it.floor && FLOOR_RE.test(it.floor) && !g.floors.includes(it.floor)) g.floors.push(it.floor);
  }
  return [...bag.values()].sort((a, b) => b.count - a.count);
}

(async () => {
  const econ = readJson(ECON);
  const mapsDump = readJson(MAPS);
  const current = readJson(OUT);

  const nameById = new Map((econ.keys || []).map((k) => [k.id, k.name]));
  const mapNameById = new Map();
  const mapIdByName = new Map();
  const mapTargets = [];
  for (const m of mapsDump.maps || []) {
    if (!m.detail) continue;
    mapNameById.set(m.detail.id, m.name);
    for (const alt of m.detail.altMaps || []) mapNameById.set(alt, m.name);
    if (!mapIdByName.has(m.name)) mapIdByName.set(m.name, m.detail.id);
    if (!mapTargets.some((t) => t.id === m.detail.id)) mapTargets.push({ id: m.detail.id, name: m.name });
  }
  // 上游锁点（第三级兜底）
  const lockMapsByKey = new Map();
  for (const m of mapsDump.maps || []) {
    for (const l of (m.detail && m.detail.locks) || []) {
      const id = l.key && l.key.id;
      if (!id) continue;
      if (!lockMapsByKey.has(id)) lockMapsByKey.set(id, new Set());
      lockMapsByKey.get(id).add(m.detail.id);
    }
  }

  fs.mkdirSync(CACHE, { recursive: true });

  // ---------- 阶段 1：地图页 map-config ----------
  const fromMaps = new Map(); // keyItemId -> {locations:[], spawns:[]}
  for (let i = 0; i < mapTargets.length; i++) {
    const t = mapTargets[i];
    const file = path.join(CACHE, `map-${t.id}.json`);
    let cfg = null;
    try {
      if (!REFRESH && fs.existsSync(file) && fs.statSync(file).size > 256) {
        cfg = readJson(file);
      } else {
        const html = await fetchText(`${BASE}/map/${t.id}`);
        const m = html.match(/<script id="map-config" type="application\/json">([\s\S]*?)<\/script>/);
        if (!m) throw new Error('页面里没有 map-config');
        cfg = JSON.parse(m[1]);
        fs.writeFileSync(file, JSON.stringify(cfg));
        await sleep(300);
      }
    } catch (e) {
      console.log(`[keys] 跳过 ${t.name}：${e.message}`);
      continue;
    }
    let n = 0;
    for (const mk of cfg.markers || []) {
      const id = mk.key_item_id;
      if (!id) continue;
      if (!fromMaps.has(id)) fromMaps.set(id, { locations: [], spawns: [] });
      const rec = fromMaps.get(id);
      const isSpawn = isSpawnTitle(mk.title);
      const item = { mapId: t.id, map: t.name, floor: floorLabel(mk.floor_key) };
      (isSpawn ? rec.spawns : rec.locations).push(item);
      n++;
    }
    console.log(`[keys] 地图 ${t.name}：钥匙标记 ${n} 个`);
  }

  const idx = new Map();
  for (const [id, rec] of fromMaps) {
    const locations = groupByMap(rec.locations).map((g) => ({
      mapId: g.mapId, map: mapNameById.get(g.mapId) || '', floors: sortFloors(g.floors), count: g.count, src: 'map',
    }));
    const spawns = groupByMap(rec.spawns).map((g) => ({
      mapId: g.mapId, map: mapNameById.get(g.mapId) || '', floors: sortFloors(g.floors), count: g.count, src: 'map',
    }));
    idx.set(id, { locations, spawns });
  }

  // ---------- 目标集合 ----------
  // 「已解决」= 每条 location 要么有楼层、要么已经标了 approx（只知道地图）、要么来自上游锁点。
  // 这样重复跑不会把同一批弱条目反复重写；要强制重算用 --all。
  const resolved = (v) => Array.isArray(v && v.locations) && v.locations.length > 0
    && v.locations.every((l) => (l.floors || []).length || l.approx || l.src === 'lock');
  const allIds = [...nameById.keys()];
  let targets;
  if (ONLY_IDS.length) targets = ONLY_IDS.filter((id) => nameById.has(id));
  else if (ALL) targets = allIds;
  else targets = allIds.filter((id) => !resolved(current.keys[id]));

  console.log(`[keys] 目标 ${targets.length} 把（总 ${allIds.length}，现有 ${Object.keys(current.keys).length}）`);

  // ---------- 阶段 2：物品页（地图上没有标记的，多半是保险箱/容器锁） ----------
  const itemCache = new Map();
  async function itemCards(id) {
    if (itemCache.has(id)) return itemCache.get(id);
    const file = path.join(CACHE, `item-${id}.html`);
    let html = '';
    if (!REFRESH && fs.existsSync(file) && fs.statSync(file).size > 1024) html = fs.readFileSync(file, 'utf-8');
    else {
      html = await fetchText(`${BASE}/item/${id}?tab=key`);
      fs.writeFileSync(file, html);
      await sleep(350);
    }
    const cards = parseItemCards(html);
    itemCache.set(id, cards);
    return cards;
  }

  // ---------- 阶段 4 需要：列表页地图 ----------
  let listMaps = null;
  async function keyListMaps() {
    if (listMaps) return listMaps;
    const file = path.join(CACHE, 'list.html');
    let html = '';
    if (!REFRESH && fs.existsSync(file) && fs.statSync(file).size > 1024) html = fs.readFileSync(file, 'utf-8');
    else {
      html = await fetchText(`${BASE}/key`);
      fs.writeFileSync(file, html);
    }
    listMaps = parseKeyListMaps(html);
    return listMaps;
  }

  let added = 0;
  let upgraded = 0;
  let kept = 0;
  const unresolved = [];
  const approxOnly = [];
  const problems = [];

  for (let i = 0; i < targets.length; i++) {
    const id = targets[i];
    const name = nameById.get(id);
    let entry = null;

    // 1) 地图标记
    const m = idx.get(id);
    if (m && (m.locations.length || m.spawns.length)) {
      entry = { name, locations: m.locations };
      if (m.spawns.length) entry.spawns = m.spawns;
    }

    // 2) 物品页卡片
    if (!entry) {
      let cards = [];
      try { cards = await itemCards(id); } catch (e) { problems.push(`${name} 物品页失败：${e.message}`); }
      if (cards.length) {
        const locs = [];
        const sps = [];
        for (const c of cards) (isSpawnTitle(c.title) ? sps : locs).push(c);
        const keep = (arr) => groupByMap(arr).filter((g) => mapNameById.has(g.mapId)).map((g) => ({
          mapId: g.mapId, map: mapNameById.get(g.mapId), floors: sortFloors(g.floors), count: g.count, src: 'item',
        }));
        const l = keep(locs);
        const s = keep(sps);
        if (l.length || s.length) {
          entry = { name, locations: l };
          if (s.length) entry.spawns = s;
        }
      }
    }

    // 3) 上游锁点（只有地图）
    if (!entry && lockMapsByKey.has(id)) {
      const l = [...lockMapsByKey.get(id)].filter((mid) => mapNameById.has(mid)).map((mid) => ({
        mapId: mid, map: mapNameById.get(mid), floors: [], count: 1, src: 'lock',
      }));
      if (l.length) entry = { name, locations: l };
    }

    // 4) 列表页只给地图 -> approx
    if (!entry) {
      try {
        const maps = await keyListMaps();
        const mapName = maps.get(id);
        const mapId = mapName ? mapIdByName.get(mapName) : null;
        if (mapId) {
          entry = {
            name,
            locations: [{ mapId, map: mapName, floors: [], count: 1, src: 'list', approx: true }],
          };
          approxOnly.push(name);
        }
      } catch (e) { problems.push(`${name} 列表页失败：${e.message}`); }
    }

    if (!entry) { unresolved.push(`${name}(${id})`); continue; }

    const prev = current.keys[id];
    current.keys[id] = entry;
    if (prev) upgraded++; else added++;
    if ((i + 1) % 20 === 0) console.log(`[keys] ${i + 1}/${targets.length}…`);
  }

  current._note = '钥匙「开锁地点 / 刷点」索引。locations = 开锁地点（地图/楼层/几处）；spawns = 钥匙本身的刷新点。'
    + 'src=map 来自 eftarkov 地图页标记，src=item 来自物品页卡片（保险箱/容器锁只在这里），'
    + 'src=lock 只有上游锁点的地图，src=list 只从钥匙列表页知道所属地图（approx: true，处数未确认）。'
    + '上游 maps-dump 的 locks 只有游戏世界坐标、没有楼层；eftarkov 的 marker 坐标是 SVG 像素，不能当游戏坐标用，所以只取地图/楼层/数量。';
  current._source = 'https://www.eftarkov.com/key';
  current._fetchedAt = new Date().toISOString();
  // 两边都查不到的钥匙：写下来，下次抓取时对照（多数是车钥匙/工具这类本来就没有固定开锁地点）。
  // 按「当前所有钥匙里还没有条目的」算，不依赖本轮 targets —— 否则重复跑一次就把清单清空了。
  current._missing = allIds
    .filter((id) => !current.keys[id])
    .map((id) => ({ id, name: nameById.get(id) }));

  fs.writeFileSync(OUT, JSON.stringify(current, null, 1) + '\n');

  console.log(`[keys] 新增 ${added}，升级 ${upgraded}，共 ${Object.keys(current.keys).length} 把`);
  if (approxOnly.length) console.log(`[keys] 只知道地图（approx）：${approxOnly.length}\n  ` + approxOnly.join('\n  '));
  if (unresolved.length) console.log(`[keys] 完全没数据：${unresolved.length}\n  ` + unresolved.join('\n  '));
  if (problems.length) console.log(`[keys] 待确认：${problems.length}\n  ` + problems.slice(0, 12).join('\n  '));
})().catch((e) => {
  console.error('[keys] 失败：', (e && e.stack) || e);
  process.exit(1);
});
