// Ported from upstream Aquamap src/econ-index.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 从 economy-dump 建查价用的索引（OCR 认物品名靠它）。
 *
 * **为什么单独一个模块**：OCR 必须也能认钥匙 —— 用户原话"ocr匹配同时也要匹配钥匙"。
 * 数据里 `keys` 是 `items` 的子集（实测 259/259 完全重合），所以"顺手就能认"其实是个
 * **隐式依赖**：哪天上游把 keys 从 items 里摘掉，或者我们自己精简 dump，查价就会
 * 悄悄对钥匙失灵，而且没有任何报错（浮窗只会显示"未匹配到物品"）。
 *
 * 这里把这条依赖显式写出来：索引 = items ∪ keys（按 id 去重，items 那份字段更全就留它）。
 * 只存在于 keys 里的那几条会补一个 `types: ['keys']`，这样下游"这是不是钥匙"
 * （浮窗点「搜」要跳到资料库「钥匙」页）照样认得出来。
 *
 * 纯函数，不碰文件系统 —— 单测可以直接喂一份假 dump（见 test/econ-index.test.js）。
 */

import { foldText } from './search-fold.js';

/**
 * @param {object} dump economy-dump.json 的内容
 * @returns {{ byText: Map<string, object[]>, byId: Map<string, object>,
 *             keyIds: Set<string>, items: object[], keysAdded: number }}
 *   byText  折叠后的文本 -> 物品数组（OCR 匹配用，见 src/item-match.js）
 *   byId    id -> 物品（价格 / 名称查询用）
 *   keyIds  **权威的**钥匙 id 集合（判"这是不是钥匙"先看它，再看 types）
 *   items   合并后的完整列表（items 在前、补进来的钥匙在后）
 *   keysAdded 从 keys 里补进来几条（正常是 0；不是 0 说明 items 已经不含钥匙了）
 */
function buildEconIndex(dump) {
  const items = (dump && dump.items) || [];
  const keys = (dump && dump.keys) || [];

  const keyIds = new Set();
  for (const k of keys) if (k && k.id) keyIds.add(k.id);

  const byId = new Map();
  const all = [];
  for (const it of items) {
    if (!it || !it.id) continue;
    byId.set(it.id, it);
    all.push(it);
  }
  // 只补 items 里没有的那些：items 那份带 w/h/bg/price 等字段，比 keys 全
  let keysAdded = 0;
  for (const k of keys) {
    if (!k || !k.id || byId.has(k.id)) continue;
    const stub = { id: k.id, name: k.name, short: k.short, weight: k.weight, types: ['keys'] };
    byId.set(k.id, stub);
    all.push(stub);
    keysAdded += 1;
  }

  const byText = new Map();
  for (const it of all) {
    for (const raw of [it.name, it.short, it.nameEn, it.shortEn]) {
      if (!raw) continue;
      // 折叠（全角/括号/引号/空格统一，见 src/search-fold.js）：OCR 读出来的符号
      // 跟数据里的不一定一样，不折叠就会"明明认得却匹配不上"。
      const norm = foldText(raw);
      if (!norm) continue;
      const arr = byText.get(norm);
      if (arr) arr.push(it);
      else byText.set(norm, [it]);
    }
  }

  return { byText, byId, keyIds, items: all, keysAdded };
}

/**
 * 这件物品是不是钥匙。
 *
 * 先看 keys 的 id 集合（权威：keys 数组就是"钥匙"的定义），再看 types ——
 * 光看 types 的话，将来 items 里不再包含钥匙时（type 也就没了）就认不出来了。
 *
 * @param {object|null} it 物品（来自 buildEconIndex 的 items / byId）
 * @param {Set<string>|null} keyIds buildEconIndex 返回的 keyIds
 */
function isKeyItem(it, keyIds) {
  if (!it || !it.id) return false;
  if (keyIds && keyIds.has(it.id)) return true;
  return Array.isArray(it.types) && it.types.indexOf('keys') >= 0;
}

export {
  buildEconIndex,
  isKeyItem,
};
