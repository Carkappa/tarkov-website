'use strict';

/**
 * 出生点 / Bot 区域的**可读名**。
 *
 * 数据（maps-dump 的 `detail.spawns[].zoneName`）里绝大部分是游戏内部的 UUID，
 * 剩下 129 个是英文驼峰的内部名，例如森林的 `ZoneStoneBunker`。
 * 直接把它们摆到界面上就是「出生点: ZoneStoneBunker」——玩家看不懂，
 * 而这恰恰是有用信息（森林的 StoneBunker 就是社区说的"邪教地堡"，邪教徒刷新区）。
 *
 * 两条规则：
 *   1. 表里有的用中文名（用户 2026-11-15 问"这附近有个邪教地堡"就是这个点）；
 *   2. UUID / 纯数字的**不显示名字**，只写「出生点」——内部 id 对玩家没有任何意义；
 *      表里没有的英文名去掉 `Zone` 前缀、驼峰拆词，至少比原样好读。
 */

/** 内部 zoneName -> 中文名。按地图分组排，方便以后加。 */
export const ZONE_NAMES = {
  // ── 通用 / 跨图 ──
  ZoneBunker: 'Bunker',
  ZoneBunkeSniper: 'Bunker sniper spot',
  ZoneStoneBunker: 'Stone bunker (cultist bunker)',
  ZoneBlockPost: 'Checkpoint',
  ZoneCrossRoad: 'Crossroads',
  ZoneRoad: 'Road',
  ZoneTunnel: 'Tunnel',
  ZoneBridge: 'Bridge',
  Zone_Bridge: 'Bridge',
  ZoneBrige: 'Bridge',
  ZoneSnipeBrige: 'Bridge sniper spot',
  ZoneColumn: 'Stone pillars',
  ZoneHighRocks: 'High rocks',
  Zone_Rocks: 'Rocks',
  ZoneSandbox: 'Sandbox',
  ZoneTankSquare: 'Tank square',
  ZoneTrucks: 'Trucks',
  ZoneContainers: 'Containers',
  Zone_Containers: 'Containers',
  ZoneHouse: 'Houses',
  ZoneOldHouse: 'Old house',
  Zone_OldHouse: 'Old house',
  Zone_DestroyedHouse: 'Ruined houses',
  ZoneMiniHouse: 'Cabin',
  ZoneGreenHouses: 'Green house',
  ZoneRedHouse: 'Red house',
  ZoneBarrack: 'Barracks',
  ZoneCenter: 'Center',
  ZoneCenterBot: 'Center',
  ZoneConstruction: 'Construction site',
  ZoneDepo: 'Rail depot',
  ZoneVillage: 'Village',
  Zone_Village: 'Village',
  ZoneStartVillage: 'Starting village',
  ZoneClearVill: 'Empty village',
  ZoneBrokenVill: 'Abandoned village',
  ZoneIsland: 'Island',
  Zone_Island: 'Island',
  ZoneWade: 'Ford',
  Zone_LongRoad: 'Long road',
  Zone_Hellicopter: 'Helicopter crash',
  Zone_Chalet: 'Villas',
  ZoneSmuglers: 'Smugglers\' camp',
  ZoneSubCommand: 'Underground command post',
  ZoneSubStorage: 'Underground storage',

  // ── 海关 ──
  ZoneCustoms: 'Customs area',
  ZoneDormitory: 'Dorms',
  ZoneGasStation: 'Gas station',
  ZoneOldAZS: 'Old gas station',
  ZoneRailWays: 'Railway',
  ZoneRailStrorage: 'Railway warehouse',
  ZoneScavBase: 'Scav camp',
  ZoneScavBase2: 'Scav camp 2',
  ZoneMvd: 'MVD building',
  ZoneGateTowerLeft: 'Left gate tower',
  ZoneBusStation: 'Bus station',
  ZoneCarShowroom: 'Car showroom',
  ZoneSnipeCarShowroom: 'Showroom sniper spot',
  ZoneSnipeBuilding: 'Building sniper spot',
  ZoneSnipeCard: 'Sniper position',
  ZonePTOR1: 'Outpost 1',
  ZonePTOR2: 'Outpost 2',
  ZonePassClose: 'Shortcut',

  // ── 森林 ──
  ZoneForestSpawn: 'Woods spawn',
  ZoneForestGasStation: 'Woods gas station',
  ZoneForestTruck: 'Woods trucks',
  ZoneWoodCutter: 'Lumber mill',
  ZoneUsecBase: 'USEC camp',
  ZoneMeteoStation: 'Weather station',

  // ── 立交桥 ──
  ZoneIDEA: 'IDEA mall',
  ZoneIDEAPark: 'IDEA parking',
  ZoneOLI: 'OLI store',
  ZoneGoshan: 'Goshan store',

  // ── 街区 ──
  ZoneClimova: 'Klimov Street',
  ZoneConcordia_1: 'Concordia square',
  ZoneConcordiaParking: 'Concordia parking',
  ZoneCinema: 'Cinema',
  ZoneSnipeCinema: 'Cinema sniper spot',
  ZoneHotel_1: 'Hotel 1',
  ZoneHotel_2: 'Hotel 2',

  // ── 海岸线 ──
  ZoneSanatorium1: 'Health Resort area 1',
  ZoneSanatorium2: 'Health Resort area 2',
  Zone_TreatmentBeach: 'Resort beach',
  Zone_TreatmentContainers: 'Resort containers',
  Zone_TreatmentRocks: 'Resort rocks',
  ZoneStilo: 'Villas (Stilo)',
  ZoneSnipeStilo: 'Stilo sniper spot',
  ZoneSW00: 'Southwest spawn 1',
  ZoneSW01: 'Southwest spawn 2',
  ZoneSnipeSW01: 'Southwest sniper spot',

  // ── 工厂（Tagilla / Bot 区域）──
  ZoneFactory: 'Factory area',
  ZoneFactoryCenter: 'Factory center',
  ZoneFactorySide: 'Factory side',
  ZoneTagilla: 'Tagilla spawn area',
  BotZone: 'Robot area',
  BotZoneGate1: 'Gate 1 area',
  BotZoneBasement: 'Basement',
  BotZoneEngineCenter: 'Engine room center',
  BotZoneEngineHide: 'Engine room cover',
  BotZoneRoom_Eng: 'Engine room',
  BotZoneFloor1: '1st floor',
  BotZoneFloor2: '2nd floor',
  BotZoneFront2: 'Front area',
  BotZoneInside_t4: 'Indoors',
  BotZoneKorrDown1: 'Lower corridor',
  BotZoneKorr_t2: 'Corridor',
  BotZoneOutside_t3: 'Outdoors',
  BotZoneRoomsFour: 'Fourplex',
  BotZoneStern: 'Stern',
  BotZoneSternTop: 'Upper stern',

  // ── 灯塔（军事区）──
  Zone1BD1HangarAmbush11: 'Zone 1 · hangar ambush',
  Zone1BD1PortAmbush1: 'Zone 1 · port ambush',
  Zone1ScavEnterStorm7: 'Zone 1 · Scav attack entry',
  Zone1ScavMiddleAmbush5: 'Zone 1 · middle ambush',
  Zone1ScavPortStorm6: 'Zone 1 · port attack entry',
  Zone1ScavStoreStorm9: 'Zone 1 · warehouse attack entry',
  Zone1VSRF1Spawn3: 'Zone 1 · Russian army spawn',
  Zone1VSRFSnipeRoofPort2: 'Zone 1 · port rooftop sniper',
  Zone1VSRFStoreAmbush10: 'Zone 1 · warehouse ambush',
  Zone2BDPort28: 'Zone 2 · port',
  Zone2BDPort30: 'Zone 2 · port',
  Zone2BDPort31: 'Zone 2 · port',
  Zone2BDPort32: 'Zone 2 · port',
  Zone2BDWarehouse18: 'Zone 2 · warehouse',
  Zone2ScavContainers17: 'Zone 2 · containers',
  Zone2ScavContainers25: 'Zone 2 · containers',
  Zone2ScavsColumns20: 'Zone 2 · pillars',
  Zone2ScavsWarehouse16: 'Zone 2 · warehouse',
  Zone2VSRFColumns22: 'Zone 2 · Russian army pillars',
  Zone2VSRFExit33: 'Zone 2 · Russian army exit',
  Zone2VSRFPassMiddle15: 'Zone 2 · Russian army middle passage',

  // ── 储备站 ──
  ZonePort: 'Port',
  ZonePowerStation: 'Power station',
  ZonePowerStationSniper: 'Power station sniper spot',
  ZoneSnipeStilo2: 'Sniper spot',
};

/** 游戏内部 zone id（UUID 或纯十六进制）：对玩家没有意义，界面上一律不显示 */
const ZONE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-|^[0-9a-f]{16,}$/i;

/**
 * 把一个 `zoneName` 变成界面上能看的名字。
 * @param {string} raw 数据里的 zoneName
 * @returns {string} 中文名 / 拆好的英文名 / 空串（UUID 这类不该显示的）
 */
export function zoneLabel(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  // 上游 2026-11-17 起在 zoneName 里带了**命名空间前缀**：`daily-boss:BotZone`、
  // `daily-boss:Zone2BDPort28`。不剥掉的话表里查不到、兜底还会把 `daily-boss:`
  // 原样摆到界面上（"出生点: daily-boss:BotZone"），实测把出生点中文名覆盖率
  // 从 99% 拉到 71%。
  const ns = s.match(/^daily-boss:(.+)$/i);
  if (ns) s = ns[1].trim();
  if (ZONE_NAMES[s]) return ZONE_NAMES[s];
  if (ZONE_ID_RE.test(s)) return '';
  // 兜底：去掉 Zone 前缀 + 驼峰拆词（`ZoneSomePlace` -> `Some Place`）
  const plain = s.replace(/^Zone[_]?/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
  return plain || s;
}
