// Ported from upstream Aquamap src/constants.js (CommonJS -> ES module) by tools/port-module.mjs.
/**
 * 全局常量与映射表
 * 映射表来源：枫织梦境 Web 端源码 (main.js) 中提取的地图定义，
 * 与 data/maps-dump.json 中每张图的 id 一一对应。
 */

// ---------------------------------------------------------------------------
// 场景 Bundle 名 → 地图 raidCode（来自原站 _pe 表）
// 日志 scene preset path:maps/<bundleName>_preset.bundle
// ---------------------------------------------------------------------------
// 注意：日志里绝大多数是 "maps/<name>_preset.bundle"，但立交桥是 "maps/shopping_mall.bundle"
// （全游戏唯一一个不带 _preset 的），两种写法都要查得到，否则立交桥永远识别不出来。
const BUNDLE_TO_RAIDCODE = {
  city_1st_iteration_preset: 'TarkovStreets',
  city_1st_iteration: 'TarkovStreets',
  city_preset: 'TarkovStreets',
  city: 'TarkovStreets',
  customs_preset: 'bigmap',
  customs: 'bigmap',
  factory_day_preset: 'factory4_day',
  factory_day: 'factory4_day',
  factory_night_preset: 'factory4_night',
  factory_night: 'factory4_night',
  laboratory_preset: 'laboratory',
  laboratory: 'laboratory',
  // 活动图（万圣节「疫区」）：bundle 和主图**不是同一个**，不登记就是"认不出来"。
  // 实测日志（2026-11-11 1.3.0.1，工厂疫区）：
  //   scene preset path:maps/factory_event_preset.bundle rcid:factory_event.scenespreset.asset
  //   TRACE-NetworkGameCreate ... Location: factory_event
  // 实验室疫区按同一命名规则推（laboratory_event），进图后看日志里的 UNKNOWN map bundle 就能确认。
  factory_event_preset: 'factory_event',
  factory_event: 'factory_event',
  laboratory_event_preset: 'laboratory_event',
  laboratory_event: 'laboratory_event',
  labyrinth_preset: 'Labyrinth',
  labyrinth: 'Labyrinth',
  lighthouse_preset: 'Lighthouse',
  lighthouse: 'Lighthouse',
  rezerv_base_preset: 'RezervBase',
  rezerv_base: 'RezervBase',
  sandbox_preset: 'Sandbox',
  sandbox: 'Sandbox',
  sandbox_high_preset: 'Sandbox_high',
  sandbox_high: 'Sandbox_high',
  sandbox_start_preset: 'Sandbox_start',
  sandbox_start: 'Sandbox_start',
  sandbox_sl: 'Sandbox_start',
  shopping_mall_preset: 'Interchange',
  shopping_mall: 'Interchange',
  shoreline_preset: 'Shoreline',
  shoreline: 'Shoreline',
  woods_preset: 'Woods',
  woods: 'Woods',
  // 破冰船（用户 2026-11-26）：实测日志
  //   scene preset path:maps/icebreaker.bundle rcid:Icebreaker.ScenesPreset.asset
  // 不登记的话每次进图都刷一条 UNKNOWN map bundle
  icebreaker_preset: 'Icebreaker',
  icebreaker: 'Icebreaker',
};

// ---------------------------------------------------------------------------
// 第二信号：同一行末尾的 rcid:<Asset>.<ScenesPreset>.asset
// 万一以后 bundle 命名又变了（例如某张图去掉了 _preset），这里还能兜住。
// 取值来自真实日志统计（1.1.x）。
// ---------------------------------------------------------------------------
const RCID_TO_RAIDCODE = {
  bigmap: 'bigmap',
  city: 'TarkovStreets',
  factory_day: 'factory4_day',
  factory_night: 'factory4_night',
  factory_event: 'factory_event',
  laboratory: 'laboratory',
  laboratory_event: 'laboratory_event',
  labyrinth: 'Labyrinth',
  lighthouse: 'Lighthouse',
  rezerv_base: 'RezervBase',
  sandbox: 'Sandbox',
  sandbox_high: 'Sandbox_high',
  sandbox_sl: 'Sandbox_start',
  shopping_mall: 'Interchange',
  shoreline: 'Shoreline',
  woods: 'Woods',
};

// ---------------------------------------------------------------------------
// raidCode → 地图 key（data/maps-dump.json 的 detail.key 字段，kebab-case）
// 说明：Ground Zero 与 Ground Zero 21+ 共用 key 'ground-zero'（同一张图底图/投影），
//       夜间工厂与工厂共用 key 'factory'；会话识别仅需区分到这一层。
// ---------------------------------------------------------------------------
const RAIDCODE_TO_MAPKEY = {
  Sandbox: 'ground-zero',
  Sandbox_high: 'ground-zero',
  Sandbox_start: 'ground-zero',
  bigmap: 'customs',
  factory4_day: 'factory',
  factory4_night: 'factory',
  // 活动图的 key 与主图相同（疫区图就是同一张底图），但**选哪张图不能靠 key**：
  // byKey 里 key=factory / the-lab 的位置永远是主图（见 maps-data 的 isVariantMap 说明），
  // 真正落到变体图靠下面那张 RAIDCODE_TO_MAPID。
  factory_event: 'factory',
  laboratory_event: 'the-lab',
  Woods: 'woods',
  Interchange: 'interchange',
  Shoreline: 'shoreline',
  RezervBase: 'reserve',
  Lighthouse: 'lighthouse',
  TarkovStreets: 'streets-of-tarkov',
  laboratory: 'the-lab',
  Labyrinth: 'the-labyrinth',
  // 破冰船（2026-11-26）：日志里的 raidCode 是首字母大写的 Icebreaker，
  // 原来表里没有 → getByRaidCode 返回 null → 主进程 TypeError 崩溃
  Icebreaker: 'icebreaker',
};

// ---------------------------------------------------------------------------
// raidCode → 地图 **id**（data/maps-dump.json 的 detail.id）
//
// 只给"和主图共用 key 的活动变体图"用。这类图必须走 id，因为：
//   halloween-factory.key === 'factory'、halloween-laboratory.key === 'the-lab'，
// 而 byKey 里这两个位置被主图占着（否则普通工厂会被识别成工厂疫区，见 test/maps-variant-key.test.js），
// 于是 getByKey('factory') 永远拿不到疫区图 —— 用户看到的就是"软件识别不到疫区地图"。
//
// 查不到 id 时退回 RAIDCODE_TO_MAPKEY（显示主图），总比一片空白强。
// ---------------------------------------------------------------------------
const RAIDCODE_TO_MAPID = {
  factory_event: 'halloween-factory',
  laboratory_event: 'halloween-laboratory',
};

/** raidCode 是不是"活动图"（工厂疫区 factory_event 这种以 _event 结尾的） */
const EVENT_RAIDCODE_RE = /_event$/i;

// 地图 key → 仓库 data/maps/ 下的 SVG 文件名（与 maps-dump 的 svgPath basename 对应）
const MAPKEY_TO_SVG = {
  terminal: 'Terminal.svg',
  streets: 'StreetsOfTarkov.svg',
  groundZero: 'GroundZero.svg',
  groundZero21: 'GroundZero.svg',
  customs: 'Customs.svg',
  factory: 'Factory.svg',
  nightFactory: 'Factory.svg',
  woods: 'Woods.svg',
  interchange: 'Interchange.svg',
  shoreline: 'Shoreline.svg',
  reserve: 'Reserve.svg',
  lighthouse: 'Lighthouse.svg',
  // theLab / icebreaker / labyrinth 上游没有 SVG，底图走 data/tiles 下的瓦片
  // （见 src/tiles.js 与 renderer/common/map-view.js 的 satelliteLayout）
};

// 会话目录名: log_2026.09.07_23-03-04_1.1.0.1.46911
//
// 注意**小时不补零**：游戏用的是 .NET 的自定义格式 yyyy.MM.dd_H-mm-ss（H 不补零，mm/ss 补零），
// 所以上午开的局长这样：log_2026.10.01_8-10-34_1.1.5.1.47510。
// 这里以前写死两位小时，导致 **00:00~09:59 开的会话一个都认不出来** —— 应用一直盯着昨晚那个会话，
// 表现就是用户反馈的"早上进图不自动切图"（2026-10-01 的用户日志里 11 个会话有 5 个被漏掉）。
// 六段一律放宽成 1~2 位（分钟/秒也一起放宽，免得下次又踩）：m[1] 仍是"日期时间"整段、m[2] 仍是版本号。
const SESSION_DIR_RE = /^log_(\d{4}\.\d{1,2}\.\d{1,2}_\d{1,2}-\d{1,2}-\d{1,2})_(.+)$/;

// 截图文件名正则（原站正则 + 放宽空白容错）
// 例: 2026-09-07[23-05]_58.02, 1.75, 49.47_0.01518, 0.90924, -0.03197, 0.41476_15.47 (0).png
const SCREENSHOT_RE_STRICT =
  /([0-9.-]+),\s*([0-9.-]+),\s*([0-9.-]+)_([0-9.-]+),\s*([0-9.-]+),\s*([0-9.-]+),\s*([0-9.-]+)/i;
const SCREENSHOT_RE_TOLERANT =
  /(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)_\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/i;

export {
  BUNDLE_TO_RAIDCODE,
  RCID_TO_RAIDCODE,
  RAIDCODE_TO_MAPKEY,
  RAIDCODE_TO_MAPID,
  EVENT_RAIDCODE_RE,
  MAPKEY_TO_SVG,
  SESSION_DIR_RE,
  SCREENSHOT_RE_STRICT,
  SCREENSHOT_RE_TOLERANT,
};
