// Ported from upstream Aquamap src/ocr-needs.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 「这件东西现在还缺不缺」—— 任务需求 / 藏身处需求（纯函数，便于单测）。
 *
 * 用途：OCR 查价浮窗里，识别出物品后除了价格，还要告诉玩家
 *   - 哪个任务要它、要几个、是不是必须"战局中找到"（FIR，卖商店就废了）
 *   - 哪个藏身处模块的哪一级要它、要几个
 * 这两个信息决定了"这件东西是该卖还是该留"。
 *
 * 数据来源（都是离线 dump）：
 *   - requirements-dump.json：modes.{regular|pve}[itemId] = [{name, traderName, count, foundInRaid}]
 *     （任务物品需求，带 FIR 标记；PVP/PVE 分开）
 *   - market-dump.json 的 hideout.modules：模块 -> 等级 -> requirements[{item, count, fir?}]
 *     （藏身处**也有**需要"战局中找到"的材料，dump 里带 fir:true，别当成不需要）
 */

import { foldText } from './search-fold.js';

/** 任务需求：返回 [{name, trader, count, fir}]（按需要数量降序，重的先说） */
function taskNeedsFor(dump, mode, itemId) {
  const modes = (dump && dump.modes) || {};
  const table = modes[mode] || modes.regular || {};
  const list = table[itemId];
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && x.name)
    .map((x) => ({
      name: String(x.name),
      trader: x.traderName ? String(x.traderName) : '',
      count: Number(x.count) || 0,
      fir: x.foundInRaid === true,
    }))
    .sort((a, b) => b.count - a.count);
}

/** 藏身处需求索引：itemId -> [{module, level, count, fir}]（启动时建一次，之后 O(1) 查） */
function buildHideoutIndex(modules) {
  const idx = new Map();
  for (const mod of modules || []) {
    const modName = String((mod && mod.normalizedName) || '');
    for (const lv of (mod && mod.levels) || []) {
      for (const req of (lv && lv.requirements) || []) {
        if (!req || !req.item) continue;
        const arr = idx.get(req.item);
        const entry = {
          module: modName,
          level: Number(lv.level) || 0,
          count: Number(req.count) || 0,
          // 藏身处升级材料也有"战局中找到"的要求（317 条需求里有 76 条），
          // 不带出来就等于把"必须带出"的东西当成"随便买一个就行"。
          fir: req.fir === true,
        };
        if (arr) arr.push(entry);
        else idx.set(req.item, [entry]);
      }
    }
  }
  // 每个物品内部按等级升序（先修低级的，玩家更容易用上）
  for (const arr of idx.values()) arr.sort((a, b) => a.level - b.level);
  return idx;
}

/** 藏身处需求：从索引里取（索引可能没有这个物品） */
function hideoutNeedsFor(index, itemId) {
  if (!index || !itemId) return [];
  return index.get(itemId) || [];
}

/**
 * 把两类需求压成"最多几条"的展示行 —— 浮窗很小，不能刷屏。
 * @returns {{rows: {kind:'task'|'hideout', text:string, fir:boolean}[], more: {tasks:number, hideout:number}}}
 */
function summarizeNeeds(tasks, hideout, maxPerKind = 3) {
  const list = Array.isArray(tasks) ? tasks : [];
  const hlist = Array.isArray(hideout) ? hideout : [];
  const rows = [];
  for (const t of list.slice(0, maxPerKind)) {
    rows.push({ kind: 'task', text: `${t.name} ×${t.count}`, fir: !!t.fir });
  }
  for (const h of hlist.slice(0, maxPerKind)) {
    rows.push({ kind: 'hideout', text: `${h.module || 'Hideout'} Lv${h.level} ×${h.count}`, fir: !!h.fir });
  }
  return {
    rows,
    more: {
      tasks: Math.max(0, list.length - maxPerKind),
      hideout: Math.max(0, hlist.length - maxPerKind),
    },
  };
}

/**
 * 藏身处需求按"玩家当前建到的等级"过滤：**已经建好的等级不再提示**。
 *
 * @param {Array<{module:string, level:number, count:number}>} list hideoutNeedsFor 的结果
 *        （module 必须是 normalizedName，比如 medstation —— 不是中文名）
 * @param {object} levels 设置里的 `hideoutLevels`：{ medstation: 2, workbench: 3 }
 *        0 / 缺省 = 没建（这个模块的所有等级都还缺，全列出来 = 老行为）
 * @returns {Array} 过滤后的列表（原数组不动）
 */
function filterHideoutNeeds(list, levels) {
  const arr = Array.isArray(list) ? list : [];
  const lv = levels && typeof levels === 'object' ? levels : {};
  return arr.filter((h) => {
    if (!h) return false;
    const cur = Number(lv[h.module]);
    // 没设置过 / 设成 0：保持"全都提示"的老行为，别因为没填就一片空白
    if (!Number.isFinite(cur) || cur <= 0) return true;
    return Number(h.level) > cur;
  });
}

/**
 * `再创新高！- 4（PVE）` -> `再创新高！- 4`。
 * requirements-dump 的 PVE 表里有 4 条任务名带「（PVE）」后缀，而任务库里不带 ——
 * 不做这一步，这 4 个任务做完了还会在浮窗里挂着"该留还是该卖"。
 */
function stripModeSuffix(name) {
  return String(name == null ? '' : name).replace(/[(（]\s*PVE\s*[)）]\s*$/i, '').trim();
}

/**
 * 任务需求按"已完成的任务"过滤：做完的任务不该再提醒"该留还是该卖"，
 * 更不该在浮窗里挂一句「需战局内带出」（那个 FIR 标记就是给还在做的任务看的）。
 *
 * @param {Array<{name:string}>} list taskNeedsFor 的结果
 * @param {Set<string>} doneNames 已完成任务的**折叠后**名字（foldText）
 * @returns {Array} 过滤后的列表（原数组不动）
 */
function filterTaskNeeds(list, doneNames) {
  const arr = Array.isArray(list) ? list : [];
  if (!doneNames || !doneNames.size) return arr;
  return arr.filter((t) => {
    if (!t) return false;
    if (doneNames.has(foldText(t.name))) return false;
    // 名字带模式后缀时去掉再比一次（同一个任务在 PVE 需求表里多一个「（PVE）」）
    const bare = stripModeSuffix(t.name);
    if (bare && bare !== t.name && doneNames.has(foldText(bare))) return false;
    return true;
  });
}

export {
  taskNeedsFor,
  buildHideoutIndex,
  hideoutNeedsFor,
  summarizeNeeds,
  filterHideoutNeeds,
  filterTaskNeeds,
};
