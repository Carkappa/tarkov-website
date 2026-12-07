// Ported from upstream Aquamap src/game-mode.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 游戏模式：PVP（常规）/ PVE（离线）/ PVPS（PVP 赛季）。
 *
 * **为什么要有 PVPS**：用户原话"给地图软件加上 PVP season 的分类，就叫 PVPS"。
 * 赛季角色（Season）用的是**独立的一套跳蚤市场**：同一件物品的价格和常规 PVP 差得不少，
 * 拿常规价看赛季角色就是"看别人家的行情"。上游 json.tarkov.dev 也确实单独提供一份：
 * `https://json.tarkov.dev/pvp-season/items`（实测 200，5498 件、3399 件有价），
 * 所以这不是"编一个分类出来摆着"，而是真有第三套数据。
 *
 * **日志能不能自动认出赛季**：本机 181 个会话目录实测只有 `Session mode: Pve`（356 次）
 * 和 `Session mode: Regular`（4 次，都在 2026-10-07）两种取值，**没有赛季角色的样本**
 * —— 这台机器从没建过赛季角色，所以"赛季到底打什么"只能靠推断，不能靠观察。
 * 因此这里**不赌一个具体字符串**：凡是带 `season` 的都当赛季（`PvpSeason` / `Season` /
 * `PvpSeason1` 全吃）。网关域名是第二个信号：实测 `Session mode: Pve` ↔ `gw-pve.…`、
 * `Regular` ↔ `gw-pvp.…`，所以赛季要是走独立网关（`gw-pvp-season.…` 之类），也能认出来。
 * 两个信号都认不出时**不要瞎猜**：返回 null，界面上照旧显示"默认"，让用户手动锁。
 *
 * **配方/交换/任务需求只有两套**：market-dump 的 barters/crafts 和 requirements-dump
 * 的 modes 都只有 `regular` / `pve`（各 892 / 214 / 两套需求表）。赛季用的是常规那套配方，
 * 所以查这些表时要走 `recipeMode()`，别直接拿 `pvps` 去查（查不到 = 整页空白）。
 */

/** 内部模式键（顺序 = 界面按钮顺序） */
const MODES = ['regular', 'pve', 'pvps'];

/** 界面上的短标签 */
const MODE_LABEL = { regular: 'PVP', pve: 'PVE', pvps: 'PVPS' };

/**
 * **默认模式 = PVE**（用户 2026-11-12："默认模式最好改为 PVE"）。
 *
 * 两层含义：
 *   - 新装的 `settings.gameMode` 出厂就是 `pve`（明确锁定，不再赌日志判定）；
 *   - 日志里 `Session mode` 和网关都认不出时，回退到它，**不沿用上一次的判定结果**。
 *     以前认不出会沿用 `state.gameModeLogs`，一次误判（比如偶发赛季网关）就一直挂着，
 *     表现就是用户报的"PVP 也被检测为 PVPS 了"。
 */
const DEFAULT_MODE = 'pve';

/** 数据源里的模式名（fetch-economy 抓取用；PVPS 上游叫 pvp-season） */
const UPSTREAM_MODE = { regular: 'regular', pve: 'pve', pvps: 'pvp-season' };

/** 是不是一个合法的模式键 */
function isMode(mode) {
  return MODES.indexOf(String(mode)) >= 0;
}

/** 模式 -> 界面标签（未知模式按 PVP 显示，和以前的行为一致） */
function modeLabel(mode) {
  return MODE_LABEL[String(mode)] || 'PVP';
}

/**
 * 配方 / 交换 / 任务需求这些"只有两套"的表用哪个模式查。
 * PVPS 归到 regular：赛季角色的制作、交换、任务需求和常规 PVP 一致（数据源就没分）。
 */
function recipeMode(mode) {
  return String(mode) === 'pvps' ? 'regular' : String(mode);
}

/**
 * 把日志里 `Session mode: X` 的那个 X 翻成内部模式键；认不出返回 null。
 *
 * 不按白名单精确匹配：游戏哪天多打一个 `PvpSeason` / `PvpSeason1` / `Season`，
 * 精确匹配会**静默**当成"认不出"（更糟的是以前的正则 `(Pve|Pvp)` 会把 `PvpSeason`
 * 截成 `Pvp` → 当成常规 PVP，赛季价一套都不会用上）。所以按关键词判：
 * 先看 `season`（带 pve 的是 PVE 赛季，上游没有它的价格数据，退回 pve），
 * 再看 `pve` / `pvp` / `regular`。
 */
function modeFromSessionToken(tok) {
  const t = String(tok || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!t) return null;
  // `pvps` 单拎出来：不写这一条的话它会被下面的 `includes('pvp')` 吃成常规 PVP
  if (t.includes('season') || t === 'pvps') return t.includes('pve') ? 'pve' : 'pvps';
  if (t.includes('pve')) return 'pve';
  if (t.includes('pvp') || t === 'regular') return 'regular';
  return null;
}

/**
 * 从后端日志里的网关域名推断模式：`https://gw-pve.escapefromtarkov.com/...` → `pve`。
 *
 * 实测对照（本机全部日志）：`Session mode: Pve` 的会话网关都是 `gw-pve`，
 * `Session mode: Regular` 的都是 `gw-pvp`。所以网关是 `Session mode` 的独立佐证 ——
 * 万一赛季走的是独立网关而 `Session mode` 还是打 `Regular`，这里能补上。
 */
function modeFromGatewayHost(host) {
  const m = String(host || '').toLowerCase().match(/(?:^|[./])gw-([a-z0-9-]+)\./);
  return m ? modeFromSessionToken(m[1]) : null;
}

/**
 * 把两个日志信号合并成一个结论：`Session mode` 为主证据，网关为补充。
 *
 * **必须用"主网关"（按出现次数取出的那一个）**：backend 日志里一个会话会混进别的网关
 * （实测 PVE 会话 1252 次 gw-pve + 2 次 gw-pvp）。以前是"任何一次带 season 的网关 → PVPS"，
 * 常规 PVP 会话里偶然闪过一次赛季网关就把整局判成 PVPS（用户 2026-11-12 报的）。
 * 现在：token 说了算；token 认不出才看主网关；都认不出返回 null，交给默认模式。
 *
 * @param {string|null} token `Session mode: X` 里的 X
 * @param {string} host 本次会话出现次数最多的 `gw-*.escapefromtarkov.com`
 */
function resolveModeSignals(token, host) {
  return modeFromSessionToken(token) || modeFromGatewayHost(host) || null;
}

/* ===========================================================================
 * 进度按模式分开存（用户 2026-11-12："PVPS，PVP，PVE的任务和藏身处等级分开处理"）
 *
 * 为什么要分：三套模式的进度是**三份独立的存档** —— 赛季角色的任务勾选、已完成，
 * 和常规角色毫无关系；PVE 的藏身处更是完全另起炉灶。混在一起的表现就是
 * "我在 PVE 做完了某个任务，切回 PVP 它也画成已完成"，而且取消勾选会两边一起动。
 *
 * 存储形状（settings）：
 *   quests.byMode = { regular: {checked,done,doneSkip,ignored}, pve: {...}, pvps: {...} }
 *   hideoutLevelsByMode = { regular: {medstation:2,...}, pve: {...}, pvps: {...} }
 * UI 偏好（筛选、透明度、面板开合…）仍然是共享的一份 —— 那些跟进度无关。
 * =========================================================================== */

/** 按模式分开存的四个集合（顺序无所谓，只用来兜底和迁移） */
const QUEST_LIST_KEYS = ['checked', 'done', 'doneSkip', 'ignored'];

/** 拿 mode 那一片；不是对象就现造空对象（老存档 / 坏数据都兜住） */
function modeSlice(map, mode) {
  const m = isMode(mode) ? String(mode) : 'regular';
  const v = map && typeof map === 'object' && !Array.isArray(map) ? map[m] : null;
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

/** 某个模式的任务进度（数组字段一定是数组，主进程只读不写） */
function questSlice(settings, mode) {
  const raw = modeSlice(settings && settings.quests && settings.quests.byMode, mode);
  const out = {};
  for (const k of QUEST_LIST_KEYS) out[k] = Array.isArray(raw[k]) ? raw[k] : [];
  return out;
}

/** 某个模式的藏身处设施等级（normalizedName -> 等级，>0 才算数） */
function hideoutSlice(settings, mode) {
  const raw = modeSlice(settings && settings.hideoutLevelsByMode, mode);
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = Math.round(Number(v));
    if (Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}

/**
 * 老存档迁移：以前进度存在顶层（`quests.checked` / `quests.done` / `hideoutLevels`），
 * 不区分模式。第一次判定出模式后，把这些老数据挂到**当前那个模式**名下，然后删掉老字段。
 *
 * 为什么不挂到 regular：用户如果一直在玩 PVE，他的进度显然属于 PVE；
 * 迁移时手上已经有 resolvedGameMode() 的结论，按它挂最不容易错。
 * 返回 true 表示改动过（调用方负责落盘）。
 */
function migrateLegacyProgress(settings, mode) {
  if (!settings || typeof settings !== 'object') return false;
  const m = isMode(mode) ? String(mode) : 'regular';
  let changed = false;

  const q = settings.quests && typeof settings.quests === 'object' ? settings.quests : null;
  if (q) {
    const legacy = QUEST_LIST_KEYS.filter((k) => Array.isArray(q[k]) && q[k].length);
    if (legacy.length) {
      const byMode = { ...(q.byMode && typeof q.byMode === 'object' ? q.byMode : {}) };
      const target = { ...questSlice(settings, m) };
      for (const k of legacy) if (!target[k].length) target[k] = q[k];
      byMode[m] = target;
      settings.quests = { ...q, byMode };
      for (const k of QUEST_LIST_KEYS) delete settings.quests[k];
      changed = true;
    }
  }

  const legacyH = settings.hideoutLevels;
  if (legacyH && typeof legacyH === 'object' && !Array.isArray(legacyH) && Object.keys(legacyH).length) {
    const byMode = { ...(settings.hideoutLevelsByMode && typeof settings.hideoutLevelsByMode === 'object'
      ? settings.hideoutLevelsByMode : {}) };
    const target = { ...hideoutSlice(settings, m) };
    for (const [k, v] of Object.entries(legacyH)) if (!target[k]) target[k] = v;
    byMode[m] = target;
    settings.hideoutLevelsByMode = byMode;
    delete settings.hideoutLevels;
    changed = true;
  }
  return changed;
}

export {
  MODES,
  MODE_LABEL,
  DEFAULT_MODE,
  UPSTREAM_MODE,
  QUEST_LIST_KEYS,
  isMode,
  modeLabel,
  recipeMode,
  modeFromSessionToken,
  modeFromGatewayHost,
  resolveModeSignals,
  modeSlice,
  questSlice,
  hideoutSlice,
  migrateLegacyProgress,
};
