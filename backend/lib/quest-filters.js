// Ported from upstream Aquamap src/quest-filters.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 任务侧边栏那三个筛选（本图 / 有地点 / 已勾选）的出厂值 + 老存档的一次性迁移。
 *
 * 用户原话（2026-11-11）："软件默认任务过滤应该是一个不选"。
 * 以前三个都是 true：新装打开任务面板看到的是「还没有勾选任何任务。取消"已勾选"筛选…」——
 * 一片空白，用户以为任务数据没加载出来。
 *
 * 为什么光改默认值不够：`settings.json` 存的是**整份合并结果**（见 main.js 的 settingsBody），
 * 这三个键早就写进老存档了，只改 defaults 对它们完全不生效。所以用 `filtersRev` 做一次迁移：
 * 没搬过的存档把这三个键拨回出厂值，搬过的（= 用户后来自己勾的）一律不动。
 *
 * 放在 src/ 里是为了能单测 —— main.js 的 loadSettings 是个大函数，没法单独调。
 */

/** 出厂值：一个都不选 */
const FACTORY_QUEST_FILTERS = { mapOnly: false, locationOnly: false, checkedOnly: false };

/** 这一版筛选默认值的编号（老存档没有这个键 = 0，也就是"上一版"） */
const FILTERS_REV = 2;

/**
 * 迁移一份 `quests` 配置（纯函数，不改入参）。
 * @param {object|null|undefined} quests 老存档里的 quests 对象（可能没有）
 * @param {object} [factory] 出厂值来源（默认 FACTORY_QUEST_FILTERS；main.js 传自己那份 defaults.quests）
 * @returns {object} 迁移后的 quests 对象（`filtersRev` 一定 >= FILTERS_REV）
 */
function migrateQuestFilters(quests, factory = FACTORY_QUEST_FILTERS) {
  const q = (quests && typeof quests === 'object' && !Array.isArray(quests)) ? { ...quests } : {};
  // 注意别写成 `Number(q.filtersRev) < FILTERS_REV`：老存档根本没有这个键，
  // Number(undefined) 是 NaN，而 `NaN < 2` 是 **false** —— 迁移会一次都不触发（踩过）。
  if (!(Number(q.filtersRev) >= FILTERS_REV)) {
    q.mapOnly = factory.mapOnly === true;
    q.locationOnly = factory.locationOnly === true;
    q.checkedOnly = factory.checkedOnly === true;
    q.filtersRev = FILTERS_REV;
  }
  return q;
}

export {
  FACTORY_QUEST_FILTERS,
  FILTERS_REV,
  migrateQuestFilters,
};
