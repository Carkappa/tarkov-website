'use strict';

/**
 * 地图视图引擎（主窗口与小地图共用）
 * - SVG 底图（按 data-layer 切换楼层，复刻原站 Vme 逻辑）
 * - 标记层（撤离点/转移点/boss/刷新点/钥匙锁/开关/危险/物资/固定武器/标签）
 * - 玩家标记 + 朝向扇形 + 轨迹
 * - 平移/缩放/跟随玩家/固定地图方向（可选随朝向旋转）
 * - 房间成员（v2.0）：队友的位置/朝向/轨迹 + 他们画的标注
 * 纯渲染层，无 NodeAPI（通过 preload 暴露的 window.api 通信）
 */
import { floorLabelAtPoint, floorAtPoint } from './floor-names.js';
import { mergeExtractFactions } from './extract-merge.js';
import { switchTargetOf } from './extract-switch-links.js';
import { trustLockKey } from './lock-key.js';
import { zoneLabel } from './zone-names.js';

export const MARKER_COLORS = {
  extract: '#4ade80',
  transit: '#38bdf8',
  boss: '#f87171',
  spawn: '#a78bfa', spawn_pmc: '#a78bfa', spawn_scav: '#c084fc', spawn_all: '#818cf8',
  lock: '#fbbf24',
  switch: '#fb923c',
  hazard: '#f472b6',
  weapon: '#94a3b8',
  loose: '#facc15',
  label: 'rgba(255,255,255,0.75)',
};

/**
 * 玩家箭头相对原始尺寸的倍率。
 * 1.5 = 放大到 1.5 倍（原尺寸在缩放后的地图上偏小、不好找自己）。
 * 主地图与小地图共用同一个倍率，改这一处即可。
 */
export const RIGHT_HOLD_MS = 500;
/** 连续标点：玩家走到离某个点这么近（世界坐标，米）就自动把它撤掉 */
export const RIGHT_PIN_CLEAR_RADIUS = 10;
/** 防止按住右键不放/脚本刷出无限多个点 */
export const RIGHT_PIN_MAX = 200;
export const PLAYER_ARROW_SCALE = 1.5;

/** 右键路径的指纹：主窗口/雷达/主进程用它判断"点集有没有变" */
export function rightPinSignature(pin) {
  if (!pin) return '';
  const path = Array.isArray(pin.path) ? pin.path : [pin];
  return path
    .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.z))
    .map((p) => `${p.x}|${p.z}`)
    .join(';');
}

/**
 * 首次进入某张地图时的默认缩放 = 整图适配 × 这个倍率。
 * 2 = 视野里只装下地图的一半（用户要求「默认缩放为地图的一半大小」）。
 * 原来是 1（整图铺满），工厂这种小图适配出来太小，标记挤成一团。
 * 只影响"第一次来这张图"；之后按 map-scale-store 记住的倍率走。
 */
export const DEFAULT_ZOOM_FACTOR = 2;

/**
 * 不做楼层淡出/隐藏的分组：撤离点、转移点、BTR 站点。
 *
 * 为什么豁免：
 *  1) 这些点在游戏里本来就**跨楼层**（撤离门开在楼梯间、通道口，人在哪层都要走它）；
 *  2) 上游的 y 值不可靠 —— 工厂「3号门」position.y=3.17，正好落进 2nd Floor 的
 *     高度区间 [3,6]，于是地面上的大门在「其它楼层淡显」模式下变成半透明
 *     （0号门 y=2.85 是靠 ±0.5 容差被一起吞进去的）。海岸线「攀岩者之路」y=-1
 *     同样被 2nd Floor [-1,2] 吞掉。
 * 用不可靠的高度去决定"这个撤离点是不是在别的层"，本身就是错的前提。
 *
 * **Boss 不在豁免里**（用户 2026-11-21：「boss 生成位置也要跟着楼层走，
 * 如果不在同一楼层要虚化」）：Boss 刷新点的 y 来自刷新区那批点的均值，比撤离点可靠得多，
 * 楼上楼下的 Boss 本来就该分层显示 —— 在储备站看地下层时，顶层那个 Boss 不该跟脚边的一样实。
 */
export const FLOOR_ALWAYS_GROUPS = new Set([
  'extract_pmc', 'extract_scav', 'extract_shared', 'transit', 'btrStop',
]);

/** 图例分组定义（含动态物资组 loot:<name> 与赛季文件组 season:<type>） */
export const MARKER_GROUPS = {
  extract_pmc: { label: 'PMC extracts', color: '#4ade80' },
  extract_scav: { label: 'Scav extracts', color: '#f59e0b' },
  extract_shared: { label: 'Shared PMC · Scav', color: '#2dd4bf' },
  transit: { label: 'Transits', color: '#38bdf8' },
  boss: { label: 'Boss spawns', color: '#f87171' },
  // 出生点拆成三类（用户 2026-11-30：「把 pmc 出生的与 scav 分开」）：
  // 上游 sides 只有 pmc(527) / scav(1850) / all(755) / none(2) 四种，all 是"玩家和 bot 都行"。
  spawn_pmc: { label: 'PMC spawns', color: '#a78bfa' },
  spawn_scav: { label: 'Scav spawns', color: '#c084fc' },
  spawn_all: { label: 'Shared spawns', color: '#818cf8' },
  spawn: { label: 'Spawns', color: '#a78bfa' },   // 拆分前的旧键：只为老配置的开关迁移留着
  lock: { label: 'Locked doors', color: '#fbbf24' },
  switch: { label: 'Switches', color: '#fb923c' },
  hazard: { label: 'Hazards', color: '#f472b6' },
  weapon: { label: 'Mounted weapons', color: '#94a3b8' },
  loose: { label: 'Loose loot', color: '#facc15' },
  btrStop: { label: 'BTR stops', color: '#60a5fa' },
  label: { label: 'Place names', color: 'rgba(255,255,255,0.75)' },
  // 室内地名：立交桥商场里的店名（IDEA / Goshan / OLI …）、工厂·实验室楼上的办公室/红卡。
  // 与户外地名分成两个组，才能"只关店名、留下车库·发电站"。判据见 isUpperLabel()。
  labelUpper: { label: 'Indoor place names', color: 'rgba(255,255,255,0.75)' },
};

const MARKER_LABELS = {
  extracts: 'Extracts', transits: 'Transits', bosses: 'Boss',
  spawns: 'Spawns', locks: 'Locked doors', switches: 'Switches',
  hazards: 'Hazards', loot: 'Loot', weapons: 'Mounted weapons', labels: 'Place names',
};

/**
 * Boss 标记的分组键：**一个 BOSS 一个分组**（用户 2026-11-21：
 * 「把每个 BOSS 单独做成图例，邪教徒、游荡者什么的都分开」）。
 *
 * 以前所有 Boss 共用 `'boss'` 一个分组，图例里只有一行「Boss刷新」，
 * 想只看 Sanitar 就没办法。现在分组键是 `boss:<normalizedName>`，
 * 图例一行一个、各自有开关；文字开关（图例组头的 Aa）仍按大类 `g-threat` 一起管。
 *
 * 拿不到名字时退回老的 `'boss'`，保证不会出现「没有分组的标记」。
 */
export function bossGroupKey(normalizedName, fallbackName) {
  const raw = String(normalizedName || fallbackName || '').trim().toLowerCase();
  const k = raw.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return k ? `boss:${k}` : 'boss';
}

/** 是不是 Boss 分组（含老的 `'boss'`） */
export function isBossGroup(key) {
  const k = String(key == null ? '' : key);
  return k === 'boss' || k.startsWith('boss:');
}

/** Boss 图例配色：按分组键做稳定哈希，同一个 BOSS 每次进来颜色都一样 */
const BOSS_LEGEND_COLORS = [
  '#f87171', '#fb7185', '#f97316', '#facc15', '#a3e635', '#34d399',
  '#2dd4bf', '#38bdf8', '#818cf8', '#c084fc', '#f472b6', '#fbbf24',
];
export function bossGroupColor(key) {
  const s = String(key || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return BOSS_LEGEND_COLORS[h % BOSS_LEGEND_COLORS.length];
}

/**
 * 同一张图里的 BOSS 配色：在 `bossGroupColor` 的哈希基础上**去重**。
 *
 * 哈希会撞（海岸线的 Knight 和守军都落到同一个青色），两个 BOSS 同色比没颜色更糟。
 * 撞了就顺着调色板往下找第一个没被占用的颜色。
 * @param {string[]} ids 分组键，按图例显示顺序传入
 * @returns {Map<string,string>}
 */
export function bossLegendColors(ids) {
  const used = new Set();
  const out = new Map();
  for (const id of Array.isArray(ids) ? ids : []) {
    let c = bossGroupColor(id);
    if (used.has(c)) {
      const start = BOSS_LEGEND_COLORS.indexOf(c);
      for (let i = 1; i <= BOSS_LEGEND_COLORS.length; i++) {
        const cand = BOSS_LEGEND_COLORS[(start + i) % BOSS_LEGEND_COLORS.length];
        if (!used.has(cand)) { c = cand; break; }
      }
    }
    used.add(c);
    out.set(id, c);
  }
  return out;
}

/**
 * 标记分组 -> 图例"大类" id（组头的文字开关按它判定）。
 *
 * 地图上的文字开关是**按大类**给的（图例组头那个 "Aa"），而标记身上带的是
 * 细分组（extract_pmc / loot:safe / season:xxx / peer:pos:<id> …），所以必须有一张
 * 稳定的映射表：漏一个分组的后果就是"这一类怎么点都关不掉文字"。
 * 单测 test/legend-text.test.js 拿 getLegend 的组 id 与这张表对账。
 */
export function legendGroupIdOf(groupKey) {
  const k = String(groupKey || '');
  if (k === 'quest:zone' || k === 'quest:spot' || k.startsWith('quest:peer:')) return 'g-quest';
  if (k === 'player' || k === 'trail') return 'g-player';
  if (k === 'anno') return 'g-anno';
  if (k.startsWith('peer:pos:')) return 'g-room-pos';
  if (k.startsWith('peer:trail:')) return 'g-room-trail';
  if (k.startsWith('peer:anno:')) return 'g-room-anno';
  if (k === 'extract_pmc' || k === 'extract_scav' || k === 'extract_shared' || k === 'transit' || k === 'btrStop') return 'g-extract';
  if (isBossGroup(k) || k === 'spawn' || k.startsWith('spawn_')) return 'g-threat';
  if (k === 'lock' || k === 'switch') return 'g-access';
  if (k === 'hazard' || k === 'weapon') return 'g-hazard';
  if (k.startsWith('season:')) return 'g-season';
  if (k.startsWith('loot:') || k === 'loose') return 'g-loot';
  if (isLabelGroup(k)) return 'g-label';
  return null;
}

/**
 * 地名类分组（户外地名 / 室内地名）。
 *
 * 这两组都没有图标、标记本身就是那行字，所以渲染时走同一条"写文字"分支；
 * 分开只是为了能单独关掉室内那一批（立交桥 63 条店名会把地图糊住）。
 */
export function isLabelGroup(groupKey) {
  return groupKey === 'label' || groupKey === 'labelUpper';
}

/**
 * 这个标记分组的文字被关掉了吗？（纯判定，"关掉文字"的唯一口径）
 *
 * 缺省 / 没有对应大类 / 值不是 false -> 都算"写字"：
 * 老配置里没有 labelToggles 这个字段，行为必须和以前一模一样。
 *
 * @param {object|null} labelToggles 图例大类 id -> boolean（false = 不写文字）
 * @param {string} groupKey 标记分组（extract_pmc / loot:safe / season:xxx / peer:pos:<id> …）
 */
export function labelToggleOff(labelToggles, groupKey) {
  if (!labelToggles || typeof labelToggles !== 'object') return false;
  const gid = legendGroupIdOf(groupKey);
  return gid ? labelToggles[gid] === false : false;
}

/**
 * 哪些图例大类**真的会在地图上写文字** —— 只有这些大类的组头才给"Aa"勾选框。
 * 玩家·轨迹 / 手动标注 / 队友轨迹 / 队友绘图 / 任务标记在地图上只有图形，
 * 地名（g-label）本身就是文字（关掉它等于整类隐藏，用左边的勾选框更直白），
 * 所以这几类不给一个点了没反应的开关（图例里给出说明文字）。
 */
export const LEGEND_TEXT_GROUPS = new Set([
  'g-room-pos',   // 队友位置：图标下面的「昵称 · 多久以前」药丸
  'g-extract',    // 撤离点 / 转移点 / BTR 站点的中文名
  'g-threat',     // Boss 名字（出生点按缩放判定，通常不写）
  'g-access',     // 钥匙锁 / 开关（放大到参考缩放的 0.6 倍后写名字）
  'g-hazard',     // 危险 / 固定武器（同上）
  'g-season',     // 赛季文件刷点（始终写名字：找东西靠它）
  'g-loot',       // 物资箱（放大后写名字；散落物资不写）
  'g-quest',      // 任务标记：图标正下方的任务名（用户 2026-11-26，跟着这个 Aa 开关走）
]);

const NS = 'http://www.w3.org/2000/svg';

/**
 * 瓦片底图（实验室/迷宫/破冰船这类没有 SVG 的图）。
 *
 * 原站对这些图走"卫星图"路径：瓦片金字塔固定在 zoom=3（8×8 一共 64 块），
 * 像素范围 = 投影结果 × 2^3。这里复刻同一套几何，只是把瓦片换成本地文件
 * （npm run fetch:tiles 下到 data/tiles/<CDN 上的原始路径>/3/<x>/<y>.png，
 *   目录名由 src/tiles.js 统一算，主进程扫盘后经 listMaps 把目录名交下来）。
 *
 * SATELLITE_ZOOM 与 src/tiles.js 的同名常量必须一致（test/raster-basemap.test.js 盯着）。
 */
const SATELLITE_ZOOM = 3;
const DEFAULT_TILE_SIZE = 256;

/** 小地图同时渲染的标记上限（超出时优先保留撤离点/Boss/赛季文件等关键标记） */
const MINI_MARKER_CAP = 260;
/** 小地图"舒适区"：超过这个数量就按重要度丢弃次要标记（否则小圆盘里全是重叠的图标） */
const MINI_SOFT_CAP = 90;
/** 小地图上最多给几个标记写名字（赛季文件/撤离点/Boss/BTR/转移点） */
const MINI_LABEL_MAX = 6;

/**
 * 小地图标记优先级（数字越小越重要）。
 * 上限裁剪与"该给谁写名字"都按它排序，保证任何情况下先丢的都是散落物资/物资箱/地名这类背景点。
 * @param {string} group 标记分组（见 MARKER_GROUPS / loot:* / season:*）
 */
export function miniMarkerRank(group) {
  const g = String(group || '');
  if (g.startsWith('season:')) return 0;
  if (g.startsWith('extract')) return 1;
  if (isBossGroup(g)) return 2;
  if (g === 'btrStop') return 3;
  if (g === 'transit') return 4;
  if (g === 'lock' || g === 'switch' || g === 'hazard' || g === 'weapon') return 5;
  if (g === 'loose' || g === 'spawn' || g.startsWith('spawn_')) return 7;
  if (g.startsWith('loot:')) return 8;
  return 6; // 地名等
}

/**
 * 小地图上限裁剪：按"优先级 + 离视野中心的距离"（标记上的 `_miniD`，由 #visibleMarkers 填）
 * 挑出该留的，但**按原数组顺序**返回 —— 画上去的先后不变，重叠时谁压谁是稳定的。
 *
 * 注意：旧实现是"整类整类地丢"（第一刀先把全部地名丢掉），于是走进密集区时会出现
 * "雷达上的字整体消失"这种一眼可见的跳变；现在改成丢"最不重要的、最远的"。
 */
export function trimMiniMarkers(picks, cap) {
  const list = Array.isArray(picks) ? picks : [];
  const max = Number(cap);
  if (!Number.isFinite(max) || max <= 0 || list.length <= max) return list;
  const sorted = list.slice().sort((a, b) =>
    miniMarkerRank(a && a.group) - miniMarkerRank(b && b.group) ||
    (Number(a && a._miniD) || 0) - (Number(b && b._miniD) || 0));
  const keep = new Set(sorted.slice(0, max));
  return list.filter((m) => keep.has(m));
}

/** 小地图上"值得写名字"的标记类型（与 #visibleMarkers 里那批关键标记一致） */
function miniLabelWorthy(group) {
  const g = String(group || '');
  return g.startsWith('season:') || g.startsWith('extract') || isBossGroup(g) || g === 'btrStop' || g === 'transit';
}

/**
 * 小地图上该给哪些标记写名字：只标关键目标（赛季文件/撤离点/Boss/BTR/转移点），最多 max 个，
 * 否则圆盘会糊成一团。
 *
 * 超过上限时取"最重要的 + 最近的"前 max 个，**绝不返回空集合**：
 * 旧实现在超过 6 个时直接返回 null（一个名字都不写），所以把雷达半径调大、或者走进
 * 撤离点/赛季文件密集的区域，就会出现"一定位、字全没了"的现象（而且来回跳）。
 */
export function pickMiniLabeled(markers, max = MINI_LABEL_MAX) {
  const list = Array.isArray(markers) ? markers : [];
  const key = list.filter((m) => m && miniLabelWorthy(m.group));
  const cap = Number.isFinite(Number(max)) && Number(max) > 0 ? Number(max) : MINI_LABEL_MAX;
  if (key.length <= cap) return new Set(key);
  const sorted = key.slice().sort((a, b) =>
    miniMarkerRank(a.group) - miniMarkerRank(b.group) ||
    (Number(a._miniD) || 0) - (Number(b._miniD) || 0));
  return new Set(sorted.slice(0, cap));
}

/**
 * 任务标记的颜色/尺寸：统一用图例里那个橘色，样式也跟图例 swatch 对齐 ——
 * 区域 = 橘色半透明面 + 橘色边框，地点 = 橘色半透明小框（QUEST_BOX 见方），
 * 刷新点 = 橘色虚线圈。以前是"每个任务按 id 分一个颜色 + 实心圆点"，
 * 地图上会出现绿色/紫色圆点，和图例里的橘色框对不上。
 */
const QUEST_COLOR = '#f59e0b';
const QUEST_BOX = 15;

/**
 * "不在你这一层"的虚线环颜色：**中性灰**，不跟随标记自己的颜色。
 *
 * 为什么不用 m.color：物资箱 / 钥匙锁 / 开关 / Scav 撤离点这些分组的颜色本身就是
 * 橙黄系（#f59e0b / #fbbf24 / #fb923c / #facc15），跟任务标记的橘色（QUEST_COLOR）
 * 几乎分不出来 —— 一圈橙色虚线画在箱子上，看着就像"这是任务地点"，纯属误导。
 * 现在橙色只属于任务区域/刷新点和 OCR 截取框，其它图标的"跨层"提示一律用灰色。
 */
const OFF_FLOOR_RING_COLOR = 'rgba(203, 213, 225, 0.55)';

/**
 * 地名文字大小的两个钳制系数（相对"图标最小/最大大小"设置）。
 *
 * 以前这里是写死的 10 / 44：缩小到 1 倍以内卡在 10、放大到 3 倍以上卡在 44，
 * 于是"地名不跟着缩放"——实测 5.7 倍缩放 14.9px、11.4 倍 29.8px、22.7 倍撞上 44
 * 就再也不动了。而图标上限那时是 13，图上就是"小图标 + 大字"的怪比例。
 *
 * 现在下限 = max(8, 图标最小大小)，上限 = 图标最大大小 × 3：
 * 默认 4 / 13 时是 8 ~ 39（和原来的 10 ~ 44 基本一致），想更大就调"图标最大大小"。
 *
 * 下限本身也跟着"地名文字大小"倍率走（8 × labelScale，夹在 2~8 之间）：
 * 否则把倍率拖到 0.1，字号照样被 8px 托住，滑杆在 0.1~0.6 这一段等于没有。
 */
const LABEL_MIN_FLOOR = 8;      // 倍率 = 1 时的地名最小字号
const LABEL_MIN_FLOOR_MIN = 2;  // 不管怎么调，别小到看不见
const LABEL_MAX_RATIO = 3;      // 主窗口地名上限 = 图标最大大小 × 3（文字要比图标大才读得清）
const LABEL_MAX_RATIO_MINI = 2; // 小地图圆盘只有 220px，上限收紧到 × 2

/**
 * 地名文字大小（px）：随缩放、"地名文字大小"设置变化，并被"图标最小/最大大小"钳制。
 * @param {number} sf 缩放系数（主窗口 = 随地图缩放，小地图 = 标记大小设置）
 * @param {number} labelScale 用户设置的地名文字倍率
 * @param {boolean} mini 是否小地图
 * @param {{min?:number,max?:number}|null} limits 图标最小/最大大小设置
 */
export function mapLabelFontSize(sf, labelScale = 1, mini = false, limits = null) {
  const base = mini ? 9 : 14;
  const lo = Number(limits && limits.min);
  const hi = Number(limits && limits.max);
  const scale = labelScale > 0 ? labelScale : 1;
  // 下限随倍率缩小（0.1 倍 -> 2px，1 倍及以上 -> 8px），小地图再压到 6px 以内
  const scaledFloor = Math.max(LABEL_MIN_FLOOR_MIN, Math.min(LABEL_MIN_FLOOR, LABEL_MIN_FLOOR * scale));
  const floor = mini ? Math.min(6, scaledFloor) : scaledFloor;
  const min = Number.isFinite(lo) && lo > floor ? lo : floor;
  const cap = Number.isFinite(hi) && hi > 0
    ? hi * (mini ? LABEL_MAX_RATIO_MINI : LABEL_MAX_RATIO)
    : (mini ? 26 : 39);
  const max = Math.max(min, cap);
  const raw = base * (sf || 1) * scale;
  return Math.max(min, Math.min(max, raw));
}

/**
 * 地名文字样式：白色内色 + 深色外框，外框宽度随字号变化。
 * 配合 SVG 的 paint-order="stroke"（先描边后填充）→ 描边在外、字形完整、交界平滑。
 */
export function mapLabelStyle(fontSize) {
  const fs = Number(fontSize) || 12;
  // 外框宽度 = 字号 × 0.3（8px 时 2.4，跟以前一样），下限只留 0.8：
  // 「地名文字大小」倍率能拖到 0.1，字号会小到 2~3px，这时还按 2.4 描边
  // 的话描边比字本身还粗，整块糊成一团黑 —— 下限跟着字号一起降。
  return {
    fill: '#ffffff',
    stroke: '#05070b',
    strokeWidth: Math.max(0.8, fs * 0.3),
  };
}

/**
 * 拖动平移后的视野中心。
 * 屏幕位移 (dx,dy) -> 地图像素位移，含"随朝向旋转"时的逆变换；
 * 手感与"抓住地图"一致：光标往右拖，地图跟着往右走，于是视野中心往左移。
 * 主窗口的地图拖动与雷达的 Ctrl 拖动共用这一份换算。
 */
export function panCenterAfterDrag(cx, cy, scale, rot, dx, dy) {
  const s = scale || 1;
  const cos = Math.cos(rot || 0), sin = Math.sin(rot || 0);
  return {
    cx: cx - (dx * cos + dy * sin) / s,
    cy: cy - (-dx * sin + dy * cos) / s,
  };
}

/**
 * 转移点标记的文字。
 *
 * 游戏数据里没有 `name`，只有 `description`（如"前往中心区"）和目的地 `map.id`。
 * 以前拼的是 `e.name || '转移点'`，于是地图上所有转移点都只写"转移点"三个字，
 * 玩家看不出这个口子通向哪。
 * 规则：description 里带地名就直接用；只写了"前往"这种（有 4 个）就用地名表把
 * `map.id` 翻成中文补上；都查不到才退回"转移点"。
 * @param {object} transit detail.transits[] 的一项
 * @param {Map<string,string>|null} mapNames 地图 id -> 中文名
 */
export function transitLabel(transit, mapNames = null) {
  const raw = String((transit && transit.description) || '').trim();
  // English descriptions look like "Transit to Reserve"; some only say "Transit to".
  const m = raw.match(/^(transit to|to)\b\s*(.*)$/i);
  const prefix = m ? m[1] : '';
  const dest = (m ? m[2] : raw).trim();
  if (dest) return raw;
  const id = transit && transit.map && transit.map.id;
  const name = id && mapNames && typeof mapNames.get === 'function' ? mapNames.get(id) : null;
  if (name) return `${prefix ? `${prefix} ` : 'Transit to '}${name}`;
  return 'Transit';
}

/**
 * 扫 SVG 底图里声明了 `data-layer` 的图层组，按**文档顺序**返回。
 *
 * 上游 dump 的 `layers` 并不等于底图里真实存在的组，两种情况都会漏：
 *  1. `data-keep-with-group="X"` —— 跟着 X 层一起显示的叠加层，不该单独占一个楼层选项。
 *     储备站的地堡隧道（Reserve_Bunker_Paths → Bunkers）、一层夹层（First_Floor → Ground_Level），
 *     海关仓库内部（Customs_Warehouse_Interiors → Ground_Level）、海岸线一层夹层都是这种。
 *     以前 `#applyFloor` 只认 `data-layer === 当前层`，这些组永远是 display:none，
 *     于是"储备站地下缺一块"。
 *  2. 作者参考层 —— 行内 style 里写死 display:none（灯塔的"隐藏参考层"：地形轮廓、
 *     车行隧道占位）。这种既不该进下拉，也不该被"找不到层就全显示"的兜底翻出来。
 *
 * @param {string} svgText SVG 文本
 * @returns {{name:string, keepWith:string, hidden:boolean}[]}
 */
export function svgLayerGroups(svgText) {
  const out = [];
  if (!svgText) return out;
  // 属性值里可能出现 '>'（sha256 之类一般不会，但 title/描述里有可能），所以带引号匹配。
  // 同时匹配开/闭标签来跟踪嵌套深度：有些图的楼层不是用 data-layer、而是用顶层 <g id> 标记
  // （立交桥 Ground_Level/First_Floor/Second_Floor、破冰船 Terminal、森林 Woods），
  // 只有**顶层** g 的 id 才算楼层 —— 内层的 id 是路径/地形，不能当层（用户 2026-11-25）。
  const tagRe = /<(\/?)g\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let depth = 0;
  let m;
  while ((m = tagRe.exec(svgText))) {
    if (m[1] === '/') { depth = Math.max(0, depth - 1); continue; }
    const attrs = m[2] || '';
    const selfClosing = /\/\s*$/.test(attrs);
    depth += 1;
    const tag = `<g${attrs}>`;
    let name = attrOf(tag, 'data-layer');
    if (!name && depth === 1) name = attrOf(tag, 'id');   // 单层风格：顶层 g 的 id 当层名
    if (selfClosing) depth = Math.max(0, depth - 1);
    if (!name) continue;
    const keepWith = attrOf(tag, 'data-keep-with-group');
    const style = attrOf(tag, 'style') || '';
    const hidden = /display\s*:\s*none/i.test(style);
    const prev = out.find((g) => g.name === name);
    if (prev) {
      // 同名组只留第一处（多写了就按第一次出现的算，避免下拉里出现两个同层）
      prev.keepWith = prev.keepWith || keepWith;
      prev.hidden = prev.hidden || hidden;
      continue;
    }
    out.push({ name, keepWith, hidden });
  }
  return out;
}

/** 从单个标签文本里取属性值（没有就是空串） */
function attrOf(tag, name) {
  const m = String(tag).match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? m[1] : '';
}

/**
 * 让一个图层组显示出来。
 * 只摘掉行内 style 里的 display，其余（fill/stroke 之类）留着 ——
 * 以前是 removeAttribute('style') 一把抹掉，顺手把作者写的配色也抹了。
 */
function showGroup(g) {
  if (g.hasAttribute('style') && g.style && typeof g.style.removeProperty === 'function') {
    g.style.removeProperty('display');
  }
  g.setAttribute('display', 'block');
}

/**
 * 楼层名里的"地下"意思：地堡 / 隧道 / 车库 / 技术层都算地下层，排在最上面。
 * 注意别把 "Storage/Security" 这种当成地下 —— 词表只收真正往下的。
 */
const FLOOR_BASEMENT_RE = /basement|bunker|underground|tunnel|technical|garage|cellar|地下|地堡|隧道|车库|地窖/i;
const FLOOR_ORDINAL_EN = {
  ground: 1, first: 1, second: 2, third: 3, fourth: 4, fifth: 5,
  sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
};
const FLOOR_ORDINAL_ZH = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

/**
 * 楼层序号：地下层 = 0，地面/一层 = 1，二层 = 2 …… 认不出来返回 null。
 *
 * 为什么不用高度区间当排序键：储备站上游数据把「5th Floor」写成 height [5, 9.5]
 * （比 2nd Floor 的 22.1 还低），纯按高度排会把五层塞到二层上面。
 * 名字里的序数是可信的，高度只在名字认不出时兜底（破冰船那种甲板名）。
 */
export function floorOrdinal(name) {
  const s = String(name == null ? '' : name).trim().toLowerCase();
  if (!s) return null;
  if (FLOOR_BASEMENT_RE.test(s)) return 0;
  // "2nd Floor" / "2 层" / "level 2"
  const digit = s.match(/(\d+)\s*(?:st|nd|rd|th)?\s*(?:floor|level|层|楼)/) || s.match(/(?:floor|level|层|楼)\s*(\d+)/);
  if (digit) return Number(digit[1]);
  for (const [w, n] of Object.entries(FLOOR_ORDINAL_EN)) {
    if (new RegExp(`\\b${w}\\b`).test(s)) return n;
  }
  const zh = s.match(/^([一二两三四五六七八九十])\s*(?:层|楼)/);
  if (zh) return FLOOR_ORDINAL_ZH[zh[1]];
  return null;
}

/** 楼层最低高度（extents[0].height 的下界），没有就 null */
function floorLow(f) {
  const h = f && f.extents && f.extents[0] && f.extents[0].height;
  const v = Array.isArray(h) ? h[0] : null;
  return Number.isFinite(v) ? v : null;
}

/**
 * 楼层排序：**地下在最上面，越往上越靠下**（列表从上往下 = 从低到高）。
 *
 * 两条路：
 *  - 名字都能认出序数（储备站 2~5 层 + 地堡、海关 2~4 层 + 地下…）→ 按序数排，
 *    地下 = 0 顶在最前面，最高层压在最下面。
 *  - 有认不出的（破冰船 16 层甲板全是英文舱名）→ 退回按高度从低到高排。
 * 两种情况都保持原顺序做稳定排序，同序数不会来回跳。
 */
export function orderFloors(floors) {
  const list = (floors || []).map((f, i) => ({ f, i, ord: floorOrdinal(f && f.name), low: floorLow(f) }));
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  if (list.every((x) => x.ord != null)) {
    list.sort((a, b) => a.ord - b.ord || a.i - b.i);
  } else {
    // 没有高度区间的（底图那层常常没有）当 0 处理，再拿序数当次级键：
    // 同为"没高度"时地下仍然靠上，认不出序数的排在同高度的后面
    const lowKey = (x) => (x.low != null ? x.low : 0);
    const ordKey = (x) => (x.ord != null ? x.ord : Number.POSITIVE_INFINITY);
    list.sort((a, b) => cmp(lowKey(a), lowKey(b)) || cmp(ordKey(a), ordKey(b)) || a.i - b.i);
  }
  return list.map((x) => x.f);
}

/**
 * SVG 底图的楼层清单（顶栏下拉用）。
 *
 * 底图层 + 上游 dump 的 layers + "SVG 里确实有、dump 却没列"的独立层（今天一张图都没命中，
 * 漏报的全是 keep-with 叠加层，留着是防上游再改数据时楼层凭空消失）；
 * 最后统一按 orderFloors 排一遍 —— 地堡/地下层顶到最上面，最高层沉到最下面。
 *
 * @param {string} baseLayer detail.svgLayer
 * @param {{name:string,svgLayer?:string,extents?:any[]}[]} layers dump 的 layers
 * @param {{name:string,keepWith:string,hidden:boolean}[]} groups svgLayerGroups 的结果
 */
export function svgFloors(baseLayer, layers, groups) {
  const base = baseLayer || '1st floor';
  const out = [{ key: base, name: '1st floor', title: '1st floor', extents: [] }];
  const seen = new Set([base]);
  // 用户 2026-11-25：只列 SVG 里**真的存在**的层。立交桥的 SVG 是单层的（没有
  // data-layer 分组），但 dump 的 layers 却列了「2nd Floor / 3rd Floor」—— 照单全收
  // 的话下拉里会多出两个切过去全是空白的楼层（用户报"楼层也没有"）。
  // 有 data-layer 分组的图照旧按 dump 列（层名靠 svgLayer 映射）。
  const groupNames = new Set((groups || []).map((g) => g && g.name).filter(Boolean));
  for (const l of layers || []) {
    const key = (l && (l.svgLayer || l.name)) || '';
    if (!key || seen.has(key)) continue;
    if (!groupNames.has(key)) continue;   // SVG 里没这层：不占下拉位（单层 SVG 只剩 base）
    seen.add(key);
    out.push({ key, name: l.name || key, title: l.name || key, extents: l.extents || [] });
  }
  for (const g of groups || []) {
    if (!g || !g.name || g.keepWith || g.hidden || seen.has(g.name)) continue;
    seen.add(g.name);
    out.push({ key: g.name, name: g.name, title: g.name, extents: [] });
  }
  return orderFloors(out);
}

/**
 * 覆盖层的**层序**（SVG 按 DOM 顺序绘制，后面的压在前面上面）。
 *
 * 顺序就是优先级，从低到高：
 *   任务区域面 → 手动标注 → 队友轨迹 → 自己轨迹 →
 *   图例标记（物资点/撤离点/威胁/地名…）→ **任务点** → 队友 → **玩家**
 *
 * 任务点和玩家必须压在所有"图例标记"之上：物资点一密，任务点的小橘框和玩家箭头
 * 就被箱子图标盖得找不着了（以前所有标记都 appendChild 到 overlaySvg 末尾，
 * 等于无条件压过玩家和任务点）。补层时按这张表找落点，见 MapView.#nextLayer。
 * test/overlay-layers.test.js 拿它跟 #buildOverlay 的实际 DOM 顺序对账。
 */
export const OVERLAY_LAYER_ORDER = [
  'quest-layer',
  'anno-layer',
  'peer-trail-layer',
  'trail',
  'marker-layer',
  'quest-mark-layer',
  'peer-layer',
  'player-layer',
];

/**
 * 自动楼层：按玩家高度 + 平面范围挑一个 svgLayer。
 *
 * 导出是为了能单测 —— 原来它藏在 `#resolveFloorLayer()` 里，只有实例化 MapView
 * （需要 DOM）才跑得到，于是"自动切层到底准不准"一直只能靠开游戏肉眼验。
 *
 * 语义（跟原来逐字一致）：
 *   · `floor` 不是 'auto' 且非空 -> 用户手动选的层，直接用；
 *   · 否则按 `layers` 的**顺序**找第一个同时满足「高度落在 ext.height 区间」和
 *     「平面落在 ext.bounds 某个矩形里」的层；
 *   · 都不匹配 -> 回退 `baseLayer`（地面层）。
 * 顺序敏感是有意的：楼梯/夹层这类重叠高度靠 extents 的矩形边界分开，谁先声明谁优先。
 */
export function pickFloorLayer({ floor, baseLayer, layers, player }) {
  if (floor !== 'auto' && floor) return floor;
  if (player) {
    for (const l of layers || []) {
      for (const ext of l.extents || []) {
        const h = ext && ext.height;
        if (!h || h.length < 2) continue;
        const [lo, hi] = h;
        if (player.y < lo || player.y > hi) continue;
        if (inFloorExtent(ext, player.x, player.z)) return l.svgLayer;
      }
    }
  }
  return baseLayer;
}

/** 平面范围判定：ext.bounds 是一串 [[x1,z1],[x2,z2]] 矩形对角点 */
export function inFloorExtent(ext, x, z) {
  if (!ext) return false;
  // **没有平面范围 = 整张图都算**（用户 2026-11-23：工厂 -2.31 应该判成 -1 层）。
  // 工厂三层的 extents 只有 height、没有 bounds，原来这里直接 return false，
  // 于是 Basement 永远匹配不上、玩家在负一层也显示地面层。
  if (!ext.bounds || !ext.bounds.length) return true;
  for (const rect of ext.bounds) {
    if (!rect || rect.length < 2) continue;
    const [x1, z1] = rect[0], [x2, z2] = rect[1];
    const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
    const minZ = Math.min(z1, z2), maxZ = Math.max(z1, z2);
    if (x >= minX && x <= maxX && z >= minZ && z <= maxZ) return true;
  }
  return false;
}

export class MapView {
  constructor(container, { mini = false, scaleStore = null } = {}) {
    this.container = container;
    this.mini = mini;
    // 每张图各自的缩放倍率（见 common/map-scale-store.js）。只有主窗口传；
    // 雷达窗口的缩放由半径决定，切图后由 minimap.js#centerOnMap 重设。
    this.scaleStore = scaleStore;
    this._scaleSaved = null;
    // 这张图是否已经是"用户自己定的倍率"（有记录，或本次会话手动缩放过）。
    // 自动缩放/雷达半径重设看到它为 true 就让路，否则用户的设定永远留不住。
    this.userZoomed = false;
    // 用户手动缩放后的回调（雷达用它切到"手动倍率优先"模式）
    this.onUserZoom = null;
    // 底图模式（用户 2026-11-24）：'svg' = 抽象图（默认，行为不变）| 'tiles' = 卫星图。
    // 由渲染层在 setMap 之前赋值；拿不到瓦片时自动退回 svg。
    this.renderMode = 'svg';
    this.detail = null;
    this.proj = null;
    this.mapNames = null;        // 地图 id -> 中文名（转移点文字要用，见 transitLabel）
    this.px = null;              // 地图像素范围
    this.svgSize = { w: 100, h: 100 };
    this.view = { cx: 0, cy: 0, scale: 1, rot: 0 };
    this.player = null;
    this.heading = null;         // {screenAngleDeg}
    this.trail = [];
    this.floor = 'auto';
    this.follow = true;
    this.rotate = false;         // 随角色朝向旋转（false = 固定地图方向，默认）
    this.markerToggles = null;   // 由 setMarkerToggles 初始化（全部默认开启）
    this.labelToggles = null;    // 图例大类 -> 是否在地图上写字（见 setLabelToggles；缺省全写）
    this.showAllHeights = true;  // 表层显示全部标记（等价 offFloorStyle==='all'）
    this.offFloorStyle = 'all';  // 其它楼层的标记：all 全显示 | ghost 虚线淡显 | hide 隐藏
    this.layers = [];            // 可选楼层 [{name, svgLayer, extents}]
    this.baseLayer = null;
    this.floors = [];            // 顶栏楼层按钮用（SVG 与瓦片底图统一成一份）
    this.svgGroups = [];         // 底图里真实有的 g[data-layer]（见 svgLayerGroups）
    this.tiles = null;           // 瓦片底图元数据（无 SVG 的图才有，见 #buildTileLayers）
    this.rasterRoot = null;      // 瓦片底图 <g>（楼层按需创建，见 #ensureRasterLayer）
    this.layerReady = null;
    this.markerEls = [];
    this.markerCache = null;     // 当前地图标记列表 [{group,x,z,y,label,color,size}]
    this.storyPins = [];         // 剧情图钉（可以一次好几个：同一件物品的多个刷新点）
    this.storyPinNodes = [];     // 与 storyPins 一一对应的 DOM 节点
    this.seasonDocs = null;      // 当前地图的赛季文件刷点 [{uuid,itemId,x,y,z}]
    this.seasonTypes = null;     // 赛季文件类型元数据 { itemId: {type,name,shortName,icon,color} }
    this.seasonNo = null;        // 赛季编号（图例标题）
    this.markerScale = 1;        // 标记大小乘数（设置项）
    this.markerMinSize = 9;      // 图标最小像素（设置项）
    this.markerMaxSize = 22;     // 图标最大像素（设置项）
    this.labelScale = 1;         // 地名文字大小乘数（设置项）
    this.markerLabelScale = 1;   // 图标名字大小乘数（设置项；「SCAV营地（合作撤离点）」这种）
    this.measureMode = false;    // 尺子测距
    this.measurePoints = [];     // [{x,z}]
    this.measurePending = false;
    // 右键标点：现在是**连续路径**，但保留 {x,z,path} 形状兼容旧状态。
    // path 是世界坐标点集；x/z 永远是最后一个点，方便旧代码/日志读。
    this.rightPin = null;        // {x, z, path:[{x,z},...]}
    this.rightPinLayer = null;
    this.rightPinNode = null;    // 所有点标记的 <g>
    this.rightPinNodes = [];     // 每个点的 <g>（按 path 顺序）
    this.rightPinKey = null;     // 点集指纹（相同就只更新坐标，不重建节点）
    this.rightPinLine = null;    // 人 → 最近一个点 的虚线
    this.rightPinPathLine = null; // 点与点之间的折线
    this.onRightPinChange = null;
    // 钥匙连线：把这扇门和本图的刷新点连起来（点开钥匙锁卡片时画，关掉就清）
    this.keyLink = null;         // {from:{x,z}, to:[{x,z},…]}
    this.switchLink = null;      // 撤离点↔闸的连线（点撤离点时才有）
    this.keyLinkLayer = null;
    this.keyLinkRef = null;      // 上一次画的是哪个 link 对象（引用没变就只改坐标）
    this.keyLinkParts = null;    // [{line, dot, to}] + door
    this.nearestExfil = null;    // 最近撤离点标记（高亮）
    this.playerEl = null;
    this.trailEl = null;
    // 任务区域/刷新点（侧边栏勾选的任务；画在轨迹与标记之下）
    this.questItems = [];
    this.questLayer = null;
    this.questOpacity = 0.25;    // 任务区域透明度（设置项；区域多边形和刷新点圈都用它）
    this.onQuestClick = null;    // 点区域中心点 -> 侧边栏定位到该任务
    this.onViewChange = null;
    this.onPlayerSettled = null;
    this.onLegendChange = null;
    // 手动标注（画笔/路径/箭头/圆/矩形）：世界坐标存储，随缩放旋转自动跟手
    this.annos = [];
    this.annoLayer = null;
    this.drawMode = null;        // null | { tool, color, width }
    this._followBeforeDraw = null; // 进标注前的"定位跟随"开关（退出时还原）
    this.onAnnoChange = null;    // 每加/删一笔时回调（用于持久化）
    this.onDrawModeChange = null;
    this._annoDraft = null;      // 正在画的草稿（不落盘）
    this._annoActive = false;
    this._annoDown = null;
    // 房间成员（房间联机）：队友的位置/朝向/轨迹 + 他们画的标注
    this.peers = [];             // [{id, nick, map, mapName, pos, at, dup}]
    this.peerAnnos = [];         // 当前地图上别人的标注 [{...,owner}]
    this.peerLayer = null;
    this.peerTrailLayer = null;
    this.onPeerClick = null;     // 点队友标记 -> 定位到他那里
    this.#buildDom();
    this.#bindEvents();
    // 容器尺寸变了就重算（用户拖主窗口右下角、系统 DPI 变化、--record-size 固定客户区…）：
    // viewBox 与覆盖层里的屏幕坐标都是"渲染那一刻"按 getBoundingClientRect 算出来的，
    // 不重算的话新尺寸下底图会被 preserveAspectRatio 整体缩放并居中（底图看着偏了/被放大），
    // 而标记与侧栏留在原处 —— 这就是"拖窗口时地图背景和图例错位"（踩过）。
    if (typeof ResizeObserver === 'function') {
      this._resizeObserver = new ResizeObserver(() => this.handleResize());
      this._resizeObserver.observe(this.container);
    }
  }

  // ------------------------------------------------------------------ DOM
  #buildDom() {
    this.el = document.createElement('div');
    this.el.className = 'mapstage';
    this.el.innerHTML = `
      <svg class="mapstage-svg" xmlns="http://www.w3.org/2000/svg">
        <g class="world"></g>
      </svg>
      <div class="mapstage-overlay"></div>
    `;
    this.container.appendChild(this.el);
    this.svg = this.el.querySelector('.mapstage-svg');
    this.worldG = this.el.querySelector('.world');
    this.overlay = this.el.querySelector('.mapstage-overlay');
    this.#resetOverlay();
  }

  // 屏幕坐标覆盖层（玩家/标记/轨迹），需要真实 <svg> 容器
  #resetOverlay() {
    const ns = 'http://www.w3.org/2000/svg';
    this.overlay.innerHTML = '';
    this.overlaySvg = document.createElementNS(ns, 'svg');
    this.overlaySvg.setAttribute('width', '100%');
    this.overlaySvg.setAttribute('height', '100%');
    this.overlay.appendChild(this.overlaySvg);
    // 换了一张 svg，缓存里的层/节点都跟着失效：不清掉的话 #renderRightPin 会以为
    // "key 没变"、只去改一个已经不在文档里的旧节点的 transform（右键点就不见了）。
    this.rightPinLayer = null;
    this.rightPinNode = null;
    this.rightPinNodes = [];
    this.rightPinKey = null;
    this.rightPinLine = null;
    this.rightPinPathLine = null;
    // 钥匙连线同理（它按"link 对象引用没变就只改坐标"缓存）
    this.keyLinkLayer = null;
    this.keyLinkRef = null;
    this.keyLinkParts = null;
  }

  #bindEvents() {
    let dragging = false, sx = 0, sy = 0, scx = 0, scy = 0, moved = 0;
    // 这一次拖动是不是中键按下的。中键只用来平移：松手后不取点、不点队友、不取消标注。
    let midDrag = false;
    // 小地图是"跟随雷达"：按在地图上=拖动悬浮窗（见 minimap.js），
    // 因此不绑定平移/双击缩放/点击改视野——否则点一下地图就飞走，玩家位置一更新又跳回来。
    if (!this.mini) {
      this.el.addEventListener('mousedown', (e) => {
        // 中键（button=1）也能拖地图。Chromium 里中键按下默认会进"自动滚动"，
        // 不 preventDefault 的话拖起来地图不动、光标变成四向滚动图标。
        const middle = e.button === 1;
        if (e.button !== 0 && !middle) return;
        if (middle) e.preventDefault();
        midDrag = middle;
        if (this.drawMode && !middle) { this.#drawStart(e); return; } // 标注模式：不拖地图，改画画
        dragging = true; moved = 0;
        this.pressX = e.clientX; this.pressY = e.clientY;
        sx = e.clientX; sy = e.clientY; scx = this.view.cx; scy = this.view.cy;
        this.el.classList.add('dragging');
      });
      window.addEventListener('mousemove', (e) => {
        if (this.drawMode && !midDrag) { this.#drawMove(e); return; }
        if (!dragging) return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        moved += Math.abs(dx) + Math.abs(dy);
        if (Math.abs(dx) + Math.abs(dy) > 2) this.follow = false;
        // **拖动期间只做 GPU 平移**（用户 2026-11-23 反馈"一拖地图整个电脑卡死"）：
        // 原来每一帧都改 viewBox + 重建整个覆盖层（几百个 <g><image><text>），
        // 大图上单帧就要 500~2300ms（见对方 app.log 的 [lag] 记录）。
        // 现在只给舞台挂一个 translate3d，合成器直接挪，松手时再提交一次真实视图。
        this._dragDx = dx;
        this._dragDy = dy;
        this.#panPreview(dx, dy, scx, scy);
      });
      window.addEventListener('mouseup', (e) => {
        if (this.drawMode && !midDrag) { this.#drawEnd(e); return; }
        if (!dragging) return;
        const wasMiddle = midDrag;
        dragging = false;
        midDrag = false;
        this.el.classList.remove('dragging');
        // 提交拖动：把 GPU 平移换算成真实的视图中心，再整体重画**一次**
        const pdx = Number(this._dragDx) || 0;
        const pdy = Number(this._dragDy) || 0;
        this._dragDx = 0;
        this._dragDy = 0;
        this.#clearPanPreview();
        if (pdx || pdy) {
          const next = panCenterAfterDrag(scx, scy, this.view.scale, this.view.rot, pdx, pdy);
          this.view.cx = next.cx;
          this.view.cy = next.cy;
          this.follow = false;
          this.#renderTransform();
          this.#renderOverlayNow();
        }
        if (wasMiddle) return; // 中键只平移，不触发单击/取点
        // Click (not a drag, not on a marker): goes to the ruler
        const onMarker = e.target instanceof Element && e.target.closest('.map-marker, .right-pin');
        if (moved < 5 && !onMarker) this.#mapClick(e.clientX, e.clientY);
      });
      // 右键（用户 2026-11-14）：**按住 1 秒**才标点；短按（单击）取消已标的点。
      // contextmenu 只在松开后触发、拿不到"按了多久"，所以计时走 mousedown/mouseup，
      // contextmenu 本身照样 preventDefault（否则会弹系统菜单）。
      let rightHold = null;   // { startX, startY, wp, timer }
      const cancelRightHold = () => {
        if (!rightHold) return;
        clearTimeout(rightHold.timer);
        rightHold = null;
      };
      this.el.addEventListener('contextmenu', (e) => e.preventDefault());
      this.el.addEventListener('mousedown', (e) => {
        if (e.button !== 2 || !this.proj) return;
        cancelRightHold();
        const rect = this.el.getBoundingClientRect();
        const p = this.#screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
        const wp = p ? this.proj.unproject(p.px, p.py) : null;
        if (!wp) return;
        rightHold = {
          startX: e.clientX, startY: e.clientY, wp,
          timer: setTimeout(() => {
            rightHold = null;                       // 到点了：这一次是"长按"
            this.addRightPin({ x: wp.x, z: wp.z });
          }, RIGHT_HOLD_MS),
        };
      });
      window.addEventListener('mousemove', (e) => {
        // 按住时拖地图 = 不是要标点：取消计时，但别把已标的点也清掉
        if (rightHold && Math.hypot(e.clientX - rightHold.startX, e.clientY - rightHold.startY) > 6) cancelRightHold();
      });
      window.addEventListener('mouseup', (e) => {
        if (e.button !== 2 || !rightHold) return;
        cancelRightHold();        // 没满 0.5 秒
        this.popRightPin();       // 单击 = 取消刚刚标记的最后一个点
      });
      // 双击放大（以光标为中心）；标注的"路径"工具下调成"结束这条路径"
      this.el.addEventListener('dblclick', (e) => {
        if (this.drawMode) {
          if (this.drawMode.tool === 'path') this.#finishPath();
          return;
        }
        const rect = this.el.getBoundingClientRect();
        this.#zoomAt(e.clientX - rect.left, e.clientY - rect.top, 1.6);
      });
    }
    this.el.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const rect = this.el.getBoundingClientRect();
      this.#zoomAt(e.clientX - rect.left, e.clientY - rect.top, factor);
    }, { passive: false });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this.measurePoints = [];
        this.measurePending = false;
        if (this.drawMode) {
          // 先取消正在画的那一笔，再按一次才退出标注模式
          if (this._annoDraft) this._annoDraft = null;
          else this.setDrawMode(null);
        }
        this.#renderOverlay();
      }
    });
  }

  /** rAF 节流渲染（拖拽/滚轮高频路径） */
  /**
   * 拖动预览：只给舞台挂一个 translate3d，不动 viewBox、不重建覆盖层。
   *
   * 为什么不是"每帧重画但少画点"：覆盖层是按**屏幕坐标**画的，视图一变就必须整体重算，
   * 少画几层仍然是 O(标记数) 的 DOM 创建；而纯 transform 由合成器处理，跟标记数量无关。
   * 松手时提交一次，视觉上完全一致（拖动过程中图标大小本来也不该变）。
   */
  #panPreview(dx, dy, scx, scy) {
    // 拖动时**实时更新底图 transform**，而不是挪视口容器
    // （用户 2026-11-26：CSS 挪容器时，viewBox 只有视口大小 → 视口外是空的，拖过去一片空白）。
    // 只改两个属性、不重建 DOM，所以不会有 11-23 那种"一拖就卡死"：
    //   - worldG 的 transform：底图（整张 SVG/瓦片）实时平移，拖到哪都有内容
    //   - overlaySvg 的 CSS translate：标记层同步平移，位置不会错
    // 配合 .mapstage-overlay svg { overflow: visible } 让视口外的标记也露出来。
    const r = this.el.getBoundingClientRect();
    const next = panCenterAfterDrag(scx, scy, this.view.scale, this.view.rot, dx, dy);
    const t = `translate(${(r.width || 100) / 2} ${(r.height || 100) / 2}) rotate(${(this.view.rot * 180) / Math.PI}) scale(${this.view.scale}) translate(${-next.cx} ${-next.cy})`;
    this.worldG.setAttribute('transform', t);
    if (this.overlaySvg) this.overlaySvg.style.transform = `translate(${dx}px, ${dy}px)`;
    this._panPreviewing = true;
  }

  #clearPanPreview() {
    if (!this._panPreviewing) return;
    this._panPreviewing = false;
    if (this.overlaySvg) this.overlaySvg.style.transform = '';
  }

  /**
   * 外部改完 view 的内部状态后请求重绘。
   * `#requestRender` 是私有方法（带 #），外面的模块调不到 —— 比如切换低性能模式
   * 外部改完 view 的内部状态（比如开关标记）后要立刻重画一遍，走这个公开入口。
   */
  invalidate() {
    this.#requestRender();
  }

  #requestRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      this.#renderTransform();
      this.#renderOverlay();
    });
  }

  /** 地图空白处单击：尺子取点等 */
  #mapClick(clientX, clientY) {
    const rect = this.el.getBoundingClientRect();
    const p = this.#screenToWorld(clientX - rect.left, clientY - rect.top);
    if (!p) return;
    if (this.measureMode) {
      const wp = this.proj ? this.proj.unproject(p.px, p.py) : null;
      if (wp) {
        if (this.measurePending && this.measurePoints.length === 1) {
          this.measurePoints.push({ x: wp.x, z: wp.z });
          this.measurePending = false;
        } else {
          this.measurePoints = [{ x: wp.x, z: wp.z }];
          this.measurePending = true;
        }
        this.#renderOverlay();
        this.#emitView();
      }
    }
  }

  /** 尺子测距开关 */
  setMeasureMode(on) {
    this.measureMode = !!on;
    if (!on) {
      this.measurePoints = [];
      this.measurePending = false;
    }
    this.#renderOverlay();
    if (this.onMeasureModeChange) this.onMeasureModeChange(this.measureMode);
  }

  #zoomAt(mx, my, factor) {
    const p = this.#screenToWorld(mx, my);
    if (!p) return;
    // 下限**不能**是全局的 0.01：那是"地图缩成一个点"，换图之后等于打不开（用户 2026-11-30
    // 报「切到工厂就这样」，日志里这张图记着 0.01，而整图适配是 6.35）。
    // 改成"整图适配的一半"——比看全图再小一档就没意义了。
    const minScale = Math.max(0.02, (this.refScale || 0) * 0.5);
    this.view.scale = Math.max(minScale, Math.min(60, this.view.scale * factor));
    // 缩放时保持光标下的地图点不动
    this.#retarget(mx, my, p.px, p.py);
    // 滚轮/双击缩放走的是 #retarget（只重画、不发 onViewChange），
    // 所以"记住这张图的倍率"必须在这里单独调一次 —— 之前只在 #emitView 里挂，
    // 结果用户滚轮放大后什么都没存下来（用户反馈"没能记住"）。
    //
    // 这里是**唯一**的写入点：只有用户手势（滚轮/双击/雷达转发的滚轮）才记。
    // 以前 setViewport/#emitView 也记，于是"定位自动缩放""雷达按半径重设视野"这类
    // 程序自己的缩放会把用户调好的倍率覆盖掉 —— 表现就是"重启后记录又没了"。
    this.#rememberScale();
    this.userZoomed = true;
    this.#diag(`zoom -> ${this.view.scale.toFixed(4)}`);
    if (this.onUserZoom) this.onUserZoom();
  }

  /** 公开：以圆心为中心的滚轮缩放（供小地图锁定态由主进程全局滚轮钩子转发调用） */
  wheelZoom(deltaY) {
    const factor = deltaY < 0 ? 1.15 : 1 / 1.15;
    const r = this.el.getBoundingClientRect();
    this.#zoomAt(r.width / 2, r.height / 2, factor);
    this.#requestRender();
  }

  #screenToWorld(sx, sy) {
    const r = this.el.getBoundingClientRect();
    const dx = sx - r.width / 2, dy = sy - r.height / 2;
    const cos = Math.cos(-this.view.rot), sin = Math.sin(-this.view.rot);
    const ux = (dx * cos - dy * sin) / this.view.scale;
    const uy = (dx * sin + dy * cos) / this.view.scale;
    return { px: this.view.cx + ux, py: this.view.cy + uy };
  }

  #worldToScreen(px, py) {
    // 批量重绘期间复用 #paintOverlay 读好的那一份（见那里的说明）
    const r = this._rect || this.el.getBoundingClientRect();
    const dx = px - this.view.cx, dy = py - this.view.cy;
    const cos = Math.cos(this.view.rot), sin = Math.sin(this.view.rot);
    return {
      x: (dx * cos - dy * sin) * this.view.scale + r.width / 2,
      y: (dx * sin + dy * cos) * this.view.scale + r.height / 2,
    };
  }

  #retarget(sx, sy, px, py) {
    const r = this.el.getBoundingClientRect();
    const nx = this.#worldToScreen(px, py);
    this.view.cx += (sx - nx.x) / this.view.scale;
    this.view.cy += (sy - nx.y) / this.view.scale;
    this.#renderTransform();
    this.#renderOverlay(); // 标记覆盖层必须随视图一起重算
  }

  // ------------------------------------------------------------------ Map
  /**
   * @param detail maps-dump 里的 detail
   * @param svgText SVG 底图文本（有 SVG 的图才有）
   * @param opts.tileDirs 本地已有的瓦片层 { 远端 tilePath: 'data/tiles 下的目录' }
   *                      （由主进程 listMaps 提供，无 SVG 的图才会用到）
   */
  async setMap(detail, svgText, opts = {}) {
    // 换图才抹标点：右键标点是世界坐标，留在另一张图上会指到莫名其妙的地方。
    // **首次加载（prevId 为空）绝不能抹** —— 窗口刚打开时主进程的状态推送往往比地图先到，
    // 抹掉之后没有谁会再推一次，表现就是「小地图关了再开，标点不见了，刷新一次才出现」；
    // F7 大地图（每次开窗都是新页面）同理，只是它加载快、撞上的概率低，所以"有时候"不显示。
    const prevId = this.detail && this.detail.id;
    this.detail = detail;
    this.proj = makeProjection(detail);
    this.px = mapPixelBounds(detail, this.proj);
    if (prevId && detail && prevId !== detail.id) {
      this.rightPin = null;
      this.rightPinKey = null; // 强制下一帧重建节点，别拿旧图的指纹当"没变"
    }
    // 钥匙连线也是按图算的（门和刷新点都在同一张图上才有意义）
    this.keyLink = null;
    // 无 SVG 的图走瓦片底图：只有本地确实下过瓦片才开，否则保持原来的"无底图"模式
    // 卫星图模式：即使有 SVG 也走瓦片（用户 2026-11-24 的"卫星图/抽象图"切换）。
    // 瓦片不存在时 buildTileLayers 返回 null，后面会自动退回 SVG，不会白屏。
    const wantTiles = !!detail.tilePath && (this.renderMode === 'tiles' || !svgText);
    this.tiles = wantTiles ? this.#buildTileLayers(detail, opts.tileDirs) : null;
    this.baseLayer = detail.svgLayer || (this.tiles ? this.tiles.baseKey : null);
    this.layers = (detail.layers || []).map((l) => ({
      name: l.name, svgLayer: l.svgLayer || l.name, extents: l.extents || [],
    }));
    // 楼层列表（顶栏下拉与自动楼层共用同一份，避免两处各拼一套 key 对不上）
    this.svgGroups = svgLayerGroups(svgText); // 底图里真实有的组（keep-with 叠加层、参考层靠它认）
    this.floors = this.#buildFloors();
    window.__viewDebug = {
      detailKey: detail.key,
      transform: detail.transform,
      rotation: detail.coordinateRotation,
      bounds: detail.bounds,
      px: this.px,
      svgLayer: detail.svgLayer,
      tiles: this.tiles ? {
        baseKey: this.tiles.baseKey,
        zoom: this.tiles.zoom,
        tileSize: this.tiles.tileSize,
        step: this.tiles.step,
        range: [this.tiles.x0, this.tiles.x1, this.tiles.y0, this.tiles.y1],
        dirs: this.tiles.layers.map((l) => l.dir),
      } : null,
    };
    // 构建底图
    this.worldG.innerHTML = '';
    this.baseSvg = null;
    this.rasterRoot = null;
    this.markerEls = [];
    this.markerCache = null;
    this.markerCounts = null;
    this.#resetOverlay();
    this.#buildBase(svgText);
    this.#buildOverlay();
    await this.loadIcons();
    // 视野中心回到新图中心（旧图坐标在新图上没有意义），缩放取**这张图自己**记住的倍率。
    // 没有记录（第一次来这张图）就用"整图适配 × 2"= 视野只装地图的一半（用户要求）。
    this.view.cx = this.px.minX + this.px.width / 2;
    this.view.cy = this.px.minY + this.px.height / 2;
    const r = this.el.getBoundingClientRect();
    const fitScale = Math.min(r.width / Math.max(this.px.width, 1), r.height / Math.max(this.px.height, 1)) * (this.mini ? 1 : 0.95);
    // 图标大小基准 = 这张图"整图适配"的缩放比（每张图各自算，否则换到尺寸差很多的图时
    // view.scale / refScale 会突然差几十倍，图标直接炸开）
    this.refScale = Math.max(fitScale, 0.02);
    const savedRaw = this.scaleStore ? this.scaleStore.get(detail.id) : null;
    // **记录要过合理性检查**（用户 2026-11-30：切到工厂只看到一个小方块）。
    // 记下的倍率如果比"整图适配的一半"还小，说明是坏值（容器没布局时存的、或者早期
    // 下限是 0.01 时滚出来的），直接丢弃 —— 否则这张图永远打不开，用户也不知道去哪清。
    const minSane = this.refScale * 0.4;
    const saved = savedRaw != null && savedRaw >= minSane ? savedRaw : null;
    const fallback = Math.min(60, Math.max(this.refScale * DEFAULT_ZOOM_FACTOR, 0.02));
    this.view.scale = saved != null ? saved : fallback;
    // 坏值顺手覆盖掉：不然每次切到这张图都要重新判断一遍，日志也一直刷"已忽略"
    if (savedRaw != null && saved == null) {
      try { this.scaleStore.set(detail.id, fallback); this._scaleSaved = fallback; } catch {}
    }
    this.#diag(`setMap ${detail.id} saved=${savedRaw} fallback=${fallback.toFixed(4)} use=${this.view.scale.toFixed(4)}`
      + `${savedRaw != null && saved == null ? ` (saved ${savedRaw} is below ${minSane.toFixed(4)}, ignored)` : ''}`);
    this._scaleSaved = this.view.scale;
    // 这张图有用户记录 -> 本次会话不再让"定位自动缩放"改它（用户既然调过就按他的来）
    this.userZoomed = saved != null;
    this.#renderTransform();
    this.#renderOverlay();
    this.#emitView();
    return this.px;
  }

  setSvgSize(w, h) { this.svgSize = { w, h }; }

  /**
   * 楼层清单（顶栏下拉用）。
   *  - SVG 底图：底图那一层 + 各 data-layer（见 svgFloors：keep-with 叠加层不单独占一项）
   *  - 瓦片底图：各瓦片层，同样按 orderFloors 排（地下/地堡顶到最上面，越往上越靠下；
   *    破冰船那种 16 层英文甲板名认不出序数，退回按高度从低到高）
   */
  #buildFloors() {
    if (!this.tiles) return svgFloors(this.baseLayer, this.layers, this.svgGroups);
    return orderFloors(this.tiles.layers.map((l) => ({ key: l.key, name: l.name, title: l.name, extents: l.extents })));
  }

  /**
   * 组装瓦片底图的层级清单（纯数据，不碰 DOM）。
   *
   * 只有"本地确实存在的层"才会进来（tileDirs 由主进程扫 data/tiles 得到），
   * 所以少下了一层也不会出现点开是空白的楼层选项。
   *
   * 基础层：detail.tilePath。有些图（破冰船）基础层的瓦片路径与 layers[0] 完全相同，
   * 那时就直接用 layers[0] 的名字当基础层，免得列表里出现两个一模一样的层。
   */
  #buildTileLayers(detail, tileDirs) {
    if (!tileDirs || !tileDirs[detail.tilePath]) return null;
    const geo = satelliteLayout(detail, this.proj);
    if (!geo) return null;
    const out = [];
    const add = (name, tilePath, extents, key) => {
      const dir = tileDirs[tilePath];
      if (!dir || out.some((l) => l.dir === dir)) return;
      out.push({ key: key || name, name: name || key, dir, extents: extents || [], g: null });
    };
    const dup = (detail.layers || []).find((l) => l.tilePath === detail.tilePath);
    if (dup) add(dup.name, dup.tilePath, dup.extents, dup.svgLayer || dup.name);
    else add('1st floor', detail.tilePath, [], detail.svgLayer);
    for (const l of detail.layers || []) {
      if (l.tilePath === detail.tilePath) continue;
      add(l.name, l.tilePath, l.extents, l.svgLayer || l.name);
    }
    if (!out.length) return null;
    return { ...geo, baseKey: out[0].key, layers: out };
  }

  #buildBase(svgText) {
    if (this.tiles) return this.#buildRasterBase();
    if (!svgText) return;
    try {
      const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
      const root = doc.documentElement;
      const vb = root.getAttribute('viewBox');
      if (vb) {
        const [a, b, c, d] = vb.trim().split(/\s+/).map(Number);
        this.setSvgSize(d - a, d - b);
        this.svg.setAttribute('viewBox', `0 0 ${d - a} ${d - b}`);
      }
      // 复制原始 SVG 并隐藏非当前层
      const clone = root.cloneNode(true);
      // 底图里塞了几百个 <title>（灯塔 398 个，根上那个就是「灯塔更新版底图 — Unity 场景结构校核」），
      // 浏览器会把它们当 tooltip：鼠标在地图上随便一划就弹一串说明，挡视线还莫名其妙。
      // 全部删掉 —— 这些是制图时的校核备注，对玩家没有用处。
      for (const t of clone.querySelectorAll('title')) t.remove();
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.removeAttribute('width'); clone.removeAttribute('height');
      // 底图偏移修正（像素）：部分图的 SVG 底图与投影/标记点存在整体错位。
      // reserve 底图整体往北（屏幕上方）偏约 25m，往南（y 增大）移回。
      const BASE_OFFSET = { reserve: { dx: 0, dy: 25 * (this.detail.transform?.[2] || 1) } };
      const boff = BASE_OFFSET[this.detail.key] || { dx: 0, dy: 0 };
      clone.setAttribute('x', this.px.minX + boff.dx);
      clone.setAttribute('y', this.px.minY + boff.dy);
      clone.setAttribute('width', this.px.width);
      clone.setAttribute('height', this.px.height);
      clone.setAttribute('preserveAspectRatio', 'none');
      this.baseSvg = clone;
      this.worldG.appendChild(clone);
      this.#applyFloor();
    } catch (e) {
      console.error('SVG import failed', e);
    }
  }

  #buildRasterBase() {
    this.rasterRoot = document.createElementNS(NS, 'g');
    this.rasterRoot.setAttribute('class', 'raster-base');
    this.worldG.appendChild(this.rasterRoot);
    this.#applyFloor();
  }

  /** 楼层切换：显示 data-layer===当前层 的组（以及 keep-with 它的叠加层） */
  setFloor(floor) {
    this.floor = floor;
    this.#applyFloor();
    this.#renderOverlay();
    this.#emitView();
  }

  #applyFloor() {
    if (this.tiles) return this.#applyRasterFloor();
    if (!this.baseSvg) return;
    const target = this.#resolveFloorLayer();
    // 只切换"顶层图层组"（g[data-layer]），嵌套子组随父级显隐（复刻原站 Vme 语义）
    let groups = Array.from(this.baseSvg.querySelectorAll('g[data-layer]'));
    if (groups.length === 0) {
      groups = Array.from(this.baseSvg.children).filter((c) => c.tagName === 'g');
    }
    let found = 0;
    for (const g of groups) {
      const layer = g.getAttribute('data-layer') || g.getAttribute('id');
      if (!layer) continue;
      // data-keep-with-group：叠加层跟着它标注的那一层一起显示。
      // 储备站地堡的隧道线（Reserve_Bunker_Paths）、一层夹层（First_Floor）、
      // 海关仓库内部都是这种 —— 只认 data-layer===当前层的话它们永远不显示，
      // 地堡那层就只剩 2 条轮廓，看着"地下缺了一块"。
      const keepWith = g.getAttribute('data-keep-with-group');
      if (layer === target || (keepWith && keepWith === target)) {
        showGroup(g);
        if (layer === target) found++;
      } else {
        g.setAttribute('display', 'none');
      }
    }
    // 若该层无可切换组，则全部显示（兜底；作者参考层仍然不翻出来）
    if (!found) {
      for (const g of groups) {
        if (/display\s*:\s*none/i.test(g.getAttribute('style') || '')) continue;
        showGroup(g);
      }
    }
  }

  /**
   * 瓦片底图的楼层切换。
   * 与 SVG 不同，瓦片一层最多 64 张图：按需创建（切到哪层才建哪层的 <g>），
   * 建过就留着，下次切回来是瞬时的。
   */
  #applyRasterFloor() {
    if (!this.rasterRoot) return;
    const target = this.#resolveFloorLayer();
    const want = this.tiles.layers.find((l) => l.key === target) || this.tiles.layers[0];
    for (const l of this.tiles.layers) {
      if (l === want) {
        this.#ensureRasterLayer(l).setAttribute('display', 'block');
      } else if (l.g) {
        l.g.setAttribute('display', 'none');
      }
    }
  }

  #ensureRasterLayer(layer) {
    if (layer.g) return layer.g;
    const t = this.tiles;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('data-layer', layer.key);
    for (let x = t.x0; x <= t.x1; x++) {
      for (let y = t.y0; y <= t.y1; y++) {
        const img = document.createElementNS(NS, 'image');
        img.setAttribute('href', `data/tiles/${layer.dir}/${t.zoom}/${x}/${y}.png`);
        img.setAttribute('x', String(x * t.step));
        img.setAttribute('y', String(y * t.step));
        img.setAttribute('width', String(t.step));
        img.setAttribute('height', String(t.step));
        img.setAttribute('preserveAspectRatio', 'none');
        img.setAttribute('data-tile', `${x}/${y}`);
        g.appendChild(img);
      }
    }
    this.rasterRoot.appendChild(g);
    layer.g = g;
    return g;
  }

  /** 解析当前应显示的楼层 svgLayer 名（算法在 pickFloorLayer，那边能单测） */
  #resolveFloorLayer() {
    return pickFloorLayer({
      floor: this.floor,
      baseLayer: this.baseLayer,
      layers: this.layers,
      player: this.player,
    });
  }

  // ------------------------------------------------------------------ Players & markers
  setPlayer(pos, quat) {
    this.player = pos ? { x: pos.x, y: pos.y ?? pos.z ?? 0, z: pos.z } : null;
    // 注意：我们的 position 字段 {x, y=高度, z}
    if (this.player && pos) this.player.y = pos.y;
    this.heading = (pos && quat) ? headingAngle(this.detail, quat, this.proj) : null;
    // 走到某个标点附近就撤掉它；主窗口删完会通过 onRightPinChange 广播给雷达。
    this.#trimReachedRightPins();
    this.#renderOverlay();
    if (this.follow && this.player) this.#centerOnPlayer();
    if (this.onPlayerSettled) this.onPlayerSettled(this.player, this.heading);
  }

  /**
   * 清掉玩家点与轨迹（新一局开始 / 换图）。
   * 上一局的轨迹投到新图上会是一条横穿地图的假路线，必须在进图那一刻就抹掉。
   */
  clearPlayer() {
    this.player = null;
    this.heading = null;
    this.trail = [];
    this.nearestExfil = null; // 上一局的"最近撤离点"高亮也要撤掉
    this.#renderOverlay();
    if (this.onPlayerSettled) this.onPlayerSettled(null, null);
  }

  // ------------------------------------------------------------------ 手动标注
  /** 开/关标注模式：tool = pen|path|line|arrow|ellipse|rect|erase */
  setDrawMode(mode) {
    this.drawMode = mode
      ? { tool: mode.tool || 'pen', color: mode.color || '#f87171', width: clampAnnoWidth(mode.width) }
      : null;
    this._annoDraft = null;
    this._annoActive = false;
    if (this.drawMode) {
      this.measureMode = false;
      this.measurePoints = [];
      this.measurePending = false;
      // 进标注要关掉"定位跟随"，否则定位一到视野就跳走，画不成。
      // 但退出时必须还原（否则用户只是点了个工具，地图从此再也不自动居中）。
      if (this._followBeforeDraw == null) this._followBeforeDraw = this.follow;
      this.follow = false;
    } else if (this._followBeforeDraw != null) {
      this.follow = this._followBeforeDraw;
      this._followBeforeDraw = null;
    }
    this.el.classList.toggle('drawing', Boolean(this.drawMode));
    this.#renderOverlay();
    if (this.onDrawModeChange) this.onDrawModeChange(this.drawMode);
  }

  /** 换颜色/粗细（不退出标注模式） */
  setAnnoStyle(patch) {
    if (!this.drawMode) return;
    if (patch.color) this.drawMode.color = patch.color;
    if (patch.width != null) this.drawMode.width = clampAnnoWidth(patch.width);
  }

  /** 载入某张图的标注（世界坐标） */
  setAnnotations(list) {
    // 老数据可能没有 id（id 是房间联机时加的）：这里补上，之后就能同步/删除
    this.annos = (Array.isArray(list) ? list : []).map((s) => (s && s.id ? s : { ...s, id: makeAnnoId() }));
    this._annoDraft = null;
    this.#renderOverlay();
  }

  undoAnno() {
    if (!this.annos.length) return false;
    this.annos = this.annos.slice(0, -1);
    this.#renderOverlay();
    if (this.onAnnoChange) this.onAnnoChange(this.annos);
    return true;
  }

  clearAnnos() {
    if (!this.annos.length) return;
    this.annos = [];
    this.#renderOverlay();
    if (this.onAnnoChange) this.onAnnoChange(this.annos);
  }

  /** 结束"路径"工具当前这条折线（双击 / 回车） */
  finishPath() {
    this.#finishPath();
  }

  #finishPath() {
    const d = this._annoDraft;
    this._annoDraft = null;
    this._annoActive = false;
    if (d && d.pts.length >= 2) this.#commit(d);
    else this.#renderOverlay();
  }

  /** 画完一笔：入库 + 通知持久化 */
  #commit(stroke) {
    // 每笔都要有稳定 id：房间联机要靠它做增删同步与服务端 owner 校验
    const withId = stroke && stroke.id ? stroke : { ...stroke, id: makeAnnoId() };
    this.annos = [...this.annos, withId];
    this._annoDraft = null;
    this.#renderOverlay();
    if (this.onAnnoChange) this.onAnnoChange(this.annos);
  }

  /** 屏幕坐标 -> 世界坐标 */
  #clientToWorld(clientX, clientY) {
    if (!this.proj) return null;
    const rect = this.el.getBoundingClientRect();
    const p = this.#screenToWorld(clientX - rect.left, clientY - rect.top);
    if (!p) return null;
    const w = this.proj.unproject(p.px, p.py);
    return w && Number.isFinite(w.x) && Number.isFinite(w.z) ? { x: w.x, z: w.z } : null;
  }

  #drawStart(e) {
    if (e.button !== 0 || !this.proj) return;
    const w = this.#clientToWorld(e.clientX, e.clientY);
    if (!w) return;
    this._annoDown = { x: e.clientX, y: e.clientY };
    const tool = this.drawMode.tool;
    if (tool === 'erase') {
      const idx = this.#annoHitAt(e.clientX, e.clientY);
      if (idx != null) {
        this.annos = this.annos.filter((_, i) => i !== idx);
        this.#renderOverlay();
        if (this.onAnnoChange) this.onAnnoChange(this.annos);
      }
      return;
    }
    this._annoActive = true;
    if (tool === 'path') {
      const d = this._annoDraft;
      if (d && d.kind === 'path') {
        // 第一次点击时尾巴是占位点（和首点相同），第二次点击顶掉它
        const p = d.pts;
        if (p.length === 2 && p[0].x === p[1].x && p[0].z === p[1].z) p[1] = w;
        else p.push(w);
      } else {
        this._annoDraft = { kind: 'path', color: this.drawMode.color, width: this.drawMode.width, pts: [w, w] };
      }
    } else {
      this._annoDraft = { kind: tool, color: this.drawMode.color, width: this.drawMode.width, pts: [w, w] };
    }
    this.#renderOverlay();
  }

  #drawMove(e) {
    if (!this._annoActive || !this._annoDraft) return;
    const w = this.#clientToWorld(e.clientX, e.clientY);
    if (!w) return;
    const d = this._annoDraft;
    if (d.kind === 'pen') d.pts.push(w);
    else if (d.kind === 'path') d.pts[d.pts.length - 1] = w;
    // 椭圆和矩形一样是"对角拖拽"：Shift 把包围盒补成正方形 = 正圆
    else if (d.kind === 'ellipse') d.pts[1] = e.shiftKey ? squareCorner(d.pts[0], w) : w;
    else d.pts[1] = w;
    this.#requestRender();
  }

  #drawEnd(e) {
    if (!this._annoActive) return;
    const d = this._annoDraft;
    this._annoActive = false;
    if (!d) return;
    if (d.kind === 'path') return; // 折线继续加段，等双击/回车
    // 椭圆：松手时还按着 Shift 也要补成正方形（覆盖"按住 Shift 后没再移动鼠标"）
    if (d.kind === 'ellipse' && e.shiftKey && d.pts.length >= 2) {
      d.pts[1] = squareCorner(d.pts[0], d.pts[1]);
    }
    const down = this._annoDown || { x: e.clientX, y: e.clientY };
    const moved = Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y);
    this._annoDown = null;
    if (moved < 4) { // 只是点了一下：不留痕迹
      this._annoDraft = null;
      this.#renderOverlay();
      return;
    }
    this.#commit(d);
  }

  /** 世界坐标 -> 屏幕点（含椭圆/矩形的采样展开） */
  #annoScreenPts(stroke) {
    const pts = stroke.pts || [];
    if (!pts.length) return [];
    let world = pts;
    if (stroke.kind === 'ellipse') {
      // 拖拽的两个对角点 = 外接矩形；椭圆内接其中（和 QQ 截图一样）
      const e = annoEllipseFromCorners(pts[0], pts[1] || pts[0]);
      world = [];
      for (let i = 0; i < 32; i++) {
        const a = (i / 32) * Math.PI * 2;
        world.push({ x: e.cx + Math.cos(a) * e.rx, z: e.cz + Math.sin(a) * e.rz });
      }
    } else if (stroke.kind === 'rect') {
      const a = pts[0];
      const b = pts[1] || pts[0];
      world = [{ x: a.x, z: a.z }, { x: b.x, z: a.z }, { x: b.x, z: b.z }, { x: a.x, z: b.z }];
    }
    const out = [];
    for (const p of world) {
      const pr = this.proj.project(p.x, p.z);
      out.push(this.#worldToScreen(pr.x, pr.y));
    }
    return out;
  }

  /** 橡皮：找出光标下最近的一笔（边界 10px 内，椭圆/矩形内部也算） */
  #annoHitAt(clientX, clientY) {
    const rect = this.el.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let best = null;
    let bestD = 10;
    for (let i = this.annos.length - 1; i >= 0; i--) {
      const s = this.annos[i];
      const sp = this.#annoScreenPts(s);
      if (sp.length < 2) continue;
      const closed = s.kind === 'ellipse' || s.kind === 'rect';
      let d = polylineHitDistance(sp, x, y, closed);
      if (closed && pointInPolygon(sp, x, y)) d = 0;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  #renderAnnos() {
    if (!this.overlaySvg) return;
    if (!this.annoLayer || !this.annoLayer.isConnected) {
      this.annoLayer = document.createElementNS(ns(), 'g');
      this.annoLayer.setAttribute('class', 'anno-layer');
      // 落点按层序找：直接 appendChild 会让标注跳到最上层，把玩家和任务点盖住
      this.overlaySvg.insertBefore(this.annoLayer, this.#nextLayer(this.peerTrailLayer, this.trailEl, this.markerLayer, this.questMarkLayer, this.peerLayer, this.playerEl));
    }
    this.annoLayer.innerHTML = '';
    if (!this.proj) return;
    const frag = document.createDocumentFragment();
    if (!this.#off('anno')) {
      for (const s of this.annos) frag.appendChild(this.#annoNode(s, false));
      if (this._annoDraft) frag.appendChild(this.#annoNode(this._annoDraft, true));
    }
    this.annoLayer.appendChild(frag);
  }

  /** 一笔 -> SVG 节点（椭圆/矩形用多边形，其余用折线） */
  #annoNode(stroke, draft, cls) {
    const sp = this.#annoScreenPts(stroke);
    const closed = stroke.kind === 'ellipse' || stroke.kind === 'rect';
    const el = document.createElementNS(ns(), closed ? 'polygon' : 'polyline');
    el.setAttribute('points', sp.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '));
    el.setAttribute('fill', closed ? stroke.color : 'none');
    if (closed) el.setAttribute('fill-opacity', '0.14');
    el.setAttribute('stroke', stroke.color);
    el.setAttribute('stroke-width', String(clampAnnoWidth(stroke.width)));
    el.setAttribute('stroke-linecap', 'round');
    el.setAttribute('stroke-linejoin', 'round');
    el.setAttribute('pointer-events', 'none');
    if (draft) el.setAttribute('stroke-dasharray', '6 4');
    el.setAttribute('class', draft ? 'anno-draft' : (cls || 'anno-item'));
    if (stroke.kind === 'arrow' && sp.length >= 2) {
      // 箭头：在末端补一个三角（屏幕坐标里算方向，缩放/旋转都对）
      const a = sp[sp.length - 2];
      const b = sp[sp.length - 1];
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const len = 12 + clampAnnoWidth(stroke.width) * 1.5;
      const g = document.createElementNS(ns(), 'g');
      g.appendChild(el);
      const head = document.createElementNS(ns(), 'path');
      const p1 = `${b.x},${b.y}`;
      const p2 = `${b.x - Math.cos(ang - 0.4) * len},${b.y - Math.sin(ang - 0.4) * len}`;
      const p3 = `${b.x - Math.cos(ang + 0.4) * len},${b.y - Math.sin(ang + 0.4) * len}`;
      head.setAttribute('d', `M${p1} L${p2} L${p3} Z`);
      head.setAttribute('fill', stroke.color);
      head.setAttribute('pointer-events', 'none');
      g.appendChild(head);
      return g;
    }
    return el;
  }

  setTrail(trail) {
    this.trail = trail || [];
    this.#renderOverlay();
  }

  /**
   * 设置要画的任务区域。
   * items: [{ id, label, color, zones: [{x,z,top,bottom,outline:[[x,z],...]}], spots: [{x,z}],
   *           mine?: boolean,            // 我自己也勾了
   *           peers?: string[],          // 勾了这个任务的队友 id（合并显示：同一个任务只画一次）
   *           ownersText?: string }]     // "你 + 阿甘"（鼠标悬停时看是谁勾的）
   * 只传"当前地图"的部分，切图/换楼层由调用方重新算。
   */
  setQuests(items) {
    this.questItems = Array.isArray(items) ? items : [];
    // 队友勾选任务的图例项：每人一个开关（id = quest:peer:<peerId>）
    const byPeer = new Map();
    for (const it of this.questItems) {
      for (const pid of it.peers || []) {
        if (!pid) continue;
        const cur = byPeer.get(pid) || { id: pid, count: 0 };
        cur.count += 1;
        byPeer.set(pid, cur);
      }
    }
    this.questPeers = byPeer;
    this.#renderOverlay();
  }

  /**
   * 队友勾选的任务是否可见：自己勾的永远画；只被队友勾的看他那个开关。
   * 合并显示的前提就在这里 —— 同一个任务只画一次，只要还有一方可见就画。
   */
  #questVisible(item) {
    if (!item) return false;
    const peers = Array.isArray(item.peers) ? item.peers : [];
    if (!peers.length) return true;      // 只可能是"我勾的"（老调用方/自己勾的）
    if (item.mine) return true;
    return peers.some((id) => !this.#off(`quest:peer:${id}`));
  }

  /**
   * 注入"地图 id -> 中文名"字典（转移点文字要用：数据里 description 只写"前往"时靠它补地名）
   * @param {Map<string,string>} map
   */
  setMapNames(map) {
    this.mapNames = map instanceof Map ? map : null;
    this.#renderOverlay();
  }

  setQuestOpacity(opacity) {
    this.questOpacity = Math.max(0.05, Math.min(0.6, Number(opacity) || 0.25));
    this.#renderOverlay();
  }

  /** 某个图例开关是否被关掉（缺省 = 显示；"地图上出现什么，图例里就必须有什么"这条约束靠它统一） */
  #off(key) {
    // 室内地名是后加的分组，老存档里没有这个键：**跟着「地名」走**。
    // 否则 label:false 的老用户（默认就是关的）升级后会突然冒出一屏店名 —— 升级前后必须一模一样。
    if (key === 'labelUpper' && this.markerToggles && !('labelUpper' in this.markerToggles)) {
      return this.markerToggles.label === false;
    }
    // Boss 同理：2026-11-21 起从"一个总开关"拆成"每个 BOSS 一个"（boss:sanitar …）。
    // 老存档里只有 `boss` 这个键，关掉过它的用户升级后不能突然满图 Boss。
    if (String(key).startsWith('boss:') && this.markerToggles && !(key in this.markerToggles)) {
      return this.markerToggles.boss === false;
    }
    return Boolean(this.markerToggles && this.markerToggles[key] === false);
  }

  /** 某个标记分组现在画不画（含上面那条"老存档跟着地名走"的兜底），给顶栏开关读状态用 */
  groupVisible(groupKey) {
    return !this.#off(groupKey);
  }

  /**
   * 给元素挂悬停提示（SVG <title>）。**小地图上不挂** ——
   * 雷达是一块透明小窗，鼠标扫过就弹气泡，既挡地图又让人以为点错了；
   * 需要细节就点开主窗口。主窗口照常挂。
   */
  #tip(parent, text) {
    if (this.mini) return;
    parent.appendChild(titleNode(text));
  }

  /**
   * 这一笔标记的**文字**是否被它所属的图例大类关掉了（"只看图标、不要文字"）。
   *
   * 与 #off 是两个独立的轴：markerToggles 管"这一类还画不画"，labelToggles 只管"画不画字"。
   * 键是图例大类的 id（g-extract / g-loot …），标记身上带的是细分分组（extract_pmc / loot:safe），
   * 所以中间隔一层 legendGroupIdOf()。
   */
  #textOff(groupKey) {
    return labelToggleOff(this.labelToggles, groupKey);
  }

  /**
   * 某个队友的某一类内容（pos 位置 / trail 轨迹 / anno 绘图）是否被关掉。
   * 第二项 `peer:<id>` 是老的"按人一个开关"：老存档里勾掉过某人时，这里让三类一起关，
   * 免得升级后他突然全冒出来。
   */
  #peerOff(id, kind) {
    return this.#off(`peer:${kind}:${id}`) || this.#off(`peer:${id}`);
  }

  #renderQuests() {
    if (!this.overlaySvg) return;
    if (!this.questLayer || !this.questLayer.isConnected) {
      this.questLayer = document.createElementNS(ns(), 'g');
      this.questLayer.setAttribute('class', 'quest-layer');
      this.overlaySvg.insertBefore(this.questLayer, this.overlaySvg.firstChild);
    }
    if (!this.questMarkLayer || !this.questMarkLayer.isConnected) {
      this.questMarkLayer = document.createElementNS(ns(), 'g');
      this.questMarkLayer.setAttribute('class', 'quest-mark-layer');
      this.overlaySvg.insertBefore(this.questMarkLayer, this.#nextLayer(this.peerLayer, this.playerEl));
    }
    this.questLayer.innerHTML = '';
    // 这个层是"任务点"和"任务标记"共用的（都要求压在物资点之上），
    // 这里只清自己画的那两种，别把标记渲染刚放进去的 .map-marker 一起清了。
    this.questMarkLayer.querySelectorAll('.quest-dot, .quest-spot, .quest-name').forEach((o) => o.remove());
    const items = this.questItems || [];
    if (!this.proj || !items.length) return;
    const showZones = !this.#off('quest:zone');
    const showSpots = !this.#off('quest:spot');
    // 任务名称（用户 2026-11-26）：图标正下方的任务名。收集后统一画，方便做距离去重。
    // 任务名称跟随「任务标记」组头的 Aa 开关（用户 2026-11-26：别单独成项，做进 Aa 里）。
    // 默认显示：老存档里没有这个键也算开（只有明确关过才不写）。
    const showNames = !(this.labelToggles && this.labelToggles['g-quest'] === false);
    const namePts = [];
    const op = this.questOpacity;
    // 图例里「任务区域 / 任务物品刷新点」自己的 1x~4x 倍率：
    // 区域多边形保持真实范围，只放大正中心的圆角方块；刷新点圈按自己的倍率放大。
    const zoneScale = this.markerGroupScale('quest:zone');
    const spotScale = this.markerGroupScale('quest:spot');
    // 小地图上的任务标记尺寸调小：区域小框/刷新点圈在雷达上太大会盖住地图
    const questBox = (this.mini ? QUEST_BOX * 0.6 : QUEST_BOX) * zoneScale;
    const spotR = (this.mini ? 4 : 6.5) * spotScale;
    const py = this.player ? this.player.y : null;
    // 雷达：圆盘外的任务区域/刷新点不画（透明小窗最怕无谓的 DOM；主窗口 cullR=0，不裁）
    const cullR = this.#miniDiscRadius();
    const frag = document.createDocumentFragment();     // 区域面（留在最底层）
    const markFrag = document.createDocumentFragment(); // 地点小框 / 刷新点圈（压到物资点之上）
    // 任务标记统一用图例里那个橘色（#f59e0b）：区域 = 橘色半透明面 + 橘色边框，
    // 地点 = 橘色半透明小框，刷新点 = 橘色虚线圈 —— 跟图例 swatch 一模一样。
    // （以前每个任务按 id 分到一个颜色，地图上出现绿圆点/紫圆点，和图例对不上）
    for (const item of items) {
      if (!this.#questVisible(item)) continue;
      // 同一张图多个已勾选任务时，syncQuestLayer 会给 item.color；单个任务保持橙色。
      const color = item.color || QUEST_COLOR;
      // 鼠标悬停能看到"是谁勾选的"（自己 + 队友，合并显示时都列出来）
      const ownerTip = item.ownersText ? ` (${item.ownersText} checked)` : '';
      for (const z of showZones ? item.zones || [] : []) {
        // 不在当前楼层的区域淡化（有定位时才有意义）——不隐藏，因为有些区域跨层
        const offFloor = py != null && z.top != null && z.bottom != null && (z.top < py - 1.5 || z.bottom > py + 1.5);
        const pc = this.proj.project(z.x, z.z);
        // 地点标记（小框）在圆盘内才画；区域另按"整块包围盒是否压到圆盘"判定
        let boxNear = cullR <= 0 || Math.hypot(pc.x - this.view.cx, pc.y - this.view.cy) <= cullR + questBox;
        if (z.outline && z.outline.length >= 3) {
          const pts = [];
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          // 区域多边形本身保持真实地理范围；1x~4x 只放大正中心那个圆角方块。
          for (const q of z.outline) {
            const pr = this.proj.project(q[0], q[1]);
            if (pr.x < minX) minX = pr.x;
            if (pr.x > maxX) maxX = pr.x;
            if (pr.y < minY) minY = pr.y;
            if (pr.y > maxY) maxY = pr.y;
            const s = this.#worldToScreen(pr.x, pr.y);
            pts.push(`${s.x.toFixed(1)},${s.y.toFixed(1)}`);
          }
          if (this.#boxNearCenter(minX, minY, maxX, maxY, cullR)) {
            const poly = document.createElementNS(ns(), 'polygon');
            poly.setAttribute('points', pts.join(' '));
            poly.setAttribute('fill', color);
            poly.setAttribute('fill-opacity', String(offFloor ? op * 0.4 : op));
            poly.setAttribute('stroke', color);
            poly.setAttribute('stroke-opacity', offFloor ? '0.35' : '0.95');
            poly.setAttribute('stroke-width', '1.8');
            if (offFloor) poly.setAttribute('stroke-dasharray', '4 4');
            poly.setAttribute('pointer-events', 'none'); // 大块区域不吃鼠标，地图照常拖动
            frag.appendChild(poly);
          } else {
            boxNear = false; // 整块区域都在圆盘外：小框也不用画了
          }
        }
        if (!boxNear) continue;
        const sc = this.#worldToScreen(pc.x, pc.y);
        // 地点标记 = 橘色半透明小框（可点，用来弹详情卡）
        const box = document.createElementNS(ns(), 'rect');
        box.setAttribute('x', String(sc.x - questBox / 2));
        box.setAttribute('y', String(sc.y - questBox / 2));
        box.setAttribute('width', String(questBox));
        box.setAttribute('height', String(questBox));
        box.setAttribute('rx', '2.5');
        box.setAttribute('fill', color);
        box.setAttribute('fill-opacity', offFloor ? '0.14' : '0.3');
        box.setAttribute('stroke', color);
        box.setAttribute('stroke-width', '1.8');
        if (offFloor) box.setAttribute('stroke-dasharray', '3 2');
        box.setAttribute('class', 'quest-dot');
        box.style.cursor = 'pointer';
        this.#tip(box, `${item.label || 'Quest'}${ownerTip} · click for details`);
        box.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.onQuestClick) this.onQuestClick(item, z);
        });
        markFrag.appendChild(box);
        // 任务名称：先收集，循环完按距离去重再画（同一任务多个刷点挤在一起时只标最下面那个）
        if (showNames && item.label) namePts.push({ x: sc.x, y: sc.y, label: item.label });
      }
      for (const sp of showSpots ? item.spots || [] : []) {
        const pr = this.proj.project(sp.x, sp.z);
        if (cullR > 0 && Math.hypot(pr.x - this.view.cx, pr.y - this.view.cy) > cullR + questBox) continue;
        const s = this.#worldToScreen(pr.x, pr.y);
        // 刷新点 = 橘色虚线圈（和图例 swatch 同款，里面不再点实心小点）
        const c = document.createElementNS(ns(), 'circle');
        c.setAttribute('cx', String(s.x));
        c.setAttribute('cy', String(s.y));
        c.setAttribute('r', String(spotR));
        c.setAttribute('fill', color);
        // 用户 2026-11-15：透明度滑块要连刷新点一起管（原来这里写死 0.18）
        c.setAttribute('fill-opacity', String(op));
        c.setAttribute('stroke', color);
        c.setAttribute('stroke-width', '1.8');
        c.setAttribute('stroke-dasharray', '4 3');
        c.setAttribute('class', 'quest-spot');
        c.style.cursor = 'pointer';
        this.#tip(c, `${item.label || 'Quest'}${ownerTip} · quest item may spawn here (click for details)`);
        c.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.onQuestClick) this.onQuestClick(item, sp);
        });
        markFrag.appendChild(c);
        if (showNames && item.label) namePts.push({ x: s.x, y: s.y, label: item.label });
      }
    }
    // ---- 任务名称（用户 2026-11-26）----
    // 按 y 从大到小（**靠下的优先**）挑，跟已选点太近的跳过：
    // 同一任务的多个刷点挤成一坨时（工厂「妥善保管」那种），只给最下面那个图标标名称，
    // 否则几行字叠在一起什么都看不清。
    if (namePts.length) {
      const GAP = this.mini ? 20 : 30;      // 小于这个屏幕距离 = 挤在一起
      const picked = [];
      for (const p of namePts.slice().sort((a, b) => b.y - a.y)) {
        if (picked.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < GAP)) continue;
        picked.push(p);
      }
      for (const p of picked) {
        const t = document.createElementNS(ns(), 'text');
        t.setAttribute('x', String(p.x));
        t.setAttribute('y', String(p.y + (this.mini ? 11 : 16)));   // 图标正下方
        t.setAttribute('text-anchor', 'middle');
        t.setAttribute('class', 'quest-name');
        t.setAttribute('font-size', this.mini ? '9' : '11.5');
        t.setAttribute('fill', '#fde68a');
        // 描边 + paint-order：文字压在任务图标或深色地图上都看得清
        t.setAttribute('stroke', 'rgba(0,0,0,0.85)');
        t.setAttribute('stroke-width', this.mini ? '2' : '2.6');
        t.setAttribute('stroke-linejoin', 'round');
        t.setAttribute('paint-order', 'stroke');
        t.setAttribute('pointer-events', 'none');   // 不吃鼠标，地图照常拖
        // item.label 是「任务名 · 商人名」，这里只写任务名（商人名留在 tooltip 里）
        const label = String(p.label).split(' · ')[0];
        t.textContent = label.length > 14 ? label.slice(0, 13) + '…' : label;
        markFrag.appendChild(t);
      }
    }
    this.questLayer.appendChild(frag);
    this.questMarkLayer.appendChild(markFrag);
  }

  setMarkerToggles(toggles) {
    if (!this.markerToggles) {
      const defaults = {};
      for (const key of Object.keys(MARKER_GROUPS)) {
        // labelUpper 不进默认值：老存档没有这个键时要跟着「地名」走（见 #off 的兜底），
        // 先填个 true 就再也分不出"没设置过"和"用户打开的"了。
        if (key !== 'labelUpper') defaults[key] = true;
      }
      // 老配置里出生点还是一个整体开关（spawn）：拆成 PMC/Scav/共用之后，
      // 三个新键跟着它走 —— 否则"关着出生点"的用户升级后突然满屏都是点。
      if (toggles && Object.prototype.hasOwnProperty.call(toggles, 'spawn')) {
        const on = toggles.spawn !== false;
        for (const k of ['spawn_pmc', 'spawn_scav', 'spawn_all']) defaults[k] = on;
      }
      this.markerToggles = defaults;
    }
    this.markerToggles = { ...this.markerToggles, ...toggles };
    this.#renderOverlay();
  }

  /**
   * 图例大类 -> 是否在**地图与雷达上写文字**（图例组头那个 "Aa" 开关）。
   *
   * 与 setMarkerToggles 一样是"增量合并"：只传变了的大类。默认（没这个键）全部写字。
   * 主窗口写完配置后由主进程广播，雷达读同一份 —— 两个窗口永远一致。
   */
  setLabelToggles(toggles) {
    this.labelToggles = { ...(this.labelToggles || {}), ...(toggles || {}) };
    this.#renderOverlay();
  }

  /** 当前图例全部组 id（含动态物资组与赛季文件组），供"全部/无"使用 */
  allGroupIds() {
    return this.getLegend().flatMap((group) => (group.items || []).map((it) => it.id));
  }

  setShowAllHeights(v) {
    // 老开关（"表层显示全部标记"）现在只是 offFloorStyle 的两种极端取值：
    // 开 = 不按楼层过滤，关 = 其它楼层直接隐藏（中间那档"虚线淡显"由下拉框设置）
    this.setOffFloorStyle(v === false ? 'hide' : 'all');
  }

  /**
   * 其它楼层的标记怎么处理：
   *   'all'   全部显示（默认，等于老版"表层显示全部标记"打开）
   *   'ghost' 虚线淡显 —— 看得到"那儿有个保险箱"，但不至于以为是本层
   *   'hide'  隐藏（等于老版"表层显示全部标记"关闭）
   */
  setOffFloorStyle(v) {
    const style = v === 'ghost' || v === 'hide' ? v : 'all';
    if (style === this.offFloorStyle) return;
    this.offFloorStyle = style;
    this.showAllHeights = style === 'all';
    this.#renderOverlay();
  }

  setMapOpacity(v) {
    if (this.svg) this.svg.style.opacity = String(v);
  }

  /** 图标素材清单（data/icons/manifest.json） */
  async loadIcons() {
    try {
      const m = await (await fetch('data/icons/manifest.json')).json();
      this.iconSet = new Set(Object.keys(m.files || {}));
    } catch {
      this.iconSet = new Set();
    }
  }

  /** 标记 -> 图标文件名（无则 null） */
  #iconFor(m) {
    if (!this.iconSet) return null;
    const has = (k) => this.iconSet.has(k);
    if (m.group === 'extract_pmc' && has('extract_pmc')) return 'extract_pmc.png';
    if (m.group === 'extract_scav' && has('extract_scav')) return 'extract_scav.png';
    if (m.group === 'extract_shared' && has('extract_shared')) return 'extract_shared.png';
    if (m.group === 'transit' && has('extract_transit')) return 'extract_transit.png';
    if (isBossGroup(m.group)) {
      const boss = String(m.boss || '');
      if (boss && has('boss_' + boss)) return 'boss_' + boss + '.png';
      return has('spawn_boss') ? 'spawn_boss.png' : null;
    }
    if (m.group === 'lock') return has('key') ? 'key.png' : has('lock') ? 'lock.png' : null;
    if (m.group === 'switch') return has('switch') ? 'switch.png' : null;
    if (m.group === 'hazard') return has('hazard') ? 'hazard.png' : null;
    if (m.group === 'weapon') return has('stationarygun') ? 'stationarygun.png' : null;
    if (m.group === 'btrStop') return has('btr_stop') ? 'btr_stop.png' : has('switch') ? 'switch.png' : null;
    // 赛季文件：用物品自身图标（data/icons/season_<type>.webp，由 tools/fetch-season.js 下载）
    if (m.group.startsWith('season:')) {
      const type = m.seasonType?.type || m.group.slice(7);
      return `season_${type}.webp`;
    }
    if (m.group === 'spawn_pmc') {
      return has('spawn_pmc') ? 'spawn_pmc.png' : (has('spawn_bot_pmc') ? 'spawn_bot_pmc.png' : null);
    }
    if (m.group === 'spawn_scav') return has('spawn_scav') ? 'spawn_scav.png' : null;
    // 共用（上游 sides=["all"]）：用"bot 士兵"那张 —— 没有专门的 all 素材，
    // 但绝不能和 PMC 用同一张，否则两类又糊在一起了
    if (m.group === 'spawn_all') {
      return has('spawn_bot_pmc') ? 'spawn_bot_pmc.png' : (has('spawn_pmc') ? 'spawn_pmc.png' : null);
    }
    if (m.group === 'spawn') {   // 旧键（万一还有别处 push）
      if (m.sides === 'scav' && has('spawn_scav')) return 'spawn_scav.png';
      if (has('spawn_pmc')) return 'spawn_pmc.png';
      if (has('spawn_bot_pmc')) return 'spawn_bot_pmc.png';
      return null;
    }
    if (m.group === 'loose') {
      if (m.highValue && has('loose_loot_high')) return 'loose_loot_high.png';
      return has('loose_loot_favorite') ? 'loose_loot_favorite.png' : null;
    }
    if (m.group.startsWith('loot:')) {
      let name = m.group.slice(5).toLowerCase().replace(/\s+/g, '-');
      const alias = {
        'bank-safe': 'safe', 'bank-cash-register': 'cash-register', 'dead-civilian': 'dead-scav',
        'pmc-body': 'dead-scav', 'lab-technician-body': 'dead-scav', 'scav-body': 'dead-scav',
        'cash-register-tar2-2': 'cash-register', 'shturmans-stash': 'weapon-box',
        'medical-supply-crate': 'crate', 'ration-supply-crate': 'crate',
        'technical-supply-crate': 'crate', 'wooden-ammo-box': 'wooden-ammo-box',
      };
      name = alias[name] || name;
      const key = 'container_' + name;
      if (has(key)) return key + '.png';
      return has('container_crate') ? 'container_crate.png' : null;
    }
    return null;
  }

  /** 图例项用哪张 SVG/PNG（与地图上的标记同一套图标；没有素材的返回 null，由调用方退化成圆点） */
  #legendIcon(key) {
    if (!this.iconSet) return null;
    const has = (k) => this.iconSet.has(k);
    switch (key) {
      case 'extract_pmc': return has('extract_pmc') ? 'extract_pmc.png' : null;
      case 'extract_scav': return has('extract_scav') ? 'extract_scav.png' : null;
      case 'extract_shared': return has('extract_shared') ? 'extract_shared.png' : null;
      case 'transit': return has('extract_transit') ? 'extract_transit.png' : null;
      case 'boss': return has('spawn_boss') ? 'spawn_boss.png' : null;
      case 'spawn_pmc': return has('spawn_pmc') ? 'spawn_pmc.png' : (has('spawn_bot_pmc') ? 'spawn_bot_pmc.png' : null);
      case 'spawn_scav': return has('spawn_scav') ? 'spawn_scav.png' : null;
      case 'spawn_all': return has('spawn_bot_pmc') ? 'spawn_bot_pmc.png' : (has('spawn_pmc') ? 'spawn_pmc.png' : null);
      case 'spawn': return has('spawn_pmc') ? 'spawn_pmc.png' : (has('spawn_scav') ? 'spawn_scav.png' : null);
      case 'lock': return has('key') ? 'key.png' : (has('lock') ? 'lock.png' : null);
      case 'switch': return has('switch') ? 'switch.png' : null;
      case 'hazard': return has('hazard') ? 'hazard.png' : null;
      case 'weapon': return has('stationarygun') ? 'stationarygun.png' : null;
      case 'btrStop': return has('btr_stop') ? 'btr_stop.png' : (has('switch') ? 'switch.png' : null);
      case 'loose': return has('loose_loot_favorite') ? 'loose_loot_favorite.png' : null;
      default:
        // 单个 BOSS 的分组没有静态表项，统一用通用 BOSS 图标兜底
        if (String(key).startsWith('boss:')) return has('spawn_boss') ? 'spawn_boss.png' : null;
        if (key.startsWith('season:')) return `season_${key.slice(7)}.webp`;
        if (key.startsWith('loot:')) return this.#lootIcon(key.slice(5));
        return null; // 地名等没有图标的组
    }
  }

  /** 物资箱类型 -> 图标名（别名表与地图标记一致） */
  #lootIcon(rawName) {
    if (!this.iconSet) return null;
    const has = (k) => this.iconSet.has(k);
    let name = String(rawName).toLowerCase().replace(/\s+/g, '-');
    const alias = {
      'bank-safe': 'safe', 'bank-cash-register': 'cash-register', 'dead-civilian': 'dead-scav',
      'pmc-body': 'dead-scav', 'lab-technician-body': 'dead-scav', 'scav-body': 'dead-scav',
      'cash-register-tar2-2': 'cash-register', 'shturmans-stash': 'weapon-box',
      'medical-supply-crate': 'crate', 'ration-supply-crate': 'crate',
      'technical-supply-crate': 'crate', 'wooden-ammo-box': 'wooden-ammo-box',
    };
    name = alias[name] || name;
    const key = 'container_' + name;
    if (has(key)) return key + '.png';
    return has('container_crate') ? 'container_crate.png' : null;
  }

  /** 是否显示名称标签（相对参考缩放判定，随缩放大小时标尺变化） */
  #labelVisible(m) {
    if (this.mini) return false;
    if (this.#textOff(m.group)) return false; // 图例里把这一大类的文字关掉了 -> 只留图标
    if (m.group === 'loose' || isLabelGroup(m.group) || m.group.startsWith('spawn')) return false;
    const always = ['extract_pmc', 'extract_scav', 'extract_shared', 'transit'];
    if (always.includes(m.group) || isBossGroup(m.group)) return true;
    // 赛季文件刷点与 BTR 站点始终显示中文名（版本活动找东西靠它）
    if (m.group.startsWith('season:') || m.group === 'btrStop') return true;
    // 物资/锁/开关/危险/武器等：放大到参考缩放的 0.6 倍后显示标签，避免密集区域重叠
    const ref = this.refScale || this.view.scale;
    return this.view.scale >= ref * 0.6;
  }

  /**
   * 小地图里给哪些标记显示名称：只标注关键目标（撤离点/Boss/赛季文件/BTR/转移点），
   * 且数量少时才标，否则圆盘会糊成一团。
   * 超过上限时按"重要度 + 离圆心距离"取最近的若干个——不再"全都不标"（见 pickMiniLabeled）。
   */
  #miniLabelSet(markers) {
    const set = pickMiniLabeled(markers);
    if (!this.labelToggles) return set;
    // 图例大类里关掉文字的：雷达上这一类的药丸也不写（雷达只给关键目标写名字）
    return new Set([...set].filter((m) => !this.#textOff(m && m.group)));
  }

  /**
   * 赛季文件刷点数据（data/season-documents.json）
   * @param {object} data 全量数据 { season, types, maps }
   * @param {string} mapId 当前地图 id（tarkov map id）
   */
  setSeasonDocuments(data, mapId) {
    this.seasonTypes = data?.types || null;
    this.seasonNo = data?.season || null;
    const entry = data?.maps ? data.maps[mapId] : null;
    this.seasonDocs = entry?.points?.length ? entry.points : null;
    this.markerCache = null;
    this.markerCounts = null;
    this.#renderOverlay();
  }

  setViewMode({ follow, rotate }) {
    if (follow !== undefined) {
      this.follow = follow;
      // 标注模式里点「定位自动居中」：以用户这次点的为准，退出标注时还原到它
      if (this.drawMode && this._followBeforeDraw != null) this._followBeforeDraw = follow;
    }
    if (rotate !== undefined) this.rotate = rotate;
    if (this.follow && this.player) this.#centerOnPlayer();
    // 只切换"固定地图方向 / 随朝向旋转"时也要立刻按新角度重画，
    // 否则（自动居中关着、或在标注模式里）要等下一次定位才看得出来
    else if (rotate !== undefined) this.#applyRotation();
  }

  /** 当前该用的旋转角：随朝向旋转 -> 把朝向转到屏幕上方；否则固定 0（正北朝上） */
  #targetRotation() {
    return this.rotate && this.heading ? (this.heading.screenAngleDeg + 90) * Math.PI / 180 : 0;
  }

  /** 只按新模式更新旋转角并重画（不动视野中心） */
  #applyRotation() {
    this.view.rot = this.#targetRotation();
    this.#renderTransform();
    this.#renderOverlay();
    this.#emitView();
  }

  #centerOnPlayer() {
    if (!this.player || !this.proj) return;
    const p = this.proj.project(this.player.x, this.player.z);
    this.view.cx = p.x;
    this.view.cy = p.y;
    this.#applyRotation();
  }

  // ------------------------------------------------------------------ Render
  #renderTransform() {
    const r = this.el.getBoundingClientRect();
    this.svg.setAttribute('viewBox', `0 0 ${r.width || 100} ${r.height || 100}`);
    const t = `translate(${r.width / 2} ${r.height / 2}) rotate(${(this.view.rot * 180) / Math.PI}) scale(${this.view.scale}) translate(${-this.view.cx} ${-this.view.cy})`;
    this.worldG.setAttribute('transform', t);
  }

  /** 补层落点：层序里第一个已经挂上的节点（null = 追加到末尾，等价于最上层） */
  #nextLayer(...cands) {
    for (const el of cands) if (el && el.isConnected) return el;
    return null;
  }

  #buildOverlay() {
    const ns = 'http://www.w3.org/2000/svg';
    this.overlaySvg.innerHTML = '';
    // 任务区域必须在最底层：轨迹、玩家、标记都要压在它上面
    this.questLayer = document.createElementNS(ns, 'g');
    this.questLayer.setAttribute('class', 'quest-layer');
    this.overlaySvg.appendChild(this.questLayer);
    // 手动标注压在任务区域之上、玩家/轨迹之下
    this.annoLayer = document.createElementNS(ns, 'g');
    this.annoLayer.setAttribute('class', 'anno-layer');
    this.overlaySvg.appendChild(this.annoLayer);
    // 队友轨迹：压在自己的轨迹下面（自己的路线最显眼）
    this.peerTrailLayer = document.createElementNS(ns, 'g');
    this.peerTrailLayer.setAttribute('class', 'peer-trail-layer');
    this.overlaySvg.appendChild(this.peerTrailLayer);
    this.trailEl = document.createElementNS(ns, 'polyline');
    this.trailEl.setAttribute('fill', 'none');
    this.trailEl.setAttribute('stroke', '#22d3ee');
    this.trailEl.setAttribute('stroke-width', '2');
    this.trailEl.setAttribute('opacity', '0.7');
    this.overlaySvg.appendChild(this.trailEl);
    // 图例标记（物资点/撤离点/威胁/地名…）：轨迹之上、任务点与玩家之下
    this.markerLayer = document.createElementNS(ns, 'g');
    this.markerLayer.setAttribute('class', 'marker-layer');
    this.overlaySvg.appendChild(this.markerLayer);
    // 任务地点/刷新点：压在物资点之上，箱子再密也不挡住任务
    this.questMarkLayer = document.createElementNS(ns, 'g');
    this.questMarkLayer.setAttribute('class', 'quest-mark-layer');
    this.overlaySvg.appendChild(this.questMarkLayer);
    // 队友标记在玩家箭头之下、任务点之上
    this.peerLayer = document.createElementNS(ns, 'g');
    this.peerLayer.setAttribute('class', 'peer-layer');
    this.overlaySvg.appendChild(this.peerLayer);
    this.playerEl = document.createElementNS(ns, 'g');
    this.playerEl.setAttribute('class', 'player-layer');
    this.overlaySvg.appendChild(this.playerEl);
  }

  /**
   * 请求重绘覆盖层 —— **合并到下一帧**（用户点名要优化的第 10 条）。
   *
   * 一次定位会连着触发 setPlayer / setTrail / setNearestExfil / setViewport / setQuestOpacity…
   * 每个 setter 都直接调这里，于是同一帧里把上千个标记节点拆建 4~5 遍。现在改成脏标记 +
   * requestAnimationFrame：一帧最多真画一次，39 个调用点全部自动受益，调用方不用改。
   *
   * **setTimeout 兜底**：Chromium 对不可见/后台窗口会把 rAF 暂停或节流到 1fps，
   * 而雷达窗口平时就是 hide 状态、验收脚本还会用 CDP 改视口尺寸 —— 只靠 rAF 会出现
   * "状态改了但覆盖层一直不重画"（实测：改窗口大小后玩家标记停在上一个中心）。
   * 60ms 内 rAF 没跑就用定时器补一次，两者只画一次（先到的那个会取消另一个）。
   */
  #renderOverlay() {
    // 雷达不走合帧：它窗口小、只画圆盘里几十个节点，重绘本来就便宜；而它是
    // setFocusable(false) 的后台小窗，Chromium 会把它的 rAF 节流到 1fps
    // （实测：任务区域/标注在雷达上要等一秒才出现，验收直接判 0 个）。
    if (this.mini) { this.#renderOverlayNow(); return; }
    if (this._overlayRaf || this._overlayTimer) return;
    const run = () => this.#renderOverlayNow();
    this._overlayRaf = requestAnimationFrame(run);
    this._overlayTimer = setTimeout(run, 60);
  }

  /** 立刻重画（取消挂起的合帧请求），给"不能等下一帧"的场合用：尺寸变化、导出前 */
  #renderOverlayNow() {
    if (this._overlayRaf) { cancelAnimationFrame(this._overlayRaf); this._overlayRaf = 0; }
    if (this._overlayTimer) { clearTimeout(this._overlayTimer); this._overlayTimer = 0; }
    this.#paintOverlay();
  }

  /** 真正的覆盖层重绘（只由 #renderOverlay 的 rAF 调一次） */
  #paintOverlay() {
    if (!this.detail) return;
    // 视口尺寸只读一次：原来 #worldToScreen 每次都 getBoundingClientRect()，
    // 而它在一个 2000 次的循环里被调用 —— 等于每帧 2000 次强制布局读取。
    this._rect = this.el.getBoundingClientRect();
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
    try {
      this.#paintOverlayInner();
    } finally {
      this._rect = null;
      // 慢帧留个证据：用户报"卡"的时候，光看 [lag] 只知道卡了多久，不知道卡在哪一层。
      // 超过 200ms 才记，且 3 秒内只记一次（拖拽时会连发，别把日志刷爆）。
      if (t0) {
        const cost = performance.now() - t0;
        if (cost > 200 && Date.now() - (this._slowPaintAt || 0) > 3000) {
          this._slowPaintAt = Date.now();
          this.#diag(`Slow frame ${Math.round(cost)}ms (${(this.markerCache || []).length} markers, ${(this.questItems || []).length} quests)`);
        }
      }
    }
  }

  #paintOverlayInner() {
    this.#renderQuests();
    this.#renderAnnos();
    // 玩家
    if (this.playerEl) {
      if (this.player && this.proj && !this.#off('player')) {
        const p = this.proj.project(this.player.x, this.player.z);
        const s = this.#worldToScreen(p.x, p.y);
        // 玩家箭头也跟随缩放，同样用像素钳制（箭头约普通图标的一半大小）
        const pScale = this.mini ? 1 : Math.max(0.3, this.view.scale / (this.refScale || this.view.scale || 1));
        // 上下限也跟着倍率放大，否则放大后会被 markerMaxSize 的钳制吃掉、改了等于没改
        const size = Math.max(
          this.markerMinSize * 0.6 * PLAYER_ARROW_SCALE,
          Math.min(
            this.markerMaxSize * 0.7 * PLAYER_ARROW_SCALE,
            (this.mini ? 6 : 18) * pScale * PLAYER_ARROW_SCALE,
          ),
        );
        const rot = this.heading ? this.heading.screenAngleDeg : 0;
        this.playerEl.innerHTML = `
          <g transform="translate(${s.x} ${s.y})">
            <circle r="${size * 0.7}" fill="rgba(34,211,238,0.25)" class="player-pulse"></circle>
            <g transform="rotate(${rot})">
              <path d="M${size} 0 L${-size * 0.6} ${-size * 0.6} L${-size * 0.3} 0 L${-size * 0.6} ${size * 0.6} Z"
                    fill="#22d3ee" stroke="#0b0e13" stroke-width="1.5"></path>
            </g>
          </g>`;
        // 轨迹
        const pts = this.trail.map((t) => {
          const q = this.proj.project(t.x, t.z);
          const s2 = this.#worldToScreen(q.x, q.y);
          return `${s2.x},${s2.y}`;
        });
        this.trailEl.setAttribute('points', this.#off('trail') ? '' : pts.join(' '));
        this.trailEl.setAttribute('stroke-width', String(this.mini ? 3 : Math.max(2, 2.5 / this.view.scale * 2)));
        this.trailEl.setAttribute('opacity', this.#off('trail') ? '0' : '0.7');
      } else {
        // 没有玩家（新一局还没定位 / 刚清空）：连同轨迹一起抹掉，别留上一局的残影
        this.playerEl.innerHTML = '';
        this.trailEl.setAttribute('points', '');
      }
    }
    // 标记（图标 + 中文名标签，复刻原站样式）
    const markers = this.#visibleMarkers();
    // 分两个层收：普通标记进 markerLayer，任务点进 questMarkLayer（层序见 #overlayLayerSpecs）。
    // 任务点必须压在物资点之上，否则箱子图标一密就把任务地点盖掉了。
    if (!this.markerLayer || !this.markerLayer.isConnected) {
      this.markerLayer = document.createElementNS(ns(), 'g');
      this.markerLayer.setAttribute('class', 'marker-layer');
      this.overlaySvg.insertBefore(this.markerLayer, this.#nextLayer(this.questMarkLayer, this.peerLayer, this.playerEl));
    }
    if (!this.questMarkLayer || !this.questMarkLayer.isConnected) {
      this.questMarkLayer = document.createElementNS(ns(), 'g');
      this.questMarkLayer.setAttribute('class', 'quest-mark-layer');
      this.overlaySvg.insertBefore(this.questMarkLayer, this.#nextLayer(this.peerLayer, this.playerEl));
    }
    const frag = document.createDocumentFragment();      // 图例标记
    const questFrag = document.createDocumentFragment(); // 任务点（压在上面）
    this.markerEls = [];
    // 标记大小（复刻原站逻辑：屏幕尺寸恒定≈24px/文字12px，乘以用户"标记大小"设置，
    // 并随缩放轻微增长；下限保证整图视图仍可辨识）
    const ref = this.refScale || this.view.scale;
    const uiScale = Math.max(0.4, Math.min(3, this.markerScale || 1));
    // 小地图：图标明显放大（原来固定 12px，在游戏里"跟蚂蚁一样"完全看不清），并跟随"标记大小"设置；
    // 同时让图标随缩放**线性**变化（与地图缩放同比例：放大图标变大、缩小图标变小），
    // 不再用主地图那种 0.2 次方的温和跟随——那样缩小时图标还是显得太大。
    // 图标跟随地图缩放（线性），但最终像素尺寸由 markerMinSize/markerMaxSize 钳制：
    // 缩小时图标不会小到看不见，放大看细节时图标也不会大到把地图挡完。
    // 小地图额外放大 2 倍（窗口小、图标要更醒目）。
    const sf = (this.mini
      ? Math.max(0.1, this.view.scale / (ref || 1)) * 2
      : Math.max(0.3, this.view.scale / (ref || 1))) * uiScale;
    const miniLabeled = this.mini ? this.#miniLabelSet(markers) : null;
    for (const m of markers) {
      // "地名"没有图标、标记本身就是那行字：关掉它的文字就没什么可画的了（图例里对它只给
      // "整类隐藏"的提示，不给 Aa 开关；这里兜住手改配置 / 雷达直接画文字两条路）。
      if (isLabelGroup(m.group) && this.#textOff(m.group)) continue;
      const px = this.proj.project(m.x, m.z);
      const s = this.#worldToScreen(px.x, px.y);
      // **视口裁剪**（用户点名要优化的第 9 条）：屏幕外 100px 以外的**物资点**不建节点。
      // 街区这类大图有 2000+ 个标记，其中绝大多数是 `loot:*`（箱子/抽屉/刷新点），
      // 整图视图下真正能看到的通常只有一两百个；原来每帧都把它们全建成
      // <g>+<image>+<text>，光节点创建就够掉帧了。
      //
      // 只裁 loot：撤离点（带 outline，轮廓可能中心在屏幕外但边还在屏内）、地名、
      // 任务点、锁、Boss、开关这些数量少（几十个），而且外部逻辑会按 `m._el` 找它们
      // （验收脚本点钥匙图标就是走这条）—— 裁掉会让它们"看不见也点不着"。
      if (!m.outline && String(m.group || '').startsWith('loot:')) {
        const rw = this._rect ? this._rect.width : 0;
        const rh = this._rect ? this._rect.height : 0;
        if (rw && rh && (s.x < -100 || s.y < -100 || s.x > rw + 100 || s.y > rh + 100)) continue;
      }
      const el = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      el.setAttribute('transform', `translate(${s.x} ${s.y})`);
      // 撤离点区域轮廓
      if (m.outline && m.group.startsWith('extract')) {
        const pts = m.outline.map((q) => {
          const pr = this.proj.project(q.x, q.z);
          const so = this.#worldToScreen(pr.x, pr.y);
          return `${so.x},${so.y}`;
        }).join(' ');
        const poly = document.createElementNS(ns(), 'polygon');
        poly.setAttribute('points', pts);
        poly.setAttribute('fill', m.color);
        poly.setAttribute('fill-opacity', '0.12');
        poly.setAttribute('stroke', m.color);
        poly.setAttribute('stroke-width', this.mini ? '1' : String(1.5 / this.view.scale));
        poly.setAttribute('transform', `translate(${-s.x} ${-s.y})`);
        el.appendChild(poly);
      }
      // 图标 + 标签（复刻原站：图标 24px 级 / 文字 12px 级，随"标记大小"设置与缩放微调）
      const icon = this.#iconFor(m);
      const baseSize = isBossGroup(m.group) ? 30 : (m.group.startsWith('loot:') ? 22 : 26);
      // 图标像素级钳制：跟随缩放，但限制在 [markerMinSize, markerMaxSize] 区间，
      // 避免缩小看不见、放大挡完地图。
      const rawSize = baseSize * (this.mini ? 1.12 : 1) * sf;
      // 这一类自己的倍率（图例里那颗「Nx」按钮），和全局"标记大小"是乘法关系
      const gScale = this.markerGroupScale(m.group);
      const iconSize = Math.max(this.markerMinSize, Math.min(this.markerMaxSize, rawSize)) * gScale;
      // 所有标记一律只画图标本体——不加任何底盘/圆形背景（主窗口与雷达一致）
      const label = this.mini
        ? (miniLabeled && miniLabeled.has(m) ? shortText(m.shortLabel || m.label, 8) : null)
        : (this.#labelVisible(m) ? (m.shortLabel || m.label) : null);
      // 文字标签也做像素钳制，随图标一起缩放但不失控
      const rawFs = (this.mini ? 10 : 12) * sf * (this.markerLabelScale || 1);
      const fs = Math.max(this.markerMinSize * 0.55, Math.min(this.markerMaxSize * 0.6, rawFs));
      if (icon) {
        const img = document.createElementNS(ns(), 'image');
        img.setAttribute('href', 'data/icons/' + icon);
        img.setAttribute('x', String(-iconSize / 2));
        img.setAttribute('y', String(-iconSize / 2));
        img.setAttribute('width', String(iconSize));
        img.setAttribute('height', String(iconSize));
        img.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        el.appendChild(img);
        if (label) el.appendChild(labelPill(label, iconSize, fs));
        // 最近撤离点高亮圈
        if (this.nearestExfil && m === this.nearestExfil) {
          const ring = document.createElementNS(ns(), 'circle');
          ring.setAttribute('r', String(iconSize / 2 + 5));
          ring.setAttribute('fill', 'none');
          ring.setAttribute('stroke', '#fef08a');
          ring.setAttribute('stroke-width', '2');
          ring.setAttribute('class', 'exfil-ring');
          el.appendChild(ring);
        }
      } else if (isLabelGroup(m.group)) {
        // 地名（户外 / 室内）：白色内色 + 深色外框（paint-order: stroke = 先描边再填充，
        // 描边不会侵蚀字形，笔画交界处平滑），大小随缩放与"地名文字大小"设置
        const text = document.createElementNS(ns(), 'text');
        const fsLabel = mapLabelFontSize(sf, this.labelScale, this.mini, { min: this.markerMinSize, max: this.markerMaxSize }) * gScale;
        const style = mapLabelStyle(fsLabel);
        text.setAttribute('x', '0');
        text.setAttribute('y', '-2');
        text.setAttribute('text-anchor', 'middle');
        text.setAttribute('font-size', String(fsLabel));
        text.setAttribute('font-weight', '600');
        text.setAttribute('font-family', '"Microsoft YaHei", "Segoe UI", sans-serif');
        text.setAttribute('fill', style.fill);
        text.setAttribute('stroke', style.stroke);
        text.setAttribute('stroke-width', String(style.strokeWidth));
        text.setAttribute('stroke-linejoin', 'round');
        text.setAttribute('stroke-linecap', 'round');
        text.setAttribute('paint-order', 'stroke');
        text.setAttribute('opacity', '0.98');
        text.textContent = m.label;
        el.appendChild(text);
      } else {
        const rad = this.mini ? 5 : Math.max(2.5, 6 / this.view.scale);
        const dot = document.createElementNS(ns(), 'circle');
        dot.setAttribute('r', String(rad));
        dot.setAttribute('fill', m.color);
        dot.setAttribute('stroke', '#0b0e13');
        dot.setAttribute('stroke-width', this.mini ? '2' : '1.2');
        el.appendChild(dot);
      }
      // 不在当前楼层：整块淡下去 + 一圈虚线（"这儿有个箱子，但不在你这一层"）。
      // 地名不加圈：它是文字，套个虚线圈看着像被框住的重点。
      if (m.offFloor) {
        el.setAttribute('opacity', '0.42');
        if (!isLabelGroup(m.group)) {
          const ring = document.createElementNS(ns(), 'circle');
          ring.setAttribute('r', String(iconSize / 2 + 3));
          ring.setAttribute('fill', 'none');
          // 中性灰，不跟标记颜色走 —— 橙黄系分组（箱子/锁/开关/Scav 撤离点）画成
          // 橙色虚线圈会和任务标记撞脸（见 OFF_FLOOR_RING_COLOR 的注释）
          ring.setAttribute('stroke', OFF_FLOOR_RING_COLOR);
          ring.setAttribute('stroke-width', this.mini ? '1.2' : String(1.6 / Math.max(this.view.scale, 0.4)));
          ring.setAttribute('stroke-dasharray', '3 3');
          ring.setAttribute('class', 'off-floor-ring');
          el.appendChild(ring);
        }
      }
      const tipText = m.condition ? `${m.label} | ${m.condition}` : m.label;
      this.#tip(el, m.floorText ? `${tipText} · ${m.floorText}` : tipText);
      // 供验收脚本按"图例大类"数图标 / 文字（视觉验收要把"只看图标"量化，不能只靠肉眼）
      el.setAttribute('data-group', m.group);
      el.setAttribute('data-legend', legendGroupIdOf(m.group) || '');
      el.classList.add('map-marker');
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onMarkerClick && this.onMarkerClick(m);
      });
      // 任务点（quest:zone / quest:spot / 队友勾的任务 quest:peer:*）走高优先级层
      const isQuestMark = String(m.group || '').startsWith('quest:');
      (isQuestMark ? questFrag : frag).appendChild(el);
      this.markerEls.push(el);
      m._el = el;
    }
    const old = this.overlaySvg.querySelectorAll('.map-marker');
    old.forEach((o) => o.remove());
    this.markerLayer.appendChild(frag);
    this.questMarkLayer.appendChild(questFrag);
    this.#renderKeyLink();
    this.#renderSwitchLink();
    this.#renderStoryPin();
    this.#renderMeasure();
    this.#renderRightPin();
  }

  /**
   * 剧情步骤的落点图钉（"在地图上找"）。
   *
   * 坐标来源是 eftarkov 标记点的像素坐标除以图幅像素 = 归一化坐标，
   * 渲染层先 unproject 成世界坐标再传进来，所以它和任务标记共用同一套投影：
   * 平移、缩放、旋转、换楼层都会自动跟着走，不需要额外补偿。
   *
   * **支持一次给多个点**（用户 2026-11-20："同个物品多个刷新点，直接显示全部的刷新点，
   * 而不是一个点一个定位"）：传数组就把它们全画出来，传 null/[] 清空。
   * @param {{x:number, z:number, y?:number, label?:string}|Array<object>|null} pin
   */
  setStoryPin(pin) {
    const list = Array.isArray(pin) ? pin : (pin ? [pin] : []);
    this.storyPins = list.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.z));
    this.storyPin = this.storyPins[0] || null;   // 兼容只读 this.storyPin 的老代码
    this.#renderOverlay();
  }

  clearStoryPin() {
    this.setStoryPin(null);
  }

  /** 剧情图钉永远画在最上层（压过任务区域与所有标记） */
  #renderStoryPin() {
    if (!this.storyPinLayer) {
      this.storyPinLayer = document.createElementNS(ns(), 'g');
      this.storyPinLayer.setAttribute('class', 'story-pin-layer');
    }
    // appendChild 对已挂载的节点只是挪到末尾（保持最上层），不动子节点、不重置动画
    this.overlaySvg.appendChild(this.storyPinLayer);
    const pins = this.storyPins || [];
    const key = pins.length && this.proj
      ? pins.map((p) => `${p.x}|${p.z}|${p.label || ''}`).join(';')
      : null;
    if (key !== this.storyPinKey) {
      this.storyPinKey = key;
      this.storyPinLayer.innerHTML = '';
      this.storyPinNodes = [];
      if (key) {
        for (const p of pins) {
          const node = this.#buildStoryPin(p);
          this.storyPinLayer.appendChild(node);
          this.storyPinNodes.push({ pin: p, node });
        }
      }
      return;
    }
    // 图钉没变时只挪 transform，绝不重建节点：
    // 覆盖层在拖动/缩放时每帧重画，无条件重建会让 .story-pin-halo 的 CSS 脉冲
    // 每帧从头播，圆圈看起来就在乱跳（交接文档 J 段的根因 1）
    for (const { pin: p, node } of this.storyPinNodes || []) {
      const px = this.proj.project(p.x, p.z);
      const s = this.#worldToScreen(px.x, px.y);
      node.setAttribute('transform', `translate(${s.x} ${s.y})`);
    }
  }

  #buildStoryPin(pin) {
    const g = document.createElementNS(ns(), 'g');
    const px = this.proj.project(pin.x, pin.z);
    const s = this.#worldToScreen(px.x, px.y);
    g.setAttribute('transform', `translate(${s.x} ${s.y})`);
    g.setAttribute('class', 'story-pin');
    const halo = document.createElementNS(ns(), 'circle');
    halo.setAttribute('r', '16');
    halo.setAttribute('fill', 'rgba(250,204,21,0.16)');
    halo.setAttribute('stroke', '#facc15');
    halo.setAttribute('stroke-width', '1.5');
    halo.setAttribute('class', 'story-pin-halo');
    g.appendChild(halo);
    const dot = document.createElementNS(ns(), 'circle');
    dot.setAttribute('r', '5.5');
    dot.setAttribute('fill', '#facc15');
    dot.setAttribute('stroke', '#0b0e13');
    dot.setAttribute('stroke-width', '1.5');
    g.appendChild(dot);
    if (pin.label) {
      const fs = Math.max(10, Math.min(16, 12 * (this.markerScale || 1)));
      g.appendChild(labelPill(pin.label, 11, fs));
    }
    // 点图钉自己就能取消（不然它只能等下次换图才消失，看着像卡住了）
    g.style.cursor = 'pointer';
    this.#tip(g, `${pin.label || 'Story spot'} (click to remove)`);
    g.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setStoryPin(null);
    });
    return g;
  }

  /** 把外部传进来的 {x,z} / {path} / null 统一成合法点集 */
  #normalizeRightPath(pin) {
    const raw = pin && Array.isArray(pin.path) ? pin.path : (pin ? [pin] : []);
    return raw
      .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.z))
      .map((p) => ({ x: Number(p.x), z: Number(p.z) }))
      .slice(-RIGHT_PIN_MAX);
  }

  /**
   * 右键路径。传 {x,z} 等价于只有一个点；传 {path:[...]} 是连续标点。
   * 存世界坐标，所以平移/缩放/旋转/换楼层都自动跟着走。
   * @param {{x:number,z:number,path?:Array<{x:number,z:number}>}|null} pin
   */
  setRightPin(pin) {
    const path = this.#normalizeRightPath(pin);
    this.rightPin = path.length
      ? { x: path[path.length - 1].x, z: path[path.length - 1].z, path }
      : null;
    this.#renderOverlay();
    if (this.onRightPinChange) this.onRightPinChange(this.rightPin);
    return this.rightPin;
  }

  /** 长按右键：追加一个点；离上一个点太近就不重复加（避免按住不放刷出一堆重合点） */
  addRightPin(pin) {
    const x = Number(pin && pin.x);
    const z = Number(pin && pin.z);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return this.rightPin;
    const path = this.rightPin && Array.isArray(this.rightPin.path)
      ? this.rightPin.path.map((p) => ({ x: p.x, z: p.z }))
      : [];
    const last = path[path.length - 1];
    if (last && Math.hypot(last.x - x, last.z - z) < 1) return this.rightPin;
    path.push({ x, z });
    return this.setRightPin({ path });
  }

  /** 短按右键：只撤销最后加的那个点（不是整条路径） */
  popRightPin() {
    const path = this.rightPin && Array.isArray(this.rightPin.path)
      ? this.rightPin.path.slice()
      : [];
    if (!path.length) return null;
    path.pop();
    return this.setRightPin(path.length ? { path } : null);
  }

  /** 点某个标记点：只删这一个点 */
  removeRightPinAt(index) {
    const path = this.rightPin && Array.isArray(this.rightPin.path)
      ? this.rightPin.path.slice()
      : [];
    if (!Number.isInteger(index) || index < 0 || index >= path.length) return this.rightPin;
    path.splice(index, 1);
    return this.setRightPin(path.length ? { path } : null);
  }

  /**
   * 走到某个标记点附近就自动撤掉它。
   * 只让主窗口做（雷达没有 onRightPinChange，自己删会让两个窗口的状态分叉）。
   */
  #trimReachedRightPins() {
    if (this.mini || !this.player || !this.rightPin) return;
    const path = Array.isArray(this.rightPin.path) ? this.rightPin.path : [];
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < path.length; i++) {
      const d = Math.hypot(this.player.x - path[i].x, this.player.z - path[i].z);
      if (d <= RIGHT_PIN_CLEAR_RADIUS && d < bestDist) {
        best = i;
        bestDist = d;
      }
    }
    if (best >= 0) this.removeRightPinAt(best);
  }

  clearRightPin() { return this.setRightPin(null); }

  /** 右键路径永远画在最上层（压过剧情图钉、尺子、任务区域） */
  #renderRightPin() {
    if (!this.overlaySvg) return;
    if (!this.rightPinLayer) {
      this.rightPinLayer = document.createElementNS(ns(), 'g');
      this.rightPinLayer.setAttribute('class', 'right-pin-layer');
    }
    // appendChild 对已挂载的节点只是挪到末尾（保持最上层），不动子节点、不重播动画
    this.overlaySvg.appendChild(this.rightPinLayer);
    const pin = this.rightPin;
    const path = pin && Array.isArray(pin.path) ? pin.path : [];
    const key = pin && this.proj ? rightPinSignature(pin) : null;
    if (key !== this.rightPinKey) {
      this.rightPinKey = key;
      this.rightPinLayer.innerHTML = '';
      this.rightPinNode = null;
      this.rightPinNodes = [];
      this.rightPinLine = null;
      this.rightPinPathLine = null;
      if (pin && this.proj && path.length) {
        if (path.length > 1) {
          // 点与点之间的折线（连续标点的主线）
          const poly = document.createElementNS(ns(), 'polyline');
          poly.setAttribute('class', 'right-pin-path');
          poly.setAttribute('fill', 'none');
          poly.setAttribute('stroke', '#38bdf8');
          poly.setAttribute('stroke-width', '1.8');
          poly.setAttribute('stroke-dasharray', '7 5');
          poly.setAttribute('stroke-linecap', 'round');
          poly.setAttribute('stroke-linejoin', 'round');
          poly.setAttribute('opacity', '0.8');
          poly.setAttribute('pointer-events', 'none');
          this.rightPinPathLine = poly;
          this.rightPinLayer.appendChild(poly);
        }
        // 人 → 最近一个点 的虚线（保留原来的引导线）
        const line = document.createElementNS(ns(), 'line');
        line.setAttribute('class', 'right-pin-line');
        line.setAttribute('stroke', '#38bdf8');
        line.setAttribute('stroke-width', '1.6');
        line.setAttribute('stroke-dasharray', '7 5');
        line.setAttribute('stroke-linecap', 'round');
        line.setAttribute('opacity', '0.75');
        line.setAttribute('pointer-events', 'none');
        this.rightPinLine = line;
        this.rightPinLayer.appendChild(line);
        this.rightPinNode = this.#buildRightPin(path);
        this.rightPinLayer.appendChild(this.rightPinNode);
      }
    }
    // 点集没变时也要更新屏幕坐标：拖动/缩放/旋转时每帧都在变
    if (this.rightPinPathLine) {
      const pts = path.map((p) => {
        const q = this.proj.project(p.x, p.z);
        const s = this.#worldToScreen(q.x, q.y);
        return `${s.x},${s.y}`;
      });
      if (pts.length >= 2) {
        this.rightPinPathLine.setAttribute('points', pts.join(' '));
        this.rightPinPathLine.removeAttribute('display');
      } else {
        this.rightPinPathLine.setAttribute('display', 'none');
      }
    }
    if (this.rightPinLine) {
      const pp = this.player && this.proj ? this.proj.project(this.player.x, this.player.z) : null;
      const a = pp ? this.#worldToScreen(pp.x, pp.y) : null;
      const nearest = this.#nearestRightPin(path);
      const q = nearest && this.proj ? this.proj.project(nearest.x, nearest.z) : null;
      const b = q ? this.#worldToScreen(q.x, q.y) : null;
      if (a && b) {
        this.rightPinLine.setAttribute('x1', String(a.x));
        this.rightPinLine.setAttribute('y1', String(a.y));
        this.rightPinLine.setAttribute('x2', String(b.x));
        this.rightPinLine.setAttribute('y2', String(b.y));
        this.rightPinLine.removeAttribute('display');
      } else {
        this.rightPinLine.setAttribute('display', 'none');
      }
    }
    if (!this.rightPinNodes.length || !this.proj) return;
    // 每个点自己一个 transform；只更新坐标，不重建节点（光圈动画不会重播）
    for (let i = 0; i < this.rightPinNodes.length; i++) {
      const p = path[i];
      if (!p) continue;
      const px = this.proj.project(p.x, p.z);
      const s = this.#worldToScreen(px.x, px.y);
      this.rightPinNodes[i].setAttribute('transform', `translate(${s.x} ${s.y})`);
    }
  }

  /** 玩家离哪个右键点最近（用于保留"人 → 点"的引导线） */
  #nearestRightPin(path) {
    if (!this.player || !path || !path.length) return null;
    let best = null;
    let bestDist = Infinity;
    for (const p of path) {
      const d = Math.hypot(this.player.x - p.x, this.player.z - p.z);
      if (d < bestDist) {
        best = p;
        bestDist = d;
      }
    }
    return best;
  }

  #buildRightPin(path) {
    const root = document.createElementNS(ns(), 'g');
    this.rightPinNodes = [];
    path.forEach((pin, index) => {
      const g = document.createElementNS(ns(), 'g');
      // 刻意不用剧情图钉那颗黄点：颜色/形状都不一样，一眼能分清"这是我自己右键点的"
      g.setAttribute('class', 'right-pin');
      g.setAttribute('data-right-pin-index', String(index));
      const halo = document.createElementNS(ns(), 'circle');
      halo.setAttribute('r', '14');
      halo.setAttribute('fill', 'rgba(56,189,248,0.14)');
      halo.setAttribute('stroke', '#38bdf8');
      halo.setAttribute('stroke-width', '1.5');
      halo.setAttribute('class', 'right-pin-halo');
      g.appendChild(halo);
      // 十字准星：四个方向的短刻线，比一个圆点更容易在密标记里认出来
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const tick = document.createElementNS(ns(), 'line');
        tick.setAttribute('x1', String(dx * 8));
        tick.setAttribute('y1', String(dy * 8));
        tick.setAttribute('x2', String(dx * 13));
        tick.setAttribute('y2', String(dy * 13));
        tick.setAttribute('stroke', '#38bdf8');
        tick.setAttribute('stroke-width', '1.8');
        tick.setAttribute('stroke-linecap', 'round');
        g.appendChild(tick);
      }
      const dot = document.createElementNS(ns(), 'circle');
      dot.setAttribute('r', '3');
      dot.setAttribute('fill', '#38bdf8');
      dot.setAttribute('stroke', '#0b0e13');
      dot.setAttribute('stroke-width', '1.2');
      g.appendChild(dot);
      g.style.cursor = 'pointer';
      this.#tip(g, `Right-click path point ${index + 1}/${path.length} (${pin.x.toFixed(0)}, ${pin.z.toFixed(0)}) · hold right-click to add the next point, right-click to undo the last one, click this one to delete it`);
      g.addEventListener('click', (e) => {
        e.stopPropagation();
        this.removeRightPinAt(index);
      });
      root.appendChild(g);
      this.rightPinNodes.push(g);
    });
    return root;
  }

  /**
   * 钥匙连线：把「这扇门」和「本图的刷新点」连起来。
   *
   * 用户原话（2026-11-11）："如果是同图内钥匙，点开钥匙的信息面板后，可以画一条线连接钥匙
   * 与刷新地点"。所以只在**同一张图**有刷新点时才画 —— 跨图的点连过去只会是一条穿出地图的线。
   * @param {{from:{x:number,z:number}, to:Array<{x:number,z:number}>}|null} link
   */
  setKeyLink(link) {
    const ok = link && link.from && Array.isArray(link.to) && link.to.length
      && Number.isFinite(link.from.x) && Number.isFinite(link.from.z);
    this.keyLink = ok ? link : null;
    this.#renderOverlay();
  }

  clearKeyLink() { this.setKeyLink(null); }

  /** 钥匙连线画在标记之上、图钉之下（虚线不抢眼，但要看得到） */
  #renderKeyLink() {
    if (!this.overlaySvg) return;
    if (!this.keyLinkLayer) {
      this.keyLinkLayer = document.createElementNS(ns(), 'g');
      this.keyLinkLayer.setAttribute('class', 'key-link-layer');
    }
    this.overlaySvg.appendChild(this.keyLinkLayer);
    const link = this.keyLink;
    // 换了一把钥匙（或者关掉了）才重建节点；同一把钥匙在拖动/缩放时只改坐标，
    // 免得每帧重造十几个 SVG 节点（连线图那次卡顿就是这么来的）
    if (this.keyLinkRef !== link) {
      this.keyLinkRef = link;
      this.keyLinkLayer.innerHTML = '';
      this.keyLinkParts = null;
      if (link && this.proj) {
        const door = document.createElementNS(ns(), 'circle');
        door.setAttribute('r', '5');
        door.setAttribute('class', 'key-link-door');
        this.keyLinkLayer.appendChild(door);
        const parts = [];
        for (const to of link.to) {
          if (!to || !Number.isFinite(to.x) || !Number.isFinite(to.z)) continue;
          const line = document.createElementNS(ns(), 'line');
          line.setAttribute('class', 'key-link');
          const dot = document.createElementNS(ns(), 'circle');
          dot.setAttribute('r', '4');
          dot.setAttribute('class', 'key-link-dot');
          this.keyLinkLayer.appendChild(line);
          this.keyLinkLayer.appendChild(dot);
          parts.push({ line, dot, to });
        }
        this.keyLinkParts = { door, from: link.from, items: parts };
      }
    }
    const parts = this.keyLinkParts;
    if (!parts) return;
    const p0 = this.proj.project(parts.from.x, parts.from.z);
    const s0 = this.#worldToScreen(p0.x, p0.y);
    parts.door.setAttribute('cx', String(s0.x));
    parts.door.setAttribute('cy', String(s0.y));
    for (const it of parts.items) {
      const p = this.proj.project(it.to.x, it.to.z);
      const s = this.#worldToScreen(p.x, p.y);
      it.line.setAttribute('x1', String(s0.x));
      it.line.setAttribute('y1', String(s0.y));
      it.line.setAttribute('x2', String(s.x));
      it.line.setAttribute('y2', String(s.y));
      it.dot.setAttribute('cx', String(s.x));
      it.dot.setAttribute('cy', String(s.y));
    }
  }

  /**
   * 撤离点 ↔ 闸 的连线（用户 2026-11-16："点击需要拉闸的撤离点图标时……将撤离点和闸之间
   * 加一个连线，黄色的虚线就行"）。
   *
   * 只在**点击某个需要拉闸的撤离点**时画这一条，点别的东西就清掉 —— 常显会把整张图
   * 搞成一团蛛网（立交桥有 6 个闸）。对应关系在 `src/extract-switch-links.js`：
   * 上游只给了闸坐标，`extracts[].switches` 永远是空的，只能人工补表。
   *
   * @param {{from:{x:number,z:number}, to:{x:number,z:number}, label?:string}|null} link
   *   from = 撤离点坐标，to = 闸坐标（都是世界坐标，y 不参与投影）
   */
  setSwitchLink(link) {
    // `to` 允许是单个点或数组：点撤离点时是它那个闸（一个），点闸时是它能开的撤离点（可能多个）
    const targets = link && link.to ? (Array.isArray(link.to) ? link.to : [link.to]) : [];
    const okTargets = targets.filter((t) => t && Number.isFinite(t.x) && Number.isFinite(t.z));
    const ok = link && link.from
      && Number.isFinite(link.from.x) && Number.isFinite(link.from.z)
      && okTargets.length > 0;
    this.switchLink = ok ? { ...link, to: okTargets } : null;
    this.#renderOverlay();
  }

  clearSwitchLink() { this.setSwitchLink(null); }

  /** 开关连线画在标记之上（和钥匙连线同一层意思：虚线不抢眼，但要看得到） */
  #renderSwitchLink() {
    if (!this.overlaySvg) return;
    if (!this.switchLinkLayer) {
      this.switchLinkLayer = document.createElementNS(ns(), 'g');
      this.switchLinkLayer.setAttribute('class', 'switch-link-layer');
    }
    this.overlaySvg.appendChild(this.switchLinkLayer);
    const link = this.switchLink;
    // 换了目标才重建节点；拖动/缩放时只改坐标（跟 #renderKeyLink 同一个理由：
    // 每帧重造节点在街区那种图上会掉帧）
    if (this.switchLinkRef !== link) {
      this.switchLinkRef = link;
      this.switchLinkLayer.innerHTML = '';
      this.switchLinkParts = null;
      if (link && this.proj) {
        const items = [];
        for (const to of link.to) {
          const line = document.createElementNS(ns(), 'line');
          line.setAttribute('class', 'switch-link');
          this.switchLinkLayer.appendChild(line);
          const g = document.createElementNS(ns(), 'g');
          g.setAttribute('class', 'switch-link-node');
          // 闸画成"闪电圈"：和撤离点那个圆点、钥匙那把锁一眼就能区分
          const ring = document.createElementNS(ns(), 'circle');
          ring.setAttribute('r', '10');
          ring.setAttribute('class', 'switch-link-ring');
          g.appendChild(ring);
          const bolt = document.createElementNS(ns(), 'text');
          bolt.setAttribute('text-anchor', 'middle');
          bolt.setAttribute('dominant-baseline', 'central');
          bolt.setAttribute('class', 'switch-link-bolt');
          bolt.textContent = '⚡';
          g.appendChild(bolt);
          this.switchLinkLayer.appendChild(g);
          if (link.label) this.#tip(g, link.label);
          items.push({ line, node: g, to });
        }
        this.switchLinkParts = { items, from: link.from };
      }
    }
    const parts = this.switchLinkParts;
    if (!parts) return;
    const p0 = this.proj.project(parts.from.x, parts.from.z);
    const s0 = this.#worldToScreen(p0.x, p0.y);
    for (const it of parts.items) {
      const p1 = this.proj.project(it.to.x, it.to.z);
      const s1 = this.#worldToScreen(p1.x, p1.y);
      it.line.setAttribute('x1', String(s0.x));
      it.line.setAttribute('y1', String(s0.y));
      it.line.setAttribute('x2', String(s1.x));
      it.line.setAttribute('y2', String(s1.y));
      it.node.setAttribute('transform', `translate(${s1.x} ${s1.y})`);
    }
  }

  /** 尺子测距覆盖层 */
  #renderMeasure() {
    const g = this.overlaySvg.querySelector('#measure-layer');
    if (g) g.remove();
    if (!this.measureMode || this.measurePoints.length === 0) return;
    const nsx = ns();
    const grp = document.createElementNS(nsx, 'g');
    grp.setAttribute('id', 'measure-layer');
    const pts = this.measurePoints.map((p) => {
      const px = this.proj.project(p.x, p.z);
      return this.#worldToScreen(px.x, px.y);
    });
    if (pts.length >= 2) {
      const line = document.createElementNS(nsx, 'line');
      line.setAttribute('x1', pts[0].x); line.setAttribute('y1', pts[0].y);
      line.setAttribute('x2', pts[1].x); line.setAttribute('y2', pts[1].y);
      line.setAttribute('stroke', '#fbbf24'); line.setAttribute('stroke-width', '2');
      line.setAttribute('stroke-dasharray', '6 4');
      grp.appendChild(line);
      const d = Math.hypot(this.measurePoints[1].x - this.measurePoints[0].x, this.measurePoints[1].z - this.measurePoints[0].z);
      const mx = (pts[0].x + pts[1].x) / 2, my = (pts[0].y + pts[1].y) / 2;
      const txt = document.createElementNS(nsx, 'text');
      txt.setAttribute('x', String(mx)); txt.setAttribute('y', String(my - 6));
      txt.setAttribute('text-anchor', 'middle');
      const fsM = Math.max(9, Math.min(14, 11 * (this.markerScale || 1)));
      txt.setAttribute('font-size', String(fsM));
      txt.setAttribute('fill', '#fbbf24');
      txt.setAttribute('stroke', '#0b0e13');
      txt.setAttribute('stroke-width', '0.8');
      txt.textContent = `${d.toFixed(0)} m`;
      grp.appendChild(txt);
    }
    for (const [i, p] of pts.entries()) {
      const c = document.createElementNS(nsx, 'circle');
      c.setAttribute('cx', String(p.x)); c.setAttribute('cy', String(p.y));
      c.setAttribute('r', i === 0 ? '5' : '4');
      c.setAttribute('fill', i === 0 ? '#fbbf24' : '#ff7f50');
      c.setAttribute('stroke', '#0b0e13');
      c.setAttribute('stroke-width', '1.5');
      grp.appendChild(c);
    }
    this.overlaySvg.appendChild(grp);
  }

  setMarkerScale(v) {
    this.markerScale = v > 0 ? v : 1;
    this.#renderOverlay();
  }

  /**
   * 单独给某一类图例设倍率（1x~4x，用户 2026-11-15："加一个按钮可以单独切换某个图例的倍率"）。
   *
   * 和 `setMarkerScale`（全局"标记大小"设置）是乘法关系：全局 0.5 + 这类 2x = 1x。
   * 键就是图例项 id / marker 的 group key（`loot:safe`、`extract_pmc`、`quest:zone` …）。
   * @param {Object<string, number>|null} map group key -> 倍率
   */
  setMarkerGroupScales(map) {
    this.groupScales = map && typeof map === 'object' ? map : null;
    this.#renderOverlay();
  }

  /** 某一类当前的倍率（图例按钮上要显示 Nx） */
  markerGroupScale(groupKey) {
    const v = this.groupScales && this.groupScales[groupKey];
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  /**
   * 某一类标记里**当前画得出来**的那些（图例的「→」轮流定位用）。
   * 按距玩家由近到远排：第一次点就是最近的那个，局内最实用；没有玩家位置时保持数据顺序。
   */
  markersOfGroup(groupKey) {
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    let list = (this.markerCache || []).filter((m) => m && m.group === groupKey
      && Number.isFinite(m.x) && Number.isFinite(m.z));
    // 任务区域 / 刷新点**不在 markerCache 里**（它们单独在 questLayer 里画），
    // 从 questItems 里取；顺带带上 item/zone，点「→」时能弹任务详情卡。
    if (groupKey === 'quest:zone' || groupKey === 'quest:spot') {
      const key = groupKey === 'quest:zone' ? 'zones' : 'spots';
      const out = [];
      for (const it of this.questItems || []) {
        if (!this.#questVisible(it)) continue;
        for (const z of it[key] || []) {
          if (!z || !Number.isFinite(z.x) || !Number.isFinite(z.z)) continue;
          out.push({ x: z.x, z: z.z, group: groupKey, questItem: it, questZone: z });
        }
      }
      list = out;
    }
    const me = this.player;
    if (!me) return list;
    return list.slice().sort((a, b) => Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(b.x - me.x, b.z - me.z));
  }

  setMarkerSizeLimits(min, max) {
    if (min != null && min > 0) this.markerMinSize = min;
    if (max != null && max > 0) this.markerMaxSize = max;
    if (this.markerMaxSize < this.markerMinSize) this.markerMaxSize = this.markerMinSize;
    this.#renderOverlay();
  }

  /** 地名文字大小（设置项） */
  setLabelScale(v) {
    this.labelScale = v > 0 ? v : 1;
    this.#renderOverlay();
  }

  setMarkerLabelScale(v) {
    this.markerLabelScale = v > 0 ? v : 1;
    this.#renderOverlay();
  }

  setNearestExfil(m) {
    this.nearestExfil = m || null;
    this.#renderOverlay();
  }

  /** 从标记缓存中找出距 (x,z) 最近的撤离点并高亮，返回 {label, meters} */
  highlightNearestExtract(x, z) {
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    let best = null, bestD = Infinity;
    for (const m of this.markerCache) {
      if (!m.group.startsWith('extract')) continue;
      const d = Math.hypot(m.x - x, m.z - z);
      if (d < bestD) { bestD = d; best = m; }
    }
    this.setNearestExfil(best);
    return best ? { label: best.shortLabel || best.label, meters: bestD } : null;
  }

  /**
   * 找某个钥匙锁标记（钥匙 id + 坐标）。
   *
   * 信息卡里"切到下一处用途"要用它拿到**完整**的标记对象（y / 锁类型 / 短名都在里面），
   * 否则卡片只能凭 usage 里的 x/z 拼一个残缺标记，高度那行只能写 "-"。
   * 2 米以内才算同一扇门：上游坐标有小数抖动，但两扇门不会挤在 2 米内。
   */
  lockMarkerAt(keyId, x, z) {
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    if (!keyId || !Number.isFinite(x) || !Number.isFinite(z)) return null;
    let best = null, bestD = Infinity;
    for (const m of this.markerCache) {
      if (m.group !== 'lock' || m.keyId !== keyId) continue;
      const d = Math.hypot(m.x - x, m.z - z);
      if (d < bestD) { bestD = d; best = m; }
    }
    return bestD <= 2 ? best : null;
  }

  // 标记（先取候选，再按"图钉开关"与"楼层高度"过滤）
  #visibleMarkers() {
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    // 小地图只渲染可视圆盘内的标记：整图标记上千个，全量建 DOM 会让小巧的
    // 透明窗口掉帧/变空白（Windows 上透明表面停止重绘就"看着像消失了"）
    let cullR = 0, ccx = 0, ccy = 0;
    if (this.mini && this.proj) {
      // 圆盘半径（不是对角线）再留 8% 余量：圆外标记本来就被裁掉，画了也是浪费
      cullR = this.#miniDiscRadius();
      ccx = this.view.cx; ccy = this.view.cy;
    }
    let picks = [];
    const floorTarget = this.offFloorStyle === 'all' ? null : this.#resolveFloorLayer();
    for (const m of this.markerCache) {
      // 用 #off 而不是直接读 markerToggles：室内地名在"老存档没这个键"时要跟着「地名」走
      if (this.#off(m.group)) continue;
      // 楼层：先判定"在不在当前层"，再决定藏起来还是虚线淡显（cache 里的对象是复用的，先清标记）
      // 只有撤离点/转移点/BTR 豁免（见 FLOOR_ALWAYS_GROUPS 的注释）；
      // **Boss 跟着楼层走**：不在当前层就淡显（offFloorStyle='ghost'）或隐藏（'hide'）。
      m.offFloor = false;
      if (floorTarget && !FLOOR_ALWAYS_GROUPS.has(m.group) && this.#markerFloorLayer(m) !== floorTarget) {
        if (this.offFloorStyle !== 'ghost') continue;
        m.offFloor = true;
      }
      if (cullR > 0) {
        const p = this.proj.project(m.x, m.z);
        const d = Math.hypot(p.x - ccx, p.y - ccy);
        // 距离留在标记上：超限裁剪与"该给谁写名字"都要用它挑最近的
        m._miniD = d;
        if (d > cullR) continue;
      }
      picks.push(m);
    }
    // 小地图：标记密到"糊成一团"时按重要度丢弃次要标记，只留看得清的关键点。
    // 注意不能"整类一起丢"：以前第一刀就是全部地名，走进密集区时雷达上的字会整体消失。
    if (this.mini) {
      if (picks.length > MINI_SOFT_CAP) picks = trimMiniMarkers(picks, MINI_SOFT_CAP);
      // 兜底上限：极端情况下（还没定位、视野又很宽）优先保留关键标记，避免 DOM 爆掉
      if (picks.length > MINI_MARKER_CAP) picks = trimMiniMarkers(picks, MINI_MARKER_CAP);
    }
    return picks;
  }

  /** 雷达圆盘半径（地图像素，含 8% 余量）。主窗口返回 0 = 不裁剪 */
  #miniDiscRadius() {
    if (!this.mini) return 0;
    const r = this.el.getBoundingClientRect();
    return (r.width / 2) / Math.max(this.view.scale, 1e-6) * 1.08;
  }

  /**
   * 地图像素空间里，一个包围盒是否和圆盘相交（任务区域这种大块图形用它裁剪）。
   * 视图旋转是绕视野中心转的，点到中心的距离不变，所以不必先换算成屏幕坐标。
   */
  #boxNearCenter(minX, minY, maxX, maxY, R) {
    if (!(R > 0)) return true;
    const nx = Math.max(minX, Math.min(this.view.cx, maxX));
    const ny = Math.max(minY, Math.min(this.view.cy, maxY));
    return Math.hypot(nx - this.view.cx, ny - this.view.cy) <= R;
  }

  /** 这个高度属于哪一层（只有一层的地图返回 ''：那种图写"在一层"是废话） */
  #floorText(m) {
    return floorLabelAtPoint(this.layers, this.baseLayer, m.x, m.z, m.y);
  }

  /**
   * 这个标记在哪一层（没命中任何层 = 基础层/地面）。
   * 和 tooltip 里写的楼层是同一套判定，否则会出现"写着二层、却被当成不在本层"。
   */
  #markerFloorLayer(m) {
    const hit = floorAtPoint(this.layers, m.x, m.z, m.y);
    return hit ? (hit.svgLayer || hit.name) : this.baseLayer;
  }

  /** 构建当前地图的标记列表（含分组/坐标/颜色），并缓存计数供图例使用 */
  #buildMarkers() {
    const detail = this.detail;
    const out = [];
    const counts = {};
    const push = (group, x, z, height, label, extra = {}) => {
      const def = MARKER_GROUPS[group] || {};
      const m = {
        group,
        x, z,
        y: height,
        label,
        color: extra.color || def.color || '#fff',
        size: extra.size || null,
        dashed: extra.dashed,
        outline: extra.outline,
        ...extra,
      };
      out.push(m);
      counts[group] = (counts[group] || 0) + 1;
    };
    const p = (obj) => (obj ? { x: obj.x, z: obj.z, y: obj.y } : null);

    // 闸名 -> 它能开的撤离点（用户 2026-11-16："点撤离点会显示线，但是点闸不会显示线"）。
    // 正向（撤离点→闸）在下面 push extract 时顺手填；闸的标记在循环之后 push，
    // 那时这张表已经齐了，直接塞给闸标记，点闸就能反向画线。
    const switchToExtracts = new Map();

    // 同一扇门被上游按阵营拆成 pmc/scav 两条（id 相同、坐标差几米）：合并成一条共享撤离点，
    // 否则图上会出现两个几乎重叠的标记，且其中一条的 y 偏移常把它甩进别的楼层（见 extract-merge.js）
    for (const e of mergeExtractFactions(detail.extracts || [])) {
      const faction = String(e.faction || '').toLowerCase();
      const group = faction === 'scav' ? 'extract_scav' : faction === 'shared' || faction === 'pmc/scav' ? 'extract_shared' : 'extract_pmc';
      // 撤离条件（储备站 D-2 拉闸这类）：短标签拼进地图文字一眼能看到，
      // 完整句子留在 condition 字段 —— 悬浮提示和点击信息卡里展示
      // 条件由 src/extract-conditions.js 在数据加载时标注好（applyExtractConditions
      // 会把 condition / conditionShort / isRandomExtract 写进每条 extract）——
      // 三层来源：上游 conditions 字符串 + data/extract-conditions.json 人工表 + switches/名字推导。
      const shortLabel = e.conditionShort ? `${e.name} · ${e.conditionShort}` : e.name;
      // 「这个撤离点要拉哪个闸」：上游的 extracts[].switches 永远是空数组，只能查人工表
      // （见 renderer/common/extract-switch-links.js）。查到了就把闸的世界坐标挂在标记上，
      // 点这个撤离点时渲染层据此画一条黄色虚线过去。
      const swLink = switchTargetOf(this.detail.key, e.name, this.detail.switches, e);
      if (swLink) {
        const arr = switchToExtracts.get(swLink.switchName) || [];
        arr.push({ name: e.name, x: e.position.x, z: e.position.z, y: e.position.y });
        switchToExtracts.set(swLink.switchName, arr);
      }
      push(group, e.position.x, e.position.z, e.position.y, `Extract [${e.faction}]: ${e.name}`,
        {
          outline: e.outline,
          shortLabel,
          condition: e.condition || null,              // 完整句子（信息卡里展示）
          conditionShort: e.conditionShort || null,    // 短标签（地图文字后面拼）
          isRandomExtract: e.isRandomExtract === true, // 不保证每局可用（信息卡挂红标签）
          extractName: e.name,                                  // 点开信息卡时按原名查表
          switchTo: swLink ? swLink.to : null,                  // 闸的世界坐标（没有就是 null）
          switchLabel: swLink ? swLink.label : null,
        });
    }
    for (const e of detail.transits || []) {
      const q = p(e.position) || p(e);
      // 文字写清目的地：description 有地名就用它，只写"前往"的用地名表补（"前往塔科夫街区"）
      const label = transitLabel(e, this.mapNames);
      if (q) push('transit', q.x, q.z, q.y, label, { dashed: true, shortLabel: label });
    }
    if (detail.bosses?.length) {
      // 取点规则见 resolveBossSpawns：一个 zone 取「最大簇的质心」，不是数组最后一个点。
      // 概率可能是未知的（boss-fixes.json 里补回来的条目，上游没给数值）：
      // 这时候别显示 0%，干脆不写百分比 —— 标个假的 0% 比不标更误导
      for (const it of resolveBossSpawns(detail)) {
        const pct = it.chance == null ? null : Math.round(it.chance * 100);
        const name = it.boss && it.boss.name;
        const isCultist = /sectantPriest|cultist-priest/i.test((it.boss && (it.boss.id || it.boss.normalizedName)) || '');
        const bossLabel = isCultist
          ? `Cultist camp (priest${it.cultistWarriors ? ` + ${it.cultistWarriors} warriors` : ''})${it.nightOnly ? ' · night only' : ''}${pct == null ? '' : ` · ${pct}%`}`
          : pct == null ? `Boss: ${name}` : `Boss[${pct}%]: ${name}`;
        push(bossGroupKey(it.boss && it.boss.normalizedName, name), it.pos.x, it.pos.z, it.pos.y, bossLabel, {
          boss: (it.boss && (it.boss.normalizedName || it.boss.id)) || undefined,
          shortLabel: isCultist ? 'Cultist camp' : name,
        });
      }
    }
    // 出生点：`zoneName` 是游戏内部名（`ZoneStoneBunker` 这种），甚至有一大半是 UUID。
    // 直接用就是「出生点: ZoneStoneBunker」—— 玩家看不懂，而这恰恰有用
    // （森林的 StoneBunker 就是社区说的"邪教地堡"）。见 zone-names.js。
    // 出生点：**PMC / Scav / 共用分开**（用户 2026-11-30：「把 pmc 出生的与 scav 分开」）。
    // 上游 sides 全库只有四种：["scav"] 1850 / ["all"] 755 / ["pmc"] 527 / ["none"] 2。
    // "all" = 玩家和 bot 都能在这儿出生，必须单独一类 —— 塞进 PMC 或 Scav 都是骗人。
    for (const s of detail.spawns || []) {
      const zn = zoneLabel(s.zoneName);
      const sides = (s.sides || []).map((x) => String(x).toLowerCase());
      const both = sides.includes('all') || (sides.includes('pmc') && sides.includes('scav'));
      const kind = both ? 'all' : sides.includes('pmc') ? 'pmc' : sides.includes('scav') ? 'scav' : null;
      if (!kind) continue;   // ["none"] 是上游占位（全库只有 2 个），画出来只会误导
      const tag = kind === 'pmc' ? 'PMC' : kind === 'scav' ? 'Scav' : 'PMC/Scav';
      push('spawn_' + kind, s.position.x, s.position.z, s.position.y,
        zn ? `${tag} spawn: ${zn}` : `${tag} spawn`, { sides: sides.join(',') });
    }
    // 锁标记带上 keyId：点钥匙图标时信息卡要查"这把钥匙怎么获得、本图哪儿能捡到"
    // （见 renderer/map.js 的 fillKeyAcq）。锁类型/是否需供电也一起带上，卡片里直接用。
    for (const l of detail.locks || []) {
      // 车尾箱的钥匙关联上游经常是错的（工厂紧急出口钥匙被挂到 5 张图 30 个车尾箱上，
      // 光立交桥就 13 个）。判据和主进程算「用途」时同一条（见 common/lock-key.js）：
      // 钥匙对不上就**整颗不画** —— 画出来就是告诉用户"这把钥匙能开这儿的车尾箱"，
      // 而用户 2026-11-11 正是照这个发现"立交桥怎么会有工厂紧急出口钥匙的图标"。
      if (!trustLockKey(l.lockType, l.key?.name, detail.key)) continue;
      // 上游有时把 key.name 直接写成 id（实测灯塔 328.6, 6.0, 487.2 那扇门就是
      // `6a8d581fe74010bf70069d83`）。这种情况下地图上别显示一串十六进制 ——
      // 用「钥匙」占位，等点开卡片时主进程 keyInfo 拿到真名再把标题换掉（见 fillKeyAcq）。
      const keyNameRaw = String(l.key?.name || '');
      const nameIsId = /^[0-9a-f]{16,}$/i.test(keyNameRaw);
      push('lock', l.position.x, l.position.z, l.position.y,
        nameIsId ? `Locked: ${l.lockType || 'door'}` : `Locked: ${keyNameRaw} (${l.lockType || 'door'})`, {
          shortLabel: nameIsId ? 'Key' : keyNameRaw,
          keyId: l.key?.id || null,
          keyShort: l.key?.shortName || null,
          lockType: l.lockType || 'door',
          needsPower: l.needsPower === true,
        });
    }
    for (const sw of detail.switches || []) {
      const q = p(sw.position) || p(sw);
      if (!q) continue;
      // extractTo：拉这个闸能开哪些撤离点（通常一个，极端情况多个）。点闸时反向画黄虚线。
      const opens = switchToExtracts.get(sw.name) || [];
      push('switch', q.x, q.z, q.y, `Switch: ${sw.name}`, {
        shortLabel: sw.name,
        switchName: sw.name,
        extractTo: opens,
        condition: opens.length
          ? (opens.length === 1
            ? `Opens "${opens[0].name}" when switched on`
            : `When switched on, opens ${opens.length} extracts: ${opens.map((e) => e.name).join(', ')}`)
          : null,
      });
    }
    for (const h of detail.hazards || []) {
      const q = p(h.position) || p(h);
      if (q) push('hazard', q.x, q.z, q.y, `Hazard: ${h.name || h.hazard?.name || ''}`, { shortLabel: h.name || h.hazard?.name });
    }
    for (const lc of detail.lootContainers || []) {
      const name = lc.lootContainer?.name || 'Loot';
      // 物资箱（保险箱/银行保险箱…）带上楼层：楼多的图里"这个保险箱在几楼"是刚需
      const pos = lc.position || {};
      push('loot:' + (lc.lootContainer?.normalizedName || name), pos.x, pos.z, pos.y, `Container: ${name}`, { color: '#facc15', shortLabel: name, floorText: this.#floorText({ x: pos.x, z: pos.z, y: pos.y }) });
    }
    for (const lc of detail.lootLoose || []) {
      const q = p(lc.position);
      if (!q) continue;
      push('loose', q.x, q.z, q.y, `Loose loot${lc.highValue ? ' ★ high value' : ''}`, { color: lc.highValue ? '#fde047' : '#facc15', highValue: !!lc.highValue });
    }
    for (const w of detail.stationaryWeapons || []) push('weapon', w.position.x, w.position.z, w.position.y, `Mounted weapon: ${w.stationaryWeapon?.name}`, { shortLabel: w.stationaryWeapon?.name });
    // BTR 站点（1.1.5.0 灯塔/森林/街区新增；字段为扁平的 x/y/z）
    for (const b of detail.btrStops || []) {
      const q = p(b.position) || p(b);
      if (q) push('btrStop', q.x, q.z, q.y, `BTR stop: ${b.name || b.id}`, { shortLabel: b.name || 'BTR stops', btrId: b.id });
    }
    // 赛季文件刷点（版本活动：在地图上找赛季文件）
    for (const s of this.seasonDocs || []) {
      const t = (this.seasonTypes && this.seasonTypes[s.itemId]) || null;
      const type = t?.type || s.type || s.itemId;
      const zh = t?.name || type;
      const short = t?.shortName || type;
      push(`season:${type}`, s.x, s.z, s.y, `Season document: ${zh} (${num(s.x)}, ${num(s.y)}, ${num(s.z)})`, {
        shortLabel: short,
        seasonType: t || { type, name: zh, shortName: short, icon: `season_${type}.webp`, color: '#f59e0b' },
        seasonImage: s.image || null,
        seasonImageLocal: s.imageLocal || null,
        uuid: s.uuid,
        color: t?.color || '#f59e0b',
      });
    }
    for (const lb of detail.labels || []) {
      const [x, z] = lb.position;
      // 高度用上游给的高度区间算（以前写死 0，整张图的地名全被当成地面层）
      // 室内/户外分成两组：顶栏"商场店名"开关只关室内那批（见 isUpperLabel）
      push(isUpperLabel(lb) ? 'labelUpper' : 'label', x, z, labelHeight(lb), lb.text, { color: 'rgba(255,255,255,0.75)', size: 'label' });
    }
    this.markerCounts = counts;
    // 每个组在地图上实际用到哪些图标（图例按这个显示，保证"地图上看到的图标图例里都有"：
    // 出生点分 PMC/Scav、Boss 每个头目一张、散落物资分高价值……）
    const iconCounts = {};
    for (const m of out) {
      const ic = this.#iconFor(m);
      if (!ic) continue;
      if (!iconCounts[m.group]) iconCounts[m.group] = new Map();
      iconCounts[m.group].set(ic, (iconCounts[m.group].get(ic) || 0) + 1);
    }
    this.markerIcons = iconCounts;
    return out;
  }

  /** Boss 分组的中文名（从已建好的标记里取，标记上带 shortLabel） */
  #bossLabelOf(key) {
    const hit = (this.markerCache || []).find((m) => m && m.group === key);
    return (hit && hit.shortLabel) || String(key).replace(/^boss:/, '') || 'Boss';
  }

  /** 图例要显示的图标（按出现次数排序，最多 3 个）；没有素材时退化成静态映射/圆点 */
  #legendIcons(key) {
    const m = this.markerIcons && this.markerIcons[key];
    const list = m ? [...m.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f) : [];
    if (list.length) return list.slice(0, 3);
    const one = this.#legendIcon(key);
    return one ? [one] : [];
  }

  /**
   * 图例：按大类分组，每组都有"批量显示/隐藏"的组开关；会写字的组还带 text=true
   * （组头据此显示 "Aa" 文字开关，见 LEGEND_TEXT_GROUPS）。
   * @returns {Array<{id:string,label:string,text:boolean,items:Array<{id:string,label:string,color?:string,count:number,icon?:string}>}>}
   */
  getLegend() {
    if (!this.detail) return [];
    if (!this.markerCache) this.markerCache = this.#buildMarkers();
    const counts = this.markerCounts || {};
    const entry = (key) => {
      const d = MARKER_GROUPS[key];
      if (!counts[key] || !d) return null;
      const icons = this.#legendIcons(key);
      return { id: key, label: d.label, color: d.color, count: counts[key], icon: icons[0] || null, icons };
    };
    const groups = [];

    // 0) 任务标记（玩家勾选的任务：区域 + 物品刷新点）—— 地图上画了就必须在图例里有
    // 只统计"真的会画出来"的那部分（被队友开关关掉的、或者合并后不可见的都不算）
    const drawn = (this.questItems || []).filter((it) => this.#questVisible(it));
    const questZones = drawn.reduce((n, it) => n + (it.zones || []).length, 0);
    const questSpots = drawn.reduce((n, it) => n + (it.spots || []).length, 0);
    const questItems = [
      { id: 'quest:zone', label: 'Quest areas', count: questZones, swatch: 'zone', color: '#f59e0b' },
      { id: 'quest:spot', label: 'Quest item spawns', count: questSpots, swatch: 'spot', color: '#f59e0b' },
    ];
    // 每个已勾选任务的任务名称也列在图例里（用户要求"放在任务标记一栏下头"）：
    // 作为组的 names 附加字段，**不进 items** —— items 那批带开关/计数/「→」按钮，
    // 任务名只是说明文字，不引入一套"按任务隐藏"的新机制，也不干扰组头的全选统计。
    for (const it of drawn) {
    }
    groups.push({ id: 'g-quest', label: 'Quest markers', items: questItems });

    // 0b) 玩家 · 轨迹
    groups.push({
      id: 'g-player',
      label: 'Player · trail',
      items: [
        { id: 'player', label: 'Player position', count: this.player ? 1 : 0, swatch: 'player', color: '#22d3ee' },
        { id: 'trail', label: 'Trail', count: (this.trail || []).length, swatch: 'trail', color: '#22d3ee' },
      ],
    });

    // 0c) 手动标注（画笔/路径/箭头/圆/矩形）
    groups.push({
      id: 'g-anno',
      label: 'Drawings',
      items: [{ id: 'anno', label: 'My drawings', count: (this.annos || []).length, swatch: 'pen', color: '#f87171' }],
    });

    // 1) 撤离 · 转移 · 交通（BTR 站点也是载具上下车点）
    groups.push({
      id: 'g-extract', label: 'Extracts · transits · transport',
      items: ['extract_pmc', 'extract_scav', 'extract_shared', 'transit', 'btrStop'].map(entry).filter(Boolean),
    });
    // 2) Boss · 出生点（威胁分布）—— **一个 BOSS 一行**（用户 2026-11-21：
    //    「把每个 BOSS 单独做成图例，邪教徒、游荡者什么的都分开」）。
    //    按数量从多到少排，方便一眼看出这张图谁最活跃。
    const bossItems = [];
    for (const key of Object.keys(counts)) {
      if (!key.startsWith('boss:')) continue;
      const icons = this.#legendIcons(key);
      bossItems.push({
        id: key, label: this.#bossLabelOf(key), color: bossGroupColor(key),
        count: counts[key], icon: icons[0] || null, icons,
      });
    }
    bossItems.sort((a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label), 'en'));
    // 同图去重：哈希会撞（海岸线的 Knight 和守军），两个 BOSS 同色比没颜色更糟
    const bossColors = bossLegendColors(bossItems.map((x) => x.id));
    for (const it of bossItems) it.color = bossColors.get(it.id) || it.color;
    groups.push({
      id: 'g-threat', label: 'Bosses · spawns',
      items: [...bossItems, ...['boss', 'spawn_pmc', 'spawn_scav', 'spawn_all'].map(entry).filter(Boolean)],
    });
    // 3) 钥匙锁 · 开关（开门/机关）
    groups.push({
      id: 'g-access', label: 'Locks · switches',
      items: ['lock', 'switch'].map(entry).filter(Boolean),
    });
    // 4) 危险 · 固定武器
    groups.push({
      id: 'g-hazard', label: 'Hazards · mounted weapons',
      items: ['hazard', 'weapon'].map(entry).filter(Boolean),
    });

    // 5) 赛季文件刷点（版本活动找东西，按文件类型分开开关）
    const season = [];
    for (const key of Object.keys(counts)) {
      if (!key.startsWith('season:')) continue;
      const type = key.slice(7);
      const meta = Object.values(this.seasonTypes || {}).find((t) => t && t.type === type) || null;
      const icons = this.#legendIcons(key);
      season.push({
        id: key,
        label: meta?.name || type,
        shortLabel: meta?.shortName || type,
        icon: icons[0] || meta?.icon || `season_${type}.webp`,
        icons: icons.length ? icons : [meta?.icon || `season_${type}.webp`],
        color: meta?.color || '#f59e0b',
        count: counts[key],
      });
    }
    if (season.length) {
      const order = Object.values(this.seasonTypes || {}).map((t) => t.type);
      season.sort((a, b) => order.indexOf(a.id.slice(7)) - order.indexOf(b.id.slice(7)));
      groups.push({
        id: 'g-season',
        label: `Season documents${this.seasonNo ? ` (season ${this.seasonNo})` : ''}`,
        items: season,
      });
    }

    // 6) 物资箱 · 散落物资
    const loot = [];
    for (const key of Object.keys(counts)) {
      if (!key.startsWith('loot:')) continue;
      const name = key.slice(5);
      const icons = this.#legendIcons(key);
      loot.push({ id: key, label: this.#zhLootName(name), color: '#facc15', count: counts[key], icon: icons[0] || null, icons });
    }
    const loose = entry('loose');
    if (loose) loot.push(loose);
    if (loot.length) groups.push({ id: 'g-loot', label: 'Containers · loose loot', items: loot });

    // 7) 地名（户外 + 室内；室内那行只在真有室内地名时才出现 —— entry 计数为 0 会返回 null）
    groups.push({ id: 'g-label', label: 'Place names', items: ['label', 'labelUpper'].map(entry).filter(Boolean) });

    // text：这一大类在地图上到底写不写字（只有会写字的组头才给 "Aa" 开关，别给点了没反应的控件）
    return groups.filter((g) => g.items.length > 0).map((g) => ({ ...g, text: LEGEND_TEXT_GROUPS.has(g.id) }));
  }

  #zhLootName(raw) {
    const map = {
      safe: 'Safe', 'bank-safe': 'Bank safe', jacket: 'Jacket', 'dead-scav': 'Scav body', 'dead-civilian': 'Civilian body',
      drawer: 'Drawer', 'duffle-bag': 'Duffle bag', 'medbag-smu06': 'Medbag SMU06', medcase: 'Medcase', crate: 'Crate',
      'weapon-box': 'Weapon box', toolbox: 'Toolbox', 'plastic-suitcase': 'Plastic suitcase', 'cash-register': 'Cash register',
      'grenade-box': 'Grenade box', 'pc-block': 'PC block', 'buried-barrel-cache': 'Buried barrel cache', 'ground-cache': 'Ground cache',
      'wooden-crate': 'Wooden crate', 'wooden-ammo-box': 'Wooden ammo box', 'pmc-body': 'PMC body', 'technical-supply-crate': 'Technical supply crate',
      'medical-supply-crate': 'Medical supply crate', 'ration-supply-crate': 'Ration supply crate', 'metal-crate': 'Metal crate', 'safe-2': 'Safe',
      'rusty-box': 'Rusty box', 'plastic-crate': 'Plastic crate', 'bodily-cache': 'Stash', 'сache': 'Buried barrel', 'medcase-2': 'Medcase',
    };
    const key = String(raw).toLowerCase().trim().replace(/\s+/g, '-');
    if (map[key] || map[String(raw).toLowerCase()]) return map[key] || map[String(raw).toLowerCase()];
    // unknown kebab-case ids ("civilian-body") -> "Civilian body"
    const plain = String(raw).replace(/[-_]+/g, ' ').trim();
    return /^[a-z0-9 ]+$/.test(plain) ? plain.charAt(0).toUpperCase() + plain.slice(1) : raw;
  }

  // ------------------------------------------------------------------ Sync
  getViewport() {
    return { cx: this.view.cx, cy: this.view.cy, scale: this.view.scale, rot: this.view.rot };
  }

  setViewport(vp) {
    if (!vp) return;
    this.view.cx = vp.cx; this.view.cy = vp.cy; this.view.scale = vp.scale; this.view.rot = vp.rot || 0;
    this.#renderTransform();
    this.#renderOverlay();
    // 这里**不**记倍率：自动缩放（按玩家位置算）、雷达按半径重设、定位到某点都走这条路径，
    // 记了就会把用户手动调的倍率覆盖掉（见 #zoomAt 里的注释）。
  }

  /**
   * 容器（地图根节点）尺寸变了：按**新尺寸**重算 viewBox 与世界变换，再重画覆盖层。
   *
   * 为什么必须做：底图 SVG 靠 viewBox 决定坐标系，覆盖层（标记/玩家/轨迹/标注）用的是
   * 屏幕像素坐标 —— 两者都是"渲染那一刻"按 getBoundingClientRect 算的。窗口变大后不重算，
   * 底图会被 preserveAspectRatio 整体缩放并居中、覆盖层却停在旧坐标，
   * 于是"地图背景与图例/标记错位"。连续 resize（拖边框）用 rAF 合并：一个尺寸只重画一次。
   */
  handleResize() {
    if (this._resizeRaf) return;
    this._resizeRaf = requestAnimationFrame(() => {
      this._resizeRaf = 0;
      if (!this.svg) return;
      this.#renderTransform();
      // 尺寸变化必须**立刻**重画：底图刚按新尺寸写完 viewBox，覆盖层要是等下一帧，
      // 中间会有一帧"底图已缩放、标记还在旧坐标"的错位（验收里表现为玩家标记偏在旧中心）。
      this.#renderOverlayNow();
    });
  }

  #emitView() {
    if (this.onViewChange) this.onViewChange(this.getViewport());
    // 不记倍率：拖动/跟随都会走到这里，缩放没变；变了也是程序算的，不是用户调的
  }

  /**
   * 把"用户手动调的倍率"记到这张图名下。
   *
   * **只有用户手势能调它**（#zoomAt：滚轮 / 双击 / 雷达转发的滚轮）。
   * 程序自己算出来的缩放（定位自动缩放、雷达按半径重设、定位到某点）一律不记 ——
   * 以前 setViewport / #emitView 也记，结果用户调好倍率、下一次定位就被自动值覆盖，
   * 重启后一看"记录又丢了"。
   *
   * 同步写、不防抖：滚轮一格一个事件，频率很低，没必要攒；
   * 而防抖会留下"调完马上关软件就丢"的窗口（用户反馈过）。
   */
  #rememberScale() {
    if (!this.scaleStore || !this.detail) return;
    const s = this.view.scale;
    if (!(s > 0) || s === this._scaleSaved) return;
    // 存之前先过一遍合理性：容器还没布局（宽高 0）时算出来的倍率、或者别的什么路径塞进来的
    // 极小值，一旦存下来就是"这张图永远打不开"。
    if (s < Math.max(0.02, (this.refScale || 0) * 0.4)) return;
    this._scaleSaved = s;
    const v = this.scaleStore.set(this.detail.id, s);
    this.#diag(`save ${this.detail.id} = ${v}`);
  }

  /** 诊断日志（进 userData/app.log）：记录类问题只能靠现场日志定位 */
  #diag(text) {
    try {
      if (typeof window !== 'undefined' && window.api && window.api.logToApp) {
        window.api.logToApp(`[scale] ${this.mini ? 'mini' : 'main'} ${text}`);
      }
    } catch { /* 日志失败不影响功能 */ }
  }

  getMapPixelBounds() { return this.px; }
  getProjection() { return this.proj; }
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------
function ns() { return 'http://www.w3.org/2000/svg'; }

/** 标注线宽钳制（1~20） */
/**
 * 一笔标注的 id：时间戳(36 进制) + 随机尾巴。
 * 房间联机靠它做增删同步与服务端的 owner 校验，所以必须稳定、且字符集安全
 * （服务端的 id 正则只放行 [A-Za-z0-9_-]，长度 ≤40）。
 */
/**
 * 雷达边缘指示：把圆外的点按**同样的方位**拉到半径 R 的圆边上。
 *
 * 雷达（圆形小地图）是固定显示半径的，队友跑出范围后如果照原样画，
 * 标记就直接跑到窗口外面看不见了 —— 拉到边上并标出方位，才知道"人在哪个方向"。
 * 返回 {x, y, clamped, bearing}，bearing 是屏幕坐标系下的方位角（度）。
 */
export function clampToRadar(sx, sy, cx, cy, R) {
  const dx = sx - cx;
  const dy = sy - cy;
  const d = Math.hypot(dx, dy);
  const bearing = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (!Number.isFinite(d) || d <= R || d === 0) return { x: sx, y: sy, clamped: false, bearing };
  const k = R / d;
  return { x: cx + dx * k, y: cy + dy * k, clamped: true, bearing };
}

export function makeAnnoId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function clampAnnoWidth(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(20, Math.round(n)));
}

/**
 * 雷达（圆形小地图）上显示标注的三种模式：
 *   off  = 不显示；mine = 只显示我画的；all = 我的 + 队友的（默认）
 */
export const MINI_ANNO_MODES = ['off', 'mine', 'all'];

/** 位置比较精度（米）：小于它就算"同一次定位"（浮点噪声，不是真的挪动了） */
export const POS_EPS = 0.001;

/**
 * 新的一次定位到了：要不要把视野偏移归零（让玩家回到圆心）？
 *
 * 为什么需要这个：Ctrl + 拖动可以平移圆盘里的地图（"往旁边多看两眼"），
 * 那个偏移会一直留着 —— 于是之后再按截图键定位，玩家就停在偏心位置、不再回中
 * （用户报的"雷达拖动后再定位没自动居中"）。
 * 平移只是临时的查看，**新的一次定位理应重新居中**（前提是「定位后自动居中」开着）。
 *
 * 只有"位置真的变了"才算新定位：状态推送很频繁（拖动窗口、切图例、改设置都会推），
 * 那种情况下不能把用户刚平移出来的视野又拉回去。
 */
export function shouldRecenterOnPosition(prev, next, autoCenter) {
  if (autoCenter === false) return false;   // 用户明确关掉了"定位后自动居中"
  if (!next) return false;
  if (!prev) return true;                   // 第一次定位：必须居中
  return Math.abs(next.x - prev.x) > POS_EPS || Math.abs(next.z - prev.z) > POS_EPS;
}

/**
 * 这次状态推送是不是「新的一次定位」？决定要不要把 Ctrl 平移出来的视野偏移归零。
 *
 * 主进程每处理一张**新截图**都会刷新 state.positionAt —— 哪怕你站着没动、坐标一模一样。
 * 所以以它为准：只比坐标的话，「拖动雷达之后在原地再按一次截图键」会被当成普通状态推送，
 * 偏移不归零、玩家停在偏心位置（用户报的那条）。反过来，拖动窗口 / 切图例 / 改设置推的是
 * 同一份 positionAt，不会把刚平移出来的视野拉回去。
 *
 * positionAt 缺失时（老主进程 / 单测构造的状态）退回坐标比较。
 *
 * @param {number|null} prevAt 上一次的 positionAt
 * @param {number|null} nextAt 本次的 positionAt
 * @param {object|null} prevPos 上一次的玩家位置
 * @param {object|null} nextPos 本次的玩家位置
 * @param {boolean} autoCenter 「定位后自动居中」是否开着
 */
export function isNewLocation(prevAt, nextAt, prevPos, nextPos, autoCenter) {
  if (autoCenter === false) return false;   // 开关关着：任何推送都不抢视野
  const at = Number(nextAt);
  if (nextAt != null && Number.isFinite(at)) {
    const was = Number(prevAt);
    if (prevAt == null || !Number.isFinite(was)) return true; // 第一次定位
    return at !== was;                                      // 新截图 -> 新事件（坐标是否变都算）
  }
  return shouldRecenterOnPosition(prevPos, nextPos, autoCenter);
}

/** 归一化雷达标注模式：认不出来的一律回默认 'all'（老配置里没这个字段） */
export function normalizeMiniAnnoMode(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return MINI_ANNO_MODES.includes(s) ? s : 'all';
}

/**
 * 雷达实际要画的两组标注（自己的 / 队友的）。
 * 非数组一律当空处理（广播里的 room 快照可能缺字段）。
 */
export function filterAnnosForMini(mode, myAnnos, peerAnnos) {
  const mine = Array.isArray(myAnnos) ? myAnnos : [];
  const peers = Array.isArray(peerAnnos) ? peerAnnos : [];
  const m = normalizeMiniAnnoMode(mode);
  if (m === 'off') return { mine: [], peers: [] };
  if (m === 'mine') return { mine, peers: [] };
  return { mine, peers };
}

/**
 * 椭圆：拖拽的两个对角点 = 外接矩形的对角，椭圆内接其中（QQ 截图那种画法）。
 * 世界坐标里算（投影是"旋转 + 等比缩放"，所以世界轴对齐的包围盒采样成多边形再投影，
 * 在任何 coordinateRotation 下都能正确画出椭圆）。
 */
export function annoEllipseFromCorners(a, b) {
  const p = a || { x: 0, z: 0 };
  const q = b || p;
  return {
    cx: (p.x + q.x) / 2,
    cz: (p.z + q.z) / 2,
    rx: Math.abs(q.x - p.x) / 2,
    rz: Math.abs(q.z - p.z) / 2,
  };
}

/**
 * Shift 约束：把对角点补成**正方形**包围盒（画出来就是正圆）。
 * 取两条边里较长的那条当边长，方向沿用原来的拖拽方向。
 */
export function squareCorner(a, b) {
  const p = a || { x: 0, z: 0 };
  const q = b || p;
  const side = Math.max(Math.abs(q.x - p.x), Math.abs(q.z - p.z));
  const sx = q.x - p.x < 0 ? -1 : 1;
  const sz = q.z - p.z < 0 ? -1 : 1;
  return { x: p.x + sx * side, z: p.z + sz * side };
}

/** 点到线段的距离（橡皮命中判定用） */
export function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** 点到折线/多边形边界的最小距离 */
export function polylineHitDistance(points, x, y, closed = false) {
  let best = Infinity;
  for (let i = 1; i < points.length; i++) {
    best = Math.min(best, distToSegment(x, y, points[i - 1].x, points[i - 1].y, points[i].x, points[i].y));
  }
  if (closed && points.length > 2) {
    const a = points[points.length - 1];
    const b = points[0];
    best = Math.min(best, distToSegment(x, y, a.x, a.y, b.x, b.y));
  }
  return best;
}

/** 点是否在多边形内（射线法；椭圆/矩形的"内部也算命中"用） */
export function pointInPolygon(points, x, y) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i].x;
    const yi = points[i].y;
    const xj = points[j].x;
    const yj = points[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * `meters` 米的世界距离在 scale=1 时对应多少屏幕像素（用于"半径 N 米铺满视口"的换算）。
 * 必须用屏幕距离（hypot）而不是单看 x/y 分量：像工厂这种 coordinateRotation=90° 的地图，
 * +x 的世界偏移只体现在屏幕 y 上，只看 x 分量会得到 0（缩放直接失控）。
 */
export function metersToScreen(proj, x, z, meters = 1) {
  const p0 = proj.project(x, z);
  const p1 = proj.project(x + meters, z);
  const p2 = proj.project(x, z + meters);
  const d1 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  const d2 = Math.hypot(p2.x - p0.x, p2.y - p0.y);
  return Math.max(d1, d2);
}

/** 坐标格式化（tooltip 用，避免 -0.00 之类） */
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(1) : '-';
}

function titleNode(text) {
  const t = document.createElementNS(ns(), 'title');
  t.textContent = String(text);
  return t;
}

/** 文本截断（小地图标签要短，避免药丸太宽糊住地图） */
function shortText(text, max) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * 地名（detail.labels）的参考高度。
 *
 * 上游每条地名都带一个高度区间 [bottom, top]（游戏单位），取中点当参考高度：
 *   立交桥 25..33   -> 29   落在「2nd Floor」(25~34)  —— IDEA / Goshan / OLI 这些店
 *   立交桥 34..999  -> 516  落在「3rd Floor」(34~1000) —— 三楼的美食广场/服装店
 *   立交桥 -1000..24-> -488 不命中任何层 = 基础层（车库 A~D、Scav 营地）
 *
 * 以前这里写死 0，等于把整张图的地名都当成地面层：立交桥 77 条里 63 条被归错，
 * 切到二层时地名全被标成"不在当前楼层"。
 *
 * 缺字段的老数据退回 0（和以前行为一致，不会把没高度信息的图改坏）。
 */
function labelHeight(lb) {
  const b = Number(lb && lb.bottom);
  const t = Number(lb && lb.top);
  if (!Number.isFinite(b) || !Number.isFinite(t)) return 0;
  return (Math.min(b, t) + Math.max(b, t)) / 2;
}

/**
 * 这条地名算不算"室内"（立交桥商场里的店名、工厂/实验室楼上的办公室…）。
 *
 * 判据就是上面 labelHeight() 的那个参考高度，不猜名字：比地面高一层以上算室内。
 *   立交桥 2 层 29 / 3 层 517  -> 63 条，全是店铺（IDEA / Goshan / OLI / Mantis…）
 *   立交桥 基础层 5 / -488    -> 14 条，全是户外（车库 A~D、发电站、破墙、坡道…）
 *   工厂 5000 / 实验室 502    -> 办公楼、红卡、会议室这类房间名
 * 25 是上游 2 层的下沿（25~34），取它当下限。实测 13 张有地名的图里，只有
 * 立交桥(63)/实验室(12)/工厂(10)/中心区(2) 命中，其余全是 0（不会多出开关）。
 */
export const UPPER_LABEL_MIN_HEIGHT = 25;
export function isUpperLabel(lb) {
  return labelHeight(lb) >= UPPER_LABEL_MIN_HEIGHT;
}

function textWidth(text, fs) {
  let w = 0;
  for (const ch of String(text)) w += ch.charCodeAt(0) > 255 ? fs : fs * 0.55;
  return Math.max(fs, w);
}

/** 图标下方的中文名标签（深色药丸） */
function labelPill(text, iconSize, fs) {
  const w = textWidth(text, fs);
  const g = document.createElementNS(ns(), 'g');
  const rect = document.createElementNS(ns(), 'rect');
  rect.setAttribute('x', String(-w / 2 - 4));
  rect.setAttribute('y', String(iconSize / 2 + 1));
  rect.setAttribute('width', String(w + 8));
  rect.setAttribute('height', String(fs + 6));
  rect.setAttribute('rx', '3');
  rect.setAttribute('fill', 'rgba(8,11,16,0.82)');
  rect.setAttribute('stroke', 'rgba(255,255,255,0.22)');
  const textEl = document.createElementNS(ns(), 'text');
  textEl.setAttribute('x', '0');
  textEl.setAttribute('y', String(iconSize / 2 + fs + 3.5));
  textEl.setAttribute('text-anchor', 'middle');
  textEl.setAttribute('font-size', String(fs));
  textEl.setAttribute('font-weight', '600');
  textEl.setAttribute('fill', '#ffffff');
  textEl.textContent = String(text);
  g.appendChild(rect);
  g.appendChild(textEl);
  return g;
}

// 与主进程 projection.js 相同实现（渲染层独立副本，避免跨进程依赖）
/**
 * 把一张图的 boss 刷新区解析成「一个区域一个点」。
 *
 * 为什么需要它（用户 2026-11-20 报「海岸线 Sanitar 位置不对」）：
 *  1. `spawnLocations[].spawnKey` 常带 `daily-boss:` 前缀，而 `spawns[].zoneName` 有的带有的不带，
 *     精确匹配直接 miss —— 实测 141 个刷新点里 114 个因此一个都没画出来（Sanitar 的「码头」就丢了）；
 *  2. 一个 zone 有十几到几十个点，原来 `zones.set(zoneName, position)` 是**最后一个点胜出**，
 *     等于随便挑一个当代表。ZoneGreenHouses 最后两个点在世界坐标 (-632,-240)/(-655,-164)，
 *     离真正的温室 600 多米，标记就被画到东北角了。
 *
 * 现在的规则：zone 先按**普通出生点**（player/bot）定位 —— 它们才是这个区域实际在哪儿；
 * `categories:["boss"]` 的那批点只在该区域没有普通出生点时兜底（两批点经常对不上：
 * 海岸线 `daily-boss:ZoneMeteoStation` 全在东侧 x≈+450，而气象站本身在西侧 x≈-450，
 * wiki 的区域也在西侧）。取点时按最大簇算质心，见 bossSpawnPoint。
 *
 * @param {object} detail maps-dump 的 map.detail
 * @returns {Array<{boss:object, locName:string, pos:{x:number,y:number,z:number}, chance:number|null}>}
 */
export function resolveBossSpawns(detail) {
  const out = [];
  if (!detail) return out;
  // **优先用精确点位**（detail.bossPoints ← data/boss-points.json，2026-11-29）：
  // 上游只给 zone 名，坐标靠 detail.spawns 里同名 zone 的中心点估算，一个 zone 几十米宽，
  // 画出来就是"大概那一片"。用户 2026-11-29 报「Reshala 刷新点还是错的」就是这个原因。
  // 这份点位是 eftarkov.com 每个 marker 的实际坐标，已反算成游戏坐标（13 张图全部落在 bounds 内）。
  if (Array.isArray(detail.bossPoints) && detail.bossPoints.length) {
    const metaByName = new Map();
    for (const b of detail.bosses || []) {
      const n = (b.boss && (b.boss.normalizedName || b.boss.name)) || '';
      if (n) metaByName.set(String(n).toLowerCase(), b);
    }
    const seen = new Set();
    for (const p of detail.bossPoints) {
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) continue;
      const key = `${Math.round(p.x)},${Math.round(p.z)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const meta = metaByName.get(String(p.name || '').toLowerCase()) || null;
      out.push({
        boss: meta ? meta.boss : { name: p.name, normalizedName: String(p.name || '').toLowerCase() },
        locName: p.name || null,
        pos: { x: p.x, z: p.z },
        chance: meta && meta.spawnChance != null ? meta.spawnChance : null,
        cultistWarriors: 0,
        nightOnly: false,
        floor: p.floor || null,
      });
    }
    return out;
  }
  if (!Array.isArray(detail.bosses) || !detail.bosses.length) return out;
  const zones = new Map();
  for (const s of detail.spawns || []) {
    const key = bossZoneKey(s.zoneName);
    if (!key) continue;
    if (!zones.has(key)) zones.set(key, { boss: [], all: [] });
    const z = zones.get(key);
    z.all.push(s.position);
    if ((s.categories || []).includes('boss')) z.boss.push(s.position);
  }
  for (const b of detail.bosses) {
    // 同一坐标只画一次：上游偶尔会把同一个 zone 重复列在 spawnLocations 里。
    const seen = new Set();
    for (const loc of b.spawnLocations || []) {
      const z = zones.get(bossZoneKey(loc.spawnKey)) || zones.get(bossZoneKey(loc.name));
      if (!z) continue;
      const pos = zonePoint(z);
      if (!pos) continue;
      const dedupe = `${Math.round(pos.x)},${Math.round(pos.z)}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      const chance = loc.chance ?? b.spawnChance;
      // 邪教徒战士（sectantWarrior）是祭司的 escort，数据里只有数量、没有独立坐标，
      // 它跟祭司在同一个 zone 刷新。把战士数量带下去，界面上就能写明
      // "这里蹲着祭司 + N 战士"，不用编一套假坐标（用户 2026-11-25 要的"战士蹲守点"）。
      const warriors = (b.escorts || [])
        .filter((e) => /sectantWarrior|cultist-warrior/i.test((e.boss && (e.boss.id || e.boss.normalizedName)) || ''))
        .map((e) => (e.amount || []).reduce((mx, a) => Math.max(mx, Number(a.count) || 0), 0))
        .reduce((a, b2) => a + b2, 0);
      out.push({
        boss: b.boss, locName: loc.name, pos, chance: chance == null ? null : chance,
        cultistWarriors: warriors || 0,
        // 工厂邪教徒只在夜间刷（用户 2026-11-25）：这类据点标"限定夜间"，免得白天白跑一趟。
        nightOnly: !!b.nightOnly || /night|夜间/i.test(String(loc.name || '')),
      });
    }
  }
  return out;
}

/**
 * 一个 zone 的代表点。
 *
 * `categories:["boss"]` 的点（`daily-boss:` 命名空间）是「boss 实际刷在哪」的直接信息，
 * 有就用它；但上游这批点有时整体串到别的区域（海岸线 `daily-boss:ZoneMeteoStation` 全在东侧
 * x≈+450，而气象站本身在西侧 x≈-450），所以再加一道保险：**和普通出生点差太远就不用**。
 * 阈值 200 米 —— 海关 Stronghold 两批点差 96 米（都在修车间/要塞那一带，算同一区域，
 * 用 boss 点更准）；气象站差 950 米（明显串了，退回普通点）。
 */
function zonePoint(z) {
  const normal = bossSpawnPoint(z.all.filter((p) => !z.boss.includes(p)));
  const boss = bossSpawnPoint(z.boss);
  if (boss && normal) {
    const far = Math.hypot(boss.x - normal.x, boss.z - normal.z) > 200;
    return far ? normal : boss;
  }
  return boss || normal;
}

/**
 * 刷新区名字归一：上游从 2026-11-17 起给 BOSS 刷新区加了 `daily-boss:` 命名空间前缀，
 * 但 **同一张图里两种写法混着出现**（`spawnLocations[].spawnKey` 带前缀，
 * `spawns[].zoneName` 有的带有的不带）。不剥前缀就精确匹配不上 ——
 * 实测 141 个刷新点里有 114 个因此一个都没画出来（Sanitar 的「码头」就是这么丢的）。
 */
export function bossZoneKey(raw) {
  return String(raw == null ? '' : raw).replace(/^daily-boss:/i, '').trim();
}

/**
 * 一个刷新区的代表点：取**最大簇的质心**，不是"随便挑一个点"。
 *
 * 一个 zone 动辄十几到几十个点（实验室地下室 45 个、Sanitar 温室 19 个），
 * 直接拿数组最后一个会踩到离群点：海岸线 `daily-boss:ZoneGreenHouses` 的最后两个点
 * 在世界坐标 (-632,-240)/(-655,-164)，离真正的温室 600 多米，标记就被画到东北角了。
 *
 * 做法：按「距离 ≤ 60 米」做连通聚类（单链接），取点数最多的那一簇的质心。
 * 不能用"离质心多远就剔掉"那种做法 —— 离群点占三分之一时，中位距离本身就被拉大了，
 * 阈值跟着失效（实测 6 个点里 2 个在 600 米外，按中位数×3 算出来的阈值是 897 米）。
 *
 * @param {Array<{x:number,y:number,z:number}>} points
 * @returns {{x:number,y:number,z:number}|null}
 */
export function bossSpawnPoint(points, clusterMeters = 60) {
  if (!Array.isArray(points) || !points.length) return null;
  const mean = (list) => ({
    x: list.reduce((s, p) => s + p.x, 0) / list.length,
    y: list.reduce((s, p) => s + (Number(p.y) || 0), 0) / list.length,
    z: list.reduce((s, p) => s + p.z, 0) / list.length,
  });
  if (points.length === 1) return mean(points);
  const n = points.length;
  const seen = new Array(n).fill(false);
  let best = null;
  for (let i = 0; i < n; i++) {
    if (seen[i]) continue;
    const stack = [i];
    seen[i] = true;
    const group = [];
    while (stack.length) {
      const k = stack.pop();
      group.push(points[k]);
      for (let j = 0; j < n; j++) {
        if (seen[j]) continue;
        if (Math.hypot(points[k].x - points[j].x, points[k].z - points[j].z) <= clusterMeters) {
          seen[j] = true;
          stack.push(j);
        }
      }
    }
    if (!best || group.length > best.length) best = group;
  }
  return mean(best || points);
}

export function makeProjection(detail) {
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

export function mapPixelBounds(detail, proj, scale = 1) {
  const p = proj || makeProjection(detail);
  const [c1, c2] = detail.bounds;
  const pts = [
    p.project(c1[0], c1[1]), p.project(c1[0], c2[1]),
    p.project(c2[0], c1[1]), p.project(c2[0], c2[1]),
  ];
  const xs = pts.map((q) => q.x * scale), ys = pts.map((q) => q.y * scale);
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

/**
 * 计算瓦片底图的地图落位。
 *
 * 复刻原站：
 *   zoom  = min(maxZoom, max(minZoom, 3))   —— 固定 3，所以磁盘上只有 8×8 一层
 *   scale = 2^zoom
 *   像素范围（缩放后）用投影算，画布按需裁到 [minX, maxX] × [minY, maxY]
 *   瓦片 (x, y) 画在 (x*tileSize - minX, y*tileSize - minY)
 *
 * 换算回"地图像素空间"（世界坐标投影后、未乘 scale 的那个空间，和 SVG 底图同一套）
 * 之后，瓦片 (x, y) 的左上角就正好是 (x*tileSize/scale, y*tileSize/scale)，
 * 边长 tileSize/scale —— 与原点的 minX/minY 无关。
 */
export function satelliteLayout(detail, proj) {
  if (!detail || !detail.tilePath || !detail.transform || !detail.bounds) return null;
  const tileSize = Number(detail.tileSize) || DEFAULT_TILE_SIZE;
  const minZoom = Number.isFinite(Number(detail.minZoom)) ? Number(detail.minZoom) : SATELLITE_ZOOM;
  const maxZoom = Number.isFinite(Number(detail.maxZoom)) ? Number(detail.maxZoom) : SATELLITE_ZOOM;
  const zoom = Math.min(maxZoom, Math.max(minZoom, SATELLITE_ZOOM));
  const scale = 2 ** zoom;
  const px = mapPixelBounds(detail, proj, scale);
  const last = scale - 1;
  const x0 = Math.max(0, Math.floor(px.minX / tileSize));
  const x1 = Math.min(last, Math.floor((px.maxX - 1) / tileSize));
  const y0 = Math.max(0, Math.floor(px.minY / tileSize));
  const y1 = Math.min(last, Math.floor((px.maxY - 1) / tileSize));
  if (!(x1 >= x0) || !(y1 >= y0)) return null;
  return { zoom, scale, tileSize, step: tileSize / scale, x0, x1, y0, y1 };
}

function headingAngle(detail, quat, proj) {
  if (!detail || !quat || quat.length < 4) return null;
  const [q0, q1, q2, q3] = quat; // x,y,z,w
  const yawDeg = (Math.atan2(2 * (q3 * q1 + q0 * q2), 1 - 2 * (q2 * q2 + q1 * q1)) * 180) / Math.PI;
  return { yawDeg, screenAngleDeg: headingScreenAngle(detail, yawDeg, proj) };
}

/**
 * 朝向角（度）-> 屏幕上的箭头角度。
 * 地图有 coordinateRotation 和 y 轴翻转，所以必须拿"一个单位向量投影后的方向"来算，
 * 不能直接把角度拿来用（否则工厂/立交桥这种图箭头会转错）。
 * 队友的朝向是主进程按同一套四元数公式算出来的角度，所以两者共用这一个函数。
 */
function headingScreenAngle(detail, yawDeg, proj) {
  if (!detail || !Number.isFinite(Number(yawDeg))) return 0;
  const rad = (Number(yawDeg) * Math.PI) / 180;
  const dx = Math.sin(rad), dz = Math.cos(rad);
  const p = proj || makeProjection(detail);
  const a = p.project(0, 0), b = p.project(dx, dz);
  return (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
}
