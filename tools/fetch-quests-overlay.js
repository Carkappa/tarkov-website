#!/usr/bin/env node
'use strict';

/**
 * 任务补录抓取（eftarkov 网站页 → data/quests-overlay.json）
 *
 * 背景：tarkov.dev 的任务快照（data/quests-dump.json，503 条）缺 2026-09 起新版本的
 * 任务（BTR 司机线「真实评价/我即 BTR」、Skier「圈地行动」、万圣节系列、逐光而行、
 * 破镜重圆 等，共 50+ 条）。kaedeori 的 API 与 tarkov.dev 同源同旧，但 **网站页面**
 * （https://www.eftarkov.com/task）收录得快，而且：
 *   - 任务列表页（/task?page=N）服务器端直出全量任务（id/名称/商人/地图）；
 *   - 任务详情页（/task/<id>）每个目标卡片自带目标坐标（data-marker-x/y，
 *     站点地图像素空间 data-map-width/height）和楼层；
 *   - 物品需求直接带 BSG 物品 id（/item/<id>）。
 * 互动地图页（/map/<mapId>）的 map-config JSON 里有全部任务标记，拿它做坐标标定：
 *   站点像素 → 归一化 → 我们投影空间的像素 → 一阶校正（用两边共有任务的最小二乘拟合）
 *   → unproject 回世界坐标。剧情落点（fetch-storylines）同款思路。
 *
 * 输出 data/quests-overlay.json：只含 quests-dump.json 里没有的任务，
 * 由 src/quests-data.js#applyQuestsOverlay() 在主进程两个消费口合并
 * （app:// 协议 + ensureQuestTasks）。上游哪天补齐了，同名去重自动让位。
 *
 * 用法:
 *   node tools/fetch-quests-overlay.js             # 全量
 *   node tools/fetch-quests-overlay.js --dry-run   # 只算不写
 *   node tools/fetch-quests-overlay.js --limit=3   # 冒烟
 */

const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const BASE = 'https://www.eftarkov.com';
const OUT = path.join(REPO, 'data', 'quests-overlay.json');
const CALIB_OUT = path.join(REPO, 'build', 'quests-overlay-calibration.json');
const QUEST_DUMP = path.join(REPO, 'data', 'quests-dump.json');
const MAPS_DUMP = path.join(REPO, 'data', 'maps-dump.json');

const UA = 'AquaMap/2.5 (+https://github.com/Watermiao1/Aquamap; open-source offline companion)';

const arg = (name, dflt) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}`));
  return a && a.includes('=') ? a.split('=')[1] : dflt;
};
const DRY = process.argv.includes('--dry-run');
const LIMIT = Number(arg('limit', 0)) || 0;
const ONLY = arg('only', null); // 任务名包含就只抓它（冒烟）

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retry(label, fn, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { lastErr = e; await sleep(700 * (i + 1)); }
  }
  throw new Error(`${label} 失败：${lastErr && lastErr.message}`);
}

function decode(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}
const strip = (s) => decode(String(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

async function getText(url) {
  return retry(url, async () => {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.text();
  });
}

// ---------------------------------------------------------------------------
// 投影（与 renderer/common/map-view.js#makeProjection / mapPixelBounds 同一实现）
// ---------------------------------------------------------------------------

function makeProj(detail) {
  const [n, r, i, a] = detail.transform || [];
  const rotation = ((detail.coordinateRotation || 0) * Math.PI) / 180;
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  return {
    project(x, z) {
      const rx = x * cos - z * sin;
      const rz = x * sin + z * cos;
      return { x: rx * n + r, y: rz * -i + a };
    },
    unproject(px, py) {
      const x0 = (px - r) / n, z0 = (py - a) / -i;
      return { x: x0 * cos + z0 * sin, z: -x0 * sin + z0 * cos };
    },
  };
}

function pixelBounds(detail, proj) {
  const [c1, c2] = detail.bounds;
  const pts = [
    proj.project(c1[0], c1[1]), proj.project(c1[0], c2[1]),
    proj.project(c2[0], c1[1]), proj.project(c2[0], c2[1]),
  ];
  const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
  const minX = Math.min(...xs), minY = Math.min(...ys);
  return { minX, minY, maxX: Math.max(...xs), maxY: Math.max(...ys), width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

// ---------------------------------------------------------------------------
// 1) 任务列表页：全量任务 {id, name, trader, mapText}
// ---------------------------------------------------------------------------

async function fetchTaskList() {
  const seen = new Map();
  for (let page = 1; page <= 60; page++) {
    const html = await getText(`${BASE}/task?page=${page}`);
    const chunks = html.split(/data-task-id="/).slice(1);
    if (!chunks.length) break;
    let added = 0;
    for (const chunk of chunks) {
      const id = chunk.slice(0, 24);
      if (!/^[a-f0-9]{24}$/.test(id)) continue;
      const name = (chunk.match(/task-list-title[^>]*>([^<]+)</) || [])[1];
      if (!name) continue;
      const trader = (chunk.match(/task-list-trader-avatar" title="([^"]+)"/) || [])[1] || '';
      const mapText = (chunk.match(/task-list-map"[^>]*>(?:<[^>]+>)*([^<]+)</) || [])[1] || '';
      if (!seen.has(id)) {
        seen.set(id, { id, name: strip(decode(name)), trader: strip(decode(trader)), mapText: strip(decode(mapText)) });
        added++;
      }
    }
    process.stdout.write(`\r[列表] 第 ${page} 页，累计 ${seen.size} 条`);
    // 翻过最后一页后站点会把最后一页原样返回，一条新的都加不进来 —— 到此为止
    if (!added) break;
    await sleep(120);
  }
  process.stdout.write('\n');
  return [...seen.values()];
}

// ---------------------------------------------------------------------------
// 2) 任务详情页：目标（文本 + 站点坐标 + 楼层）+ 物品需求
// ---------------------------------------------------------------------------

function parseDetail(html) {
  // --- 目标（顶部纯文本列表，顺序为准）---
  const objTexts = [];
  const olRe = /<div class="flex-1">\s*<div>([^<]{4,200})<\/div>/g;
  let m;
  while ((m = olRe.exec(html))) {
    const t = strip(decode(m[1]));
    if (t && !objTexts.includes(t)) objTexts.push(t);
  }

  // --- 目标卡片（带坐标的）---
  // 按 class="task-og-card" 切块，块里可能有嵌套 div，切到下一个卡片即可
  const cardIdx = [...html.matchAll(/class="task-og-card"/g)].map((x) => x.index);
  const cards = [];
  for (let k = 0; k < cardIdx.length; k++) {
    const block = html.slice(cardIdx[k], cardIdx[k + 1] || cardIdx[k] + 20000);
    const name = (block.match(/task-og-name[^>]*>([^<]+)</) || [])[1];
    const mapBtn = block.match(/href="(\/map\/([a-f0-9]{24})\?marker=([a-f0-9]{24}))"/);
    const floorKey = (block.match(/data-floor-key="([^"]*)"/) || [])[1] || '';
    const mw = Number((block.match(/data-map-width="([\d.]+)"/) || [])[1]) || 0;
    const mh = Number((block.match(/data-map-height="([\d.]+)"/) || [])[1]) || 0;
    const markers = [...block.matchAll(/data-marker-x="(-?[\d.]+)"\s+data-marker-y="(-?[\d.]+)"/g)]
      .map((x) => ({ x: Number(x[1]), y: Number(x[2]) }));
    cards.push({
      name: name ? strip(decode(name)) : '',
      mapId: mapBtn ? mapBtn[2] : null,
      markerId: mapBtn ? mapBtn[3] : null,
      floorKey, mw, mh, markers,
    });
  }

  // --- 物品需求（带 BSG 物品 id）---
  const items = [];
  const reqIdx = html.indexOf('task-item-requirements-list');
  if (reqIdx >= 0) {
    const seg = html.slice(reqIdx, reqIdx + 20000);
    for (const it of seg.split(/class="task-required-item"/).slice(1)) {
      const id = (it.match(/href="\/item\/([a-f0-9]{24})"/) || [])[1];
      if (!id) continue;
      const nameRaw = (it.match(/task-required-item-name[^>]*>([^<]+)</) || [])[1] || '';
      // 站点把数量写在名字里："WIFI摄像头 X 3" / "MS2000指示器 × 2"
      const nm = decode(nameRaw).replace(/\s+/g, ' ').trim();
      const cm = nm.match(/^(.*?)\s*[X×x]\s*(\d+)\s*$/);
      const name = strip(cm ? cm[1] : nm);
      const count = cm ? Number(cm[2]) || 1 : 1;
      if (!name) continue;
      items.push({ id, name, count });
    }
  }

  return { objTexts, cards, items };
}

// ---------------------------------------------------------------------------
// 3) 互动地图页：map-config（楼层尺寸 + 全部标记，供标定）
// ---------------------------------------------------------------------------

function parseMapConfig(html) {
  const start = html.indexOf('{"mapId"');
  if (start < 0) return null;
  const end = html.indexOf('</script>', start);
  let cfg;
  try { cfg = JSON.parse(html.slice(start, end)); } catch { return null; }
  const floors = new Map((cfg.floors || []).map((f) => [String(f.key), { width: Number(f.width), height: Number(f.height) }]));
  const markers = (cfg.markers || []).filter((mk) => mk.task_id && mk.marker_type === 'point')
    .map((mk) => ({
      id: mk.id, taskId: mk.task_id, title: strip(decode(mk.title || '')), desc: strip(decode(mk.description || '')),
      floor: String(mk.floor_key ?? ''), x: Number(mk.x), y: Number(mk.y),
    }));
  return { floors, markers };
}

// ---------------------------------------------------------------------------
// 4) 标定：站点像素空间 → 我们的像素空间（一阶校正，稳健拟合）
// ---------------------------------------------------------------------------

/** 站点像素 → 我们的像素（归一化，不带校正） */
function siteToPixelNoCal(x, y, w, h, pb) {
  const u = w > 0 ? x / w : 0, v = h > 0 ? y / h : 0;
  return { x: pb.minX + u * pb.width, y: pb.minY + v * pb.height };
}

function linearFit(arr, sk, tk) {
  const N = arr.length;
  if (N < 4) return null;
  let ss = 0, st = 0, sst = 0, stt = 0;
  for (const d of arr) { const s = d[sk], t = d[tk]; ss += s; st += t; sst += s * s; stt += t * t; }
  const den = N * sst - ss * ss;
  if (!den) return null;
  const A = (N * stt - ss * st) / den;
  const B = (st - A * ss) / N;
  let res = 0;
  for (const d of arr) res += (A * d[sk] + B - d[tk]) ** 2;
  return { A, B, rmse: Math.sqrt(res / N) };
}

/**
 * 用「两边共有的任务」标定一张图。
 * 共有标记 = 站点标记 title 命中 dump 任务名；dump 任务在该图的 zones 投影到
 * 我们的像素空间后取最近点为对应。两轮离群剔除（> 3×中位距离）。
 * @returns {{x:{A,B}, y:{A,B}, pairs:number, median:number}|null}
 */
function calibrateMap(siteMarkers, dumpTasks, mapId, mapDetail, floors) {
  const proj = makeProj(mapDetail);
  const pb = pixelBounds(mapDetail, proj);
  const byName = new Map(dumpTasks.map((t) => [t.name, t]));
  const samples = [];
  for (const mk of siteMarkers) {
    const t = byName.get(mk.title);
    if (!t) continue;
    const pxs = [];
    for (const o of t.objectives || []) {
      for (const z of o.zones || []) if (z.map === mapId) pxs.push(proj.project(z.x, z.z));
    }
    if (!pxs.length) continue;
    const dim = floors.get(mk.floor) || { width: 0, height: 0 };
    const p = siteToPixelNoCal(mk.x, mk.y, dim.width, dim.height, pb);
    let best = null;
    for (const q of pxs) {
      const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
      if (!best || d < best.d) best = { ...q, d };
    }
    samples.push({ sx: mk.x, sy: mk.y, mx: p.x, my: p.y, tx: best.x, ty: best.y, d: Math.sqrt(best.d), task: mk.title, desc: mk.desc });
  }
  if (samples.length < 4) return null;
  // 稳健化：两轮剔除离群（匹配错目标 / 标记与区域中心天生有偏差）
  let work = samples.slice();
  let median = 0;
  for (let round = 0; round < 2; round++) {
    const ds = work.map((d) => d.d).sort((a, b) => a - b);
    median = ds[Math.floor(ds.length / 2)];
    const keep = work.filter((d) => d.d <= Math.max(median * 3, 15));
    if (keep.length === work.length) break;
    work = keep.length >= 4 ? keep : work;
  }
  const fx = linearFit(work, 'mx', 'tx');
  const fy = linearFit(work, 'my', 'ty');
  if (!fx || !fy) return null;
  return { x: { A: fx.A, B: fx.B }, y: { A: fy.A, B: fy.B }, pairs: samples.length, used: work.length, median, pb };
}

/** 站点像素 → 世界坐标（带校正） */
function siteToWorld(x, y, w, h, pb, cal, proj) {
  const p = siteToPixelNoCal(x, y, w, h, pb);
  const cx = cal ? cal.x.A * p.x + cal.x.B : p.x;
  const cy = cal ? cal.y.A * p.y + cal.y.B : p.y;
  return proj.unproject(cx, cy);
}

/**
 * 把一个目标标记换算成 dump 的 zone；出界（防站点改版空间错位）返回 null。
 * 主解析路径和 og-card 兜底路径都必须走这里，别绕过出界检查。
 */
function buildZone(entry, cal, floorKey, mkx, mky, dimW, dimH, skipped, label) {
  const proj = makeProj(entry.detail);
  const pb = pixelBounds(entry.detail, proj);
  const h = floorToHeights(entry.detail, floorKey);
  const w = siteToWorld(mkx, mky, dimW, dimH, pb, cal, proj);
  const [c1, c2] = entry.detail.bounds;
  const lo = Math.min(c1[0], c2[0]) - 50, hi = Math.max(c1[0], c2[0]) + 50;
  const zlo = Math.min(c1[1], c2[1]) - 50, zhi = Math.max(c1[1], c2[1]) + 50;
  if (w.x < lo || w.x > hi || w.z < zlo || w.z > zhi) {
    skipped.push(`${label}：换算出界 (${w.x.toFixed(0)}, ${w.z.toFixed(0)})`);
    return null;
  }
  return {
    map: entry.id, x: +w.x.toFixed(2), y: h.y, z: +w.z.toFixed(2),
    top: h.y + (h.top - h.y), bottom: h.y - (h.y - h.bottom),
    outline: [
      [+(w.x - 12).toFixed(2), +(w.z - 12).toFixed(2)],
      [+(w.x - 12).toFixed(2), +(w.z + 12).toFixed(2)],
      [+(w.x + 12).toFixed(2), +(w.z + 12).toFixed(2)],
      [+(w.x + 12).toFixed(2), +(w.z - 12).toFixed(2)],
    ],
  };
}

// ---------------------------------------------------------------------------
// 5) 楼层 → 高度（y/top/bottom）
// ---------------------------------------------------------------------------

/** 站点楼层 key（'1' 地面 / '-1','-2' 地下 / '2','3' 楼上）→ dump zone 的 y/top/bottom */
function floorToHeights(mapDetail, floorKey) {
  const fk = String(floorKey ?? '');
  // 地面（默认）：不落任何 extents 区间 = 基础层，y=0 与 dump 里地面 zone 一致
  if (!fk || fk === '1' || fk === '0') return { y: 0, top: 3, bottom: -3 };
  const layers = (mapDetail.layers || [])
    .map((l) => {
      const ext = (l.extents || []).find((e) => Array.isArray(e.height) && Number.isFinite(Number(e.height[0])));
      if (!ext) return null;
      return { name: l.name, lo: Number(ext.height[0]), hi: Number(ext.height[1]) };
    })
    .filter(Boolean);
  if (!layers.length) return { y: 0, top: 3, bottom: -3 };
  const n = Number(fk);
  if (Number.isFinite(n) && n <= -1) {
    // 地下：取高度上限 < 0 的层里最靠近地面的（-1），更深的依次（-2 …）
    const below = layers.filter((l) => l.hi < 0).sort((a, b) => b.hi - a.hi);
    const l = below[-n - 1] || below[below.length - 1] || below[0];
    if (l) return { y: (l.lo + l.hi) / 2, top: l.hi, bottom: l.lo };
  }
  if (Number.isFinite(n) && n >= 2) {
    // 楼上：取高度下限 > 0 的层里最矮的（2 层），更高依次（3 …）
    const above = layers.filter((l) => l.lo > 0).sort((a, b) => a.lo - b.lo);
    const l = above[n - 2] || above[above.length - 1] || above[0];
    if (l) return { y: (l.lo + l.hi) / 2, top: l.hi, bottom: l.lo };
  }
  return { y: 0, top: 3, bottom: -3 };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

(async () => {
  const dump = JSON.parse(fs.readFileSync(QUEST_DUMP, 'utf8'));
  const mapsDump = JSON.parse(fs.readFileSync(MAPS_DUMP, 'utf8'));
  const mapById = new Map(mapsDump.maps.map((m) => [m.id, m]));
  const dumpNames = new Set(dump.tasks.map((t) => t.name));
  const traderByNick = new Map();
  for (const tr of dump.traders || []) {
    if (tr.nickname) traderByNick.set(tr.nickname, tr.id);
    if (tr.name) traderByNick.set(tr.name, tr.id);
  }

  console.log('[1/4] 抓任务列表…');
  const all = await fetchTaskList();
  console.log(`[列表] 共 ${all.length} 条任务`);
  let missing = all.filter((r) => !dumpNames.has(r.name));
  if (ONLY) missing = missing.filter((r) => r.name.includes(ONLY));
  if (LIMIT) missing = missing.slice(0, LIMIT);
  console.log(`[差异] 站点有、dump 没有：${missing.length} 条${ONLY ? `（过滤 ${ONLY}）` : ''}`);
  if (!missing.length) {
    console.log('没有需要补录的任务。');
    process.exitCode = 0;
    if (!DRY && fs.existsSync(OUT)) fs.writeFileSync(OUT, JSON.stringify({ fetchedAt: new Date().toISOString(), source: `${BASE}/task`, attribution: '任务说明与坐标来自「逃离塔科夫中文Wiki」（https://www.eftarkov.com），本软件为开源非商业项目，内容版权归原作者所有。', tasks: [] }, null, 1));
    return;
  }

  console.log('[2/4] 抓任务详情页…');
  const details = [];
  const needMaps = new Set();
  for (const row of missing) {
    process.stdout.write(`\r[详情] ${details.length + 1}/${missing.length} ${row.name.slice(0, 20).padEnd(20)}`);
    const html = await getText(`${BASE}/task/${row.id}`);
    const parsed = parseDetail(html);
    details.push({ row, ...parsed });
    for (const c of parsed.cards) if (c.mapId) needMaps.add(c.mapId);
    await sleep(150);
  }
  process.stdout.write('\n');

  console.log(`[3/4] 抓互动地图页做坐标标定（${needMaps.size} 张图）…`);
  const calib = new Map();
  const calibReport = [];
  for (const mapId of needMaps) {
    const entry = mapById.get(mapId);
    const mapName = entry ? entry.name || entry.detail?.name : mapId;
    if (!entry || !entry.detail) {
      console.log(`  [跳过] ${mapName}：maps-dump 里没有这张图，补录目标将没有落点`);
      continue;
    }
    process.stdout.write(`  [标定] ${mapName} …`);
    const html = await getText(`${BASE}/map/${mapId}`);
    const cfg = parseMapConfig(html);
    if (!cfg) { console.log(' 解析失败'); continue; }
    const cal = calibrateMap(cfg.markers, dump.tasks, mapId, entry.detail, cfg.floors);
    if (cal) {
      console.log(` ${cal.pairs} 对样本（用 ${cal.used}），中位偏差 ${cal.median.toFixed(1)}px`);
      calib.set(mapId, cal);
      calibReport.push({ mapId, mapName, ...cal, pb: undefined });
    } else {
      console.log(' 样本不足（<4），只用归一化');
      calibReport.push({ mapId, mapName, pairs: 0, note: '样本不足，未校正' });
    }
    await sleep(200);
  }

  console.log('[4/4] 生成补录任务…');
  const tasks = [];
  let zonesTotal = 0;
  const skippedZones = [];
  for (const d of details) {
    const mapIds = [...new Set(d.cards.map((c) => c.mapId).filter(Boolean))];
    const traderId = traderByNick.get(d.row.trader) || null;
    const objectives = [];
    let idx = 0;
    for (const text of d.objTexts) {
      const card = d.cards.find((c) => c.name === text) || null;
      const zones = [];
      if (card && card.mapId && card.markers.length) {
        const entry = mapById.get(card.mapId);
        const pbCal = calib.get(card.mapId);
        if (entry && entry.detail) {
          for (const mk of card.markers) {
            const zone = buildZone(entry, pbCal, card.floorKey, mk.x, mk.y, card.mw, card.mh, skippedZones, `${d.row.name} / ${text.slice(0, 16)}`);
            if (zone) { zones.push(zone); zonesTotal++; }
          }
        }
      }
      // 物品：目标文本能对上物品需求的按 id 挂上（数量照抄）。
      // 匹配用归一化文本（站点写 "WIFI摄像头"，目标写 "Wi-Fi 摄像头"，空格/连字符不保守）
      const norm = (s) => String(s).toLowerCase().replace(/[\s\-—－_·.、，]/g, '');
      const item = d.items.find((it) => {
        const inName = norm(it.name), inText = norm(text);
        return inText.includes(inName) || inName.includes(inText.slice(0, 8)) && inText.length <= inName.length + 4;
      });
      const isItemObj = Boolean(item && item.id);
      objectives.push({
        id: `${d.row.id}-${idx}`,
        // 带物品的目标用 plantItem（放进图里的工具/货物），「本图要带」才会统计它；
        // 纯点位/击杀/对话目标一律 visit
        type: isItemObj ? 'plantItem' : 'visit',
        text,
        count: 1,
        optional: false,
        maps: card && card.mapId ? [card.mapId] : mapIds,
        item: null,
        requiredKeys: [],
        itemIds: item ? [item.id] : [],
        itemTotal: item ? item.count : 0,
        zones,
        spots: [],
      });
      idx++;
    }
    // og-card 里有、纯文本列表没有的目标（解析容错），也补上
    for (const c of d.cards) {
      if (c.name && !d.objTexts.includes(c.name)) {
        const zones = [];
        const entry = c.mapId ? mapById.get(c.mapId) : null;
        const pbCal = c.mapId ? calib.get(c.mapId) : null;
        if (entry && entry.detail && c.markers.length) {
          for (const mk of c.markers) {
            const zone = buildZone(entry, pbCal, c.floorKey, mk.x, mk.y, c.mw, c.mh, skippedZones, `${d.row.name} / ${c.name.slice(0, 16)}`);
            if (zone) { zones.push(zone); zonesTotal++; }
          }
        }
        objectives.push({
          id: `${d.row.id}-${idx}`, type: 'visit', text: c.name, count: 1, optional: false,
          maps: c.mapId ? [c.mapId] : [], item: null, requiredKeys: [],
          itemIds: [], itemTotal: 0, zones, spots: [],
        });
        idx++;
      }
    }
    tasks.push({
      id: d.row.id,
      name: d.row.name,
      nameEn: null,
      trader: traderId,
      level: 1,
      stage: 0,
      kappa: false,
      lightkeeper: false,
      wiki: null,
      requires: [],
      maps: mapIds,
      objectives,
      _eftarkov: { trader: d.row.trader, mapText: d.row.mapText, items: d.items },
    });
  }

  const withZones = tasks.filter((t) => t.objectives.some((o) => o.zones.length)).length;
  console.log(`\n[生成] ${tasks.length} 条任务，${zonesTotal} 个落点（${withZones} 条任务带落点）`);
  if (skippedZones.length) console.log(`[丢弃] ${skippedZones.length} 个出界落点：\n  ` + skippedZones.join('\n  '));

  if (DRY) {
    console.log('[dry-run] 不写文件。任务名清单：');
    console.log(tasks.map((t) => t.name).join(' | '));
    return;
  }

  const out = {
    fetchedAt: new Date().toISOString(),
    source: `${BASE}/task`,
    attribution: '任务说明与坐标来自「逃离塔科夫中文Wiki」（https://www.eftarkov.com），本软件为开源非商业项目，内容版权归原作者所有。',
    tasks,
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(`[完成] 写入 ${OUT}（${tasks.length} 条）`);
  try {
    fs.mkdirSync(path.dirname(CALIB_OUT), { recursive: true });
    fs.writeFileSync(CALIB_OUT, JSON.stringify(calibReport, null, 1));
  } catch { /* 标定报告写不上就算了 */ }
})().catch((e) => {
  console.error('[失败]', e.message);
  process.exitCode = 1;
});
