'use strict';

/**
 * 防具的「防护部位」：把数据里的英文碰撞体名换成简单的身体部位。
 *
 * 用户原话（2026-11-11）："资料库「护甲」的防护区域应该换成简单的部位，而不是一堆英文"。
 *
 * 上游 economy-dump 的 `gear[].zones` 长这样（383 件防具、31 种）：
 *   - `Collider Type RibcageUp` / `Collider Type LeftUpperArm` …（身体碰撞体）
 *   - `Armor Zone Plate_Granit_SSAPI_side_left_high` …（可插拔的插板）
 * 直接摆出来就是一堆英文，玩家看不出"这件甲护哪儿"。
 *
 * 所以这里做两层：
 *   1) 归到**简单部位**（头部 / 胸部 / 背部 / 左上臂 …），同一部位的多个碰撞体折成一个；
 *   2) 原始细节留在 tooltip 里（`details`），想追根究底还能看到"上胸 / 下胸"。
 *
 * 顺序按"从上到下"排（头 -> 眼耳颚 -> 颈 -> 胸肋背腰 -> 臂 -> 侧），不是字母序 ——
 * 玩家看一件甲是"护哪儿"，按身体顺序扫一眼最快。
 */

/** 原始 zone -> [简单部位, 细节]；查不到就走下面的兜底 */
const ZONE_ZH = {
  'Collider Type HeadCommon': ['Head', 'Whole head'],
  'Collider Type ParietalHead': ['Head', 'Top of head'],
  'Collider Type BackHead': ['Head', 'Back of head'],
  'Collider Type Eyes': ['Eyes', 'Eyes'],
  'Collider Type Ears': ['Ears', 'Ears'],
  'Collider Type Jaw': ['Jaw', 'Jaw'],
  'Collider Type NeckFront': ['Neck', 'Front of neck'],
  'Collider Type NeckBack': ['Neck', 'Back of neck'],
  'Collider Type RibcageUp': ['Chest', 'Upper chest'],
  'Collider Type RibcageLow': ['Chest', 'Lower chest'],
  'Collider Type LeftSideChestDown': ['Left ribs', 'Lower left ribs'],
  'Collider Type RightSideChestDown': ['Right ribs', 'Lower right ribs'],
  'Collider Type SpineTop': ['Back', 'Upper back'],
  'Collider Type SpineDown': ['Back', 'Lower back'],
  'Collider Type PelvisBack': ['Lower back (pelvis)', 'Lower back (pelvis)'],
  'Collider Type Pelvis': ['Pelvis', 'Pelvis'],
  'Collider Type LeftUpperArm': ['Left upper arm', 'Left upper arm'],
  'Collider Type RightUpperArm': ['Right upper arm', 'Right upper arm'],
};

/** 从上到下的展示顺序（不认识的排最后，保持数据里的先后） */
const PART_ORDER = [
  'Head', 'Eyes', 'Ears', 'Jaw', 'Neck', 'Chest', 'Left ribs', 'Right ribs',
  'Back', 'Lower back (pelvis)', 'Pelvis', 'Left upper arm', 'Right upper arm', 'Left side', 'Right side',
];

/** 插板：`Armor Zone Plate_<型号>_<位置>[_high|_low]` -> 简单部位 */
const PLATE_POS = [
  [/_chest$/, 'Chest', 'Front plate'],
  [/_back$/, 'Back', 'Back plate'],
  [/side_left/, 'Left side', 'Left side plate'],
  [/side_right/, 'Right side', 'Right side plate'],
];

/**
 * 一条原始 zone -> { part, detail }。
 * 认不出来也不丢：去掉 `Collider Type ` / `Armor Zone Plate_` 前缀后原样返回（至少不是一整串英文）。
 */
export function zonePart(raw) {
  const key = String(raw == null ? '' : raw).trim();
  if (!key) return { part: '', detail: '' };
  const hit = ZONE_ZH[key];
  if (hit) return { part: hit[0], detail: hit[1] };
  if (/^Armor Zone Plate_/i.test(key)) {
    for (const [re, part, detail] of PLATE_POS) {
      if (re.test(key)) return { part, detail };
    }
    return { part: 'Plate', detail: key.replace(/^Armor Zone Plate_/i, '') };
  }
  const bare = key.replace(/^Collider Type\s*/i, '');
  return { part: bare || 'Unknown', detail: bare || 'Unknown' };
}

function orderOf(part) {
  const i = PART_ORDER.indexOf(part);
  return i < 0 ? PART_ORDER.length : i;
}

/**
 * 折成"简单部位"列表：同一部位的多个碰撞体合并成一条。
 * @param {string[]} zones 原始 zone 名
 * @returns {{part:string, details:string[], raw:string[]}[]} 按身体顺序排好
 */
export function groupZones(zones) {
  const byPart = new Map();
  for (const raw of zones || []) {
    const { part, detail } = zonePart(raw);
    if (!part) continue;
    let g = byPart.get(part);
    if (!g) { g = { part, details: [], raw: [] }; byPart.set(part, g); }
    if (detail && !g.details.includes(detail)) g.details.push(detail);
    const s = String(raw);
    if (!g.raw.includes(s)) g.raw.push(s);
  }
  return [...byPart.values()].sort((a, b) => orderOf(a.part) - orderOf(b.part));
}

/** 一行字："头部 · 胸部 · 左上臂"（没有数据就是空串） */
export function zonesText(zones) {
  return groupZones(zones).map((g) => g.part).join(' · ');
}

/** 悬停说明：把原始英文也带上，方便对照数据（"胸部（上胸 / 下胸）"） */
export function zonesTitle(zones) {
  return groupZones(zones)
    .map((g) => (g.details.length > 1 ? `${g.part} (${g.details.join(' / ')})` : g.part))
    .join('\n');
}
