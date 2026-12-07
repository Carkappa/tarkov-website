// Ported from upstream Aquamap src/prestige.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 转生（Prestige）检测。
 *
 * 判定条件（用户 2026-11-22 放宽、2026-11-23 收紧）：同一个模式下**任何任务**被重新接取都算候选，
 * 不再局限于那六个新手任务（只认六个会漏）。
 * 但**失败后重新接取不算转生**（用户 2026-11-23：这种任务不少）——
 * 只有"两次接取之间既没完成也没失败"的，才说明上一世的东西凭空没了。
 *
 * 切点（"这一世从什么时候开始"）：只有**六个新手任务出现两批以上**才自动定 —— 那才是转生的确凿证据，
 * 取最近一批的第一条。新手任务只有一批（说明重复只是"失败重接"）或一批都没有时，
 * `at` 给 null、`source` 给 'single' / 'none'，让用户在弹窗里手动选时间。
 *
 * 用户也可以在弹窗里**手动选时间**覆盖这个切点（见 renderer 的 prestige-dialog）。
 */

/** 转生后最先接到的六个任务（id 来自 quests-dump，按名字核对过） */
const STARTER_QUESTS = [
  '657315ddab5a49b71f098853', // 新手上路
  '59689fbd86f7740d137ebfc4', // 水瓶座行动
  '596a0e1686f7741ddf17dbee', // 供给计划
  '5ae448f286f77448d73c0131', // 燃油危机
  '5ae448bf86f7744d733e55ee', // Make ULTRA Great Again
  '5ae449c386f7744bde357697', // 探路者
];

const STARTER_SET = new Set(STARTER_QUESTS);

/**
 * **不参与转生判定**的任务（用户 2026-11-24）。
 *
 * 这些任务有共同的毛病：**失败了会重接、而且重接很常见**，光看"接了两次"分不清
 * 是"上一世的东西没了"还是"这局没打完"。宁可漏判，也别误报转生 ——
 * 误报的代价是用户可能去点「删除转生前日志」，那是不可恢复的。
 *
 *   猎人之路 - 无情杀手：要杀 6 个 Boss，漏一个就失败，重接是常态
 *   护送：要护着 NPC 走完，失败率同样高
 *
 * 注意：只影响"判定"，不影响日志识别本身 —— 这两个任务的接取/完成照样记账。
 */
const PRESTIGE_IGNORE = new Set([
  '60e71e8ed54b755a3b53eb67',   // 猎人之路 - 无情杀手
  '60e71b62a0beca400d69efc4',   // 护送
  '5d25cf2686f77443e75488d4',   // 生存者之路 - 硬汉
  '5c0bbaa886f7746941031d82',   // 一派胡言
  '5bc4893c86f774626f5ebf3e',   // 塔科夫神射手 - 7
  '5c0be13186f7746f016734aa',   // 狙击疯魔
]);

/** 同一次转生接的任务会挤在一起：间隔超过这个就算新的一批 */
const BATCH_GAP_MS = 30 * 60 * 1000;

/** 时间戳统一成毫秒（游戏通知里的 `message.dt` 是秒） */
function normDt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

/** 按时间聚批（间隔 > BATCH_GAP_MS 算新的一批） */
function groupBatches(hits) {
  const sorted = [...hits].sort((a, b) => a.dt - b.dt);
  const out = [[sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = out[out.length - 1];
    if (sorted[i].dt - cur[cur.length - 1].dt > BATCH_GAP_MS) out.push([sorted[i]]);
    else cur.push(sorted[i]);
  }
  return out;
}

/**
 * 判断某个模式的日志里有没有转生痕迹。
 *
 * @param {Array<{status?:string, type?:number, questId:string, dt:number}>} events 该模式的**全部**事件
 *   `dt` 单位随意：小于 1e12 当秒处理（游戏通知里的 `message.dt` 就是秒），统一换算成毫秒。
 * @param {object|Function} [names] id -> 名字的映射，或 (id) => 名字；用来在弹窗里说"哪个任务接了两次"
 * @returns {{
 *   prestige:boolean, at:number|null, source:'starter'|'single'|'none'|null,
 *   repeated:Array<{questId:string, name:string, count:number, lastAt:number}>,
 *   batches:number, count:number, names:string[]
 * }}
 *   prestige=true 时 `at` 是"这一世的起点"（**毫秒**）：早于它的通知都属于上一世。
 */
function detectPrestige(events, names) {
  const nameOf = typeof names === 'function'
    ? (id) => names(id) || ''
    : (id) => (names && names[id]) || '';
  const empty = { prestige: false, at: null, source: null, repeated: [], batches: 0, count: 0, names: [] };

  // 每个任务的**完整时间线**（接取/完成/失败都要），后面判断"这次重新接取有没有解释"
  const timeline = new Map();
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev) continue;
    const id = String(ev.questId || '').toLowerCase();
    if (!id) continue;
    if (PRESTIGE_IGNORE.has(id)) continue;   // 这几条不参与转生判定（用户 2026-11-24）
    const dt = normDt(ev.dt);
    if (!dt) continue;   // 没有时间戳就没法切，别拿它当依据
    const kind = ev.status === 'completed' ? 'completed'
      : ev.status === 'failed' ? 'failed'
        : (ev.status === 'started' || Number(ev.type) === 10) ? 'started'
          : null;
    if (!kind) continue;
    if (!timeline.has(id)) timeline.set(id, []);
    timeline.get(id).push({ dt, kind });
  }
  const allStarts = [];
  for (const [id, arr] of timeline) {
    for (const x of arr) if (x.kind === 'started') allStarts.push({ dt: x.dt, id });
  }
  if (!allStarts.length) return empty;

  // Web fork: a quest accepted again after it was **completed** can only happen on a fresh character
  // (a PVP wipe or a prestige); failing and retrying never completes it in between. This catches
  // wipes too, where the six starter quests above aren't handed out in one batch.
  const reaccepted = [];
  for (const [id, arr] of timeline) {
    const sorted = [...arr].sort((a, b) => a.dt - b.dt);
    let completedAt = 0;
    for (const x of sorted) {
      if (x.kind === 'completed') completedAt = x.dt;
      else if (x.kind === 'started' && completedAt && x.dt > completedAt) {
        reaccepted.push({ questId: id, name: nameOf(id) || id, count: 2, lastAt: x.dt });
        break;
      }
    }
  }
  reaccepted.sort((a, b) => a.lastAt - b.lastAt);

  // ① 找出"**解释不了的**重新接取"：两次接取之间既没完成也没失败，才说明上一世的东西凭空没了。
  //
  // 用户 2026-11-23 明确：**任务失败后重新接取不算转生**，而且这种任务不少。
  // 所以判断依据不是"接了两次"，而是"接第二次之前，那条任务既没完成也没失败过"。
  // 中间有 failed / completed 的，一律当正常流程跳过（失败重接、重复任务再刷）。
  const repeated = [];
  for (const [id, arr] of timeline) {
    const starts = arr.filter((x) => x.kind === 'started').sort((a, b) => a.dt - b.dt);
    if (starts.length < 2) continue;
    let firstUnexplained = 0;
    for (let i = 1; i < starts.length; i++) {
      const prev = starts[i - 1].dt;
      const cur = starts[i].dt;
      const explained = arr.some((x) => x.dt > prev && x.dt < cur
        && (x.kind === 'completed' || x.kind === 'failed'));
      if (!explained) { firstUnexplained = cur; break; }
    }
    if (!firstUnexplained) continue;
    repeated.push({
      questId: id,
      name: nameOf(id) || id,
      count: starts.length,
      lastAt: firstUnexplained,   // 第一次"解释不了"的接取时间，最接近转生那一刻
    });
  }
  if (!repeated.length && !reaccepted.length) {
    return { ...empty, count: allStarts.length, batches: 1, names: [] };
  }
  repeated.sort((a, b) => a.lastAt - b.lastAt);

  // ② 切点：只有**六个新手任务出现两批以上**才敢自动定分界 —— 那才是转生的确凿证据。
  //
  // 为什么不一刀切"取新手任务最新一次"：实测日志里普通任务重复了 5 个（都是失败后重接），
  // 但六个新手任务**只有一批**。这时候"最新一次"就是这一世的起点，拿它当切点会把整段日志切掉。
  // 所以新手任务只有一批 / 一批都没有时，**不给自动切点**，交给用户在弹窗里手动选。
  const starterHits = allStarts.filter((h) => STARTER_SET.has(h.id));
  let at = null;
  let source = null;
  let batches = 0;
  if (starterHits.length) {
    const groups = groupBatches(starterHits);
    batches = groups.length;
    if (groups.length >= 2) {
      at = groups[groups.length - 1][0].dt;
      source = 'starter';
    } else {
      source = 'single';   // 新手任务只有一批：分不清哪次才是转生，不敢自动切
    }
  } else {
    source = 'none';
  }

  const used = new Set();
  for (const h of starterHits) {
    const n = nameOf(h.id);
    if (n) used.add(n);
  }
  // **硬前提**（用户 2026-11-24）：只有六个新手任务出现两批以上，才认转生。
  //
  // 原因：实测 211 个会话的旧日志，PVE 里有 6 个任务反复接取（无情杀手 23 次、硬汉 15 次、
  // 护送 15 次…），中间**几乎没有失败通知** —— 游戏在任务失败时经常不写日志。
  // 于是"两次接取之间没有 failed"根本不等于"上一世的东西没了"，光靠 repeated 会大面积误报。
  //
  // 新手任务重刷才是转生的定义性特征：真转生了必然重新接到那六个。
  // 代价是"转生后还没接新手任务"时漏判 —— 漏判只是任务列表多几条旧的，
  // 误判却可能让人去点「删除转生前日志」（不可恢复）。宁可漏。
  const confirmed = batches >= 2;
  if (!confirmed && reaccepted.length) {
    // The cutoff defaults to the first such re-accept (the new character's first quests);
    // the dialog lets the player move it.
    return {
      prestige: true,
      at: reaccepted[0].lastAt,
      source: 'reaccepted',
      repeated: reaccepted.slice(0, 5),
      batches,
      count: allStarts.length,
      names: [...used],
    };
  }
  return {
    prestige: confirmed,
    at: confirmed ? at : null,
    source,
    repeated: repeated.slice(0, 5),
    batches,
    count: allStarts.length,
    names: [...used],
  };
}

export {
  detectPrestige,
  STARTER_QUESTS,
  BATCH_GAP_MS,
  normDt,
};
