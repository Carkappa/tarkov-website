// Ported from upstream Aquamap src/key-usage.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 钥匙「用在哪里」索引（纯函数，便于单测）。
 *
 * 数据来源：data/maps-dump.json 每张图的 detail.locks —— 每个锁都带
 * `key: {id, name, shortName}` + `position {x, y, z}` + `lockType`。
 * 把全图的锁按 keyId 翻过来，就是"这把钥匙开哪些门/箱子、在哪些图"。
 *
 * 注意坐标口径：游戏里看地图用的是 x（东西）与 z（南北），y 是高度。
 * 所以对外只给 x/z，别把 y 当成平面坐标用（那样点位会全错）。
 */

/** 锁类型 -> 中文（dump 目前只有 door / trunk，多出来的原样显示） */
const LOCK_TYPE_TEXT = {
  door: 'Door',
  trunk: 'Trunk',
};

/**
 * 车尾箱锁的 `key` 字段在数据源里是**不可信**的，这里必须过滤。
 *
 * 实测（2026-11-02 的 maps-dump）：全图 43 个 trunk 锁只引用了 8 把钥匙，其中
 * 「工厂紧急出口钥匙」被挂到 **5 张图 30 个车尾箱**上、「USEC灯塔一号/二号保险箱钥匙」
 * 被挂到 6 个车尾箱上 —— 明显是上游按索引错位填充的结果。玩家看到的就是
 * "工厂紧急出口钥匙能开立交桥/灯塔/海岸线的车尾箱"这种离谱结论。
 *
 * 门锁（door）的数据是准的（251 个门锁 / 200 把不同钥匙，符合常识），所以只过滤 trunk：
 * 只有当钥匙名**明确是车辆钥匙**时才采信车尾箱关联（Merin 后备箱钥匙、SMW 车钥匙这些
 * 确实是开车尾箱的，不能一起砍掉）。
 */
const VEHICLE_KEY_RE = /(car key|car trunk|trunk key|truck|SMW|Merin)/i;

/**
 * 钥匙名里出现的地图关键词 -> 该图 key（和 renderer/common/lock-key.js 的 KEY_NAME_MAP_HINTS 逐字一致）。
 * 挡"名字点名了某张图、锁却挂在别的图"的错挂 —— 实测（用户 2026-11-15）：
 * 海关 198.9, -1.8, -146.2 那扇 door 锁挂的是工厂紧急出口钥匙，而这把钥匙只开工厂的门。
 */
const KEY_NAME_MAP_HINTS = [
  [/factory/i, 'factory'],
  [/customs/i, 'customs'],
  [/woods/i, 'woods'],
  [/interchange/i, 'interchange'],
  [/streets/i, 'streets-of-tarkov'],
  [/shoreline/i, 'shoreline'],
  [/labs?|laboratory/i, 'the-lab'],
  [/reserve/i, 'reserve'],
  [/lighthouse/i, 'lighthouse'],
  [/ground zero/i, 'ground-zero'],
  [/terminal/i, 'terminal'],
  [/icebreaker|boreas/i, 'icebreaker'],
  [/labyrinth/i, 'the-labyrinth'],
];

/**
 * 这条锁的钥匙关联能不能采信。
 * @param {string} lockType door / trunk / …
 * @param {string} keyName 钥匙名
 * @param {string} [mapKey] 锁所在图的 key（给了才做"名称-地图一致性"检查）
 */
function trustLockKey(lockType, keyName, mapKey) {
  const name = String(keyName || '');
  if (mapKey) {
    for (const [re, key] of KEY_NAME_MAP_HINTS) {
      if (re.test(name) && String(mapKey) !== key) return false;
    }
  }
  if (String(lockType) !== 'trunk') return true;
  return VEHICLE_KEY_RE.test(name);
}

function lockTypeText(t) {
  const key = String(t == null ? '' : t);
  return LOCK_TYPE_TEXT[key] || key || 'Lock';
}

/**
 * 钥匙名里出现的地图名 —— 出现了就只认那张图上的锁。
 *
 * 为什么需要这条：数据源把「工厂出口钥匙」（开工厂两个撤离点 + 海关起重机区两扇门）
 * 和「工厂紧急出口钥匙」（只开工厂地下/0 号门撤离点）混成了同一把钥匙，于是
 * 工厂紧急出口钥匙的用途里会多出「海关 ×3」。实测全库只有这一把钥匙会命中这条规则
 * （其余钥匙名里不带图名，规则不生效），所以它很安全。
 *
 * 兜底：万一名字里的图名和数据对不上（比如以后改名），keep 为空就原样返回，宁可多显示。
 */
// Web fork: English map names (key names like "Factory emergency exit key" name their map in English).
const MAP_WORDS = ['Customs', 'Factory', 'Interchange', 'Shoreline', 'Woods', 'Reserve', 'Streets', 'Ground Zero', 'Lighthouse', 'Terminal', 'Icebreaker', 'Labyrinth'];

function pruneByKeyName(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return list;
  const name = String(list[0].keyName || '');
  if (!name) return list;
  const words = MAP_WORDS.filter((w) => name.includes(w));
  if (!words.length) return list;
  const keep = list.filter((e) => words.some((w) => String(e.mapName).includes(w)));
  return keep.length ? keep : list;
}

/**
 * 建立 keyId -> 使用位置列表 的索引。
 * @param {{id:string,name:string,detail:object}[]} maps maps-dump 的 maps 数组
 * @returns {Map<string, {mapId:string,mapName:string,lockType:string,lockTypeText:string,x:number,z:number,needsPower:boolean}[]>}
 */
function buildUsageIndex(maps) {
  const idx = new Map();
  for (const m of maps || []) {
    const detail = (m && m.detail) || null;
    if (!detail) continue;
    const mapId = detail.id || m.id;
    const mapName = detail.name || m.name || '';
    for (const lock of detail.locks || []) {
      const keyId = lock && lock.key && lock.key.id;
      if (!keyId) continue;
      // 车尾箱 / 名字点名了别的地图的关联经常是错的（见 trustLockKey 的注释），宁可不显示也别误导
      if (!trustLockKey(lock.lockType, lock.key && lock.key.name, detail.key)) continue;
      const pos = lock.position || {};
      const entry = {
        mapId,
        mapName,
        lockType: String(lock.lockType || ''),
        lockTypeText: lockTypeText(lock.lockType),
        x: Number(pos.x),
        z: Number(pos.z),
        needsPower: lock.needsPower === true,
        keyName: String((lock.key && lock.key.name) || ''),
      };
      const arr = idx.get(keyId);
      if (arr) arr.push(entry);
      else idx.set(keyId, [entry]);
    }
  }
  // 名字里带图名的钥匙，只认那张图（见 pruneByKeyName）
  for (const [keyId, arr] of idx) idx.set(keyId, pruneByKeyName(arr));
  // 稳定排序：先按地图名，再按锁类型，最后按坐标（同一张图里的门按位置排，看着不乱）
  for (const arr of idx.values()) {
    arr.sort((a, b) =>
      String(a.mapName).localeCompare(String(b.mapName), 'zh') ||
      String(a.lockType).localeCompare(String(b.lockType)) ||
      (a.x - b.x) || (a.z - b.z));
  }
  return idx;
}

/** 某把钥匙的使用位置（没有就空数组） */
function usageFor(index, keyId) {
  if (!index || !keyId) return [];
  return index.get(keyId) || [];
}

/**
 * 按地图归并：同一张图上多把同款锁（比如宿舍楼好几扇门）折成一条，带数量。
 * @returns {{mapId:string,mapName:string,count:number,locks:object[]}[]}
 */
function groupByMap(usage) {
  const out = [];
  const byId = new Map();
  for (const u of usage || []) {
    let g = byId.get(u.mapId);
    if (!g) {
      g = { mapId: u.mapId, mapName: u.mapName, count: 0, locks: [] };
      byId.set(u.mapId, g);
      out.push(g);
    }
    g.count += 1;
    g.locks.push(u);
  }
  return out;
}

/** keyId -> 用到它的地图名数组（列表搜索用：搜"海岸线"就能列出海岸线的钥匙） */
function mapNamesByKey(index) {
  const out = new Map();
  for (const [keyId, list] of index || []) {
    const names = [];
    for (const u of list) if (!names.includes(u.mapName)) names.push(u.mapName);
    out.set(keyId, names);
  }
  return out;
}

// 上游数据给不出「从哪拿」的钥匙：人工补一句固定文案（用户 2026-11-15 报的这把）。
// key = 物品 id；value = 获取方式里替代「随机刷出」的那句话。
const KEY_ACQUIRE_NOTES = {
  '63a39e1d234195315d4020bd': 'Always spawns on the bar table',   // Primorsky 46-48号天桥钥匙
  '593962ca86f774068014d9af': 'Always spawns on a dead Scav',   // 未知钥匙（海关）
};

// 上游没有「获取点位」这一项：人工补的固定刷新点（渲染层画成可点的定位按钮）。
// mapId 用 maps-dump 里的 detail.id；x/z 是游戏内世界坐标，y 只用来标楼层。
const KEY_ACQUIRE_SPOTS = {
  '593962ca86f774068014d9af': [
    { mapId: '56f40101d2720b2a4d8b45d6', x: 27.6, y: 1.1, z: -110.0, label: 'On a dead Scav' },   // 海关
  ],
};

export {
  KEY_ACQUIRE_NOTES,
  KEY_ACQUIRE_SPOTS,
  LOCK_TYPE_TEXT,
  lockTypeText,
  buildUsageIndex,
  usageFor,
  groupByMap,
  mapNamesByKey,
  trustLockKey,
  VEHICLE_KEY_RE,
  KEY_NAME_MAP_HINTS,
};
