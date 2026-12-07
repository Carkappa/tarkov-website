// Ported from upstream Aquamap src/search-fold.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 搜索用的文本折叠（主进程侧）。渲染层有一份等价的 ESM 副本
 * （renderer/common/search-fold.js），两边输出必须完全一致 ——
 * test/search-fold.test.js 会拿一堆刁钻字符串逐个对比，防止改一边忘另一边。
 *
 * 为什么需要折叠：
 *  - 物品名里全是括号和引号，而且中英文混用：`“Hawk”火药`、`3-(b-TG) 兴奋剂注射器`、
 *    `Blackhawk! Commando胸挂（Desert Tan）`。
 *  - 玩家搜的时候不会照抄符号：搜 `3-[b-TG`、`hawk 火药`、`"hawk"火药` 都应该命中。
 *  - 原来只是 toLowerCase + indexOf，符号一不同就搜不到（用户报的就是这个）。
 *
 * 折叠规则（顺序固定）：
 *   1. NFKC：全角转半角（`（）`→`()`、`ＡＢＣ`→`ABC`、`１`→`1`、`－`→`-`）；
 *   2. 乘号归一：`×` / `✕` / `✖` → `x`（OCR 常把 x 读成乘号，`12.7×55` 与
 *      数据里的 `12.7x55` 必须能对上）；
 *   3. 转小写；
 *   4. 去掉所有括号 / 引号 / 空白 —— 这样 `(`、`[`、`【`、`"`、`“` 之间就"统一"了。
 * 注意：连字符 `-`、点 `.`、间隔号 `·` 也去掉（用户 2026-11-26）：OCR 经常漏掉或认错这些，
 * 两边都折叠成同一形态才能对上（`AK-74` 与 `AK74`、`b-TG` 与 `bTG` 视为同一个）。
 */

/** 括号 / 引号 / 空白：NFKC 之后仍残留的 CJK 标点也一并列上 */
const STRIP_RE = /[\s"'`()\[\]{}<>“”‘’„‟‚‛「」『』【】〔〕〈〉《》·.\-]/g;
/** 乘号的各种写法（见上面第 2 条） */
const TIMES_RE = /[×✕✖]/g;

/**
 * 把一段文本折叠成"用于搜索比较"的形态。
 * @param {string} input
 * @returns {string}
 */
function foldText(input) {
  const s = String(input == null ? '' : input);
  let base = s;
  try { base = s.normalize('NFKC'); } catch { /* 极老的运行时不支持 normalize，退回原串 */ }
  return base.replace(TIMES_RE, 'x').toLowerCase().replace(STRIP_RE, '');
}

export {
  foldText,
  STRIP_RE,
  TIMES_RE,
};
