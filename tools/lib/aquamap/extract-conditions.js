'use strict';

/**
 * 撤离点条件标注（纯数据加工，不碰 DOM / 窗口，方便单测）。
 *
 * 用户需求：「对于需要条件的撤离点，加上撤离条件，比如储备站的 D-2 需要拉闸」。
 * 上游数据（kaedeori 站台 / tarkov.dev，同源）里 extracts 几乎不带条件：
 * switches 全空、没有 requirements，只有 3 条孤例的 conditions 字符串。
 * 所以条件来自三层，叠加成每条撤离点的 condition（完整句）+ conditionShort（短标签）：
 *
 *   A. 上游已有的 conditions 字符串（实验室疫区 2 条、灯塔载具 1 条）
 *   B. data/extract-conditions.json 人工核对表（wiki 核对，fetch:data 不会覆盖）
 *   C. 数据驱动推导：switches / transferItem / 名字里的 信号弹 / 合作 / 载具 / 装甲列车
 *
 * 优先级：B 整条覆盖（人工核对的写法最准）；否则 A + C 叠加
 * （text 用「；」连接，short 用「+」连接）。都没有就不标注。
 *
 * 渲染端约定（renderer/common/map-view.js / renderer/map.js）：
 *   - 地图标签写 shortLabel = "点名 · conditionShort"（一眼能看到"这条要拉闸"）；
 *   - 悬浮提示在点名后追加完整 condition；
 *   - 点击信息卡单独一行「撤离条件」。
 */

const fs = require('fs');
const path = require('path');

const CONDITIONS_FILE = 'extract-conditions.json';

// **信号棒撤离**（玩家自己朝天打绿色信号弹）：名字里带"信号弹"的那几个点。
// 短标签统一「需信号弹」（原来叫「绿信号弹」，跟人工表里的「绿烟」「需绿烟」混着用）。
// 注意跟下面「地图自己冒绿烟」那类是两回事，别写混（用户专门纠正过）。
// 2026-11-17 用户："把所有的撤离点在狙击区内注意狙击手换成右下角变成可通行即可撤离"，
// 随后补充："右下角的**信号弹发射区域**变成可通行，**只有信号弹撤离才会出现，绿烟随机撤离点不会**"。
// 所以「右下角可通行」只给信号弹类用，而且要说清是"信号弹发射区域"那个提示变了。
// Web fork: English text, and English name markers ("(Flare)", "(Co-op)", "Armored Train", "V-Ex")
// instead of the Chinese ones (信号弹 / 合作 / 装甲列车 / 载具) upstream matches on.
const FLARE_TEXT = 'Fire a green flare (RSP-30 or green 26x75mm) straight up inside the flare zone; it won\'t open if it isn\'t high enough. One flare opens it for the whole group. When the "flare zone" prompt at the bottom right changes to "available" you can extract';
const FLARE_SHORT = 'Needs flare';
const COOP_TEXT = 'Needs one PMC and one Scav extracting together (co-op extract)';
const COOP_SHORT = 'Co-op';
const VEHICLE_TEXT = 'Vehicle extract: the vehicle must arrive and you pay a fee; it doesn\'t appear every raid. Once paid, the prompt at the bottom right changes to "available" and you can leave';
const VEHICLE_SHORT = 'Vehicle';
const TRAIN_TEXT = 'Wait for the armored train (it stays about 7 minutes after its horn; one more horn 1 minute before it leaves)';
const TRAIN_SHORT = 'Train arrival';

const isCurrency = (name) => /rouble|euro|dollar|卢布|欧元|美元/i.test(String(name || ''));

/**
 * 数据驱动推导（C 层）。返回 [{ text, short? }]，可能为空数组。
 * @param {object} e detail.extracts 里的一条
 */
function deriveParts(e) {
  const parts = [];
  // 上游已有的条件字符串（实验室疫区 / 灯塔载具）
  if (e.conditions && String(e.conditions).trim()) {
    parts.push({ text: String(e.conditions).trim(), short: '' });
  }
  // 「不保证每局可用」：条件文本或撤离点名里提到这类说法就单独挂一个"随机"短标签
  // （用户 2026-11-16："记得标注随机撤离点的条件"）。
  // 典型例子：灯塔载具那条上游就写着"车辆并非每局出现"。
  const hay = `${String(e.name || '')} ${String(e.conditions || '')}`;
  if (/not (?:every|always)|random|chance|sometimes|may not/i.test(hay)) {
    parts.push({ text: '', short: 'Random', random: true });
  }
  // 场景开关（实验室电梯、海关 ZB-013 这类；储备站 D-2/密闭门上游是空的，走人工表）
  const swNames = (e.switches || []).map((s) => s && s.name).filter(Boolean);
  if (swNames.length) {
    const allButtons = swNames.every((n) => /button/i.test(n));
    parts.push(allButtons
      ? { text: `Press the buttons in order: ${swNames.join(' → ')}`, short: 'Buttons' }
      : { text: `Pull the switch first: ${swNames.join(', ')}`, short: 'Needs power' });
  }
  // 上交物品 / 支付货币（雷区地图、暗号纸条、载具付费、直升机欧元…）
  const it = e.transferItem && e.transferItem.item;
  if (it && (it.name || it.shortName)) {
    const count = e.transferItem.count || 1;
    if (isCurrency(it.name)) {
      parts.push({ text: `Pay ${Number(count).toLocaleString('en-US')} ${it.name || 'currency'}`, short: 'Paid' });
    } else {
      // 短标签留全 shortName（「立交桥地下」5 字比硬截 4 字的「立交桥地」可读），超长才截
      const raw = String(it.shortName || it.name);
      const shortName = raw.length > 12 ? raw.slice(0, 12) : raw;
      parts.push({ text: `Bring ${it.name || it.shortName} ×${count}`, short: `Needs ${shortName}` });
    }
  }
  // 名字里自带的关键词（上游数据没有结构化字段，名字本身就是约定）
  const name = String(e.name || '');
  if (/(flare)/i.test(name)) parts.push({ text: FLARE_TEXT, short: FLARE_SHORT });
  if (/co-?op/i.test(name)) parts.push({ text: COOP_TEXT, short: COOP_SHORT });
  if (/armored train/i.test(name)) parts.push({ text: TRAIN_TEXT, short: TRAIN_SHORT });
  if (/V-Ex|vehicle/i.test(name) || e.extractType === 'vehicle') parts.push({ text: VEHICLE_TEXT, short: VEHICLE_SHORT });
  return parts;
}

/**
 * 人工核对表（B 层）。entry 可以是对象，或数组（同名撤离点按 faction 区分，如海关老加油站）。
 * @returns {{text: string, short: string} | null}
 */
function curatedFor(e, table) {
  const entry = table && table.extracts && table.extracts[e.name];
  if (!entry) return null;
  const list = Array.isArray(entry) ? entry : [entry];
  const faction = String(e.faction || '').toLowerCase();
  const hit = list.find((x) => !x || (!x.faction && list.length === 1) || String(x.faction || '').toLowerCase() === faction)
    || list.find((x) => x && !x.faction)
    || null;
  if (!hit || (!hit.text && !hit.short)) return null;
  return {
    text: String(hit.text || '').trim(),
    short: String(hit.short || '').trim(),
    // 人工表可以标 random:true 表示"不保证每局都能用"（绿烟要有人放、载具不一定刷）
    random: hit.random === true,
  };
}

/**
 * 合并 parts -> { text, short }；short 全空时兜底「有条件」。
 */
function joinParts(parts) {
  const text = parts.map((p) => p.text).filter(Boolean).join('; ');
  let short = parts.map((p) => p.short).filter(Boolean).join(' + ');
  if (!short && text) short = 'Conditions';
  if (!text) return null;
  return { text, short, random: parts.some((p) => p.random === true) };
}

/**
 * 单条撤离点的最终条件（不含人工表时也能算，方便单测）。
 */
function deriveExtractCondition(e, table) {
  const curated = curatedFor(e, table);
  if (curated && curated.text) return curated;
  return joinParts(deriveParts(e));
}

/**
 * 把条件标注到 maps 里每一条撤离点身上（就地写 condition / conditionShort 字段）。
 * maps-dump 被抓取脚本覆盖也没关系：这个函数在 maps-data.load() 和 main 的协议层都会重跑。
 *
 * @param {Array} maps maps-dump.json 的 maps 数组
 * @param {string} dataRoot data 目录
 * @param {string|{maps:object}} [file] 表文件名（默认 extract-conditions.json）或已解析的对象
 * @returns {{applied: number, maps: string[], tableMissing: boolean}}
 */
function applyExtractConditions(maps, dataRoot, file = CONDITIONS_FILE) {
  const stat = { applied: 0, maps: [], tableMissing: false };
  let table = file;
  if (typeof file === 'string') {
    const p = path.isAbsolute(file) ? file : path.join(dataRoot, file);
    if (!fs.existsSync(p)) { stat.tableMissing = true; return stat; }
    try {
      table = JSON.parse(fs.readFileSync(p, 'utf-8'));
    } catch (err) {
      console.error('[extract-conditions] 条件表解析失败，已忽略:', err.message);
      stat.tableMissing = true;
      return stat;
    }
  }
  const byMap = (table && table.maps) || {};
  for (const m of maps || []) {
    const detail = m && m.detail;
    if (!detail || !Array.isArray(detail.extracts)) continue;
    // 人工表是可选的：没有条目的图也要走推导（实验室整张图的电梯/大门条件
    // 全靠 switches 推导，破冰船直升机靠 transferItem —— 踩过的坑：以前没条目
    // 就整图 continue，实验室一个条件都不显示，用户直接抓到）
    const entry = byMap[detail.id] || byMap[m.id];
    let mapApplied = 0;
    for (const e of detail.extracts) {
      const cond = deriveExtractCondition(e, entry);
      if (!cond) continue;
      e.condition = cond.text;
      e.conditionShort = cond.short;
      // 渲染层据此在信息卡里挂红色「随机」标签（map.js）
      if (cond.random) e.isRandomExtract = true;
      else delete e.isRandomExtract;
      stat.applied++;
      mapApplied++;
    }
    if (mapApplied && !stat.maps.includes(detail.name || detail.id)) {
      stat.maps.push(detail.name || detail.id);
    }
  }
  return stat;
}

module.exports = { applyExtractConditions, deriveExtractCondition, deriveParts, curatedFor, joinParts, CONDITIONS_FILE };
