// Ported from upstream Aquamap src/key-spawns.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 钥匙「地图内刷新点」索引（纯函数，便于单测）。
 *
 * 数据来源：data/maps-dump.json 每张图的 detail.lootLoose —— 每个点位是
 *   { items: [{id}, ...], position: {x, y, z}, highValue }
 * 意思是"这个位置会随机刷出 items 里的某一件"。把全图的点按钥匙 id 翻过来，
 * 就是"这把钥匙在地图上的哪几处能捡到"。
 *
 * 为什么单独一个模块：点地图上的钥匙图标要立刻给出"去哪儿捡"，这个查询在渲染层每次点
 * 都要跑，索引必须建一次就复用；而且它是纯数据搬运，能脱离 Electron 单测。
 *
 * 覆盖率的实话：全库 259 把钥匙里，滤掉"随机战利品堆"之后**只有 23 把**有精确散落点位
 * （上游原始数据里 102 把"有"，但那 79 把只出现在街区那 5 个泛刷点上，见 MAX_KEYS_PER_POINT）。
 * 其余是刷在夹克/抽屉/保险箱这类 **容器**里的 —— 上游的 lootContainers 只有容器类型和坐标、
 * **不带物品信息**，所以"某把钥匙在哪几个夹克"这件事数据里根本不存在。这种情况调用方要写清
 * "未收录精确点位"，绝不能编一个假坐标糊弄人（更不能拿泛刷点凑数）。
 */

/** 同一点位被上游重复收录的判定半径（米）：lootLoose 里确实有坐标只差几厘米的重复项 */
const DEDUP_M = 0.5;

/**
 * 一个点最多能刷几把**不同**的钥匙，超过就不算"某把钥匙的刷点"。
 *
 * 实测（2026-11-11，用户："所有钥匙为什么都能在街区那五个点摸到啊，哈哈哈哈哈"）：
 * 塔科夫街区有 5 个 `highValue` 点，每个点挂着 71~94 件物品、其中 57~80 把钥匙，
 * 坐标全挤在 x≈183 / z≈57~62 那一小块 —— 那是一堆"随机高价值战利品"的合集
 * （邪教徒玩偶、实体比特币、黄金骷髅指环、录像带…），不是一个"钥匙挂点"。
 * 不滤的话：102 把有散落点位的钥匙里 91 把都被挂上这 5 个点、**79 把只有这 5 个点**
 * （白鲸钥匙就是 5 个街区点），卡片上等于"所有钥匙都能在街区摸到"。
 *
 * 阈值 20：其它图单点最多也就 10 把（实验室/海关的钥匙柜），这 5 个点是 57~80，
 * 中间空得很开，不会误伤。真要哪天出现 11~20 把的点，那仍然保留（可能是真的钥匙架）。
 */
const MAX_KEYS_PER_POINT = 20;

/**
 * 建立 keyId -> 刷新点列表 的索引。
 * @param {{id:string,name:string,detail:object}[]} maps maps-dump 的 maps 数组
 * @param {Set<string>} keyIds 哪些物品 id 算钥匙（economy-dump 里 types 含 'keys' 的那些）
 * @returns {Map<string, {mapId:string,mapName:string,x:number,y:number|null,z:number,highValue:boolean}[]>}
 */
function buildKeySpawnIndex(maps, keyIds) {
  return buildKeySpawnResult(maps, keyIds).index;
}

/**
 * 同 buildKeySpawnIndex，但多给一份「只能随缘摸」的钥匙集合。
 *
 * `chance` = 只在"随机战利品堆"（> MAX_KEYS_PER_POINT 把钥匙的点）里出现、
 * 又没有别的精确点位的钥匙。它们不该在地图上标点（标了就是骗人），但也不该留白 ——
 * 用户 2026-11-11："只能随机战利品堆摸的钥匙就别标记了，写个'随缘摸出'得了"。
 *
 * @returns {{index: Map, chance: Set<string>}}
 */
function buildKeySpawnResult(maps, keyIds) {
  const idx = new Map();
  // keyId -> [{ mapId, mapName, x, y, z, itemCount }]（泛刷点：一处能刷几十件东西的那种）
  // 以前只是个 Set（有/没有），界面上只能写"随缘摸出"；带上点位之后能写清
  // "街区 · 5 处高价值战利品点（每处 71~94 件物品随机）"，至少知道去哪儿摸。
  const chance = new Map();
  if (!keyIds || !keyIds.size) return { index: idx, chance };
  for (const m of maps || []) {
    const detail = (m && m.detail) || null;
    if (!detail) continue;
    // 万圣节活动结束（2026-11-25）：疫区图已从下拉框隐藏，钥匙点位也不该再指向它
    // （否则"其他图"按钮点了会跳到一张界面上根本不存在的图）。
    if (/^halloween-/.test(String(detail.id || m.id || ''))) continue;
    const mapId = detail.id || m.id;
    const mapName = detail.name || m.name || '';
    for (const point of detail.lootLoose || []) {
      const pos = (point && point.position) || null;
      if (!pos) continue;
      const x = Number(pos.x);
      const z = Number(pos.z);
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      const yRaw = Number(pos.y);
      const y = Number.isFinite(yRaw) ? yRaw : null;
      // 一个点上会同时刷好几件东西，先把里面的钥匙 id 收齐
      const pointKeys = [];
      const seen = new Set();
      for (const it of point.items || []) {
        const id = it && typeof it === 'object' ? it.id : it;
        if (!id || !keyIds.has(id) || seen.has(id)) continue;
        seen.add(id);
        pointKeys.push(id);
      }
      // 一个点能刷几十把不同的钥匙 = 随机战利品堆（见 MAX_KEYS_PER_POINT）：
      // 不标点，但把里面的钥匙记成"随缘摸出"（下面还要剔除有精确点位的那几把）。
      if (pointKeys.length > MAX_KEYS_PER_POINT) {
        const itemCount = (point.items || []).length;
        for (const id of pointKeys) {
          const list = chance.get(id) || [];
          if (list.some((p) => p.mapId === mapId && Math.hypot(p.x - x, p.z - z) <= DEDUP_M)) continue;
          list.push({ mapId, mapName, x, y, z, itemCount });
          chance.set(id, list);
        }
        continue;
      }
      for (const id of pointKeys) {
        const list = idx.get(id) || [];
        // 同图同点重复收录（坐标差不到半米）只留一条，否则卡片里会出现
        // 「1 号点、1 号点、1 号点」这种看着像 bug 的列表
        if (list.some((p) => p.mapId === mapId && Math.hypot(p.x - x, p.z - z) <= DEDUP_M)) continue;
        list.push({ mapId, mapName, x, y, z, highValue: point.highValue === true });
        idx.set(id, list);
      }
    }
  }
  // 有精确点位的钥匙不算"随缘"（它已经能标出来了，多写一句只会让人以为没点位）
  for (const id of idx.keys()) chance.delete(id);
  // 泛刷点也排一下：先按图名，再按坐标
  for (const list of chance.values()) {
    list.sort((a, b) => String(a.mapName).localeCompare(String(b.mapName), 'zh') || (a.x - b.x) || (a.z - b.z));
  }
  // 稳定排序：先按图名，再按坐标（同一张图的点按位置排，卡片里读起来不乱）
  for (const list of idx.values()) {
    list.sort((a, b) =>
      String(a.mapName).localeCompare(String(b.mapName), 'zh') ||
      (a.x - b.x) || (a.z - b.z));
  }
  return { index: idx, chance };
}

/** 某把钥匙的刷新点（没有就空数组） */
function spawnsFor(index, keyId) {
  if (!index || !keyId) return [];
  return index.get(keyId) || [];
}

/**
 * 按地图归并：{ mapId, mapName, count, points }
 * 卡片里先显示"本图 N 处"，其余图只报个数（点进去才看坐标）。
 */
function groupSpawnsByMap(list) {
  const out = [];
  const byId = new Map();
  for (const p of list || []) {
    if (!p) continue;
    let g = byId.get(p.mapId);
    if (!g) {
      g = { mapId: p.mapId, mapName: p.mapName, count: 0, points: [] };
      byId.set(p.mapId, g);
      out.push(g);
    }
    g.count += 1;
    g.points.push(p);
  }
  return out;
}

export {
  buildKeySpawnIndex,
  buildKeySpawnResult,
  spawnsFor,
  groupSpawnsByMap,
  DEDUP_M,
  MAX_KEYS_PER_POINT,
};
