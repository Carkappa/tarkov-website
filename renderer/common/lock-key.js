/**
 * "这扇锁的钥匙关联可信吗" —— 渲染层与主进程共用同一条判据。
 *
 * 为什么要单独一个模块：`src/key-usage.js` 用这条判据算「用途」（主进程，CommonJS），
 * `renderer/common/map-view.js` 用它决定**要不要在地图上画这颗钥匙图标**（渲染层，ESM）。
 * 两边一旦不一致，就会出现"用途只写 6 处、地图上却在立交桥画了 13 颗"这种自相矛盾
 * （用户 2026-11-11 就是照这个发现的：工厂紧急出口钥匙开不了立交桥的车尾箱）。
 * `test/key-usage.test.js` 里有一条断言盯着两边的正则必须逐字一致。
 *
 * 数据背景（上游 maps-dump 的 `detail.locks`）：
 *   - 门锁（door）251 条，钥匙关联准确（200 把不同的钥匙），一律采信；
 *   - 车尾箱（trunk）43 条，`key` 字段是**按索引错位填的**：工厂紧急出口钥匙被挂到
 *     5 张图 30 个车尾箱上、USEC灯塔二号保险箱钥匙 6 个、USEC灯塔一号 1 个……
 *     只有名字里明确是车辆钥匙的（SMW / Merin / 快递车 / 卡车驾驶室 / 车钥匙 / 后备箱）
 *     才可能是真的。
 */

/** 名字像"车辆钥匙"的才采信车尾箱关联（和 src/key-usage.js 的 VEHICLE_KEY_RE 逐字一致） */
export const VEHICLE_KEY_RE = /(car key|car trunk|trunk key|truck|SMW|Merin)/i;

/**
 * 钥匙名里出现的地图关键词 -> 该图 key（和 src/key-usage.js 的 KEY_NAME_MAP_HINTS 逐字一致）。
 *
 * 用来挡"名字点名了某张图、锁却挂在别的图"的错挂。实测（用户 2026-11-15）：
 * 海关坐标 198.9, -1.8, -146.2 那扇 `door` 锁挂的是**工厂紧急出口钥匙**，
 * 而这把钥匙只开工厂的门 —— 上游 door 也有错挂，光靠"门锁一律信"挡不住。
 */
export const KEY_NAME_MAP_HINTS = [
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
export function trustLockKey(lockType, keyName, mapKey) {
  const name = String(keyName || '');
  if (mapKey) {
    for (const [re, key] of KEY_NAME_MAP_HINTS) {
      if (re.test(name) && String(mapKey) !== key) return false;
    }
  }
  if (String(lockType) !== 'trunk') return true;
  return VEHICLE_KEY_RE.test(name);
}
