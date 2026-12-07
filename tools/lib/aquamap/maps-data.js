'use strict';

/**
 * 地图数据加载与查询
 * data/maps-dump.json 结构: { maps: [ { id, name, detail } ] }
 * detail 含: key, name, transform, coordinateRotation, bounds, svgPath, svgLayer,
 *            layers(楼层), extracts, transits, bosses, spawns, btrStops,
 *            locks, switches, hazards, lootContainers, lootLoose, stationaryWeapons, labels
 *
 * 底图有两种：早期图的 svgPath（矢量）与实验室/迷宫/破冰船的 tilePath（原站卫星图瓦片）。
 * 后者需要 data/tiles 下真的下过瓦片才算可用，见 src/tiles.js。
 *
 * 上游缺漏的点位补在 data/manual-extracts.json，加载时由 applyOverlay 合并（见下）。
 */
const fs = require('fs');
const path = require('path');
const { localTileDirs } = require('./tiles');
const { applyExtractConditions } = require('./extract-conditions');
const { RAIDCODE_TO_MAPKEY, RAIDCODE_TO_MAPID, EVENT_RAIDCODE_RE } = require('./constants');

const OVERLAY_FILE = 'manual-extracts.json';
// 上游地图数据串图/挂错点的纠正层（如中心区混进森林的 UN路障 / Scav地堡）
const EXTRACT_FIXES_FILE = 'extract-fixes.json';
// 同名点位的判重半径（米）：撤离点/转移点这些点位尺度都在百米级，
// 超过这个距离的同名条目当作真的两个点，别误删。
const OVERLAY_DUP_RADIUS = 150;

/** 两个点位是不是同一个地方（没坐标就只按名字算）。 */
function samePlace(a, b) {
  if (!a || !b) return true;
  const ax = Number(a.x), az = Number(a.z != null ? a.z : a.y);
  const bx = Number(b.x), bz = Number(b.z != null ? b.z : b.y);
  if (![ax, az, bx, bz].every(Number.isFinite)) return true;
  return Math.hypot(ax - bx, az - bz) <= OVERLAY_DUP_RADIUS;
}

/**
 * 判重命中时，把人工补录里**上游缺的**字段补过去。
 *
 * 典型：灯塔「通往军事基地的载具撤离点」——上游后来补上了这个点，但只给了
 * `position`（连 `outline` 都没有），而人工补录那份是画好的 4 点多边形。
 * 直接删人工条目会连区域形状一起丢；两条都留就是地图上同一个点画两遍
 * （用户 2026-11-17："通往军事基地的路重复了"）。所以：合并成一条，缺什么补什么。
 */
const OVERLAY_FILL_FIELDS = ['outline', 'top', 'bottom', 'enName'];
function fillMissingFields(dst, src) {
  if (!dst || !src) return false;
  let filled = false;
  for (const k of OVERLAY_FILL_FIELDS) {
    if (dst[k] != null && dst[k] !== '') continue;   // 上游有就别覆盖
    if (src[k] == null || src[k] === '') continue;
    dst[k] = src[k];
    filled = true;
  }
  return filled;
}
// 每日在线刷新的 Boss 点位覆盖层（tools/update-bosses.js --out 写出来）
const BOSS_LIVE_FILE = 'bosses-live.json';
// BOSS 精确刷新点（含坐标，来自 eftarkov.com，2026-11-29）
const BOSS_POINTS_FILE = 'boss-points.json';
// Boss 归属错误的人工纠正层（上游把 boss 挂错图时用，必须排在 BOSS_LIVE_FILE 之后）
const BOSS_FIXES_FILE = 'boss-fixes.json';
// 楼层高度纠正层（上游个别 2nd Floor 的高度区间写到了地面层）
const FLOOR_FIXES_FILE = 'floor-fixes.json';

let DATA = null; // { maps, byId, byKey, tileDirs: Map<detailId, {...}>, manual: {applied, maps} }

/**
 * 合并人工补录点位（data/manual-extracts.json）。
 *
 * 为什么要有这个：上游（kaedeori 站台，与 tarkov.dev 同源）的地图数据本身有缺漏，
 * 典型如灯塔缺「通往军事基地的路（载具撤离点）」等 5 条撤离点（游戏内实际存在）。
 * maps-dump.json 是抓取脚本的产物、会被 `npm run fetch:data` 整体覆盖，所以补录
 * 一律放 overlay 文件，在这里合并进 detail，抓取多少次都不会丢。
 *
 * 合并规则：按 detail[id] 分图，键名即 detail 里的数组字段（extracts/transits/...）；
 * 同 id 已存在（上游后来自己补上了）则跳过，避免重复。
 *
 * 踩过的坑：上游补齐那 5 条时用的是**它自己的 id**，不是补录文件里的 id，所以只按 id
 * 判重根本拦不住 —— 灯塔一度变成 18 条撤离点、其中 5 条重名（「南部大路」两份之类）。
 * 因此再加一条判重：同名字段 + 坐标距离在 OVERLAY_DUP_RADIUS 内，就算同一个点。
 *
 * @returns {{applied: number, maps: string[], skipped: number}}
 */
function applyOverlay(maps, dataRoot, file = OVERLAY_FILE) {
  const stat = { applied: 0, skipped: 0, maps: [] };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try {
    ov = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] manual-extracts.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const ovMaps = (ov && ov.maps) || {};
  for (const m of maps) {
    const detail = m.detail;
    if (!detail) continue;
    const entry = ovMaps[detail.id] || ovMaps[m.id];
    if (!entry) continue;
    for (const [key, list] of Object.entries(entry)) {
      if (key.startsWith('_') || !Array.isArray(list)) continue;
      if (!Array.isArray(detail[key])) detail[key] = [];
      const ids = new Set(detail[key].map((x) => x && x.id).filter(Boolean));
      // 同名点位的位置集合：上游补齐时 id 不同但名字一样，靠它拦住重复
      const byName = new Map();
      for (const it of detail[key]) {
        if (!it || !it.name) continue;
        if (!byName.has(it.name)) byName.set(it.name, []);
        byName.get(it.name).push(it.position);
      }
      for (const item of list) {
        if (item && item.id && ids.has(item.id)) { stat.skipped++; continue; }
        if (item && item.name && byName.has(item.name)
          && byName.get(item.name).some((pos) => samePlace(pos, item.position))) {
          // 上游已经有这个点了（同名 + 150m 内）：**不再加一条**，否则地图上画两遍。
          // 但上游那份可能缺字段（实测只有 position、没有 outline），用人工的补上。
          const existing = detail[key].find((x) => x && x.name === item.name
            && samePlace(x.position, item.position));
          if (existing && fillMissingFields(existing, item)) stat.filled = (stat.filled || 0) + 1;
          stat.skipped++;
          continue;
        }
        detail[key].push(item);
        if (item && item.id) ids.add(item.id);
        if (item && item.name) {
          if (!byName.has(item.name)) byName.set(item.name, []);
          byName.get(item.name).push(item.position);
        }
        stat.applied++;
      }
    }
    if (!stat.maps.includes(detail.id)) stat.maps.push(detail.id);
  }
  return stat;
}

/**
 * 撤离点纠正层（data/extract-fixes.json）。
 *
 * 上游偶尔把别的图的撤离点串进来：中心区（Ground Zero）的 extracts 里就同时出现了
 * 森林的「UN路障」和「Scav地堡」，坐标和森林那两条几乎完全一样（Scav地堡连 y 都一样），
 * eftarkov 的中心区页面也没有这两个点。maps-dump.json 会被 fetch:data 覆盖，所以
 * 删除类纠正不能直接改 dump，只能放在这里按地图删。
 *
 * 格式：{ maps: { <mapId|mapKey>: { removeExtracts: ['名字', ...] } } }
 * @returns {{removed: number, maps: string[]}}
 */
function applyExtractFixes(maps, dataRoot, file = EXTRACT_FIXES_FILE) {
  const stat = { removed: 0, maps: [] };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try {
    ov = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] extract-fixes.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const ovMaps = (ov && ov.maps) || {};
  for (const m of maps) {
    const detail = m.detail;
    if (!detail) continue;
    const entry = ovMaps[detail.id] || ovMaps[m.id] || ovMaps[detail.key];
    if (!entry || !Array.isArray(entry.removeExtracts) || !entry.removeExtracts.length) continue;
    const drop = new Set(entry.removeExtracts.map((x) => String(x)));
    const list = Array.isArray(detail.extracts) ? detail.extracts : [];
    const kept = list.filter((e) => !e || !drop.has(String(e.name)));
    const n = list.length - kept.length;
    if (n > 0) {
      detail.extracts = kept;
      stat.removed += n;
      stat.maps.push(detail.name || detail.id);
    }
  }
  return stat;
}

/**
 * 活动变体图（万圣节「疫区」版）：id 形如 halloween-factory / halloween-laboratory，
 * 和主图**共用同一个 detail.key**（工厂疫区 key 也是 factory，实验室疫区 key 也是 the-lab），
 * 而 maps-dump.json 里它们排在最前面。
 *
 * 踩过的坑：byKey 原来"先到先得"，于是 getByKey('factory') 拿到的是工厂疫区、
 * getByKey('the-lab') 拿到的是实验室疫区 —— 日志一进普通工厂/实验室就切到疫区图
 * （底图一样，但任务/撤离点/钥匙全是活动版的，用户看到的就是"普通工厂被识别成疫情工厂"）。
 *
 * 规则：主图优先占 key，变体只保留自己的 id（byId 仍可精确访问，界面下拉框里也还在）。
 */
function isVariantMap(detail) {
  return /^halloween-/.test(String((detail && detail.id) || ''));
}

/**
 * 楼层高度纠正层（data/floor-fixes.json）。
 * 格式：{ "<mapId|mapKey>": { "<bounds 里的区域名>": { "height": [min, max] } } }
 * 只改 extents[].height，不动区域矩形；maps-dump 被重新抓取也不会丢。
 */
function applyFloorFixes(maps, dataRoot, file = FLOOR_FIXES_FILE) {
  const stat = { fixed: 0, maps: [] };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try { ov = JSON.parse(fs.readFileSync(p, 'utf-8')); } catch (e) {
    console.error('[maps-data] floor-fixes.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const byMap = (ov && ov.maps) || ov || {};
  for (const m of maps) {
    const detail = m.detail;
    if (!detail) continue;
    const entry = byMap[detail.id] || byMap[m.id] || byMap[detail.key];
    if (!entry) continue;
    for (const layer of detail.layers || []) {
      for (const ext of layer.extents || []) {
        for (const rect of ext.bounds || []) {
          const name = Array.isArray(rect) && rect[2];
          const fix = name && entry[name];
          if (!fix || !Array.isArray(fix.height) || fix.height.length < 2) continue;
          ext.height = [Number(fix.height[0]), Number(fix.height[1])];
          stat.fixed += 1;
          if (!stat.maps.includes(detail.name || detail.id)) stat.maps.push(detail.name || detail.id);
        }
      }
    }
  }
  return stat;
}

/**
 * 上游 dump 的硬伤修正（这类没有独立修正文件，直接写在这里）。
 *
 * 破冰船（用户 2026-11-26）：transform 的 Y 缩放上游写成 3.5，实际应该是 2 ——
 * 用出生点范围反推，i=2 时 py 正好铺满瓦片 0~256（-65~255），i=3.5 时溢出到 -182~378。
 * 不改的话玩家位置会偏出去（实测医务室坐标被画到船尾甲板上）。
 */
function applyMapFixes(maps) {
  const fixed = [];
  for (const m of maps || []) {
    const d = m && m.detail;
    if (!d || d.key !== 'icebreaker') continue;
    // 用三个实测点反推（2026-11-26）：
    //   船头     x=-0.07 z=83.44  -> 瓦片 (3,7) 底部弧形尖端，py≈256
    //   停机坪   x=124   z=-32.86 -> 瓦片 (3,2) 圆形平台，py≈72
    //   医务室   x=0.58  z=61.81  -> 瓦片 (3,6) 南侧小房间，py≈224
    // 解得 Z 方向 i=1.6、a=124.8；X 方向 (n=2, r=125) 在船体上验证正常。
    // **按 mapId 无条件覆盖**（2026-11-29 发现原条件失效）：上游现在给的是
    // [0.2, 0, 0.2, 0]，而原判断写死 `transform[2]===3.5 && transform[3]===91`，
    // 上游一改值这段就静默跳过 —— 破冰船的坐标一直是错的（用户 2026-11-27 报的标记偏移）。
    if (Array.isArray(d.transform) && d.transform.length >= 4
      && (d.id === '65cc8f81a9aac3e77d0cfd3e' || d.key === 'icebreaker')) {
      const want = [2, 125, 1.6, 124.8];
      if (d.transform[0] !== want[0] || d.transform[2] !== want[2] || d.transform[3] !== want[3]) {
        d.transform = want;
        fixed.push(`icebreaker.transform ${JSON.stringify(d.transform)} -> ${JSON.stringify(want)}`);
      }
    }
    // 楼层高度整体偏低 1.75 米（用户 2026-11-27 实测：医疗层地面 20.96，
    // 数据写 18.92~19.56 → 被误判成停机坪层 19.57~22.1，任务标记全错）。
    // 停机坪实测 22.64 反推偏移 +1.81，医疗层 +1.72，取 +1.75 整体平移。
    const ICEBREAKER_FLOOR_OFFSET = 1.75;
    let shifted = 0;
    for (const l of d.layers || []) {
      for (const ext of l.extents || []) {
        const h = ext && ext.height;
        if (!Array.isArray(h) || h.length < 2) continue;
        if (!Number.isFinite(h[0]) || !Number.isFinite(h[1])) continue;
        h[0] += ICEBREAKER_FLOOR_OFFSET;
        h[1] += ICEBREAKER_FLOOR_OFFSET;
        shifted++;
      }
    }
    if (shifted) fixed.push(`icebreaker.extents +1.75 (共 ${shifted} 层)`);
  }
  return fixed;
}

function load(dumpPath, opts = {}) {
  const raw = JSON.parse(fs.readFileSync(dumpPath, 'utf-8'));
  const maps = raw.maps;
  const dataRoot = opts.dataRoot || path.dirname(dumpPath);
  const manual = applyOverlay(maps, dataRoot, opts.overlayPath || OVERLAY_FILE);
  // 上游 dump 的硬伤修正（transform 写错这种，没有独立修正文件）
  applyMapFixes(maps);
  // 先删掉上游串图的撤离点（中心区混进森林的 UN路障 / Scav地堡），再标条件
  const extractFixes = applyExtractFixes(maps, dataRoot);
  const floorFixes = applyFloorFixes(maps, dataRoot);
  // 撤离点条件（储备站 D-2 拉闸、绿信号弹开门这类）：人工核对表 + switches/transferItem 推导，
  // 和 manual-extracts 一样属于 overlay —— maps-dump 被 fetch:data 覆盖后这里会重新标注。
  const conditions = applyExtractConditions(maps, dataRoot);
  // Boss 每日刷新点覆盖层（data/bosses-live.json）：没有文件就是空操作
  const bosses = applyBossOverlay(maps, dataRoot);
  // Boss 归属纠正层（data/boss-fixes.json）：必须在每日覆盖层之后，
  // 否则 update-bosses 一跑就把上游的错误数据重新灌回来
  const bossFixes = applyBossFixes(maps, dataRoot);
  // BOSS 精确点位（必须在 bossFixes 之后：修正层可能删掉某些 boss，点位表只管坐标）
  const bossPoints = applyBossPoints(maps, dataRoot);
  const byId = new Map();
  const byKey = new Map();
  const tileDirs = new Map();
  // 两轮：先让所有主图抢 key，再让变体补空位（否则变体排前面就赢）
  for (const pass of [0, 1]) {
    for (const m of maps) {
      const detail = m.detail;
      if (!detail) continue;
      if ((pass === 0) === isVariantMap(detail)) continue; // pass 0 只走主图，pass 1 只走变体
      byId.set(detail.id || m.id, detail);
      if (detail.key && !byKey.has(detail.key)) byKey.set(detail.key, detail);
      if (!byKey.has(m.id)) byKey.set(m.id, detail);
      // 本地瓦片只扫一次盘（listMaps 每次切图都会被调用，不能每次都 stat）
      const td = localTileDirs(dataRoot, detail);
      if (td) tileDirs.set(detail.id || m.id, td);
    }
  }
  DATA = {
    maps, byId, byKey, tileDirs, manual, extractFixes, floorFixes, conditions, bosses, bossFixes,
    // 保留外壳引用（不额外占内存：maps 就是 raw.maps，同一批对象，只是多一个指针）。
    // main.js 的 mergedDump() 要给渲染层发 app://data/maps-dump.json，以前它又
    // readFileSync + JSON.parse 了一遍这 5.95MB，启动时白冻 150~300ms。
    raw,
    // 顺手把 fetchedAt 带出来：main.js 以前在 load() 之后又 readFileSync+JSON.parse
    // 一遍 6.2MB 的 maps-dump 只为取这一个字段（启动时白白多冻两三百毫秒）。
    fetchedAt: (raw && raw.fetchedAt) || null,
  };
  return DATA;
}

function get() {
  if (!DATA) throw new Error('maps data not loaded');
  return DATA;
}

function getById(id) {
  return DATA.byId.get(id) || null;
}

function getByKey(key) {
  return DATA.byKey.get(key) || null;
}

/**
 * 和主图共用同一个 key 的**活动变体图**（工厂疫区 / 实验室疫区）。
 * byKey 里查不到它们（那个位置留给主图了），只能反查。
 * @param {string} key 主图的 detail.key（factory / the-lab）
 * @returns {object|null}
 */
function getVariantByKey(key) {
  if (!DATA || !key) return null;
  for (const m of DATA.maps) {
    const d = m.detail;
    if (d && isVariantMap(d) && d.key === key) return d;
  }
  return null;
}

/**
 * raidCode → 地图 detail。**日志识图唯一入口**，别再自己查 RAIDCODE_TO_MAPKEY。
 *
 * 主图走 key，活动图走 id：
 *   工厂疫区 = raidCode `factory_event`，key 也是 `factory`，和普通工厂撞在一起。
 *   只查 key 的结果是"人在疫区里，软件给你开普通工厂"（用户反馈的原话就是"识别不到疫区地图"）。
 *
 * 顺序：① 显式 id（RAIDCODE_TO_MAPID）→ ② 活动图按 `<base>_event` 反推同 key 的变体图
 * → ③ 主图 key。第 ② 步是为了上游以后再加别的活动图时不用改代码。
 *
 * @param {string} raidCode 日志里的 raidCode（如 factory4_day / factory_event）
 * @returns {object|null}
 */
function getByRaidCode(raidCode) {
  if (!DATA || !raidCode) return null;
  const code = String(raidCode);
  const explicitId = RAIDCODE_TO_MAPID[code];
  if (explicitId) {
    const d = DATA.byId.get(explicitId);
    // 万圣节活动结束（2026-11-25）：显式映射指向的是疫区变体图时不再返回它，
    // 退回同 key 的主图（活动版 Boss也随之不出现）。
    if (d && !isVariantMap(d)) return d;
    // 数据里没这张变体图 / 是活动图：继续往下走，退回主图
  }
  let key = RAIDCODE_TO_MAPKEY[code];
  if (!key) {
    // 大小写兜底（用户 2026-11-26）：日志里的 raidCode 可能和表里大小写不一致
    // （破冰船实际是 Icebreaker，表里写的是小写），精确匹配不上时再忽略大小写找一遍。
    const lower = code.toLowerCase();
    for (const k of Object.keys(RAIDCODE_TO_MAPKEY)) {
      if (k.toLowerCase() === lower) { key = RAIDCODE_TO_MAPKEY[k]; break; }
    }
  }
  if (!key) return null;
  // 万圣节活动结束（用户 2026-11-25）：_event 码不再切到疫区变体图，
  // 一律退回同 key 的主图。活动版 Boss（工厂疫区的活动版 Tagilla）随之不再出现。
  // getVariantByKey 保留给历史数据/其它调用，但识图这条主路径不再走它。
  return getByKey(key);
}

function findByName(name) {
  const n = String(name || '').toLowerCase();
  for (const m of DATA.maps) {
    const d = m.detail;
    if (!d) continue;
    if (d.name && d.name.toLowerCase() === n) return d;
    if (d.normalizedName && d.normalizedName === n) return d;
    if (d.key && d.key === n) return d;
  }
  return null;
}

/** 列出全部地图（用于下拉选择 / 小地图列表） */
function listMaps() {
  return DATA.maps
    .map((m) => m.detail)
    .filter(Boolean)
    // 万圣节活动结束（用户 2026-11-25）：疫区图（工厂疫区 / 实验室疫区）不再出现在
    // 下拉框 / 小地图列表里。识图兜底仍留着（老会话万一写 factory_event 不至于崩），
    // 但玩家不该再看到这两张活动图，也不该看到挂在工厂疫区图上的活动版 Tagilla。
    .filter((d) => !isVariantMap(d))
    .map((d) => {
      const tiles = DATA.tileDirs.get(d.id) || null;
      return {
        id: d.id,
        key: d.key,
        name: d.name,
        hasSvg: Boolean(d.svgPath && d.svgLayer),
        // 瓦片底图：远端 tilePath -> 本地 data/tiles 目录（渲染层直接拿去拼 app:// 地址）
        tiles,
        hasBasemap: Boolean((d.svgPath && d.svgLayer) || tiles),
      };
    });
}

/**
 * 人工补录点位（overlay）合并统计：{ applied, skipped, maps }
 * 启动时打日志用，也方便验收脚本断言。
 */
function manualStats() {
  return DATA ? DATA.manual : null;
}

/** 撤离点串图纠正统计：{ removed, maps } */
function extractFixStats() {
  return DATA ? DATA.extractFixes : null;
}

/** 楼层高度纠正统计：{ fixed, maps } */
function floorFixStats() {
  return DATA ? DATA.floorFixes : null;
}

/** 撤离点条件标注统计：{ applied, maps, tableMissing } */
function conditionsStats() {
  return DATA ? DATA.conditions : null;
}

/**
 * 合并「每日在线刷新的 Boss 点位」（data/bosses-live.json）。
 *
 * 为什么要单独一层：Boss 的刷新点和概率随版本调整，但 maps-dump.json 是整套抓取
 * 的产物（含底图/物资/撤离点），每天重抓成本太高、也容易带进无关变化。所以只把
 * detail.bosses / detail.spawns 两个字段摘出来单独更新，其余保持发布时的快照。
 *
 * 覆盖层格式（tools/update-bosses.js --out 生成）：
 *   { fetchedAt, version, gameMode, source, maps: { <mapId>: { bosses: [...], spawns: [...] } } }
 * 只覆盖文件里出现的图；缺失/损坏就整层跳过，永远退回内置数据。
 *
 * @returns {{applied: number, maps: string[], fetchedAt: string|null}}
 */
function applyBossOverlay(maps, dataRoot, file = BOSS_LIVE_FILE) {
  const stat = { applied: 0, maps: [], fetchedAt: null };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try {
    ov = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] bosses-live.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const byId = (ov && ov.maps) || {};
  stat.fetchedAt = (ov && ov.fetchedAt) || null;
  for (const m of maps) {
    if (!m.detail) continue;
    const entry = byId[m.id] || byId[m.detail.id];
    if (!entry) continue;
    if (Array.isArray(entry.bosses)) m.detail.bosses = entry.bosses;
    if (Array.isArray(entry.spawns)) m.detail.spawns = entry.spawns;
    stat.applied++;
    stat.maps.push(m.name);
  }
  return stat;
}

/** Boss 条目的归一化标识：优先 normalizedName，退回 id */
function bossKey(b) {
  const o = (b && (b.boss || b)) || {};
  return String(o.normalizedName || o.id || '').toLowerCase();
}

/**
 * 合并「Boss 归属纠正」（data/boss-fixes.json）。
 *
 * 为什么需要第三层：上游 kaedeori（与 tarkov.dev 同源）偶尔会把 boss 挂到错误的图上，
 * 典型如 Glukhar —— 上游写成「灯塔 Zone_Hellicopter 100%」，而 tarkov.dev 的灯塔页面
 * 里根本没有他，游戏内他一直在储备站。maps-dump.json 会被 fetch:data 覆盖，
 * bosses-live.json 每天被 update-bosses 覆盖，所以纠正只能放这个文件。
 *
 * **必须在 applyBossOverlay 之后调用**（每日覆盖层会整份替换 detail.bosses，
 * 先纠正后覆盖等于白改），src/maps-data.js 的 load() 与 main.js 的 mergedDump() 两处都要调。
 *
 * 格式：{ maps: { <mapKey|mapId>: { removeBosses: [normalizedName], addBosses: [<detail.bosses 条目>] } } }
 * - removeBosses 按 normalizedName/id 删；
 * - addBosses 里同 normalizedName 已存在则跳过（上游哪天自己修好了不会重复）；
 * - 文件缺失/损坏整层跳过，永远退回上游数据。
 *
 * @returns {{removed: number, added: number, maps: string[]}}
 */
/**
 * 挂上 BOSS 的**精确刷新点**（data/boss-points.json）。
 *
 * 上游 detail.bosses 只给 zone 名（spawnKey），界面拿 detail.spawns 里同名 zone 的
 * 中心点当坐标 —— 一个 zone 可能几十米宽，画出来就是"大概在那一片"。
 * 这份数据是从 eftarkov.com 爬的每个 marker 的实际坐标（已用 transform+bounds 反算成游戏坐标，
 * 13 张图全部落在 bounds 内），比 zone 中心准得多。
 *
 * 结构：{ maps: { <mapKey>: { mapId, points: [{ name, bossId, floor, x, z }] } } }
 */
function applyBossPoints(maps, dataRoot) {
  const file = path.join(dataRoot, BOSS_POINTS_FILE);
  if (!fs.existsSync(file)) return { maps: 0, points: 0 };
  let j = null;
  try { j = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return { maps: 0, points: 0 }; }
  const byKey = (j && j.maps) || {};
  let mapCount = 0, pointCount = 0;
  for (const m of maps || []) {
    const d = m && m.detail;
    if (!d) continue;
    const entry = byKey[d.key];
    if (!entry || !Array.isArray(entry.points) || !entry.points.length) continue;
    d.bossPoints = entry.points;
    mapCount++;
    pointCount += entry.points.length;
  }
  return { maps: mapCount, points: pointCount };
}

function applyBossFixes(maps, dataRoot, file = BOSS_FIXES_FILE) {
  const stat = { removed: 0, added: 0, maps: [] };
  const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
  if (!fs.existsSync(p)) return stat;
  let ov;
  try {
    ov = JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch (e) {
    console.error('[maps-data] boss-fixes.json 解析失败，已忽略:', e.message);
    return stat;
  }
  const ovMaps = (ov && ov.maps) || {};
  for (const m of maps) {
    const detail = m.detail;
    if (!detail) continue;
    const entry = ovMaps[detail.key] || ovMaps[detail.id] || ovMaps[m.id];
    if (!entry) continue;
    const before = stat.removed + stat.added;
    if (Array.isArray(entry.removeBosses) && entry.removeBosses.length) {
      const drop = new Set(entry.removeBosses.map((x) => String(x).toLowerCase()));
      const list = Array.isArray(detail.bosses) ? detail.bosses : [];
      const kept = list.filter((b) => !drop.has(bossKey(b)));
      stat.removed += list.length - kept.length;
      detail.bosses = kept;
    }
    if (Array.isArray(entry.addBosses) && entry.addBosses.length) {
      if (!Array.isArray(detail.bosses)) detail.bosses = [];
      const have = new Set(detail.bosses.map(bossKey));
      for (const item of entry.addBosses) {
        if (!item || !item.boss) continue;
        const k = bossKey(item);
        if (!k || have.has(k)) continue;
        detail.bosses.push(item);
        have.add(k);
        stat.added++;
      }
    }
    if (stat.removed + stat.added > before) stat.maps.push(detail.name || detail.id);
  }
  return stat;
}

/** Boss 纠正层统计：{ removed, added, maps } */
function bossFixStats() {
  return DATA ? DATA.bossFixes : null;
}

/** Boss 覆盖层统计：{ applied, maps, fetchedAt } */
function bossStats() {
  return DATA ? DATA.bosses : null;
}

module.exports = { load, get, getById, getByKey, getVariantByKey, getByRaidCode, findByName, listMaps, applyOverlay, applyExtractFixes, applyFloorFixes, applyExtractConditions, applyBossOverlay, applyBossFixes, applyBossPoints, manualStats, extractFixStats, floorFixStats, conditionsStats, bossStats, bossFixStats, isVariantMap, OVERLAY_FILE, EXTRACT_FIXES_FILE, FLOOR_FIXES_FILE, BOSS_LIVE_FILE, BOSS_FIXES_FILE };
