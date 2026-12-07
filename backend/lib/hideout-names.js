// Ported from upstream Aquamap src/hideout-names.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 藏身处模块中文名（主进程用）。
 *
 * dump 里模块的 `name` 是 `hideout_area_5_name` 这种占位符，`normalizedName` 才是
 * 可读的英文标识（medstation / workbench…），所以名字必须在这里映射。
 *
 * 注意：`renderer/library.js` 里有一份同名映射（资料库页面用）。两边必须一致 ——
 * `test/hideout-names.test.js` 会把两份表对着比，改一边忘了另一边会直接测试失败。
 */
// Web fork: English station names.
const HIDEOUT_NAMES = {
  stash: 'Stash',
  security: 'Security',
  illumination: 'Illumination',
  'shooting-range': 'Shooting Range',
  heating: 'Heating',
  vents: 'Vents',
  'nutrition-unit': 'Nutrition Unit',
  lavatory: 'Lavatory',
  'rest-space': 'Rest Space',
  medstation: 'Medstation',
  generator: 'Generator',
  workbench: 'Workbench',
  'water-collector': 'Water Collector',
  'intelligence-center': 'Intelligence Center',
  'defective-wall': 'Defective Wall',
  gym: 'Gym',
  'bitcoin-farm': 'Bitcoin Farm',
  'booze-generator': 'Booze Generator',
  library: 'Library',
  'solar-power': 'Solar Power',
  'weapon-rack': 'Weapon Rack',
  'gear-rack': 'Gear Rack',
  'hall-of-fame': 'Hall of Fame',
  'air-filtering-unit': 'Air Filtering Unit',
  'scav-case': 'Scav Case',
  'cultist-circle': 'Cultist Circle',
};

/** normalizedName -> 中文名；认不出来就退回原名（宁可显示英文，也别显示空） */
function hideoutName(normalized) {
  const key = String(normalized == null ? '' : normalized);
  return HIDEOUT_NAMES[key] || key;
}

export {
  HIDEOUT_NAMES,
  hideoutName,
};
