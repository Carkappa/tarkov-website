#!/usr/bin/env node
/**
 * BOSS 数据每日刷新
 *
 * 只动「Boss 相关字段」，其它一律不碰（撤离点 / 物资 / 底图 / 瓦片 / 任务都不受影响）：
 *
 *   1. data/bosses-dump.json
 *      由 tools/fetch-bosses.js 从 member.kaedeori.com REST 生成。
 *      本脚本调它抓一次，然后**内容真变了才落盘**（只差 fetchedAt 就还原旧文件），
 *      免得每天 git diff 里全是时间戳噪音。
 *
 *   2. data/maps-dump.json
 *      只替换每张图的 detail.bosses / detail.spawns 两个字段。
 *      地图上的 Boss 标记靠这两个字段：bosses[].spawnLocations 给刷点键，
 *      spawns[].zoneName -> position 给坐标。其它 detail.* 保持原样。
 *
 * 用法:
 *   node tools/update-bosses.js               # 两份都刷
 *   node tools/update-bosses.js --only=bosses # 只刷 bosses-dump.json
 *   node tools/update-bosses.js --only=maps   # 只刷 maps-dump.json 的 boss 字段
 *   node tools/update-bosses.js --dry-run     # 只报告差异，不写盘
 *   node tools/update-bosses.js --gameMode=regular
 *   node tools/update-bosses.js --only=maps --out=data/bosses-live.json
 *       写「覆盖层」而不是改 maps-dump.json —— 运行时每日更新用这条，
 *       应用启动时由 src/maps-data.js 的 applyBossOverlay() 合并进地图数据。
 *
 * 退出码: 0 = 成功（含"无变化"）；1 = 抓取失败（原文件保持不动）
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { io } = require('socket.io-client');

const REPO = path.join(__dirname, '..');
const BOSSES = path.join(REPO, 'data', 'bosses-dump.json');
const MAPS = path.join(REPO, 'data', 'maps-dump.json');
const LOG = path.join(REPO, 'build', 'boss-update.log');
const BASE = 'https://member.kaedeori.com';
const CHANNEL = 'tarkov';

const arg = (name, dflt) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}`));
  return a && a.includes('=') ? a.split('=')[1] : dflt;
};
const ONLY = arg('only', 'all');
const GAME_MODE = arg('gameMode', 'pve');
const OUT = arg('out', null);   // 给了就写覆盖层（不动 maps-dump.json），运行时每日更新走这条
const DRY = process.argv.includes('--dry-run');
const LANG = 'en';

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(msg);
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, line + '\n');
  } catch { /* 日志写不进去不影响主流程 */ }
}

function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** 站台静态版本号必须与线上一致，否则 socket 的 md5(channel+version) 对不上 */
async function detectVersion() {
  try {
    const rsp = await fetch(BASE, { redirect: 'follow' });
    if (!rsp.ok) return null;
    const html = await rsp.text();
    const m = html.match(/static\/(\d+\.\d+\.\d+)\//);
    return m ? m[1] : null;
  } catch (e) {
    log(`[version] 探测失败: ${e.message}`);
    return null;
  }
}

// ---------------------------------------------------------------- bosses-dump

function refreshBossesDump() {
  if (!fs.existsSync(BOSSES)) {
    log('[bosses] 缺少 data/bosses-dump.json，先跑 npm run fetch:bosses');
    return { changed: false, skipped: true };
  }
  const before = fs.readFileSync(BOSSES, 'utf8');

  // 复用已验证的抓取脚本（含重试 / 头像下载 / 双模式合并）
  execFileSync(process.execPath, [path.join(__dirname, 'fetch-bosses.js'), '--refresh'], {
    cwd: REPO,
    stdio: 'inherit',
  });

  const after = fs.readFileSync(BOSSES, 'utf8');
  const strip = (t) => {
    try {
      const j = JSON.parse(t);
      delete j.fetchedAt;
      return JSON.stringify(j);
    } catch { return t; }
  };
  if (strip(before) === strip(after)) {
    if (!DRY) writeAtomic(BOSSES, before); // 只差时间戳：还原，保持仓库干净
    log('[bosses] 无变化（仅时间戳不同，已还原）');
    return { changed: false };
  }

  const o = JSON.parse(before);
  const n = JSON.parse(after);
  let changed = 0;
  for (const mode of Object.keys(n.modes || {})) {
    const om = new Map((o.modes?.[mode] || []).map((b) => [b.normalizedName, b]));
    const nm = new Map((n.modes?.[mode] || []).map((b) => [b.normalizedName, b]));
    for (const [k, b] of nm) {
      const a = om.get(k);
      if (!a) { changed++; log(`[bosses/${mode}] 新增 ${k}`); continue; }
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        changed++;
        const bits = [];
        if (a.maxSpawnChance !== b.maxSpawnChance) bits.push(`总概率 ${a.maxSpawnChance} -> ${b.maxSpawnChance}`);
        if (a.spawnLocationCount !== b.spawnLocationCount) bits.push(`刷点数 ${a.spawnLocationCount} -> ${b.spawnLocationCount}`);
        if (JSON.stringify(a.spawnLocationNames) !== JSON.stringify(b.spawnLocationNames)) bits.push('刷点名称变化');
        log(`[bosses/${mode}] 变化 ${k}${bits.length ? '：' + bits.join('，') : ''}`);
      }
    }
    for (const k of om.keys()) if (!nm.has(k)) { changed++; log(`[bosses/${mode}] 移除 ${k}`); }
  }
  if (DRY) writeAtomic(BOSSES, before);
  log(`[bosses] ${DRY ? '（dry-run）' : ''}变化条目 ${changed}`);
  return { changed: changed > 0 };
}

// ------------------------------------------------------------------- maps-dump

async function refreshMapsDump() {
  if (!fs.existsSync(MAPS)) {
    log('[maps] 缺少 data/maps-dump.json，跳过');
    return { changed: false, skipped: true };
  }
  const raw = fs.readFileSync(MAPS, 'utf8');
  const dump = JSON.parse(raw);

  let version = await detectVersion();
  if (!version) {
    version = dump.version || '4.10.7';
    log(`[version] 探测不到，退回本地记录的 ${version}`);
  } else {
    log(`[version] ${version}`);
  }

  const hash = crypto.createHash('md5').update(`${CHANNEL}${version}`).digest('hex');
  const s = io(BASE, {
    reconnection: false,
    timeout: 25000,
    transports: ['websocket'],
    query: { channel: CHANNEL, version, token: '', hash },
  });
  await new Promise((res, rej) => {
    s.on('connect', res);
    s.on('connect_error', rej);
  });
  log('[socket] connected');

  let list;
  try {
    const r = await s.timeout(60000).emitWithAck('/v2/tarkov/iMGetMapList', { lang: LANG, gameMode: GAME_MODE });
    list = r.data;
    const fresh = new Map();
    for (const m of list) {
      const res = await s.timeout(60000).emitWithAck('/v2/tarkov/iMGetMapDetail', { id: m.id, lang: LANG, gameMode: GAME_MODE });
      fresh.set(m.id, {
        bosses: res.data.bosses || [],
        spawns: res.data.spawns || [],
      });
    }

    let changedMaps = 0;
    const bitsOf = (oldB, oldS, f) => {
      const bits = [];
      if (JSON.stringify(oldB) !== JSON.stringify(f.bosses)) bits.push(`bosses ${oldB.length} -> ${f.bosses.length}`);
      if (JSON.stringify(oldS) !== JSON.stringify(f.spawns)) bits.push(`spawns ${oldS.length} -> ${f.spawns.length}`);
      return bits;
    };

    if (OUT) {
      // 覆盖层模式：不动 maps-dump.json，只写 { fetchedAt, maps: { id: {bosses, spawns} } }。
      // 打包版走这条路 —— 整套重抓成本太高，只换 Boss 这两个字段。
      const outPath = path.isAbsolute(OUT) ? OUT : path.join(REPO, OUT);
      let prev = null;
      try { prev = JSON.parse(fs.readFileSync(outPath, 'utf8')); } catch { /* 首次生成 */ }
      const overlay = {
        fetchedAt: new Date().toISOString(),
        version,
        gameMode: GAME_MODE,
        source: `${BASE} /v2/tarkov/iMGetMapDetail`,
        maps: {},
      };
      for (const [id, v] of fresh) overlay.maps[id] = v;

      for (const m of dump.maps) {
        const f = fresh.get(m.id);
        if (!f) { log(`[maps] ${m.name} 上游没有这张图，保持原样`); continue; }
        const oldB = (prev && prev.maps && prev.maps[m.id] ? prev.maps[m.id].bosses : null) || m.detail.bosses || [];
        const oldS = (prev && prev.maps && prev.maps[m.id] ? prev.maps[m.id].spawns : null) || m.detail.spawns || [];
        const bits = bitsOf(oldB, oldS, f);
        if (bits.length) { changedMaps++; log(`[maps] ${m.name}：${bits.join('，')}`); }
      }
      if (!DRY) writeAtomic(outPath, JSON.stringify(overlay, null, 2));
      log(`[maps] ${DRY ? '（dry-run）' : ''}覆盖层 ${changedMaps ? '更新 ' + changedMaps + ' 张图' : '无变化'} -> ${path.relative(REPO, outPath)}`);
      return { changed: changedMaps > 0 };
    }

    for (const m of dump.maps) {
      const f = fresh.get(m.id);
      if (!f) { log(`[maps] ${m.name} 上游没有这张图，保持原样`); continue; }
      const bits = bitsOf(m.detail.bosses || [], m.detail.spawns || [], f);
      if (bits.length) {
        changedMaps++;
        log(`[maps] ${m.name}：${bits.join('，')}`);
        m.detail.bosses = f.bosses;
        m.detail.spawns = f.spawns;
      }
    }

    if (!changedMaps) {
      log('[maps] 无变化');
      return { changed: false };
    }
    if (!DRY) writeAtomic(MAPS, JSON.stringify(dump, null, 2));
    log(`[maps] ${DRY ? '（dry-run）' : ''}更新 ${changedMaps} 张图的 boss/spawn 字段`);
    return { changed: true };
  } finally {
    s.close();
  }
}

// ----------------------------------------------------------------------- main

(async () => {
  log(`=== 开始刷新 boss 数据（only=${ONLY} gameMode=${GAME_MODE}${DRY ? ' dry-run' : ''}）===`);
  let ok = true;
  if (ONLY === 'all' || ONLY === 'bosses') {
    try { refreshBossesDump(); } catch (e) { ok = false; log(`[bosses] 失败：${e.message}`); }
  }
  if (ONLY === 'all' || ONLY === 'maps') {
    try { await refreshMapsDump(); } catch (e) { ok = false; log(`[maps] 失败：${e.message}`); }
  }
  log(`=== 结束（${ok ? '成功' : '有失败项'}）===`);
  process.exit(ok ? 0 : 1);
})();
