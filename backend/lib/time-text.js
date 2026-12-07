// Ported from upstream Aquamap src/time-text.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 时间文本（纯函数，便于单测）。
 *
 * 用途：查价浮窗上「跳蚤价」后面那个很小的数据时间 —— 只显示 HH:MM。
 * 为什么单独抽出来：这段逻辑以前散在各处，各写一遍 padStart，
 * 遇到 `fetchedAt` 是空串 / 非法日期时行为不一致（出现过 "NaN:NaN"）。
 */

/**
 * ISO 时间串 -> 本地 HH:MM；空值或非法值返回 ''（调用方据此决定要不要显示）。
 * @param {string|number|Date|null|undefined} iso
 * @returns {string} 例如 '13:20'
 */
function clockText(iso) {
  if (iso == null || iso === '') return '';
  const d = iso instanceof Date ? iso : new Date(iso);
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export {
  clockText,
};
