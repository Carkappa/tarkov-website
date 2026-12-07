'use strict';

import { MapView, MARKER_GROUPS, makeProjection, isNewLocation, rightPinSignature } from './common/map-view.js';
import { filterTasks, groupTasks, groupTasksByMap, taskLocation, taskSummary, typeLabel, otherMapsWithLocation, questBringList, formatBringKeys, mapBringList, questsFingerprint, checkedCountByMap as questCountsByMap } from './common/quest-filter.js';
import { LIVE_FIELDS, liveEventFor, readLiveValue, patchFor, setPath, fieldOf } from './common/settings-live.js';
import { chanceSpotsText } from './common/key-chance.js';
import { floorLabel } from './common/floor-names.js';
import { createScaleStore } from './common/map-scale-store.js';
import { traderOrderIndex } from './common/trader-order.js';
import { buildQuestLines, lineProgress, inferDoneFromActive, lineMatchesQuery, stepsAfter, nextStepOf, activeShiftOnDone } from './common/quest-lines.js';
import { buildQuestGraph, graphIdsFor, layoutQuestGraph, edgePath, inferDoneFromGraph, successorClosure, prereqClosure, isolatedIds, NODE_W, NODE_H, TITLE_W } from './common/quest-graph.js';
import { burstFireworks, centerOf } from './common/fireworks.js';
import { QUEST_MODES, normMode, loadProgressByMode, serializeByMode } from './common/quest-progress.js';
import { storyCascadeTargets, storyPointGroups } from './common/story-progress.js';
import { computeProgress } from './common/progress-model.js';

const $ = (sel) => document.querySelector(sel);

import { api } from '../backend/api.js';
import { loadJson } from '../backend/data.js';

/**
 * 模式短标签（PVP / PVE / PVPS）。
 * 渲染层不能 require `src/game-mode.js`，所以这里留一份最小副本 —— 只做"键 -> 标签"，
 * 真正的规则（哪些表只有两套、PVPS 归到 regular）在主进程那边（src/game-mode.js）。
 */
function modeLabel(mode) {
  if (mode === 'pve') return 'PVE';
  if (mode === 'pvps') return 'PVPS';
  return 'PVP';
}

// 最近一次「新定位」事件的 positionAt：主进程每处理一张新截图都会刷新（坐标没变也会换）。
// 「定位后自动居中」开着时，拖动地图只是临时看一眼，新的一次定位要把跟随接回来。
let lastPosAt = null;

// 资料库「在地图上查看」的目标点：切图是异步的，先记下来，等那张图装好再聚焦。
let pendingFocus = null;
// 钥匙卡片「切到下一处用途」跨图时的落点：等新图装好，把卡片重开在那把锁上
// （见 jumpToUsage / applyPendingKeyCard）。
let pendingKeyCard = null;
// 正在加载的地图（同一张图只加载一次，见 applyMainState 第 1 步）
let mapLoadInFlight = null;

const state = {
  maps: [],
  detail: null,
  applyState: null,
  cfg: null,
  miniEnabled: null,   // 小地图雷达的**真实**开关（主进程 miniStatus.enabled）；cfg 那份可能是旧的
  season: null,        // 赛季文件刷点数据（data/season-documents.json）
  room: null,          // 房间联机状态（主进程广播过来的快照）
  autoShotStatus: null, // 定时自动截图的运行状态（主进程广播）
  ocrHotkey: null,      // OCR 查价快捷键的注册状态 {accel, ok, error, active}（主进程广播）
  autoShotHotkey: null, // 自动截图开关快捷键的注册状态（同上）
  miniHotkey: null,     // 小地图开关快捷键的注册状态（同上）
  fitnessMacroHotkey: null, // 自动健身宏双击快捷键的注册状态（同上）
  roomStatusPrev: null, // 上一次的房间状态（用来抓"刚变成 online"这个时刻）
  roomHintManual: null, // 手动写进提示行的那句（探测结果/表单校验），会被状态刷新让位
  roomHintTimer: null,  // 上面那句的到期定时器（到点自动回到"当前状态"该说的话）
  peersSig: null,      // 房间成员的图例指纹（变了才重建图例）
  roomQuestsSig: null, // 队友勾选任务的指纹（变了才重算任务图层）
  lastMapId: null,
  lastPosFile: null,
  lastAlertAt: null,   // 上一次战局提示音的时间戳（避免同一条状态重复响）
  questLogProgress: null, // 主进程从日志合并出的任务状态快照（按模式分开）
  update: null,        // 自动更新的运行态快照（主进程推送 / getUpdateState，见 renderUpdateState）
};

// 每张地图各自记住缩放倍率：切回哪张图就用那张图上次的倍率（见 common/map-scale-store.js）。
// 只给主窗口 —— 雷达的缩放由半径决定，切图后由 minimap.js#centerOnMap 重设。
const view = new MapView($('#map-root'), { scaleStore: createScaleStore(window.localStorage) });
// 主窗口是右键标点的发起方：通过主进程广播，让雷达窗口画同一个点和同一条人-点连线。
// applyingRemotePin 防止 state 回灌时再触发回调、形成广播回环。
let applyingRemotePin = false;
view.onRightPinChange = (pin) => {
  if (applyingRemotePin) return;
  try { api.setRightPin(pin); } catch {}
};
window.__view = view; // for self-checks (tools/e2e)

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------
async function init() {
  state.maps = await api.listMaps();
  // 转移点文字要用"地图 id -> 中文名"（数据里 description 只写"前往"时靠它补目的地）
  const mapNames = new Map();
  for (const m of state.maps) if (m.id && m.name && !mapNames.has(m.id)) mapNames.set(m.id, m.name);
  view.setMapNames(mapNames);
  state.cfg = await api.getConfig();
  state.applyState = await api.getState();
  // 赛季文件刷点（版本活动：在地图上找赛季文件）——静态快照，离线可用
  try {
    state.season = await (await fetch('data/season-documents.json')).json();
  } catch (e) {
    console.warn('Season document data missing', e);
    state.season = null;
  }

  // 地图下拉（用 id 作 value）：SVG 底图与已下瓦片底图的图都能选
  const sel = $('#map-select');
  renderMapSelect();
  sel.addEventListener('change', () => { if (sel.value) api.selectMap({ id: sel.value }); });

  // 按钮
  // 说明：所有顶栏按钮点完都主动 blur()，避免焦点留在按钮上时按空格/回车（Tab 导航后很容易发生）
  // 把开关又切一次——这正是"按一下 Tab 再点小地图，小地图就没了"的来源之一。
  const onToggle = (sel, fn) => {
    $(sel).addEventListener('click', (e) => {
      fn(e);
      e.currentTarget.blur();
    });
  };
  // 楼层下拉：默认停在"自动"（跟着玩家高度走），手动选层会同时上报主进程
  $('#floor-select').addEventListener('change', (e) => pickFloor(e.currentTarget.value));
  // 「固定地图方向」现在是**永久**的（用户 2026-11-12："永久固定地图方向，永远正北"）。
  // 顶栏那颗按钮留着当状态提示、且 disabled：不再接受点击，也不再写 rotateWithHeading。
  // 老配置里可能存着 rotateWithHeading: true（以前关过按钮），一律忽略 —— 见下面初始化和
  // applySettingsPatch 里的两处强制。雷达（minimap.js）是另一个 MapView 实例，
  // 它仍然可以车头朝上，别把 MapView 类里的旋转能力删掉。
  onToggle('#btn-legend', (e) => {
    $('#legend-panel').classList.toggle('collapsed');
    e.currentTarget.classList.toggle('active', !$('#legend-panel').classList.contains('collapsed'));
  });
  $('#legend-close').addEventListener('click', () => {
    $('#legend-panel').classList.add('collapsed');
    $('#btn-legend').classList.remove('active');
  });
  // 窄视口（高 DPI 缩放时 CSS 视口可能只有 ~950px）默认折叠图例，保证地图可视面积
  if (window.innerWidth < 1180) {
    $('#legend-panel').classList.add('collapsed');
    $('#btn-legend').classList.remove('active');
  }
  $('#legend-all').addEventListener('click', () => setAllToggles(true));
  $('#legend-none').addEventListener('click', () => setAllToggles(false));
  $('#btn-import').addEventListener('click', async () => {
    const res = await api.pickScreenshot();
    if (res && res.error) alert(res.error);
  });
  // Game folders (Chrome / Edge): the browser asks for permission once per folder.
  $('#set-shots-pick').addEventListener('click', () => connectFolder('screenshots'));
  $('#set-logs-pick').addEventListener('click', () => connectFolder('logs'));
  $('#set-shots-forget').addEventListener('click', () => disconnectFolder('screenshots'));
  $('#set-logs-forget').addEventListener('click', () => disconnectFolder('logs'));
  for (const b of document.querySelectorAll('[data-connect-folder]')) {
    b.addEventListener('click', () => connectFolder(b.dataset.connectFolder));
  }
  wireDataButtons();
  // 设置页最上面那排「自动 / PVP / PVE / PVPS」按钮：点一下改 #set-game-mode 并派发 input，
  // 剩下全交给 settings-live（写配置 + 主进程 refreshGameMode + 广播回来重画"当前生效"）。
  // 注意派发的是 input 而不是 change —— SELECT 在 liveEventFor() 里认的就是 input。
  $('#set-mode-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('.mode-btn');
    if (!btn) return;
    const sel = $('#set-game-mode');
    if (!sel) return;
    const want = btn.dataset.mode;
    if (sel.value !== want) {
      sel.value = want;
      sel.dispatchEvent(new Event('input', { bubbles: true }));
    }
    // 先自己对齐一次：主进程广播回来之前也要有反馈（广播会再调一遍，幂等）
    syncModeButtons();
  });
  $('#btn-settings').addEventListener('click', openSettings);
  $('#btn-library').addEventListener('click', () => api.openLibrary({}));
  // Drawing tools stay folded away until "Draw" is clicked; folding them ends drawing mode.
  $('#btn-draw').addEventListener('click', (e) => {
    const bar = $('#anno-bar');
    const show = bar.classList.contains('hidden');
    bar.classList.toggle('hidden', !show);
    e.currentTarget.classList.toggle('active', show);
    e.currentTarget.setAttribute('aria-expanded', String(show));
    if (!show && anno.active) $('#anno-cancel').click();
    e.currentTarget.blur();
    view.handleResize();
  });
  $('#settings-about').addEventListener('click', () => {
    $('#settings-dialog').close();
    openAbout();
  });
  // 关于页里的外部链接（原项目地址 / tarkov.dev / 中文 Wiki）：一律交给系统浏览器，渲染层不做任何跳转
  for (const a of document.querySelectorAll('#about-dialog a[href^="http"]')) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      api.openExternal(e.currentTarget.href);
    });
  }

  // 尺子测距
  onToggle('#btn-measure', (e) => {
    const on = e.currentTarget.classList.toggle('active');
    view.setMeasureMode(on);
    $('#measure-tip').classList.toggle('hidden', !on);
  });
  // 标记点击 -> 信息卡片
  view.onMarkerClick = (m) => showInfoCard(m);
  // 点地图上的任务区域中心点/刷新点 -> 任务详情卡
  view.onQuestClick = (item, zone) => showQuestCard(item, zone);
  bindShotViewer();
  initQuests();
  initStories();
  initProgress();
  initAnnos();

  // 应用初始配置到视图
  view.setMarkerToggles(state.cfg.markerToggles);
  view.setLabelToggles(state.cfg.labelToggles); // 图例大类里"关掉文字"的（只留图标）
  view.setOffFloorStyle(offFloorOf(state.cfg));
  // 定位自动居中：**永久开着**（用户 2026-11-15 把顶栏那颗按钮和设置里的开关都删了）。
  // 拖动地图仍然只是"临时往旁边看一眼"，下一次定位会把跟随接回来（见 applyMainState）。
  view.setViewMode({ follow: true });
  // 地图方向永久正北：**不看配置**（老存档里可能有 rotateWithHeading: true）。
  // 按钮恒亮且 disabled，任何路径都别把 rotate 传成 true。
  $('#btn-rotate')?.classList.add('active');   // 这个按钮在部分布局里已经没有了，别让 init 崩
  view.setViewMode({ rotate: false });
  view.setMarkerScale(state.cfg.markerScale || 1);
  view.setMarkerGroupScales(state.cfg.markerGroupScales || null);   // 图例里单独调的倍率
  view.setMarkerSizeLimits(state.cfg.markerMinSize, state.cfg.markerMaxSize);
  view.setLabelScale(state.cfg.labelScale || 1);
  view.setMarkerLabelScale(state.cfg.markerLabelScale || 1);
  applyAutoZoom(state.cfg.autoZoom !== false);

  // 视口变化 -> 同步小地图
  view.onViewChange = (viewport) => api.syncViewport(viewport);
  view.onPlayerSettled = onPlayerSettled;
  // 拖右下角改窗口大小：底图 viewBox 与覆盖层里的屏幕坐标都要按新尺寸重算，
  // 否则地图背景会被拉伸、而标记/侧栏位置不动 —— 看着就是"图例和地图背景错位"。
  // （MapView 内部还挂了一个 ResizeObserver 兜住非 window 的尺寸变化，两条路都走同一个 rAF 合并）
  window.addEventListener('resize', () => view.handleResize());

  // 主进程状态推送
  api.onState((s) => applyMainState(s));
  // 资料库「在地图上查看」：{mapId, x, z}。切图是异步的（要加载图块/详情），
  // 所以这里只记下目标，等 applyMainState 把那张图装好之后再聚焦。
  api.onMapFocus((f) => {
    if (!f || !f.mapId) return;
    pendingFocus = { mapId: f.mapId, x: Number(f.x), z: Number(f.z) };
    // 主进程在发这条之前已经广播过新地图了，这里**不要**再 selectMap：
    // 多一次广播就多一次 applyMainState，重复 setMap 会把刚聚焦好的视野重置掉。
    // 只有当前图已经是目标图时才立刻聚焦，否则等状态推送把图装好（applyMainState 1b）。
    if (state.detail && state.detail.id === f.mapId) applyPendingFocus();
  });
  // 跳蚤价格后台刷新（每 10 分钟）：任务卡上"要交的物资值多少钱"是按价格索引算的，
  // 作废后下次展开任务重新读 price-index.json 就是新价（不重画整个界面，免得打断看地图）。
  api.onPricesUpdated(() => {
    quest.priceIndex = null;
    quest.priceIndexLoading = null;
  });
  await applyMainState(state.applyState);
  // index.html#library (also where a directly opened library.html sends people): open the library.
  if (/^#library\b/.test(location.hash)) {
    const params = new URLSearchParams(location.hash.slice('#library'.length).replace(/^&/, ''));
    api.openLibrary({ tab: params.get('tab') || undefined, id: params.get('id') || undefined });
    history.replaceState(null, '', location.pathname + location.search);
  }
}

function setAllToggles(on) {
  const toggles = {};
  for (const key of Object.keys(MARKER_GROUPS)) toggles[key] = on;
  // 也要覆盖"别的图上出现过、当前图例里没有"的组（例如 reserve 的银行保险箱、
  // 其它赛季文件类型）：否则全关之后切到那张图，这些组仍然是开着的。
  for (const key of Object.keys(view.markerToggles || {})) toggles[key] = on;
  for (const gid of view.allGroupIds()) toggles[gid] = on;
  api.setConfig({ markerToggles: toggles });
  view.setMarkerToggles(toggles);
  renderLegend();
}

// ---------------------------------------------------------------------------
// 图例面板：按大类分组，每组一个"批量显示/隐藏"的组开关（三态：全开/部分/全关）
// 组头左侧的小三角可折叠该组（面板很长时很方便），折叠状态在重绘后保持
// ---------------------------------------------------------------------------
const collapsedLegendGroups = new Set();

/**
 * 图例里「→」轮流定位的游标：图例项 id -> 下一次该去第几个标记。
 *
 * 放在模块级而不是每次 renderLegend 重建：图例会因为勾选/切图重画，
 * 重画后从第 0 个重新开始会让人"刚看到第 3 个，一勾别的又跳回最近那个"。
 */
const legendCursor = new Map();

/** 图例单类倍率的档位（用户 2026-11-15 追加 0.5x；上限 4x） */
const SCALE_STEPS = [0.5, 1, 2, 3, 4];

/**
 * 打开某个标记的信息卡（图例「→」定位过去之后要顺手弹出来）。
 *
 * 普通标记走 showInfoCard；任务区域 / 刷新点走 showQuestCard（那张卡要 item + zone）。
 * 分成两条是因为任务点不是普通 marker（它单独画在 questLayer 里）。
 */
function openMarkerCard(m) {
  if (!m) return;
  if (m.questItem && m.questZone) showQuestCard(m.questItem, m.questZone);
  else showInfoCard(m);
}

function renderLegend() {
  const body = $('#legend-body');
  // 室内地名那一行只在立交桥露出来（用户只要那张图的开关）；其余图保持原样 —— 一行「地名」。
  // 数据侧照样按高度分了两组（工厂/实验室的楼上房间名也在 labelUpper 里），只是不给单独一行。
  const legend = (view.getLegend ? view.getLegend() : [])
    .map((g) => (g.id === 'g-label' && !isInterchangeMap()
      ? { ...g, items: (g.items || []).filter((it) => it.id !== 'labelUpper') }
      : g))
    .filter((g) => (g.items || []).length > 0);
  body.innerHTML = '';
  // 一次性插入：原来每个 section 都 appendChild 到 body，二三十个组就是二三十次
  // DOM 变更（每次都可能让浏览器重算布局）。攒进 fragment 最后插一次。
  const legendFrag = document.createDocumentFragment();
  for (const group of legend) {
    const sec = document.createElement('div');
    sec.className = 'legend-section';

    // 组头一行两个开关：左边的勾选框 = "这一大类还画不画"，右边的 "Aa" = "这一类画不画文字"。
    // 两者必须互不影响，所以外层不能再是 <label>（嵌套 label 里点内层勾选框会连带触发外层），
    // 改成 div，把"左边那一坨"包成自己的 label。
    const head = document.createElement('div');
    head.className = 'legend-group';
    head.innerHTML = `
      <label class="legend-group-main">
        <span class="legend-caret"></span>
        <input type="checkbox" class="legend-group-box" />
        <span class="legend-group-name"></span>
        <span class="legend-count"></span>
      </label>
      <label class="legend-text-toggle">
        <input type="checkbox" class="legend-text-box" />
        <span class="legend-text-glyph">Aa</span>
      </label>`;
    head.querySelector('.legend-group-name').textContent = group.label;
    const box = head.querySelector('.legend-group-box');
    const caret = head.querySelector('.legend-caret');
    const countEl = head.querySelector('.legend-count');
    const textBox = head.querySelector('.legend-text-box');
    const textWrap = head.querySelector('.legend-text-toggle');
    box.title = `${group.label}: show / hide this whole group`;
    // "Aa"：只有真的会写字的大类才给可点的勾选框（其余给一句说明，别让用户点了没反应）。
    // 地名本身就是文字，关掉它等于整类隐藏 —— 用左边那个勾选框更直白。
    const canHideText = group.text === true;
    textBox.checked = canHideText ? (view.labelToggles || {})[group.id] !== false : true;
    textBox.disabled = !canHideText;
    textWrap.classList.toggle('off', !canHideText);
    textWrap.title = canHideText
      ? `Show / hide the names of "${group.label}" on the map (off = icons only)`
      : (group.id === 'g-label'
        ? 'Place names are text already: untick the box on the left to hide them'
        : 'This group has only icons / shapes on the map, no text');
    textBox.addEventListener('change', () => {
      const patch = {};
      patch[group.id] = textBox.checked;
      state.cfg = mergeSettings(state.cfg, { labelToggles: patch });
      view.setLabelToggles(patch);                 // 主地图立刻生效
      api.setConfig({ labelToggles: patch }).catch(() => {}); // 落盘 + 广播给雷达
    });
    const isCollapsed = () => collapsedLegendGroups.has(group.id);
    const paintCaret = () => { caret.textContent = isCollapsed() ? '▶' : '▼'; };
    caret.title = 'Collapse / expand this group';
    caret.addEventListener('click', (e) => {
      e.preventDefault(); // 阻止 label 把点击转成勾选框
      e.stopPropagation();
      if (isCollapsed()) collapsedLegendGroups.delete(group.id);
      else collapsedLegendGroups.add(group.id);
      sec.classList.toggle('collapsed', isCollapsed());
      paintCaret();
    });
    const syncHead = () => {
      const on = group.items.filter((it) => view.groupVisible(it.id)).length;
      box.checked = on === group.items.length;
      box.indeterminate = on > 0 && on < group.items.length;
      countEl.textContent = `${on}/${group.items.length}`;
      sec.classList.toggle('all-off', on === 0);
    };
    syncHead();
    paintCaret();
    sec.classList.toggle('collapsed', isCollapsed());
    box.addEventListener('change', () => {
      const toggles = {};
      for (const it of group.items) toggles[it.id] = box.checked;
      // 「地名」这个头管两批：户外地名 + 室内地名。非立交桥的图上室内那行不显示，
      // 但它照样得跟着这个头走 —— 否则会出现"勾了地名却还剩一批关不掉的字"。
      if (group.id === 'g-label') toggles.labelUpper = box.checked;
      api.setConfig({ markerToggles: toggles });
      view.setMarkerToggles(toggles);
      renderLegend();
    });
    sec.appendChild(head);

    const itemsWrap = document.createElement('div');
    itemsWrap.className = 'legend-items';
    for (const it of group.items) {
      const row = document.createElement('label');
      row.className = 'legend-item';
      const checked = view.groupVisible(it.id);
      // 图例图标 = 该组在地图上实际会出现的图标（最多 3 个），这样"地图上看到的图标图例里一定有"
      const iconList = (it.icons && it.icons.length ? it.icons : it.icon ? [it.icon] : []).slice(0, 3);
      const iconHtml = it.swatch
        ? legendSwatch(it.swatch, it.color, it.initial)
        : iconList.length
          ? `<span class="legend-icons">${iconList.map((f) => `<img class="legend-icon" src="data/icons/${f}" alt="">`).join('')}</span>`
          : it.id === 'label' || it.id === 'labelUpper'
            ? '<span class="legend-glyph" title="Place names on the map">Aa</span>'
            : `<span class="legend-dot" style="background:${it.color}"></span>`;
      // 队友昵称是**网络来的字符串**，一律转义再进 innerHTML（不然能被注入 HTML）
      const safeLabel = escapeHtml(it.label);
      const whenHtml = it.when ? ` <span class="legend-when">· ${escapeHtml(it.when)}</span>` : '';
      row.innerHTML = `
        <input type="checkbox" ${checked ? 'checked' : ''} data-group="${it.id}">
        ${iconHtml}
        <span class="legend-name" title="${safeLabel}">${safeLabel}${whenHtml}</span>
        <span class="legend-count">${it.count}</span>`;
      // 两个小按钮（用户 2026-11-15）：「→」轮流看这一类的图标位置；「Nx」单独调这一类的大小。
      // 玩家 / 轨迹 / 标注 / 队友这几项不是"地图上的图标点"，没有可定位的东西，不给箭头。
      const noGoto = it.id === 'player' || it.id === 'trail' || it.id === 'anno'
        || String(it.id).startsWith('peer:') || String(it.id).startsWith('quest:peer:');
      if (!noGoto) {
        const gotoBtn = document.createElement('button');
        gotoBtn.type = 'button';
        gotoBtn.className = 'legend-goto';
        gotoBtn.textContent = '→';
        gotoBtn.title = it.count > 0
          ? 'Cycle through these markers on the map (nearest to you first)'
          : 'Nothing of this kind on this map';
        gotoBtn.disabled = !(it.count > 0);
        gotoBtn.addEventListener('click', (e) => {
          e.preventDefault();   // row 是 <label>：不拦的话点按钮会顺带勾/取消勾
          e.stopPropagation();
          const marks = view.markersOfGroup(it.id);
          if (!marks.length) return;
          const at = legendCursor.get(it.id) || 0;
          const m = marks[at % marks.length];
          legendCursor.set(it.id, (at + 1) % marks.length);
          focusWorld(m.x, m.z);
          openMarkerCard(m);   // 定位过去的同时把它的信息卡弹出来（左上角）
          gotoBtn.title = `${(at % marks.length) + 1}/${marks.length} · click again for the next one`;
        });
        row.appendChild(gotoBtn);
      }
      const zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.className = 'legend-zoom';
      const curScale = view.markerGroupScale(it.id);
      zoomBtn.textContent = curScale + 'x';
      zoomBtn.title = 'Icon size for this kind only (cycles 0.5x → 1x → 2x → 3x → 4x)';
      zoomBtn.classList.toggle('on', curScale !== 1);
      zoomBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        // 档位 0.5 / 1 / 2 / 3 / 4（用户 2026-11-15 追加 0.5x）：找当前档位的下一个
        const cur = view.markerGroupScale(it.id);
        const at = SCALE_STEPS.indexOf(cur);
        const next = SCALE_STEPS[(at + 1) % SCALE_STEPS.length];
        // 整体合并（不能只传一项，mergeSettings 是浅合并，会把别的类冲掉）
        const scales = { ...(state.cfg.markerGroupScales || {}), [it.id]: next };
        state.cfg = mergeSettings(state.cfg, { markerGroupScales: scales });
        view.setMarkerGroupScales(scales);
        api.setConfig({ markerGroupScales: scales }).catch(() => {});
        zoomBtn.textContent = next + 'x';
        zoomBtn.classList.toggle('on', next !== 1);
      });
      row.appendChild(zoomBtn);
      row.querySelector('input').addEventListener('change', (e) => {
        const gid = e.target.dataset.group;
        const toggles = {};
        toggles[gid] = e.target.checked;
        api.setConfig({ markerToggles: toggles });
        view.setMarkerToggles(toggles);
        syncHead(); // 只更新组头状态，不重建面板（避免滚动位置跳动）
      });
      itemsWrap.appendChild(row);
    }
    sec.appendChild(itemsWrap);

    legendFrag.appendChild(sec);
  }
  body.appendChild(legendFrag);
}

// ---------------------------------------------------------------------------
// 关于
// ---------------------------------------------------------------------------
function openAbout() {
  const st = state.applyState || {};
  const ver = st.appVersion || '';
  $('#about-ver').textContent = ver ? `v${ver}` : '';
  $('#about-dialog').showModal();
}

/**
 * 设置页顶部那条「当前生效：PVE（日志判定）」。
 *
 * 为什么要单独一个函数：用户报「日志无法自动检测 PVPS」时，第一件事是分清
 * "日志里根本没有赛季信息" 还是 "有但没解析到" —— 原始证据（Session mode / 网关）
 * 就挂在这行的悬浮提示上。改模式按钮、日志判定变化、重开设置页都要刷新它。
 */
function renderGameModeNow() {
  const el = $('#set-game-mode-now');
  if (!el) return;
  const srcTxt = state.gameModeSource === 'logs' ? 'from logs' : state.gameModeSource === 'config' ? 'locked' : 'default';
  // state.gameMode 在第一次广播前是空的，这里兜默认 PVE，别让整行空着
  el.textContent = `Active: ${modeLabel(state.gameMode || 'pve')} (${srcTxt})`;
  const d = state.gameModeDetail;
  el.title = d
    ? `From the logs: Session mode = ${d.sessionMode || '(not found)'}, main gateway = ${d.gateway || '(not found)'}\n`
      + (d.seasonHost ? `This session briefly used a season gateway ${d.seasonHost} (not the main gateway, ignored; it doesn't make this PVP season)\n` : '')
      + 'If a season character\'s logs also say Regular with the gw-pvp gateway, there\'s no signal to detect it from: pick PVP season by hand.'
    : 'No Session mode read from the logs yet (start the game once, or check the Logs folder in Settings → Game folders)';
}

/**
 * 顶部那排模式按钮跟 `#set-game-mode` 对齐。
 *
 * **唯一真值是那个 select**（settings-live 认它、存盘和主进程广播都走它），
 * 按钮只是外衣：点按钮 = 改 select 的值 + 派发 input。别再另开一条写配置的通路，
 * 否则"按钮点了但没存盘"这种问题会很难查。
 */
function syncModeButtons() {
  const sel = $('#set-game-mode');
  const cur = sel ? sel.value : 'auto';
  for (const b of document.querySelectorAll('#set-mode-bar .mode-btn')) {
    const on = b.dataset.mode === cur;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

function openSettings() {
  const c = state.cfg;
  $('#set-auto-zoom').checked = c.autoZoom !== false;
  $('#set-offfloor').value = offFloorOf(c);
  $('#set-auto-floor').checked = c.autoFloor !== false;
  $('#set-task-colors').checked = quest.ui.taskColors === true;
  $('#set-game-mode').value = ['auto', 'regular', 'pve', 'pvps'].includes(c.gameMode) ? c.gameMode : 'auto';
  renderGameModeNow();
  syncModeButtons();
  $('#set-sound').checked = c.sound !== false;
  $('#set-alert-lead').value = c.alertLeadSec ?? 3;
  $('#set-auto-delete').checked = !!c.autoDeleteScreenshots;
  $('#set-map-opacity').value = c.mapOpacity ?? 1;
  $('#set-marker-scale').value = c.markerScale ?? 1;
  $('#set-marker-min').value = c.markerMinSize ?? 9;
  $('#set-marker-max').value = c.markerMaxSize ?? 22;
  $('#set-label-scale').value = c.labelScale ?? 1;
  $('#set-marker-label-scale').value = c.markerLabelScale ?? 1;
  $('#set-quest-opacity').value = quest.ui.opacity;
  renderHideoutLevels();
  renderFolderStatus();
  syncRangeVals();
  $('#settings-dialog').showModal();
}

// ---------------------------------------------------------------------------
// Game folders (replaces the desktop app's log / screenshot directory settings).
// The browser can only read a folder after the user picks it once; Chrome / Edge
// remember the choice and may ask "allow again?" on later visits.
// ---------------------------------------------------------------------------
const FOLDER_TEXT = {
  none: 'Not connected',
  'needs-permission': 'Click Connect to allow again',
  watching: 'Connected',
  error: 'Error',
  unsupported: 'Not supported in this browser',
};

async function connectFolder(kind) {
  try {
    const res = await api.connectFolder(kind);
    if (res && res.error) alert(res.error);
  } catch (e) {
    alert(`Could not connect the folder: ${(e && e.message) || e}`);
  }
  renderFolderStatus();
}

async function disconnectFolder(kind) {
  try {
    await api.disconnectFolder(kind);
  } catch (e) {
    alert(`Could not disconnect the folder: ${(e && e.message) || e}`);
  }
  renderFolderStatus();
}

function folderLine(f, kind) {
  if (!f) return FOLDER_TEXT.none;
  const base = FOLDER_TEXT[f.state] || f.state;
  // Only name the folder when it isn't the obvious one ("Screenshots" / "Logs").
  const obvious = f.name && f.name.toLowerCase() === kind;
  return f.name && f.state !== 'none' && !obvious ? `${base} · ${f.name}` : base;
}

function renderFolderStatus() {
  const folders = state.folders || {};
  const supported = folders.supported !== false;
  const unsup = $('#set-folders-unsupported');
  if (unsup) unsup.hidden = supported;
  for (const [kind, sel, btn, forget] of [
    ['screenshots', '#set-shots-status', '#set-shots-pick', '#set-shots-forget'],
    ['logs', '#set-logs-status', '#set-logs-pick', '#set-logs-forget'],
  ]) {
    const f = folders[kind];
    const el = $(sel);
    if (el) {
      el.textContent = supported ? folderLine(f, kind) : FOLDER_TEXT.unsupported;
      el.className = `folder-status ${f ? f.state : 'none'}`;
      el.title = (f && f.error) || '';
    }
    const b = $(btn);
    if (b) {
      b.disabled = !supported;
      b.textContent = f && f.state === 'watching' ? 'Change…' : (f && f.state === 'needs-permission' ? 'Allow' : 'Connect…');
    }
    const fb = $(forget);
    if (fb) fb.hidden = !supported || !f || f.state === 'none';
  }
  const btn = $('#btn-connect');
  if (btn) {
    const both = folders.screenshots && folders.screenshots.state === 'watching' && folders.logs && folders.logs.state === 'watching';
    btn.classList.toggle('active', !!both);
    btn.classList.toggle('warn', [folders.screenshots, folders.logs].some((f) => f && f.state === 'needs-permission'));
  }
}

function openFolderSettings() {
  openSettings();
  const card = $('#set-folders');
  if (card) {
    card.classList.remove('collapsed');
    card.scrollIntoView({ block: 'nearest' });
  }
}

// Backup / restore: everything lives in localStorage, which a browser cleanup can wipe.
function wireDataButtons() {
  const note = (text) => { const el = $('#data-state'); if (el) el.textContent = text; };
  $('#data-export').addEventListener('click', () => {
    const blob = new Blob([api.exportData()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `aquamap-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    note('Backup downloaded.');
  });
  $('#data-import').addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      try {
        await api.importData(await file.text());
        note('Backup imported. Reloading…');
        setTimeout(() => location.reload(), 600);
      } catch (e) {
        note(`Import failed: ${(e && e.message) || e}`);
      }
    }, { once: true });
    input.click();
  });
  $('#data-reset').addEventListener('click', () => {
    if (!confirm('Delete all settings, quest progress, hideout levels and drawings saved in this browser?')) return;
    api.resetData();
    location.reload();
  });
  $('#btn-connect').addEventListener('click', openFolderSettings);
  $('#st-log').addEventListener('click', openFolderSettings);
  $('#st-shot').addEventListener('click', openFolderSettings);
}

/**
 * 配置里的"其它楼层的标记"策略。
 * 老存档只有 showAllMarkers（true/false），没有 offFloorStyle —— 这里兜住。
 */
function offFloorOf(cfg) {
  const v = cfg && cfg.offFloorStyle;
  if (v === 'ghost' || v === 'hide' || v === 'all') return v;
  return cfg && cfg.showAllMarkers === false ? 'hide' : 'all';
}

/** 两个控件（勾选框 + 下拉框）都对齐到视图当前的真实策略，避免显示互相打架 */
function syncOffFloorControls() {
  const style = view.offFloorStyle || 'all';
  const sel = $('#set-offfloor');
  if (sel) sel.value = style;
}

// ---------------------------------------------------------------------------
// 设置面板：改动**即时生效**（没有「保存 / 取消」按钮）
//
// 设计：控件 -> 配置字段只有一张表（renderer/common/settings-live.js#LIVE_FIELDS），
// 每个控件在 liveEventFor() 说的事件上把值写进配置，主进程 config:set 会立刻落盘并广播，
// 所以雷达/主地图当场就变。滑块这类高频控件按 60ms 领头节流，免得一次拖动写上百次磁盘。
// 「文本框 / 数字框」用 change（回车或失焦）而不是 input：目录每敲一个字就重启日志监听
// 会把"进图自动切图"搞坏（见 main.js#syncWatchers 的注释）。
// ---------------------------------------------------------------------------

/** 深合并一份配置补丁（room/autoShot 这类子对象不能整体替换掉） */
function mergeSettings(base, patch) {
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(patch || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v)
      ? { ...((base && typeof base[k] === 'object' && base[k]) || {}), ...v }
      : v;
  }
  return out;
}

/** 配置变了要立刻反映到主界面上（视图、顶栏按钮、任务面板） */
function applyPatchToViews(patch) {
  if (!patch) return;
  // 其它楼层的标记：下拉框（offFloorStyle）是主，勾选框（showAllMarkers）是它的两个极端取值。
  // 两个都改时以下拉框为准（同一次补丁里 applyControlNow 只带其中一个，不会打架）。
  if ('offFloorStyle' in patch) {
    view.setOffFloorStyle(offFloorOf(state.cfg));
    syncOffFloorControls();
  } else if ('showAllMarkers' in patch) {
    view.setShowAllHeights(!!patch.showAllMarkers);
    syncOffFloorControls();
  }
  if ('autoZoom' in patch) applyAutoZoom(patch.autoZoom !== false);
  if ('mapOpacity' in patch) view.setMapOpacity(patch.mapOpacity);
  if ('markerScale' in patch) view.setMarkerScale(patch.markerScale);
  if ('markerGroupScales' in patch) view.setMarkerGroupScales(patch.markerGroupScales);
  if ('markerMinSize' in patch || 'markerMaxSize' in patch) {
    view.setMarkerSizeLimits(
      patch.markerMinSize != null ? patch.markerMinSize : undefined,
      patch.markerMaxSize != null ? patch.markerMaxSize : undefined
    );
  }
  if ('labelScale' in patch) view.setLabelScale(patch.labelScale);
  if ('markerLabelScale' in patch) view.setMarkerLabelScale(patch.markerLabelScale);
  if ('labelToggles' in patch) view.setLabelToggles(patch.labelToggles);
  if ('rotateWithHeading' in patch) {
    // 永久正北：即使主进程推来 rotateWithHeading: true（老配置/别的窗口改的），也不旋转
    view.setViewMode({ rotate: false });
    $('#btn-rotate')?.classList.add('active');
  }
  if (patch.quests) {
    quest.ui = { ...quest.ui, ...patch.quests };
    if (patch.quests.opacity != null) view.setQuestOpacity(Number(quest.ui.opacity) || 0.18);
    if ('taskColors' in patch.quests) { syncQuestLayer(); syncQuestColorStrips(); }
    saveQuestCfg();
  }
}

/** 把某个控件当前的值应用下去（滑块拖动、开关点击、选完目录、按下按键捕获都走这里） */
function applyControlNow(sel) {
  const field = fieldOf(sel);
  const el = $(sel);
  if (!field || !el) return null;
  const value = readLiveValue(field, el);
  // 任务那一组是"整份写回"（quest.ui 里还有勾选/筛选状态），不走 config:set 的增量补丁
  if (field.path.startsWith('quests.')) {
    const key = field.path.slice('quests.'.length);
    quest.ui[key] = value;
    if (key === 'opacity') view.setQuestOpacity(Number(value) || 0.18);
    if (key === 'taskColors') { syncQuestLayer(); syncQuestColorStrips(); }
    saveQuestCfg();
    state.cfg = mergeSettings(state.cfg, setPath({}, field.path, value));
    return value;
  }
  const patch = patchFor(field, el);
  state.cfg = mergeSettings(state.cfg, patch);
  applyPatchToViews(patch);
  api.setConfig(patch).catch(() => {});
  return value;
}

// 滑块：60ms 领头节流（在途最多一个，触发时读的是最新值）
const liveTimers = new Map();
function scheduleLive(sel, immediate) {
  if (immediate) return applyControlNow(sel);
  if (liveTimers.has(sel)) return;
  liveTimers.set(sel, setTimeout(() => {
    liveTimers.delete(sel);
    applyControlNow(sel);
  }, 60));
  return null;
}

/** 滑块右边那个当前值（实时生效时最需要"我到底调到了多少"） */
function updateRangeVal(el) {
  const b = el.nextElementSibling;
  if (b && b.classList.contains('range-val')) b.textContent = el.value;
}
function syncRangeVals() {
  for (const el of document.querySelectorAll('#settings-dialog input[type=range]')) updateRangeVal(el);
}

// ---------------------------------------------------------------------------
// 藏身处设施等级（设置页）：OCR 浮窗里的「藏身处」需求只提示还没建到的那一级
// ---------------------------------------------------------------------------
// 设施清单（normalizedName / 中文名 / 最高等级）由主进程给（IPC hideout:facilities）：
// 中文名映射只在 src/hideout-names.js 有一份，渲染层再抄一份迟早对不上。
// 存的是 settings.hideoutLevels = { medstation: 2, ... }，0 / 缺省 = 没建（那一级照常提示）。
const hideoutUi = { list: null, loading: null };

function ensureHideoutFacilities() {
  // 空结果**不缓存**：原来 `if (hideoutUi.list)` 对 [] 也成立，于是主进程第一次读文件失败
  // （Windows 上价格刷新 rename 撞上读取）之后，设置页就永久显示「没加载出来」，
  // 只能重启软件。现在每次重新问主进程，它那边有 30 秒冷却 + 打开设置页强制重载的兜底。
  if (hideoutUi.list && hideoutUi.list.length) return Promise.resolve(hideoutUi.list);
  if (hideoutUi.loading) return hideoutUi.loading;
  hideoutUi.loading = (async () => {
    try {
      const list = await api.hideoutFacilities();
      hideoutUi.list = Array.isArray(list) ? list : [];
    } catch (e) {
      console.warn('Couldn\'t load the hideout station list', e);
      hideoutUi.list = [];
    } finally {
      hideoutUi.loading = null;   // 别让失败的 Promise 被后续调用复用
    }
    return hideoutUi.list;
  })();
  return hideoutUi.loading;
}

/**
 * 配置里的藏身处等级，**按模式分开**（用户 2026-11-12："…藏身处等级分开处理"）。
 * 形状：settings.hideoutLevelsByMode = { regular: {medstation:2}, pve: {...}, pvps: {...} }。
 * 老存档的 settings.hideoutLevels（不分模式）由主进程在判定出模式后迁移过来。
 */
function hideoutLevelsByModeCfg() {
  const v = state.cfg && state.cfg.hideoutLevelsByMode;
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

/** 当前模式那一份（设置页这些下拉显示/编辑的就是它） */
function hideoutLevelsCfg() {
  const all = hideoutLevelsByModeCfg();
  const one = all[hideoutMode()];
  return one && typeof one === 'object' && !Array.isArray(one) ? one : {};
}

/** 当前进度属于哪个模式（进度还没初始化时退回 state.gameMode） */
function hideoutMode() {
  return normMode(quest.progressMode || state.gameMode);
}

function saveHideoutLevel(key, level) {
  const mode = hideoutMode();
  const all = { ...hideoutLevelsByModeCfg() };
  const next = { ...(all[mode] && typeof all[mode] === 'object' ? all[mode] : {}) };
  if (level > 0) next[key] = level;
  else delete next[key];
  all[mode] = next;
  // 注意：不能用 mergeSettings —— 它对子对象是"合并"，删掉的键会留在里面，
  // 于是"改成未建"永远生效不了。
  // 三个模式必须整份写回去：主进程对 hideoutLevelsByMode 是整体替换。
  state.cfg = { ...(state.cfg || {}), hideoutLevelsByMode: all };
  api.setConfig({ hideoutLevelsByMode: all }).catch(() => {});
}

async function renderHideoutLevels() {
  const box = $('#set-hideout-levels');
  if (!box) return;
  const list = await ensureHideoutFacilities();
  if (!list.length) {
    box.textContent = 'Hideout data didn\'t load: couldn\'t read data/market-dump.json. '
      + 'Reload the page in a moment; if it keeps happening the site is missing that file.';
    return;
  }
  const cfg = hideoutLevelsCfg();
  box.innerHTML = '';
  for (const f of list) {
    const row = document.createElement('label');
    row.className = 'hl-row';
    const name = document.createElement('span');
    name.className = 'hl-name';
    name.textContent = f.name;
    name.title = `${f.key} · max Lv${f.maxLevel}`;
    const sel = document.createElement('select');
    sel.dataset.hideout = f.key;
    sel.title = `${f.name}: the level you've built (Not built = that level's items are still listed)`;
    for (let lv = 0; lv <= f.maxLevel; lv++) {
      const o = document.createElement('option');
      o.value = String(lv);
      o.textContent = lv ? `Lv${lv}` : 'Not built';
      sel.appendChild(o);
    }
    sel.value = String(Math.min(f.maxLevel, Math.max(0, Number(cfg[f.key]) || 0)));
    sel.addEventListener('change', () => saveHideoutLevel(f.key, Number(sel.value) || 0));
    row.append(name, sel);
    box.appendChild(row);
  }
}

function bindLiveSettings() {
  for (const el of document.querySelectorAll('#settings-dialog input[type=range]')) {
    if (el.nextElementSibling && el.nextElementSibling.classList.contains('range-val')) continue;
    const b = document.createElement('b');
    b.className = 'range-val';
    el.insertAdjacentElement('afterend', b);
    el.addEventListener('input', () => updateRangeVal(el));
  }
  for (const f of LIVE_FIELDS) {
    const el = $(f.sel);
    if (!el) continue;
    const ev = liveEventFor(el);
    el.addEventListener(ev, () => scheduleLive(f.sel, ev === 'change'));
  }
  // 自检 / CDP 验收用：把"设置页的每个控件都能立刻生效"变成可断言的东西
  window.__settings = {
    fields: LIVE_FIELDS,
    apply: (sel) => applyControlNow(sel),
    control: (sel) => { const el = $(sel); return el ? { type: el.type, tag: el.tagName, event: liveEventFor(el) } : null; },
  };
}

// ---------------------------------------------------------------------------
// 状态应用
// ---------------------------------------------------------------------------
let autoZoom = true;

function applyAutoZoom(v) { autoZoom = v !== false; }

// Last full state received; incremental broadcasts without `config` reuse its config.
let lastMainState = null;

async function applyMainState(s) {
  if (!s) return;
  // 暂时不弹（用户 2026-11-26）：提示条先关掉，小地图切方形的逻辑保留。
  // 想恢复：把下面这行取消注释即可（函数和 DOM/CSS 都还在）。
  if (s.config === undefined) {
    // 增量广播：补回上次的 config
    if (lastMainState && lastMainState.config) s = { ...s, config: lastMainState.config };
    else {
      // 极端情况（窗口刚重载、主进程还没发过全量）：主动要一次，别让界面空着
      try { s = { ...s, config: await api.getConfig() }; } catch { s = { ...s, config: {} }; }
    }
  }
  lastMainState = s;
  // 底图模式：'tiles' = 卫星图，其余 = 抽象图（用户 2026-11-24）
  view.renderMode = (s.config && s.config.mapRenderMode === 'tiles') ? 'tiles' : 'svg';
  syncRenderModeSwitch();
  // 标点：从主进程 state 回灌（程序重启 / 别的窗口改过）。值没变就别重绘覆盖层。
  const remotePin = s.rightPin || null;
  const curPin = view.rightPin;
  const samePin = rightPinSignature(remotePin) === rightPinSignature(curPin);
  if (!samePin) {
    applyingRemotePin = true;
    try { view.setRightPin(remotePin); } finally { applyingRemotePin = false; }
  }
  const wantedId = s.mapId;

  // 0a) 战局提示音：主进程按日志判定（开始匹配 / 匹配到了 / 进图倒计时最后几秒）。
  // 截图定位、队友位置、换图都没有提示音 —— 这里只认主进程广播的 raidAlert。
  if (s.raidAlert && s.raidAlert.at && s.raidAlert.at !== state.lastAlertAt) {
    state.lastAlertAt = s.raidAlert.at;
    // 只响"刚刚发生"的：窗口重载/应用启动时拿到的历史状态不该突然来一声
    if (Date.now() - s.raidAlert.at < 5000 && state.cfg.sound !== false) beep(s.raidAlert.kind);
  }

  // 1) 地图切换
  if (wantedId && (!state.detail || state.detail.id !== wantedId)) {
    try {
      const entry = state.maps.find((m) => m.id === wantedId) || null;
      // 同一张图可能同时有两次状态推送（换图广播 + 手动 selectMap），两次都去加载的话
      // 后完成的那次 setMap 会把视口重置成"整图适配" —— 正好把「在地图上查看」刚聚焦好的
      // 视野抢走（表现就是"跨图跳转没反应，同图跳转正常"）。所以按 id 合并成一次加载。
      if (!mapLoadInFlight || mapLoadInFlight.id !== wantedId) {
        const p = loadMapDetail(entry, s.mapKey);
        mapLoadInFlight = { id: wantedId, promise: p };
        p.then(() => { if (mapLoadInFlight && mapLoadInFlight.promise === p) mapLoadInFlight = null; },
          () => { if (mapLoadInFlight && mapLoadInFlight.promise === p) mapLoadInFlight = null; });
      }
      const resolved = await mapLoadInFlight.promise;
      if (resolved) {
        state.detail = resolved;
        // 换图了：上张图的闸坐标画到新图上就是一条乱线（坐标空间不同）
        view.clearSwitchLink();
        $('#empty-hint').classList.remove('show');
        const sel = $('#map-select');
        if (sel.value !== entry?.id) sel.value = entry?.id || '';
        renderFloorPicker();
        renderLegend(); // 立交桥的图例里会多一行「室内地名」，切图时必须重画
      }
    } catch (e) { console.error('map load failed', e); }
  } else if (!wantedId && state.maps.length) {
    $('#empty-hint').classList.add('show');
  }
  // 1b) 资料库跳转过来的目标点：图装好了才聚焦（否则 focusWorld 拿不到投影）
  applyPendingFocus();
  // 1b2) 钥匙卡片跨图"切到下一处"：同样等图装好，再把卡片重开在那把锁上
  applyPendingKeyCard();
  // 1c) 剧情步骤的落点：同上，图装好了才能 unproject
  applyPendingStoryPin();

  // 2) 玩家位置（切图期间也能更新）
  if (s.position && s.quaternion) {
    const prev = view.player;
    const isNewPos = !prev || Math.abs(prev.x - s.position.x) > 0.001 || Math.abs(prev.z - s.position.z) > 0.001;
    // 「新的一次定位」以主进程 positionAt 为准：每处理一张新截图都会刷新它，
    // 所以站着没动、坐标一样也算（和雷达共用同一套判定）。
    const nextPosAt = (s.positionAt != null && Number.isFinite(Number(s.positionAt))) ? Number(s.positionAt) : null;
    const isNewLocationEvent = isNewLocation(lastPosAt, nextPosAt, prev, s.position, true);
    if (nextPosAt != null) lastPosAt = nextPosAt;
    view.setPlayer(s.position, s.quaternion);
    view.setTrail(s.trail);
    // 自动居中开着时，拖动地图只是临时往旁边看；新的一次定位必须把跟随接回来，
    // 否则界面显示「自动居中」开着、实际拖动一次之后就永远不再跟随（用户报的）。
    // 标注模式例外：正在画的时候地图不能被定位拽走。
    if (isNewLocationEvent && !view.drawMode) {
      view.setViewMode({ follow: true });
    }
    // 最近撤离点指引（迷路核心）
    const near = view.highlightNearestExtract(s.position.x, s.position.z);
    $('#st-exfil').textContent = near ? `Nearest extract: ${near.label} · ${Math.round(near.meters)}m` : 'Nearest extract: -';
    if (isNewPos && autoZoom && !view.userZoomed) {
      // 定位自动缩放：以玩家为中心显示约 130m 跨度
      // 用户手动调过这张图的倍率（或这张图有记录）时让路 —— 否则每次定位都覆盖他的设定，
      // 表现就是"调好的倍率一走动就没了，重启也没恢复"。
      const proj = view.getProjection();
      if (proj) {
        const p = proj.project(s.position.x, s.position.z);
        const probe = proj.project(s.position.x + 65, s.position.z);
        const probeZ = proj.project(s.position.x, s.position.z + 65);
        const perMeterX = Math.hypot(probe.x - p.x, probe.y - p.y) / 65;
        const perMeterZ = Math.hypot(probeZ.x - p.x, probeZ.y - p.y) / 65 || perMeterX;
        const perMeter = Math.max(perMeterX, perMeterZ);
        const w = $('#map-root').getBoundingClientRect().width || 1200;
        if (perMeter > 0.0001) {
          view.view.scale = Math.min(60, Math.max(0.01, (w / 130) / perMeter));
          view.setViewport({ ...view.getViewport() });
        }
      }
    }
  } else if (view.player) {
    // 新一局（进图日志清空了位置）：抹掉上一局的玩家点与轨迹，撤离指引也复位
    view.clearPlayer();
    $('#st-exfil').textContent = 'Nearest extract: -';
    lastPosAt = null; // 下一张截图是新一轮的「第一次定位」
  }

  // 3) 楼层（默认"自动"：按玩家高度自己切；手动选过就一直是那个层，直到你说自动）
  if (s.floor && state.cfg.autoFloor !== false) view.setFloor(s.floor);
  syncFloorPicker();
  renderFloorStatus();

  // 4) 状态栏
  if (state.detail) {
    $('#st-map').textContent = `Map: ${state.detail.name}`;
    $('#st-source').textContent = `Source: ${s.lastMapSource === 'logs' ? 'game logs'
      : s.lastMapSource === 'manual' ? 'manual'
      : s.lastMapSource === 'startup' ? 'last viewed' : '-'}`;
    const bosses = (state.detail.bosses || []).slice(0, 3).map((b) => `${b.boss?.name}${b.spawnChance ? ` ${Math.round(b.spawnChance * 100)}%` : ''}`).join(' / ');
    $('#st-boss').textContent = bosses ? `Boss: ${bosses}` : 'Boss: -';
  }
  const modeEl = $('#st-mode');
  // 游戏模式要落进 state：设置里"当前生效"那行、任务卡"需求物资市值"（按 OFF 偏移取价）
  // 读的都是 state.gameMode。以前只在这里用参数 s.gameMode 画状态栏、没回写，
  // 结果那两处永远是 undefined —— 设置里那行是空的，任务卡的市值一律按 PVP 价算。
  if (s.gameMode !== undefined) {
    const prevMode = state.gameMode;
    state.gameMode = s.gameMode;
    // 换模式 = 换一整套任务进度（勾选 / 已完成 / 不想做/失败）和藏身处等级：
    // 三套模式是三份独立存档（用户 2026-11-12："PVP/PVE/PVPS 的任务和藏身处等级分开处理"）。
    // 只换集合不够 —— 地图上的任务点、图例计数、底栏「本图要带」都得跟着重画。
    if (normMode(prevMode) !== normMode(s.gameMode)) applyQuestMode(normMode(s.gameMode));
  }
  if (s.gameModeSource !== undefined) state.gameModeSource = s.gameModeSource;
  if (s.gameModeDetail !== undefined) state.gameModeDetail = s.gameModeDetail;
  if (s.questReset) resetQuestProgress(s.questReset);
  if (s.questLogProgress !== undefined) applyQuestLogProgress(s.questLogProgress);
  if (modeEl) {
    const mode = s.gameMode || 'pve';
    const srcTxt = s.gameModeSource === 'logs' ? 'logs' : s.gameModeSource === 'config' ? 'locked' : 'default';
    modeEl.textContent = `Mode: ${modeLabel(mode)} (${srcTxt})`;
    const d = s.gameModeDetail;
    modeEl.title = 'Flea prices and quest progress follow this mode (lock it in Settings: PVP / PVE / PVP season)'
      + (d ? `\nLogs: Session mode = ${d.sessionMode || '(not found)'}, gateway = ${d.gateway || '(not found)'}` : '');
  }
  // 设置页开着时，「当前生效」那行要跟着变（点模式按钮 / 日志判定变了都立刻看得到）。
  // 设置页没开就别碰 DOM —— 这个广播可能每 2 秒来一次。
  if (s.gameMode !== undefined || s.gameModeSource !== undefined) {
    const dlg = $('#settings-dialog');
    if (dlg && dlg.open) renderGameModeNow();
  }
  if (s.folders) {
    state.folders = s.folders;
    renderFolderStatus();
    const label = (f) => !f || f.state === 'none' ? 'not connected'
      : f.state === 'watching' ? 'connected'
      : f.state === 'needs-permission' ? 'click to allow' : f.state;
    const logEl = $('#st-log'), shotEl = $('#st-shot');
    const lw = s.folders.logs, sw = s.folders.screenshots;
    logEl.textContent = `Logs: ${lw && lw.state === 'watching' && lw.session ? lw.session : label(lw)}`;
    logEl.className = lw && lw.state === 'watching' ? 'ok' : (lw && lw.state !== 'none' ? 'bad' : '');
    shotEl.textContent = `Screenshots: ${label(sw)}`;
    shotEl.className = sw && sw.state === 'watching' ? 'ok' : (sw && sw.state !== 'none' ? 'bad' : '');
  }

  // 6) 地图变了 -> 任务侧边栏跟着切到"本图"（勾选状态与跨图保留无关，不动）
  const mapId = state.detail ? state.detail.id : null;
  if (mapId !== quest.lastMapId) refreshQuests();
}

function onPlayerSettled(pos, heading) {
  $('#st-pos').textContent = pos ? `Position: ${pos.x.toFixed(1)}, ${pos.y.toFixed(1)}, ${pos.z.toFixed(1)}` : 'Position: -';
  $('#st-heading').textContent = heading ? `Facing: ${Math.round(heading.yawDeg)}°` : 'Facing: -';
  renderFloorStatus();
}
/**
 * maps-dump.json 只加载一次（6MB 的文件每次切图都 fetch+parse，会反复分配几十 MB 临时对象，
 * 塔科夫本身吃内存，这种抖动没必要）。
 * 失败时把缓存清掉，下次切图还能重试。
 */
let mapsDumpPromise = null;
function loadMapsDump() {
  if (!mapsDumpPromise) {
    mapsDumpPromise = loadJson('data/maps.json')
      .catch((e) => { mapsDumpPromise = null; throw e; });
  }
  return mapsDumpPromise;
}

async function loadMapDetail(entry, mapKey) {
  try {
    const json = await loadMapsDump();
    const detail = json.maps.map((m) => m.detail).find((d) => d.id === entry?.id)
      || json.maps.map((m) => m.detail).find((d) => d.key === mapKey);
    if (!detail) { $('#empty-hint').classList.add('show'); return null; }
    let svgText = null;
    if (detail.svgPath) {
      const file = detail.svgPath.split('/').pop();
      try { svgText = await (await fetch(`data/maps/${file}`)).text(); } catch (e) { console.warn('Map image missing', file, e); }
    }
    // 没有 SVG 的图（实验室/迷宫/破冰船）用本地瓦片当底图；有没有下过由主进程扫盘告诉我们
    const meta = entry || state.maps.find((m) => m.key === detail.key) || null;
    await view.setMap(detail, svgText, { tileDirs: meta?.tiles || null });
    // 地图真画出来了：撤掉"正在加载…"兜底（用户 2026-11-25 的黑屏保护）
    const bootHint = document.getElementById('boot-hint');
    if (bootHint) bootHint.classList.add('hidden');
    // 底图真正换完再刷新「卫星图/抽象图」按钮：state 广播时 state.detail 还是上一张图，
    // 早刷就会"慢一拍"（用户 2026-11-24 报的：切到实验室按钮还在）。
    // 这张图实际有哪些底图，在这里就确定了（不必等 state.maps 到位）
    state.renderAvail = {
      svg: !!svgText,
      tiles: !!(meta && meta.tiles && Object.keys(meta.tiles).length),
    };
    syncRenderModeSwitch();
    // 楼层选择器 + 「卫星图只有一层」提示，在这里统一刷（用户 2026-11-25）：
    // 以前只有"切地图"那条路径刷，切换卫星图/抽象图走的是同一个 loadMapDetail 却没有
    // 回调刷新，所以提示永远不出现。
    renderFloorPicker();
    // 换图就把上一张图的剧情图钉清掉：它存的是世界坐标，留在新图上会指到莫名其妙的地方
    view.clearStoryPin();
    // 换图后上一次手动选的层未必存在（海关的 3 层到灯塔就没有）—— 没有就回"自动"
    if (view.floor !== 'auto' && !(view.floors || []).some((l) => l.key === view.floor)) view.setFloor('auto');
    // 赛季文件刷点按当前地图 id 注入（无刷点的地图自动为空）
    view.setSeasonDocuments(state.season, detail.id);
    // 手动标注也按地图分开注入（换图不会串味）
    const annos = anno.store[detail.id] || [];
    view.setAnnotations(annos);
    // 房间同步的基准 = 这张图"当前已有的"标注：之后新增/删除都是相对它算 diff
    anno.sent = { mapId: detail.id, byId: new Map(annos.filter((s) => s && s.id).map((s) => [s.id, s])) };
    return detail;
  } catch (e) {
    console.error('loadMapDetail failed', e);
    return null;
  }
}

/**
 * 楼层下拉。楼层清单由 MapView 统一算好（view.floors）—— SVG 底图按 svgLayer、
 * 瓦片底图按图层名，两边共用一份 key，避免选下去找不到对应图层。
 *
 * 为什么是下拉框而不是一排按钮：破冰船有 16 层甲板（原站按船体分段各一张瓦片图），
 * 铺成按钮能把顶栏撑成两行。只有一层时整块收起来，没得选就别占地方。
 */
/** 楼层的显示名：破冰船那种英文甲板名给中文，其余原样（映射表在 common/floor-names.js） */

function renderFloorPicker() {
  const wrap = $('#floor-picker');
  const sel = $('#floor-select');
  const hint = $('#floor-hint');
  const layers = view.floors || [];
  // 楼层选择器**永不消失**（用户 2026-11-25：「不要再让楼层选择消失了」）：
  // 只有一层时也照常显示，只是没得选（下拉禁用、显示当前层名）。
  wrap.classList.remove('hidden');
  if (layers.length <= 1) {
    const only = layers[0];
    sel.disabled = true;
    sel.innerHTML = only
      ? `<option value="${escapeHtml(only.key)}">${escapeHtml(floorLabel(only.name))}</option>`
      : '<option value="auto">Auto</option>';
  } else {
    sel.disabled = false;
    sel.innerHTML =
      '<option value="auto">Auto (from your height)</option>' +
      layers.map((l) => `<option value="${escapeHtml(l.key)}" title="${escapeHtml(l.title || l.name)}">${escapeHtml(floorLabel(l.name))}</option>`).join('');
    syncFloorPicker();
  }
  // 卫星图只有一层、但抽象图其实有多层（立交桥/海岸线：瓦片源只做了地面层）：
  // 在「卫星图/抽象图」按钮左边给条说明（用户 2026-11-25）。
  if (hint) {
    const d = view.detail || state.detail || {};
    const svgLayerCount = 1 + ((d.layers || []).length);
    if (view.tiles && layers.length === 1 && svgLayerCount > 1) {
      hint.textContent = (d.name || 'This map') + ': the satellite view has one floor only';
      hint.classList.remove('hidden');
    } else {
      hint.classList.add('hidden');
      hint.textContent = '';
    }
  }
}

// ---------------------------------------------------------------------------
// 立交桥的「室内地名」（商场店名）单独一行图例
// ---------------------------------------------------------------------------

/**
 * 当前是不是立交桥（detail.key 是稳定的，别按显示名猜）。
 *
 * 立交桥 77 条地名里 63 条是商场店铺（IDEA / Goshan / OLI / Mantis…），叠在一起把地图糊住；
 * 剩下 14 条是户外（车库 A~D、发电站、破墙、坡道、货物集装箱区），这些要留着。
 * 渲染层按高度把它们拆成两组（map-view.js 的 isUpperLabel），**只有立交桥**在图例里
 * 多给一行「室内地名」来单独关它 —— 其它图（工厂/实验室的楼上房间名）保持原样一行「地名」。
 *
 * 开关状态走 cfg.markerToggles.labelUpper，和图例里其它勾选框同一条通道：
 * 落盘、雷达同步、重绘全都是现成的，不用新增配置项。
 */
function isInterchangeMap() {
  return /interchange/i.test(String((state.detail && state.detail.key) || ''));
}

/** 把下拉框对齐到当前楼层（'auto' 或某个图层 key） */
function syncFloorPicker() {
  const sel = $('#floor-select');
  if (!sel || !sel.options.length) return;
  const want = view.floor && view.floor !== 'auto' ? view.floor : 'auto';
  sel.value = [...sel.options].some((o) => o.value === want) ? want : 'auto';
}

/** 状态栏的楼层文案（手动选层后立刻刷新，不用等下一次状态广播） */
function renderFloorStatus() {
  $('#st-floor').textContent = `Floor: ${view.floor === 'auto' ? 'auto' : view.floor}`;
}

/** 用户在下拉框里选了一层：渲染层立刻生效，同时告诉主进程 */
function pickFloor(value) {
  view.setFloor(value);
  renderFloorStatus();
  // 必须上报主进程：否则下一次状态广播（位置更新 / 配置变更 / 房间事件）会把 floor
  // 按回它那份旧值（一直是 'auto'），表现为"手动选的层马上自己跳回自动"
  api.setFloor(value);
}

// ---------------------------------------------------------------------------
// 标记信息卡片
// ---------------------------------------------------------------------------
function showInfoCard(m, preInfo) {
  const card = $('#info-card');
  // 上一张卡画的钥匙连线 / 闸连线先撤掉：这次点的可能不是它们
  // （fillKeyAcq 会自己再设一遍钥匙连线，闸连线在下面按 m.switchTo 设）
  view.clearKeyLink();
  view.clearSwitchLink();
  // 撤离点 → 闸 的黄色虚线（用户 2026-11-16："点击需要拉闸的撤离点图标时……
  // 将撤离点和闸之间加一个连线，黄色的虚线就行"）。只有人工表里登记过的撤离点
  // 才带 switchTo，其余标记这里是空操作。跨图不画（表本身就是按图分的）。
  if (m && m.switchTo) {
    view.setSwitchLink({ from: { x: m.x, z: m.z }, to: m.switchTo, label: m.switchLabel || '' });
  } else if (m && Array.isArray(m.extractTo) && m.extractTo.length) {
    // 反过来：点的是**闸**，画到它能开的撤离点（用户 2026-11-16："点闸不会显示线"）。
    // 一个闸通常只开一个撤离点，多开的时候几条一起画。
    view.setSwitchLink({
      from: { x: m.x, z: m.z },
      to: m.extractTo.map((e) => ({ x: e.x, z: e.z })),
      label: m.condition || '',
    });
  }
  const pos = view.player;
  const dist = pos ? Math.hypot(m.x - pos.x, m.z - pos.z) : null;
  let extra = '';
  if (m.seasonType) {
    const shot = m.seasonImageLocal
      ? `<div class="ref-shot-wrap">
           <img class="ref-shot" id="ref-shot" src="data/${m.seasonImageLocal}" alt="Location reference screenshot">
           <div class="ref-shot-hint">Location reference · click to enlarge (scroll to zoom, drag to pan)</div>
         </div>`
      : '';
    extra = `
      <div class="row"><b>Season document</b> · ${escapeHtml(m.seasonType.name)}</div>
      <div class="row">Spot number: ${escapeHtml(String(m.uuid || '').slice(0, 8) || '-')}</div>
      ${m.seasonType.description ? `<div class="row desc">${escapeHtml(m.seasonType.description).replace(/\n/g, '<br>')}</div>` : ''}
      ${shot}`;
  }
  card.innerHTML = `
    <button class="close" id="info-close">×</button>
    <h4>${escapeHtml(m.shortLabel || m.label)}</h4>
    ${m.keyId ? '' : `<div class="row">Type: ${groupLabel(m.group)}</div>`}
    ${(m.condition || m.isRandomExtract) ? `<div class="row"><b>Requirements</b>:
      ${m.isRandomExtract ? '<span class="tag-random" title="Not available every raid">Random</span>' : ''}
      ${escapeHtml(m.condition || 'Not available every raid (random extract)')}</div>` : ''}
    ${m.floorText ? `<div class="row">Floor: ${escapeHtml(m.floorText)}${m.offFloor ? '<span class="muted"> · not on the current floor</span>' : ''}</div>` : ''}
    <div class="row">Coordinates: ${m.x.toFixed(1)}, ${m.y ? m.y.toFixed(1) : '-'}, ${m.z.toFixed(1)}</div>
    ${dist != null ? `<div class="row">Distance: ${dist.toFixed(0)} m</div>` : ''}
    ${extra}
    ${m.keyId ? '<div id="key-acq" class="key-acq"><div class="row muted">Looking up where to get this key…</div></div>' : ''}
    ${m.keyId ? '' : `<div class="row">${escapeHtml(m.label)}</div>`}`;
  card.classList.remove('hidden');
  card.querySelector('#info-close').addEventListener('click', () => {
    card.classList.add('hidden');
    view.clearKeyLink();
  });
  // 钥匙锁：异步补「怎么获得 / 本图哪儿能捡到」（用户要求点钥匙图标就能看到获取位置）
  // preInfo：「切到下一处用途」时卡片是重画的，keyInfo 结果直接带过来，免得闪一下"正在查…"
  if (m.keyId) fillKeyAcq(card, m, preInfo);
  const shotEl = card.querySelector('#ref-shot');
  if (shotEl) {
    shotEl.addEventListener('click', () => openShotViewer(m.seasonImageLocal, `${m.seasonType?.name || 'Season document'} · ${m.x.toFixed(1)}, ${m.y.toFixed(1)}, ${m.z.toFixed(1)}`));
  }
}

// ---------------------------------------------------------------------------
// 钥匙锁的信息卡：获取方式 + 地图内刷新点
// ---------------------------------------------------------------------------
// 用户要求（原话）："钥匙的获取位置，点击地图上的钥匙图标，就应该能在左上角出来的信息窗口
// 里面看到；还有：如果是地图内搜的，也要找到位置，不能不写。"
//
// 所以这里做两件事：
//   ① 商人出售 / 跳蚤价 / 交换配方 —— 主进程 keyInfo() 算好，卡片里只负责排版；
//   ② 散落刷新点（maps-dump 的 lootLoose）—— 给出坐标，点一下把地图对准那个位置。
//
// 数据里**确实没有**精确点位的（上游 `lootLoose` 只收录"散落在图上"的，容器里的不带物品信息），
// 这一节就整个不画 —— 不再写"它在容器里随机刷"+ 报本图容器数量 + 给颗"标出容器"的按钮。
// 用户原话（2026-11-11）："这个容器内摸出来太蠢了，打开图例的功能也很蠢，去了"。
// 宁可不写，也不拿一堆和"这把钥匙在哪"无关的数字糊弄人。
let keyAcqSeq = 0;

async function fillKeyAcq(card, m, preInfo) {
  const box = card.querySelector('#key-acq');
  if (!box) return;
  const token = String(++keyAcqSeq);
  card.dataset.keyToken = token;
  let info = preInfo || null;
  if (!info) {
    try { info = await api.keyInfo(m.keyId); } catch { info = null; }
  }
  // 用户已经点了别的标记：结果丢掉，否则会出现"名字是 A、获取方式是 B"的错位
  if (!box.isConnected || card.dataset.keyToken !== token) return;
  box.innerHTML = keyAcqHtml(info, m);
  // 标题兜底：锁标记的 label 来自 maps-dump 的 `key.name`，而上游**有时直接给 id**
  // （实测灯塔 328.6, 6.0, 487.2 那扇门，key.name 就是 `6a8d581fe74010bf70069d83`）。
  // keyInfo 拿到 economy 的真名后，把标题里的纯 id 换掉 —— 否则卡片顶上就是一串十六进制。
  {
    const h4 = card.querySelector('h4');
    const cur = h4 ? String(h4.textContent || '').trim() : '';
    // 标题可能是纯 id（上游把 key.name 写成 id），也可能是占位「钥匙」（map-view 里挡掉的）
    const idLike = /^[0-9a-f]{16,}$/i.test(cur) || cur === 'Key';
    if (h4 && info && info.name && idLike) h4.textContent = info.name;
  }
  for (const btn of box.querySelectorAll('button[data-open-library]')) {
    btn.addEventListener('click', () => {
      const keyId = btn.getAttribute('data-open-library');
      // 带上名字：落到钥匙页 + 选中 + 搜索框填上（和 OCR 浮窗的「搜」一致）
      const keyName = btn.getAttribute('data-open-name') || '';
      if (!keyId || !api.openLibrary) return;
      api.openLibrary(keyName ? { tab: 'keys', id: keyId, q: keyName } : { tab: 'keys', id: keyId });
    });
  }
  for (const btn of box.querySelectorAll('button[data-spot-map]')) {
    btn.addEventListener('click', () => {
      const mapId = btn.getAttribute('data-spot-map');
      const x = Number(btn.getAttribute('data-spot-x'));
      const z = Number(btn.getAttribute('data-spot-z'));
      if (!Number.isFinite(x) || !Number.isFinite(z)) return;
      if (!mapId || (state.detail && state.detail.id === mapId)) focusWorld(x, z);
      else if (api.gotoMap) api.gotoMap({ id: mapId, x, z });
    });
  }
  // 「用途」那行的箭头：一处一处往下切（见 jumpToUsage）
  const nextBtn = box.querySelector('button[data-use-next]');
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      const list = Array.isArray(info && info.usage) ? info.usage : [];
      if (list.length < 2) return;
      const at = Number(nextBtn.getAttribute('data-use-next'));
      const next = Number.isFinite(at) ? (at + 1) % list.length : 0;
      jumpToUsage(list, next, info, m);
    });
  }
  // 同图内有刷新点 -> 从这扇门拉一条虚线到每个点（用户要求："画一条线连接钥匙与刷新地点"）
  view.setKeyLink(keyLinkFor(info, m));
}

// ---------------------------------------------------------------------------
// 「用途」行：多门/多图时给个箭头，一处一处切过去
// ---------------------------------------------------------------------------
// 用户原话（2026-11-11）："如果钥匙有多个用途，可以加一个箭头，切换到下一个地点"。
//
// 用法条目（info.usage）是**平铺的锁点**，主进程已按"地图名 -> 锁类型 -> 坐标"排好序，
// 所以"下一处"就是数组下一格，绕到尾巴再回到第 0 格。当前在第几处不存状态，而是
// 每次渲染时按坐标反推 —— 卡片会被重画（同图重画 / 跨图重开），存索引反而会错位。

/** 这一条用途写成人话："实验室（其他图） · 门 · 123.4, 56.7" */
function useWhereText(u, curId) {
  if (!u) return '—';
  const name = curId && u.mapId !== curId ? `${u.mapName || 'Unknown map'} (other map)` : (u.mapName || 'Unknown map');
  const parts = [name];
  if (u.lockTypeText) parts.push(u.lockTypeText);
  if (Number.isFinite(u.x) && Number.isFinite(u.z)) parts.push(`${fmtNum(u.x)}, ${fmtNum(u.z)}`);
  return parts.join(' · ');
}

/**
 * 当前这扇门对应 usage 里的第几条。
 *
 * 先按"同图 + 坐标最近"找（2 米内算同一扇门）；找不到就退到本图第一条；
 * 本图一条都没有（比如点的是被 trustTrunkLock 过滤掉的车尾箱锁）就从第 0 条起。
 */
function currentUseIndex(usage, curId, m) {
  const x = Number(m && m.x);
  const z = Number(m && m.z);
  if (Number.isFinite(x) && Number.isFinite(z)) {
    let best = -1, bestD = Infinity;
    for (let i = 0; i < usage.length; i++) {
      const u = usage[i];
      if (!u || u.mapId !== curId) continue;
      const d = Math.hypot(Number(u.x) - x, Number(u.z) - z);
      if (Number.isFinite(d) && d < bestD) { bestD = d; best = i; }
    }
    if (best >= 0 && bestD <= 2) return best;
  }
  const firstHere = usage.findIndex((u) => u && u.mapId === curId);
  return firstHere >= 0 ? firstHere : 0;
}

/**
 * 跳到「用途」里的第 idx 处。
 *
 * ① 同图 focusWorld；跨图 api.gotoMap（主进程会切图 + 聚焦，卡片由 applyPendingKeyCard 重开）；
 * ② 卡片重画成那一处锁的完整信息 —— 坐标/楼层得跟着走，不能留在上一扇门上；
 * ③ 重画时把 keyInfo 结果直接传过去，不闪"正在查这把钥匙的获取方式…"。
 */
function jumpToUsage(list, idx, info, from) {
  const u = list[idx];
  if (!u) return;
  const x = Number(u.x);
  const z = Number(u.z);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return;
  const curId = state.detail && state.detail.id;
  const keyId = from && from.keyId;
  const keyName = (info && info.name) || '';
  if (!curId || u.mapId === curId) {
    // 真实标记带着 y / 锁类型；查不到（比如那扇门被图层关了）就拼一个最小标记兜底
    const marker = (view.lockMarkerAt && view.lockMarkerAt(keyId, x, z)) || {
      group: 'lock', keyId, x, y: null, z,
      label: `Locked: ${keyName}`, shortLabel: keyName || 'Locked door', lockType: u.lockType || 'door',
    };
    focusWorld(x, z);
    showInfoCard(marker, info);
    return;
  }
  // 跨图：图还没装好，先把"要在哪把锁上重开卡片"记下来
  pendingKeyCard = { mapId: u.mapId, keyId, x, z, name: keyName, lockType: u.lockType || 'door' };
  if (api.gotoMap) api.gotoMap({ id: u.mapId, x, z });
}

/**
 * 跨图「切到下一处用途」的落点：新图装好之后，把钥匙卡片重开在目标锁上。
 * 不这么做的话卡片会留在上一张图那扇门上 —— 坐标全是错的，还会接着连错图的线。
 */
function applyPendingKeyCard() {
  const p = pendingKeyCard;
  if (!p) return;
  if (!state.detail || state.detail.id !== p.mapId) return;
  pendingKeyCard = null;
  const marker = (view.lockMarkerAt && view.lockMarkerAt(p.keyId, p.x, p.z)) || {
    group: 'lock', keyId: p.keyId, x: p.x, y: null, z: p.z,
    label: `Locked: ${p.name}`, shortLabel: p.name || 'Locked door', lockType: p.lockType,
  };
  showInfoCard(marker);
}

/**
 * 「这扇门 -> 本图刷新点」的连线数据；没有同图刷新点就返回 null（不画）。
 * 只连**当前这张图**的点：跨图连过去会是一条穿出地图边界的线，纯干扰。
 */
function keyLinkFor(info, m) {
  if (!info || !m) return null;
  if (!Number.isFinite(m.x) || !Number.isFinite(m.z)) return null;
  const curId = state.detail && state.detail.id;
  if (!curId) return null;
  const g = (Array.isArray(info.spawns) ? info.spawns : []).find((x) => x.mapId === curId);
  if (!g || !Array.isArray(g.points) || !g.points.length) return null;
  const to = g.points
    .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.z))
    .slice(0, 8)
    .map((p) => ({ x: p.x, z: p.z }));
  return to.length ? { from: { x: m.x, z: m.z }, to } : null;
}

/**
 * 「在资料库中打开」按钮（落到钥匙页、选中这把，并把名字填进搜索框）。
 *
 * 用户原话（2026-11-11）："「在资料库中打开」同理" —— 和 OCR 浮窗的「搜」一个行为：
 * 只落页不填搜索框的话，用户还得自己再打一遍名字。
 * keyName 用 economy 里的名字（keyInfo 返回的 name），别用地图数据里的：资料库列表是按
 * economy 的名字筛的，差一个引号/空格就筛出 0 行。
 */
function keyLibBtn(keyId, keyName) {
  if (!keyId) return '';
  const nameAttr = keyName ? ` data-open-name="${escapeHtml(keyName)}"` : '';
  return `<button type="button" class="key-lib" data-open-library="${escapeHtml(keyId)}"${nameAttr} title="Open it in the library's Keys tab (uses, trader needs and prices)">Open in library →</button>`;
}

function keyAcqHtml(info, m) {
  const lib = keyLibBtn(m && m.keyId, info && info.name);
  if (!info) return lib + '<div class="row muted">Couldn\'t look up where to get this key (data file missing?).</div>';
  const acq = info.acquire || {};
  const rows = [];
  for (const t of (acq.traders || []).slice(0, 3)) rows.push(`Trader: ${escapeHtml(t.name)} · ${fmtRub(t.p)}`);
  if (acq.flea != null) rows.push(`Flea: ${fmtRub(acq.flea)}${acq.avg24 != null ? ` (24h avg ${fmtRub(acq.avg24)})` : ''}`);
  for (const b of (acq.barters || []).slice(0, 2)) {
    const req = (b.require || []).map((r) => `${escapeHtml(r.name)} ×${r.count}`).join(' + ');
    rows.push(`Barter: ${escapeHtml(b.trader)}${b.level ? ` Lv${b.level}` : ''} ← ${req || '—'}`);
  }

  let html = lib + '<div class="key-acq-title">How to get it</div>';
  // 用户 2026-11-15 定的口径：商人 / 跳蚤市场 / 固定位置刷新，**有才写**；
  // 三个都没有就一句「随机刷出」——不再写"商人不出售，也没有交换配方"这种绕弯的话。
  if (rows.length) html += rows.map((r) => `<div class="row">${r}</div>`).join('');

  // ---- 地图内刷新点 ----
  // **有数据才画这一节**。上游没有点位的钥匙，以前这里会写"它是在容器里随机刷出来的"、
  // 报一堆本图夹克/抽屉/旅行包的数量、再给一颗「在地图上标出这些容器」的按钮。
  // 用户原话（2026-11-11）："这个容器内摸出来太蠢了，打开图例的功能也很蠢，去了"。
  // 确实全是废话 —— 数一遍本图有几个夹克，不等于告诉你这把钥匙在哪。删干净。
  const groups = Array.isArray(info.spawns) ? info.spawns : [];
  const curId = state.detail && state.detail.id;
  const cur = groups.find((g) => g.mapId === curId) || null;
  const others = groups.filter((g) => !cur || g.mapId !== cur.mapId);
  if (groups.length) {
    html += '<div class="key-acq-title">Fixed spawns</div>';
    if (cur) {
      // 离你最近的那个点高亮（人已经在图里时，第一眼想知道的是"最近的在哪儿"）
      const me = view.player;
      let nearest = null;
      if (me) {
        let best = Infinity;
        for (const p of cur.points) {
          const d = Math.hypot(p.x - me.x, p.z - me.z);
          if (d < best) { best = d; nearest = p; }
        }
      }
      html += `<div class="row">This map: ${cur.count} (click one to center the map on it)</div><div class="key-spots">`;
      html += cur.points.slice(0, 6).map((p) => spotBtn(p, cur.mapId, p === nearest)).join('');
      html += '</div>';
      if (cur.count > 6) html += `<div class="row muted">${cur.count - 6} more in the library's Keys tab</div>`;
    } else {
      html += '<div class="row muted">No recorded loose spawns on this map.</div>';
    }
    if (others.length) {
      html += '<div class="row">Other maps: ' + others.slice(0, 4).map((g) => {
        const p = g.points[0] || {};
        return `<button type="button" class="key-spot other" data-spot-map="${escapeHtml(g.mapId)}" data-spot-x="${fmtNum(p.x)}" data-spot-z="${fmtNum(p.z)}" title="Switch to that map and center the spawn">${escapeHtml(g.mapName)} ×${g.count}</button>`;
      }).join('') + (others.length > 4 ? ` and ${others.length} maps` : '') + '</div>';
    }
  } else if (!rows.length && !(info.acquire && info.acquire.note)) {
    // 商人 / 跳蚤 / 固定位置刷新**三个都没有** -> 一句「随机刷出」（用户 2026-11-15 定的口径）。
    // 泛刷点（街区那 5 处高价值堆）不算固定点位，但"去哪摸"比空着有用，所以写在后面。
    html += '<div class="row muted">' + escapeHtml(chanceSpotsText(info.chanceSpots)) + '</div>';
  }
  // 上游给不出「从哪拿」的钥匙：用人工补的那句（src/key-usage.js 的 KEY_ACQUIRE_NOTES），
  // 比如 Primorsky 46-48号天桥钥匙 = 「固定刷新在吧台桌上」。
  if (info.acquire && info.acquire.note) {
    html += '<div class="row">' + escapeHtml(info.acquire.note) + '</div>';
  }
  // 人工补的固定刷新点（KEY_ACQUIRE_SPOTS）：直接给可点的定位按钮，点了切图并对准
  if (info.acquire && info.acquire.spots && info.acquire.spots.length) {
    html += '<div class="row">Pickup spots: ' + info.acquire.spots.map((sp, i) => spotBtn(sp, sp.mapId, i === 0)).join(' ') + '</div>';
  }

  // ---- 用途（多门 / 多图时给个箭头，一处一处跳过去）----
  // 用户原话（2026-11-11）："单门钥匙不需要额外标注 用途：本图1处什么的"。
  // 只开一扇门的钥匙，这一行说的就是"它开它自己"，纯噪音 —— 只有多门（多图）时才值得写。
  // 又："如果钥匙有多个用途，可以加一个箭头，切换到下一个地点" —— 所以行尾挂个 → 按钮，
  // 点一次前进一处，下面那行写清"现在站在第几处、是哪张图的哪种锁、坐标多少"。
  const groupsUse = Array.isArray(info.groups) ? info.groups : [];
  const usageUse = Array.isArray(info.usage) ? info.usage : [];
  const totalUse = usageUse.length;
  if (totalUse > 1) {
    const here = groupsUse.find((g) => g.mapId === curId);
    const useIdx = currentUseIndex(usageUse, curId, m);
    // 用户 2026-11-15："「使用位置」四字应该和「获取方式」一样加粗变色然后提行" ——
    // 所以它自己占一行标题（.key-acq-title 同一套样式），下面那行只写数量 + 箭头。
    html += '<div class="key-acq-title">Where it\'s used</div>';
    html += '<div class="row muted key-use">' +
      `<span class="key-use-sum">This map ${here ? here.count : 0} · ${groupsUse.length} maps, ${totalUse} locks</span>` +
      `<button type="button" class="key-use-next" data-use-next="${useIdx}" title="Next place it's used (${totalUse} total; switches map when needed)">→</button>` +
      '</div>' +
      `<div class="row muted key-use-now">${useIdx + 1}/${totalUse} · ${escapeHtml(useWhereText(usageUse[useIdx], curId))}</div>`;
  }
  return html;
}

/** 一个刷新点按钮（坐标藏在 data 里，点一下定位） */
function spotBtn(p, mapId, isFirst) {
  const me = view.player;
  const d = me && Number.isFinite(p.x) && Number.isFinite(p.z) ? Math.hypot(p.x - me.x, p.z - me.z) : null;
  const label = d != null ? `${Math.round(d)} m` : `${fmtNum(p.x)}, ${fmtNum(p.z)}`;
  return `<button type="button" class="key-spot here${isFirst ? ' near' : ''}" data-spot-map="${escapeHtml(mapId || '')}" data-spot-x="${fmtNum(p.x)}" data-spot-z="${fmtNum(p.z)}" title="Center this spawn">${escapeHtml(label)}</button>`;
}

/** 坐标：保留 1 位小数（别把 12.300000000000001 写进属性里） */
function fmtNum(n) {
  const v = Number(n);
  return Number.isFinite(v) ? String(Math.round(v * 10) / 10) : '';
}

// ---------------------------------------------------------------------------
// 任务标记详情卡（类似赛季文件那张卡：点地图上的任务区域/刷新点就能看）
// ---------------------------------------------------------------------------
/** 地图 id -> 中文名（任务行角标/切换提示里显示地图名用） */
function mapNameOf(mapId) {
  const m = quest.dump && quest.dump.maps && quest.dump.maps[mapId];
  return (m && m.name) || 'Unknown map';
}

function questItemName(id) {
  if (!id) return '';
  const n = quest.dump && quest.dump.items && quest.dump.items[id];
  // 约 13% 的物品是任务专用、连公开物品表里都没有名字，这时给个短 id 便于自己查
  return n || `Unknown item (${String(id).slice(0, 6)}…)`;
}

/** 点地图上的任务点 -> 详情卡 */
function showQuestCard(item, zone) {
  const card = $('#info-card');
  view.clearKeyLink(); // 同一张卡被任务详情顶掉了，钥匙连线跟着撤
  const task = quest.dump && quest.dump.tasks.find((t) => t.id === item.id);
  if (!task) return;
  const trader = quest.tradersById.get(task.trader);
  // zone/spot 都是 dump 里的同一个对象，用引用相等找回它属于哪个目标
  const obj = (task.objectives || []).find((o) => [...(o.zones || []), ...(o.spots || [])].includes(zone)) || (task.objectives || [])[0] || null;
  const isSpot = Boolean(obj && (obj.spots || []).includes(zone));

  const rows = [];
  // 商人等级：灯塔商人这类没有等级（level = 0）的不写「Lv0」—— 0 级不是"0 级解锁"，是"没有等级"
  const lvText = task.level > 0 ? ` · Lv${task.level}` : '';
  rows.push(`<div class="row">${escapeHtml(trader ? `${trader.name}${trader.nickname && trader.nickname !== trader.name ? ` · ${trader.nickname}` : ''}` : 'Unknown trader')}${lvText}${task.stage ? ` · chain step ${task.stage}` : ''}${task.kappa ? ' · <b>Kappa</b>' : ''}${task.lightkeeper ? ' · <b>Lightkeeper</b>' : ''}</div>`);
  if (obj) {
    rows.push(`<div class="row">${isSpot ? 'Spawn spot' : 'Area'} for objective: <b>${escapeHtml(typeLabel(obj.type))}</b>${obj.optional ? ' (optional)' : ''} ${escapeHtml(obj.text || '')}${obj.count > 1 ? ` ×${obj.count}` : ''}</div>`);
  }
  if (zone) {
    const y = Number.isFinite(zone.y) ? zone.y : 0;
    const floor = zone.top != null && zone.bottom != null ? ` · height ${zone.bottom.toFixed(1)}~${zone.top.toFixed(1)}m` : '';
    rows.push(`<div class="row">Coordinates: ${zone.x.toFixed(1)}, ${y.toFixed(1)}, ${zone.z.toFixed(1)}${floor}</div>`);
    const me = view.player;
    if (me) rows.push(`<div class="row">Distance: ${Math.hypot(zone.x - me.x, zone.z - me.z).toFixed(0)} m</div>`);
  }
  if (obj && obj.item) rows.push(`<div class="row">Quest item: ${escapeHtml(questItemName(obj.item))}</div>`);
  const keys = [];
  for (const grp of (obj && obj.requiredKeys) || []) for (const k of grp || []) keys.push(questItemName(k));
  if (keys.length) rows.push(`<div class="row">Keys needed: ${escapeHtml(keys.join(', '))}</div>`);
  if (obj && obj.itemIds && obj.itemIds.length) {
    const names = obj.itemIds.slice(0, 6).map((i) => questItemName(i));
    rows.push(`<div class="row desc">Accepted items (${obj.itemTotal || obj.itemIds.length} total): ${escapeHtml(names.join(', '))}${(obj.itemTotal || obj.itemIds.length) > 6 ? ' …' : ''}</div>`);
  }
  const reqNames = (task.requires || []).map((id) => {
    const t = quest.dump.tasks.find((x) => x.id === id);
    return t ? t.name : null;
  }).filter(Boolean);
  if (reqNames.length) rows.push(`<div class="row">Prerequisites: ${escapeHtml(reqNames.slice(0, 4).join(', '))}${reqNames.length > 4 ? ' …' : ''}</div>`);

  const guide = guideOf(task.id);
  const wikiUrl = questWikiUrl(task);
  const shotsUrl = guide && guide.shots && guide.shots.length ? zhWikiUrl(task.id) : null;
  card.dataset.taskId = task.id;
  card.innerHTML = `
    <button class="close" id="info-close">×</button>
    <h4>${escapeHtml(task.name)}</h4>
    ${questBringHtml(questBringList(task, questItemName))}
    ${rows.join('\n')}
    ${questGuideHtml(guide)}
    ${questValueHtml(guide)}
    <div class="info-actions">
      <button id="qc-wiki-en" title="Open this quest on the Escape from Tarkov wiki">Wiki</button>
      <button id="qc-check">${quest.checked.has(task.id) ? 'Uncheck' : 'Check this quest'}</button>
    </div>
    <div class="row muted qg-src">Quest data from tarkov.dev${shotsUrl ? ` · guide screenshots from the <a href="${shotsUrl}" id="qc-src">Chinese Tarkov wiki</a>` : ''}</div>`;
  card.classList.remove('hidden');

  card.querySelector('#info-close').addEventListener('click', () => {
    card.classList.add('hidden');
    view.clearSwitchLink();   // 卡关了，撤离点→闸那条黄虚线也一起收掉
  });
  card.querySelector('#qc-wiki-en').addEventListener('click', () => api.openExternal(wikiUrl));
  const srcLink = card.querySelector('#qc-src');
  if (srcLink) srcLink.addEventListener('click', (e) => { e.preventDefault(); api.openExternal(shotsUrl); });
  wireGuideContent(card);
  // 攻略快照是后台预取的：点开时若还没到位，加载完再补一次渲染（卡片仍停在这个任务上才补）
  if (!quest.guides || !quest.priceIndex) {
    Promise.all([ensureGuideData(), ensurePriceIndex()]).then(() => {
      if (card.dataset.taskId === task.id && !card.classList.contains('hidden')) showQuestCard(item, zone);
    });
  }
  card.querySelector('#qc-check').addEventListener('click', () => {
    setQuestChecked(task.id, !quest.checked.has(task.id));
    refreshQuests();
    saveQuestCfg();
    qlScheduleSync(); // 勾上任务 -> 任务线上前面的环节自动记成已完成
    card.classList.add('hidden');
  });
}

// ---------------------------------------------------------------------------
// 参考截图查看器：滚轮缩放 + 拖动平移，点击空白或 Esc 关闭
// ---------------------------------------------------------------------------
const shotViewer = {
  scale: 1, tx: 0, ty: 0, dragging: false,
};
function openShotViewer(relPath, caption) {
  if (!relPath) return;
  const wrap = $('#shot-viewer');
  const img = $('#shot-viewer-img');
  shotViewer.scale = 1; shotViewer.tx = 0; shotViewer.ty = 0;
  img.src = `data/${relPath}`;
  img.style.transform = 'translate(0px, 0px) scale(1)';
  $('#shot-viewer-caption').textContent = caption || '';
  wrap.classList.remove('hidden');
}
function closeShotViewer() {
  $('#shot-viewer').classList.add('hidden');
  $('#shot-viewer-img').removeAttribute('src');
}
function bindShotViewer() {
  const wrap = $('#shot-viewer');
  const img = $('#shot-viewer-img');
  const apply = () => { img.style.transform = `translate(${shotViewer.tx}px, ${shotViewer.ty}px) scale(${shotViewer.scale})`; };
  wrap.addEventListener('click', (e) => { if (e.target === wrap) closeShotViewer(); });
  $('#shot-viewer-close').addEventListener('click', closeShotViewer);
  wrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    shotViewer.scale = Math.max(0.4, Math.min(8, shotViewer.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    apply();
  }, { passive: false });
  let sx = 0, sy = 0, stx = 0, sty = 0;
  img.addEventListener('mousedown', (e) => {
    e.preventDefault();
    shotViewer.dragging = true; sx = e.clientX; sy = e.clientY; stx = shotViewer.tx; sty = shotViewer.ty;
    img.classList.add('dragging');
  });
  window.addEventListener('mousemove', (e) => {
    if (!shotViewer.dragging) return;
    shotViewer.tx = stx + (e.clientX - sx);
    shotViewer.ty = sty + (e.clientY - sy);
    apply();
  });
  window.addEventListener('mouseup', () => { shotViewer.dragging = false; img.classList.remove('dragging'); });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#shot-viewer').classList.contains('hidden')) { e.stopPropagation(); closeShotViewer(); }
  }, true);
  $('#shot-viewer').addEventListener('dblclick', () => { shotViewer.scale = 1; shotViewer.tx = 0; shotViewer.ty = 0; apply(); });
}

function groupLabel(group) {
  const map = {
    extract_pmc: 'PMC extract', extract_scav: 'Scav extract', extract_shared: 'Shared PMC · Scav extract',
    transit: 'Transit', boss: 'Boss', spawn: 'Spawn',
    spawn_pmc: 'PMC spawn', spawn_scav: 'Scav spawn', spawn_all: 'Shared spawn', lock: 'Locked door',
    switch: 'Switch', hazard: 'Hazard', weapon: 'Mounted weapon', loose: 'Loose loot',
    btrStop: 'BTR stop', label: 'Place name',
  };
  if (group && group.startsWith('loot:')) return 'Container';
  if (group && group.startsWith('season:')) return 'Season document';
  return map[group] || group;
}

/** 极简 HTML 转义：外部数据（上报人昵称等）不能直接当 HTML 塞 */
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------------------------------------------------------------------
// 提示音（Web Audio，无外部资源）
// ---------------------------------------------------------------------------
// **只用于战局节奏**：主进程按游戏日志判定后广播 raidAlert（见 src/raid-alerts.js），
// here 只负责把三种提示发成三种音色：
//   match-queue = 开始匹配（在等服务器）  match-found = 匹配到了  countdown = 进图倒计时最后几秒
// 截图定位、队友位置、换图一律不响 —— 这些是常态高频事件，响起来只会烦人。
const BEEP_TONES = {
  'match-queue': { notes: [523], gap: 0.12, dur: 0.16, gain: 0.05 },           // 一声低音
  'match-found': { notes: [659, 880, 1175], gap: 0.11, dur: 0.12, gain: 0.06 }, // 三声上行
  countdown: { notes: [988], gap: 0.08, dur: 0.07, gain: 0.05 },               // 短促一声（连响 3 次 = 3/2/1）
  // 自动截图开关（快捷键按下去时的确认音）：游戏在前台看不到界面，只能靠声音确认
  'autoshot-on': { notes: [784, 1047], gap: 0.09, dur: 0.09, gain: 0.05 },      // 两声上行 = 开
  'autoshot-off': { notes: [392], gap: 0.1, dur: 0.14, gain: 0.05 },            // 一声低音 = 关
  // 三狗提醒（用户 2026-11-22）：要"温和"，别像战局倒计时那样催命 —— 两声慢的低音
  goon: { notes: [523, 659], gap: 0.18, dur: 0.24, gain: 0.035 },
  // 操作被拒（用户 2026-11-26）：两声**下行**低音 = 不行，和上行的确认音区分开
  error: { notes: [392, 262], gap: 0.13, dur: 0.18, gain: 0.06 },
};
let audioCtx = null;
function beep(kind) {
  const tone = BEEP_TONES[kind];
  if (!tone) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    // 窗口在后台时 AudioContext 可能被挂起：先唤醒，否则"该响的时候没响"
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    const t = audioCtx.currentTime;
    tone.notes.forEach((freq, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine'; o.frequency.value = freq;
      g.gain.setValueAtTime(tone.gain, t + i * tone.gap);
      g.gain.exponentialRampToValueAtTime(0.001, t + i * tone.gap + tone.dur);
      o.connect(g); g.connect(audioCtx.destination);
      o.start(t + i * tone.gap); o.stop(t + i * tone.gap + tone.dur);
    });
  } catch {}
}

/**
 * 卫星图/抽象图切换（用户 2026-11-24）。
 * 只有「有 SVG 且有本地瓦片」的图才显示 —— 实验室/迷宫这种只有一套底图的自动不显示。
 */
function syncRenderModeSwitch() {
  const box = $('#render-mode-switch');
  if (!box) return;
  const detail = state.detail || {};
  const entry = (state.maps || []).find((m) => (m.id && m.id === detail.id) || (m.key && m.key === detail.key)) || null;
  const avail = state.renderAvail || null;
  const hasSvg = avail ? avail.svg
    : (entry && entry.hasSvg !== undefined ? !!entry.hasSvg : !!detail.svgPath);
  const hasTiles = avail ? avail.tiles
    : !!(entry && entry.tiles && Object.keys(entry.tiles).length);
  const show = hasSvg && hasTiles;
  box.classList.toggle('hidden', !show);
  if (!show) return;
  const mode = (state.cfg && state.cfg.mapRenderMode === 'tiles') ? 'tiles' : 'svg';
  $('#rm-sat')?.classList.toggle('on', mode === 'tiles');
  $('#rm-svg')?.classList.toggle('on', mode === 'svg');
}

/** 切底图：写配置 + 立刻重设一次（不用等下一次广播） */
function setRenderMode(mode) {
  try { api.setConfig({ mapRenderMode: mode }); } catch {}
  if (state.cfg) state.cfg.mapRenderMode = mode;
  view.renderMode = mode;
  // 必须走 loadMapDetail：它会重新取 SVG 文本 + 主进程扫盘的 tileDirs。
  // 之前直接 view.setMap(detail, null, {}) —— svg 传 null、tileDirs 传空对象，
  // 两条底图路径都拿不到东西，地图直接空白（用户 2026-11-24 报的问题）。
  // 切底图后楼层 key 未必在另一套层里存在（SVG 的层名 vs 瓦片目录）——
  // 先回到"自动"，免得停在一个两边都不存在的层上，地图看起来是空的（用户 2026-11-24）。
  try { view.setFloor('auto'); api.setFloor('auto'); } catch {}
  const key = (state.detail && (state.detail.key || state.detail.id)) || null;
  if (key) { loadMapDetail(null, key).catch(() => {}); }
  syncRenderModeSwitch();
}
$('#rm-sat')?.addEventListener('click', () => setRenderMode('tiles'));
$('#rm-svg')?.addEventListener('click', () => setRenderMode('svg'));

// 设置面板：改动即时生效（见文件末尾的 bindLiveSettings）
bindLiveSettings();

/** 图例里没有现成素材的类别（任务区域/刷新点/玩家/轨迹/标注/队友）用内联小图 */
function legendSwatch(kind, color, initial) {
  const c = color || '#f59e0b';
  if (kind === 'peer') {
    // 和大图上的队友标记同一个样子：圆底 + 昵称第一个字
    return `<svg class="legend-swatch" viewBox="0 0 20 20"><circle cx="10" cy="10" r="7" fill="rgba(9,12,18,0.85)" stroke="${c}" stroke-width="2"/>` +
      `<text x="10" y="13.6" text-anchor="middle" font-size="9.5" font-weight="700" fill="${c}">${escapeHtml(initial || '?')}</text></svg>`;
  }
  // 文字类图例（任务名称）：画一个 A，和地图上的文字标注对应
  if (kind === 'text') return `<svg class="legend-swatch" viewBox="0 0 20 20"><text x="10" y="14.6" text-anchor="middle" font-size="13" font-weight="700" fill="${c}">A</text></svg>`;
  if (kind === 'zone') return `<svg class="legend-swatch" viewBox="0 0 20 20"><rect x="3" y="5" width="14" height="10" rx="1" fill="${c}" fill-opacity="0.25" stroke="${c}" stroke-width="1.6"/></svg>`;
  if (kind === 'spot') return `<svg class="legend-swatch" viewBox="0 0 20 20"><circle cx="10" cy="10" r="5.5" fill="${c}" fill-opacity="0.18" stroke="${c}" stroke-width="1.6" stroke-dasharray="3 2"/></svg>`;
  if (kind === 'player') return `<svg class="legend-swatch" viewBox="0 0 20 20"><circle cx="10" cy="10" r="6" fill="${c}" fill-opacity="0.25"/><path d="M16.5 10 L5.5 5.2 L8.4 10 L5.5 14.8 Z" fill="${c}" stroke="#0b0e13" stroke-width="1"/></svg>`;
  if (kind === 'trail') return `<svg class="legend-swatch" viewBox="0 0 20 20"><polyline points="2.5,14.5 7.5,7 12.5,11.5 17.5,4.5" fill="none" stroke="${c}" stroke-width="2.2" opacity="0.85"/></svg>`;
  if (kind === 'pen') return `<svg class="legend-swatch" viewBox="0 0 20 20"><path d="M3 15 C6.5 6, 11.5 16.5, 17 5.5" fill="none" stroke="${c}" stroke-width="2.2" stroke-linecap="round"/></svg>`;
  return '';
}

// ---------------------------------------------------------------------------
// 手动标注（画笔 / 路径 / 直线 / 箭头 / 椭圆 / 矩形；按地图分开存）
// ---------------------------------------------------------------------------
const ANNO_COLORS = ['#f87171', '#fbbf24', '#4ade80', '#38bdf8', '#c084fc', '#ffffff'];
const ANNO_DEFAULT = { tool: 'pen', color: '#f87171', width: 4 };
const anno = {
  store: {},                 // { mapId: [stroke] }（世界坐标）
  active: false,
  style: { ...ANNO_DEFAULT },
  saveTimer: null,
  sent: null,                // 房间同步基准 { mapId, byId: Map(id -> stroke) }
};
window.__anno = anno; // 可视化自检用（tools/verify-annotations.js）

function currentAnnos() {
  const id = currentMapId();
  return id ? anno.store[id] || [] : [];
}

async function initAnnos() {
  try {
    anno.store = (await api.getAnnotations()) || {};
  } catch (e) {
    console.warn('Couldn\'t read saved drawings (everything else still works)', e);
    anno.store = {};
  }

  $('#anno-colors').innerHTML = ANNO_COLORS
    .map((c, i) => `<button class="anno-color${i === 0 ? ' active' : ''}" data-color="${c}" style="background:${c}" title="${c}"></button>`)
    .join('');
  $('#anno-undo').addEventListener('click', () => { view.undoAnno(); renderLegend(); });
  $('#anno-clear').addEventListener('click', () => {
    const n = currentAnnos().length;
    if (!n) return;
    if (!confirm(`Delete all ${n} drawings on this map? (Other maps keep theirs.)`)) return;
    view.clearAnnos();
    renderLegend();
  });
  // 「取消」= 退出标注模式（和 Esc、再点一次当前工具等价）：地图恢复拖动与自动居中
  $('#anno-cancel').addEventListener('click', (e) => {
    view.setDrawMode(null);
    e.currentTarget.blur();
  });
  // 工具常驻顶栏：点一下进入标注（用这个工具），再点同一个工具就退出（等于原来的"完成"）
  for (const btn of document.querySelectorAll('.anno-tool')) {
    btn.addEventListener('click', () => {
      const tool = btn.dataset.tool;
      if (!state.detail) { btn.blur(); return; } // 还没识别到地图：没地方画
      const same = view.drawMode && view.drawMode.tool === tool;
      anno.style.tool = tool;
      view.setDrawMode(same ? null : { ...anno.style });
      btn.blur();
    });
  }
  for (const btn of document.querySelectorAll('#anno-widths button')) {
    btn.addEventListener('click', () => {
      anno.style.width = Number(btn.dataset.width) || 4;
      document.querySelectorAll('#anno-widths button').forEach((b) => b.classList.toggle('active', b === btn));
      view.setAnnoStyle({ width: anno.style.width });
      btn.blur();
    });
  }
  for (const btn of document.querySelectorAll('.anno-color')) {
    btn.addEventListener('click', () => {
      anno.style.color = btn.dataset.color;
      document.querySelectorAll('.anno-color').forEach((b) => b.classList.toggle('active', b === btn));
      view.setAnnoStyle({ color: anno.style.color });
      btn.blur();
    });
  }

  // 标注变化 -> 记到当前地图 + 防抖落盘 + 同步给房间；顺手更新图例里的笔数
  view.onAnnoChange = (list) => {
    const id = currentMapId();
    if (id) anno.store[id] = list;
    scheduleAnnoSave();
    renderLegend();
  };
  view.onDrawModeChange = (mode) => {
    anno.active = Boolean(mode);
    // 工具条常驻：只切"哪个工具亮着"和「取消」能不能点（退出走「取消」/ Esc / 再点一次当前工具）
    document.querySelectorAll('.anno-tool').forEach((b) => b.classList.toggle('active', Boolean(mode) && b.dataset.tool === mode.tool));
    $('#anno-cancel').disabled = !mode;
    if (mode) {
      anno.style = { tool: mode.tool, color: mode.color, width: mode.width };
      document.querySelectorAll('#anno-widths button').forEach((b) => b.classList.toggle('active', Number(b.dataset.width) === mode.width));
      document.querySelectorAll('.anno-color').forEach((b) => b.classList.toggle('active', b.dataset.color === mode.color));
    }
  };

  // Ctrl+Z 撤销、回车结束路径（只在标注模式下）
  window.addEventListener('keydown', (e) => {
    if (!anno.active) return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'z') {
      e.preventDefault();
      view.undoAnno();
      renderLegend();
    } else if (e.key === 'Enter') {
      view.finishPath();
    }
  });
}

function scheduleAnnoSave() {
  clearTimeout(anno.saveTimer);
  anno.saveTimer = setTimeout(() => {
    api.setAnnotations(anno.store).catch(() => {});
  }, 600);
}

// ---------------------------------------------------------------------------
// 任务侧边栏
//
// 思路：不猜"玩家接了哪些任务"（日志里拿不到可靠状态），而是把完整任务库做成
// 离线可搜索的清单（商人 -> 阶段），玩家勾选自己在做的，地点就画到地图上。
// 勾选状态按存档长期保留；地图识别、楼层高度是自动的。
// ---------------------------------------------------------------------------
const QUEST_UI_DEFAULT = {
  // 三个筛选出厂都不选（用户 2026-11-11："软件默认任务过滤应该是一个不选"）：
  // 新装打开就能看到完整任务库，而不是"还没有勾选任何任务"的空列表。
  open: true, mapOnly: false, locationOnly: false, showKill: false, checkedOnly: false,
  taskColors: false,      // 同一张图多个已勾选、有地点的任务用不同颜色（默认关）
  logSync: true,          // 日志识别任务：自动同步任务栏/任务线（默认开）
  pendingCutoff: null,   // 转生弹窗里用户点「删除」时要写的切点 {mode, at}
  showDone: false,        // 只看已完成的任务（默认关 = 这类不占列表；开了就**只剩**这一类）
  showIgnored: false,     // 只看「不想做/失败」的任务（同上；这也是撤销放弃的唯一入口）
  groupByTrader: true,    // 按商人分组显示（关掉 = 一张平铺的列表）
  groupBy: 'trader',      // quest list grouping: 'trader' | 'map' | 'none'
  profileByMode: {},      // Progress page, per game mode: { level, faction, traderLevels: {traderId: LL} }
  trader: '', levelMax: 0, query: '', opacity: 0.25,
  carryOpen: true,        // 底栏「本图要带」是否展开
};
const MAX_DRAWN_TASKS = 40; // 一张图上同时画太多任务会糊成一片，超出只在列表里提示

/** 已经处理过的转生提示（key = 模式@切点时间戳），避免每次刷新都弹 */
const prestigeDismissed = new Set();

/**
 * 用户**主动取消勾选**过的任务 id（用户 2026-11-30）。
 * 用途：日志识别把这些任务又勾回来时，弹一条横栏提醒——
 * 光靠"取消勾选"是拦不住日志的，必须让他把它们放进「不想做/失败」。
 */
const userUnchecked = new Set();

const quest = {
  dump: null,
  tradersById: new Map(),
  checked: new Set(),
  // 三个模式各一份进度（checked/done/skip/ignored）。上面那个 checked 是**当前模式**的引用，
  // 切模式时由 applyQuestProgress() 换过去 —— 所以别在别处整体重设 quest.checked。
  byMode: null,
  progressMode: null,    // 当前这套进度属于哪个模式（'regular' | 'pve' | 'pvps'）
  hiddenObjectives: new Set(), // 被用户"取消勾选"的目标 id（这些目标的地点不画到图上）
  ui: { ...QUEST_UI_DEFAULT },
  expanded: new Set(),
  collapsedTraders: new Set(),
  taskColors: new Map(), // 当前地图已勾选、有地点的任务 -> 颜色（至少 2 个才启用）
  colorCoded: false,
  lastMapId: '__none__',
  loading: null,
  guides: null,          // data/task-guides.json（eftarkov 中文 Wiki 离线快照）
  guidesLoading: null,
  guideMeta: null,
  priceIndex: null,      // data/price-index.json（只有价格，~0.3MB）：算"任务要交的物资值多少钱"
  priceIndexLoading: null,
  saveTimer: null,
  searchTimer: null,
};
window.__quest = quest; // 可视化自检用（tools/verify-quests.js）

/**
 * 勾选 / 取消勾选一个任务的**唯一写入口**（`quest.checked` 只管"任务栏里还有它"）。
 *
 * 这里维护一条不变式：**勾选 与「不想做/失败」互斥**。
 *  - 勾上 = 我还在做它 -> 顺手把「不想做/失败」摘掉（截图识别出它在任务栏里，就是最硬的证据）；
 *  - 取消勾选 = 不画到图上了，「不想做/失败」标记不受影响（那是用户自己的决定）。
 * 反方向（标「不想做/失败」-> 自动取消勾选）在 qlSetTaskIgnored 里做，因为那儿才是语义源头。
 * @returns {boolean} 值有没有真的变
 */
function setQuestChecked(taskId, on) {
  const id = String(taskId == null ? '' : taskId);
  if (!id) return false;
  const want = Boolean(on);
  if (quest.checked.has(id) === want) return false;
  if (want) {
    quest.checked.add(id);
    questLine.ignored.delete(id);
  } else {
    quest.checked.delete(id);
    // 记住是**用户自己**取消的：日志识别再勾回来时要提示他换「不想做/失败」
    userUnchecked.add(id);
  }
  qlRepaintSoon();   // 勾选/取消勾选也会改任务线的「进行中」和红色删除线
  return true;
}

/** 展开/收起任务侧边栏（面板、顶栏按钮、信息卡片让位 三处状态保持一致） */
function setQuestPanelOpen(open) {
  $('#quest-panel').classList.toggle('collapsed', !open);
  $('#btn-quests').classList.toggle('active', Boolean(open));
  document.body.classList.toggle('quest-open', Boolean(open));
  quest.ui.open = Boolean(open);
}

/**
 * 把某个模式的进度挂到"当前"这几个集合上（切模式 / 初始化都走它）。
 *
 * 关键点：`quest.checked` / `questLine.done|skip|ignored` 拿到的是 byMode 里那几个 Set 的
 * **同一个引用**，所以后面的增删直接落在对应模式的存档上，不用再同步一次。
 * 反过来说：**别整体重设这几个变量**（`quest.checked = new Set()` 这种），
 * 那样就切断了和 byMode 的连接，改动会丢。
 */
function applyQuestProgress(mode) {
  const m = normMode(mode);
  if (!quest.byMode) quest.byMode = loadProgressByMode((state.cfg && state.cfg.quests) || {});
  const p = quest.byMode[m];
  quest.progressMode = m;
  quest.checked = p.checked;
  questLine.done = p.done;
  questLine.skip = p.doneSkip;
  questLine.ignored = p.ignored;
  return m;
}

/**
 * 把主进程从日志算出的任务快照落到**当前模式**的任务栏/任务线。
 * 只读快照，按模式取自己那一份；unknown 不碰。
 */
/**
 * 清空当前模式的全部任务状态（用户 2026-11-30：设了转生切点之后，
 * 勾选 / 已完成 / 失败 必须一起清 —— 只靠日志快照重建是不够的，
 * quest.checked 是用户点出来的，日志里没有它）。
 */
function resetQuestProgress(info) {
  try {
    quest.checked.clear();
    if (questLine.done) questLine.done.clear();
    if (questLine.skip) questLine.skip.clear();
    if (questLine.ignored) questLine.ignored.clear();
    refreshQuests();
    saveQuestCfg();
    qlRepaintSoon();
    const n = info && info.removed ? ` (removed ${info.removed} pre-prestige log entries)` : '';
    storyToast(`Cleared checked / completed / failed quests${n}`);
  } catch {}
}

/**
 * 设置页「目录」卡片里那行状态：上次读取的时间 + 攒了多少条任务事件。
 *
 * 用户 2026-12-01 要求把日志识别的控件挪到目录卡片里，那"现在到底读没读到"
 * 就得有个地方能看见 —— 不然开关亮着、日志目录填错，界面上一点提示都没有。
 */
function paintLogState() {
  const el = $('#set-log-state');
  if (!el) return;
  const p = state.questLogProgress;
  if (!p || !p.at) {
    el.textContent = 'No logs read yet. Check that the Logs folder above is connected.';
    return;
  }
  const t = new Date(p.at).toLocaleTimeString('en-US', { hour12: false });
  const n = Number(p.count) || 0;
  const off = quest.ui && quest.ui.logSync === false;
  el.textContent = `${off ? 'Paused · ' : ''}last read ${t} · ${n} quest events`;
}

function applyQuestLogProgress(data) {
  state.questLogProgress = data || null;
  paintLogState();
  if (!data || !quest.dump || !quest.ui || quest.ui.logSync === false) return false;
  const mode = normMode(quest.progressMode || state.gameMode);
  const m = data.modes && data.modes[mode];
  if (!m) return false;
  const known = new Set((quest.dump.tasks || []).map((t) => t.id));
  let changed = false;
  const add = (set, id) => {
    if (!known.has(id) || set.has(id)) return;
    set.add(id);
    changed = true;
    // **用户刚取消、日志又勾回来**：弹横栏告诉他正确的取消方式（用户 2026-11-30）
    if (set === quest.checked && userUnchecked.has(id)) {
      const task = (quest.dump.tasks || []).find((t) => t.id === id);
      const name = (task && task.name) || id;
      showQuestNotice(`Quest sync from logs checked ${name} again. To drop it, mark it "Skipped / failed"`);
      userUnchecked.delete(id);   // 提示过一次就够，别每次重建都弹
    }
  };
  const del = (set, id) => {
    if (set.delete(id)) changed = true;
  };
  for (const id of m.done || []) {
    // **用户标了「不想做/失败」的，日志一个字都不许改**（用户 2026-11-30 明确要求）。
    // 原来这里会 del(ignored)/del(skip)，等于日志把用户的决定推翻了。
    if (questLine.ignored.has(id) || questLine.skip.has(id)) continue;
    add(questLine.done, id);
    del(quest.checked, id);
  }
  for (const id of m.failed || []) {
    add(questLine.ignored, id);
    del(quest.checked, id);
  }
  for (const id of m.checked || []) {
    // skip（不想做）也要跳过 —— 原来只挡了 done/ignored，日志会把"不想做"删掉
    if (questLine.done.has(id) || questLine.ignored.has(id) || questLine.skip.has(id)) continue;
    add(quest.checked, id);
  }
  // 剧情步骤也吃日志（用户 2026-11-21）：objId 本身就是任务 id，done 里出现就把那一步勾上。
  // 只处理**当前模式**的进度（和上面的任务进度同一个口径）。
  let storyChanged = false;
  if (story.index && story.index.size) {
    for (const id of m.done || []) {
      const hits = story.index.get(String(id));
      if (!hits) continue;
      for (const h of hits) {
        if (story.checked.has(h.key)) continue;
        story.checked.add(h.key);
        storyChanged = true;
      }
    }
  }
  if (storyChanged) {
    saveStoryCfg();
    const sdlg = $('#story-dialog');
    if (sdlg && sdlg.open) {
      const sl = ((story.data && story.data.storylines) || []).find((x) => x.id === story.current);
      if (sl) renderStorySteps(sl);
    }
  }

  if (changed) {
    saveQuestCfg();
    refreshQuests();
    if (questLine.lines) qlRepaintSoon();
  }
  return changed || storyChanged;
}

/** 切模式：换集合 + 把跟"进度"有关的界面全部重画一遍 */
function applyQuestMode(mode) {
  // 初始化还没跑（第一次广播可能先到）：initQuests() 会用当时的 state.gameMode 自己对齐
  if (!quest.byMode) return;
  const m = applyQuestProgress(mode);
  // 剧情进度也按模式分开：换集合 + 弹窗开着就重画
  applyStoryProgress(mode);
  // 剧情弹窗开着就按新模式的进度重画（列表页算的是每条线完成了几步，也要重算）
  const sdlg = $('#story-dialog');
  if (story.data && sdlg && sdlg.open) {
    if (story.current) renderStorySteps(story.data.storylines.find((x) => x.id === story.current) || null);
    else renderStoryList();
  }
  // 切模式后，如果已经收到过日志快照，把该模式那一份立刻套上。
  if (state.questLogProgress) applyQuestLogProgress(state.questLogProgress);
  // 启动时补一次转生检测（识别一直开着的用户原来永远看不到弹窗）
  checkPrestigeOnStartup();
  // 任务面板列表 + 地图上的任务点 + 图例计数 + 地图下拉 + 底栏「本图要带」一起重来
  if (quest.dump) refreshQuests();
  // 任务线弹窗：进度换了，列表/连线图的勾选态全要重画
  if (questLine.lines) qlRender();
  renderProgress();   // Progress page (if open): another mode = another set of progress
  // 藏身处等级每个模式一套：设置页开着就把那些下拉重画（值不一样）
  const dlg = $('#settings-dialog');
  if (dlg && dlg.open) renderHideoutLevels();
  return m;
}

/**
 * 转生确认（用户 2026-11-22）：**只在检测到转生时**单独弹，不再混进「日志识别任务」的风险提示。
 *
 * 四个选项：
 *   - 取消：这次不开识别；
 *   - 不删除继续识别：什么都不动，照常识别（旧任务会被当成进行中）；
 *   - 只读取转生后日志：写切点，不动文件；
 *   - 删除转生前日志（谨慎）：删会话目录 + 写切点。
 *
 * @returns {Promise<'cancel'|'keep'|'cutoff'|'delete'|'skip'>} skip = 没检测到转生 / 已经处理过
 */
/**
 * 处理转生弹窗的结果：写切点 + 清空任务状态。
 * 从 logSyncBtn 的处理块里抽出来的（用户 2026-11-30：启动时也要检测，得复用）。
 */
async function handlePrestigeResult(pres) {
  if (pres !== 'cutoff' && pres !== 'delete' && pres !== 'manual') { quest.pendingCutoff = null; return; }
  const c = quest.pendingCutoff;
  quest.pendingCutoff = null;
  if (!c) return;
  try {
    const r = await api.questLogCutoff({ mode: c.mode, at: c.at, deleteFiles: pres === 'delete' });
    if (pres === 'delete') storyToast(`Deleted ${(r && r.deleted) || 0} pre-prestige session logs`);
    else if (pres === 'manual') storyToast('Only reading logs after the time you picked');
    else storyToast('Set: only reading logs after the prestige');
  } catch { /* 存不下来就照常识别，别把功能拦死 */ }
  // 切点定了就清空这一世之外的所有任务状态（主进程只过滤日志事件，
  // 渲染层的 quest.checked 是用户手点的、不在日志里）
  try {
    quest.checked.clear();
    if (questLine.done) questLine.done.clear();
    if (questLine.skip) questLine.skip.clear();
    if (questLine.ignored) questLine.ignored.clear();
    refreshQuests();
    saveQuestCfg();
    qlRepaintSoon();
  } catch { /* 清不掉也别拦着识别 */ }
}

/**
 * **启动时也检测一次转生**（用户 2026-11-30 报「没识别出来我转生」）。
 *
 * 原来只有点「开启日志识别」那一刻才调 askPrestigeNotice —— 识别一直开着的用户
 * 永远不会看到这个弹窗。日志里明明有两批新手任务，界面却一声不吭。
 * 这里在启动 3.5 秒后（等日志扫完、进度建好）主动问一次，用户点了就照常处理。
 */
function checkPrestigeOnStartup() {
  setTimeout(async () => {
    try {
      if (!quest.ui || quest.ui.logSync === false) return;   // 没开识别就不打扰
      if (!state.questLogProgress) return;
      const pres = await askPrestigeNotice();
      if (pres === 'cancel') return;
      await handlePrestigeResult(pres);
    } catch (e) {
      console.warn('[prestige] startup check failed', e);
    }
  }, 3500);
}

/**
 * 转生提示。
 * @param {{force?:boolean}} [opts] force = 用户自己点「我转生了」，没自动检测到也照弹
 * @returns {Promise<'cancel'|'keep'|'cutoff'|'delete'|'skip'>} skip = 没检测到转生 / 已经处理过
 */
async function askPrestigeNotice(opts = {}) {
  const force = Boolean(opts && opts.force);
  const mode = normMode(quest.progressMode || state.gameMode);
  const prog = state.questLogProgress && state.questLogProgress.modes && state.questLogProgress.modes[mode];
  const pres = (prog && prog.prestige) || null;
  quest.pendingCutoff = null;
  const detected = Boolean(pres && pres.prestige);
  // 自动检测没认出转生、但用户自己点了「我转生了」——照样让他设切点
  if (!detected && !force) return 'skip';
  if (detected && prog.cutoff && !force) return 'skip';
  // **同一个切点只弹一次**（用户 2026-11-28：原来每次点按钮刷新任务都会再弹一遍）。
  // 按"模式 + 切点时间戳"去重：用户处理过之后就不再骚扰，真又转生一次（时间戳变了）才重弹。
  // 手动点「我转生了」不算打扰，不看这个账本。
  const presKey = `${mode}@${(pres && pres.at) || 0}`;
  if (!force && prestigeDismissed.has(presKey)) return 'skip';
  const dlg = $('#prestige-dialog');
  if (!dlg || typeof dlg.showModal !== 'function') return 'skip';
  if (dlg.open) return 'skip';
  // 一旦真的弹出来就记账：同一个切点不再重复打扰（用户 2026-11-28）
  if (!force) prestigeDismissed.add(presKey);

  const label = mode === 'regular' ? 'PVP' : mode === 'pvps' ? 'PVPS' : 'PVE';
  const fmt = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { hour12: false }) : 'unknown time');
  const hasAt = Number.isFinite(Number(pres && pres.at)) && Number(pres.at) > 0;

  // 检测依据：用户 2026-11-22 放宽成"任何任务接取过两次"，所以把那个任务点名说出来
  const rep = (pres && pres.repeated && pres.repeated[0]) || null;
  const why = rep
    ? `The logs show "${rep.name}" accepted ${rep.count} times`
    : 'The logs show quests accepted more than once';
  // 切点能不能自动定，分三种情况说清楚（见 src/prestige.js 的注释）
  const boundary = pres && pres.source === 'starter'
    ? `Counting from the latest batch of the six starter quests: ${fmt(pres.at)}`
    : pres && pres.source === 'single'
      ? 'Only one batch of starter quests found, so the prestige time is unclear — pick it yourself'
      : 'No starter quests in the logs — pick the prestige time yourself';

  const text = $('#prestige-text');
  if (text) {
    text.textContent = detected
      ? `Looks like you prestiged (${label}). ${why}, so notifications from before the prestige are still in the logs — `
        + `reading them as-is would mark those old quests as "in progress", which is wrong. ${boundary}.`
      : `You marked a prestige (${label}). Pick the prestige time and quest notifications before it will be ignored — `
        + `otherwise quests from before would count as "in progress".`;
  }

  // 手动选时间：有自动切点就预填它，没有就留空等用户填
  const manualBox = $('#prestige-manual');
  const timeInput = $('#prestige-time');
  const toLocalInput = (ms) => {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  if (timeInput) timeInput.value = hasAt ? toLocalInput(pres.at) : '';  if (manualBox) manualBox.hidden = hasAt;   // 没有自动切点就直接展开让人选

  // 没有切点就不许"只读取"/"删除" —— 否则等于把整份日志都作废
  const cutoffBtn = dlg.querySelector('button[value="cutoff"]');
  const deleteBtn = dlg.querySelector('button[value="delete"]');
  if (cutoffBtn) cutoffBtn.disabled = !hasAt;
  if (deleteBtn) deleteBtn.disabled = !hasAt;

  quest.pendingCutoff = { mode, at: hasAt ? pres.at : null };

  const ret = await new Promise((resolve) => {
    const onClose = () => {
      dlg.removeEventListener('close', onClose);
      resolve(dlg.returnValue || 'cancel');   // Esc 关闭 = 取消
    };
    dlg.returnValue = '';
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });

  // 用户可能在输入框里改过时间：以输入框为准（cutoff / delete / manual 都走这里）
  if (ret === 'cutoff' || ret === 'delete' || ret === 'manual') {
    const picked = timeInput && timeInput.value ? new Date(timeInput.value).getTime() : NaN;
    if (Number.isFinite(picked) && picked > 0) quest.pendingCutoff = { mode, at: picked };
  }
  return ['cancel', 'keep', 'cutoff', 'delete', 'manual'].includes(ret) ? ret : 'cancel';
}

/** 「手动选择转生时间」：展开时间输入框，确认后把切点换成用户选的那个 */
function wirePrestigeManual() {
  const btn = $('#prestige-manual-btn');
  const box = $('#prestige-manual');
  const input = $('#prestige-time');
  const ok = $('#prestige-time-ok');
  const dlg = $('#prestige-dialog');
  if (!btn || !box || !input || !ok || !dlg) return;
  btn.addEventListener('click', () => {
    box.hidden = false;
    input.focus();
  });
  ok.addEventListener('click', () => {
    const ms = new Date(input.value).getTime();
    if (!Number.isFinite(ms) || ms <= 0) {
      input.focus();
      return;
    }
    if (quest.pendingCutoff) quest.pendingCutoff = { ...quest.pendingCutoff, at: ms };
    dlg.returnValue = 'manual';
    dlg.close();
  });
}

// 顶层接线（脚本在 body 末尾加载，DOM 已就绪）
wirePrestigeManual();

function initQuests() {
  const cfg = (state.cfg && state.cfg.quests) || {};
  quest.ui = { ...QUEST_UI_DEFAULT, ...cfg };
  // Older saves only have groupByTrader (on/off); carry it over to the grouping selector.
  if (!['trader', 'map', 'none'].includes(cfg.groupBy)) quest.ui.groupBy = cfg.groupByTrader === false ? 'none' : 'trader';
  quest.hiddenObjectives = new Set(Array.isArray(cfg.hiddenObjectives) ? cfg.hiddenObjectives : []);
  view.setQuestOpacity(quest.ui.opacity);

  // 进度按模式分开（用户 2026-11-12）：三份独立存档，切模式就换一套集合。
  // 全读进内存（每个模式四个 Set，几百个 id，很小），切模式时不用等配置往返。
  quest.byMode = loadProgressByMode(cfg);
  applyQuestProgress(state.gameMode);
  if (state.questLogProgress) applyQuestLogProgress(state.questLogProgress);

  // 任务线（questline）的视图状态：展开的线 / 自动隐藏 / 单步线 / 列表还是连线图
  questLine.expanded = new Set(Array.isArray(cfg.lineExpanded) ? cfg.lineExpanded : []);
  questLine.autoHide = cfg.lineAutoHide !== false;
  questLine.showSingle = Boolean(cfg.lineSingle);
  // 视图：默认列表（一条线一条线地打勾最顺手），连线图当"看前置关系"的备选
  questLine.view = cfg.lineView === 'graph' ? 'graph' : 'list';
  qlInit();

  const panel = $('#quest-panel');
  // 窄视口（高 DPI 缩放时 CSS 视口可能只有 ~950px）先收起，别把地图挤没了（与图例面板一致）
  setQuestPanelOpen(quest.ui.open !== false && window.innerWidth >= 1180);

  // 顶栏开关
  $('#btn-quests').addEventListener('click', () => {
    setQuestPanelOpen(panel.classList.contains('collapsed'));
    saveQuestCfg();
  });
  $('#quest-close').addEventListener('click', () => {
    setQuestPanelOpen(false);
    saveQuestCfg();
  });

  // 日志识别任务：默认开；按钮只负责暂停/恢复。结果由主进程广播，按当前模式落地。
  const paintLogSync = () => {
    const on = quest.ui.logSync !== false;
    const btn = $('#quest-log-sync');
    if (btn) btn.classList.toggle('active', on);
    // 设置页「目录」里那份开关：文案跟着状态走，别让两处显示打架
    const sbtn = $('#set-log-sync');
    if (sbtn) {
      sbtn.classList.toggle('active', on);
      sbtn.textContent = on ? 'Quest sync from logs: on' : 'Quest sync from logs: off';
    }
    paintLogState();
  };
  const applyLogSync = () => {
    if (state.questLogProgress) applyQuestLogProgress(state.questLogProgress);
    api.questLogSync().then((data) => { if (data) applyQuestLogProgress(data); }).catch(() => {});
  };
  /**
   * 开 / 关。任务栏标题和设置页「目录」两个按钮共用这一份逻辑
   * （用户 2026-12-01：控件在设置里也放一份，换目录时顺手就能开）。
   */
  const toggleLogSync = async () => {
    const turningOn = quest.ui.logSync === false;
    // 开启前先过一遍风险提示（转生过的账号 / 日志被清过，识别结果会错或不全）。
    // 只有「开启」才拦：关掉是安全操作，没必要为它弹窗。
    if (turningOn) {
      // ① 先单独问转生（"一定出错"，和"可能出错"的通用风险提示分开，用户 2026-11-22）
      const pres = await askPrestigeNotice();
      if (pres === 'cancel') return;
      await handlePrestigeResult(pres);
    }
    quest.ui.logSync = turningOn;
    paintLogSync();
    saveQuestCfg();
    if (quest.ui.logSync) applyLogSync();
  };

  paintLogSync();
  const logSyncBtn = $('#quest-log-sync');
  if (logSyncBtn) logSyncBtn.addEventListener('click', toggleLogSync);
  const setLogSyncBtn = $('#set-log-sync');
  if (setLogSyncBtn) setLogSyncBtn.addEventListener('click', toggleLogSync);

  // 「重新读取」：换过日志目录、或手动动过日志文件之后，立刻重扫一遍
  const setLogRefresh = $('#set-log-refresh');
  if (setLogRefresh) {
    setLogRefresh.addEventListener('click', async () => {
      const el = $('#set-log-state');
      if (el) el.textContent = 'Reading the logs again…';
      try {
        const data = await api.questLogSync();
        if (data) applyQuestLogProgress(data);
        else paintLogState();
      } catch {
        if (el) el.textContent = 'Reading failed; see the browser console for [questlog] lines';
      }
    });
  }

  // 「我转生了」：不等自动检测，用户自己说转生过就走一遍转生流程
  const setLogPrestige = $('#set-log-prestige');
  if (setLogPrestige) {
    setLogPrestige.addEventListener('click', async () => {
      const pres = await askPrestigeNotice({ force: true });
      if (pres === 'cancel' || pres === 'skip') return;
      await handlePrestigeResult(pres);
      applyLogSync();
    });
  }
  // 「本图要带」标题栏：点一下收起/展开（清单长的时候给它腾地方，状态记在本机）
  const carryHead = $('#qcarry-head');
  if (carryHead) {
    carryHead.addEventListener('click', () => {
      quest.ui.carryOpen = quest.ui.carryOpen === false;
      applyCarryCollapsed();
      saveQuestCfg();
    });
  }

  // 搜索（防抖，输入时列表实时收窄）。**只重画列表**（listOnly）：
  // 搜索词跟地图标记 / 图例 / 地图下拉 / 「本图要带」都没关系，重算那一坨纯属浪费。
  $('#quest-q').addEventListener('input', (e) => {
    quest.ui.query = e.target.value;
    clearTimeout(quest.searchTimer);
    quest.searchTimer = setTimeout(() => refreshQuests({ listOnly: true }), 120);
  });

  // 筛选 chips
  const chip = (sel, key) => {
    const btn = $(sel);
    btn.classList.toggle('active', Boolean(quest.ui[key]));
    btn.addEventListener('click', () => {
      quest.ui[key] = !quest.ui[key];
      btn.classList.toggle('active', quest.ui[key]);
      refreshQuests();
      saveQuestCfg();
    });
  };
  chip('#qc-map', 'mapOnly');
  chip('#qc-loc', 'locationOnly');
  chip('#qc-checked', 'checkedOnly');
  chip('#qc-done', 'showDone');
  chip('#qc-ignored', 'showIgnored');
  chip('#qc-kill', 'showKill');
  const groupSel = $('#quest-group');
  groupSel.value = quest.ui.groupBy;
  groupSel.addEventListener('change', () => {
    quest.ui.groupBy = groupSel.value;
    quest.ui.groupByTrader = groupSel.value !== 'none';
    refreshQuests({ listOnly: true });   // grouping only changes the list, not the map
    saveQuestCfg();
  });

  $('#quest-trader').addEventListener('change', (e) => {
    quest.ui.trader = e.target.value;
    refreshQuests();
    saveQuestCfg();
  });
  $('#quest-level').addEventListener('change', (e) => {
    quest.ui.levelMax = Number(e.target.value) || 0;
    refreshQuests();
    saveQuestCfg();
  });
  $('#quest-reset').addEventListener('click', () => {
    // 清**一切**（用户 2026-11-28）：勾选的、完成的、不想做/失败的，连日志识别出来的
    // 那部分也一起清 —— 否则下次日志重建又把 done/failed 灌回来，看起来像"没清掉"。
    const counts = {
      checked: quest.checked.size,
      done: (questLine.done && questLine.done.size) || 0,
      skip: (questLine.skip && questLine.skip.size) || 0,
      ignored: (questLine.ignored && questLine.ignored.size) || 0,
    };
    const total = counts.checked + counts.done + counts.skip + counts.ignored;
    if (!total) return;
    const detail = `checked ${counts.checked} · completed ${counts.done} · skipped / failed ${counts.skip + counts.ignored}`;
    if (!confirm(`Clear all quests (${detail})?\nThe quest markers disappear from the map too.`)) return;
    quest.checked.clear();
    if (questLine.done) questLine.done.clear();
    if (questLine.skip) questLine.skip.clear();
    if (questLine.ignored) questLine.ignored.clear();
    // 连事件源一起清，否则主进程重建时会把 done/failed 再算出来
    try { api.clearAllQuests && api.clearAllQuests(); } catch {}
    refreshQuests();
    saveQuestCfg();
    // 任务线弹窗开着就一起重画 —— 它按 quest.checked 算「进行中/已完成」，不重画的话
    // 里面还留着刚才那套绿线，得关掉重开才刷新（用户 2026-11-15 报的就是这个）。
    qlRepaintSoon();
  });

  // 快捷键：Ctrl+F 聚焦搜索框（别和游戏冲突，只在窗口已聚焦时生效）
  window.addEventListener('keydown', (e) => {
    const key = String(e.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && key === 'f') {
      e.preventDefault();
      setQuestPanelOpen(true);
      $('#quest-q').focus();
      $('#quest-q').select();
    }
  });

  // 后台预取（不阻塞首屏）
  ensureQuestData().then(() => {
    if (state.questLogProgress) applyQuestLogProgress(state.questLogProgress);
    refreshQuests();
  }).catch(() => refreshQuests());
  ensureGuideData();
  ensurePriceIndex(); // 0.3MB，后台预取，任务卡打开时就能算总价
}

/**
 * 每张地图上有几个"我勾选的任务"。
 * 口径和地图上真正画出来的标记一致：走 locationsByMap（击杀区开关也一致），
 * 一个任务在某张图上有多个区域只算 1 个任务。
 */
function checkedCountByMap() {
  if (!quest.dump) return new Map();
  return questCountsByMap(quest.dump.tasks, quest.checked, { showKill: Boolean(quest.ui.showKill) });
}

/** 地图下拉：地图名后面跟"这张图上有几个已勾选任务" */
function renderMapSelect() {
  const sel = $('#map-select');
  if (!sel) return;
  const counts = checkedCountByMap();
  const cur = sel.value;
  const html = '<option value="">-- choose a map --</option>' + state.maps
    .filter((m) => m.hasBasemap)
    .map((m) => {
      const n = counts.get(m.id) || 0;
      const tail = n ? ` (${n})` : '';
      const title = n ? ` title="${n} checked quests on this map"` : '';
      return `<option value="${m.id}"${title}>${escapeHtml(m.name)}${tail}</option>`;
    })
    .join('');
  // 内容没变就别重建：每次重建都会把用户正在展开的下拉框关掉
  if (sel.dataset.sig === html) return;
  sel.dataset.sig = html;
  sel.innerHTML = html;
  if (cur) sel.value = cur;
}

/** 载入任务库（只需一次；走 app:// 静态协议，和图标/地图同一套） */
function ensureQuestData() {
  if (quest.dump) return Promise.resolve(quest.dump);
  if (quest.loading) return quest.loading;
  quest.loading = (async () => {
    const res = await fetch('data/quests.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const dump = await res.json();
    quest.dump = dump;
    // fence 上游叫「商人」，按用户要求显示成「黑商」（复制一份，别改原 dump）
    quest.tradersById = new Map((dump.traders || []).map((t) => [
      t.id, t.slug === 'fence' ? { ...t, name: 'Fence' } : t,
    ]));
    // 商人下拉：只列真的有任务的商人
    const used = new Map();
    for (const t of dump.tasks || []) used.set(t.trader, (used.get(t.trader) || 0) + 1);
    const sel = $('#quest-trader');
    const opts = [...quest.tradersById.values()]
      .filter((t) => used.has(t.id))
      .sort((a, b) => traderOrderIndex(a) - traderOrderIndex(b))
      .map((t) => `<option value="${t.id}">${t.name} (${used.get(t.id)})</option>`)
      .join('');
    sel.innerHTML = `<option value="">All traders</option>${opts}`;
    sel.value = quest.ui.trader || '';
    $('#quest-level').value = String(quest.ui.levelMax || 0);
    return dump;
  })();
  quest.loading.catch((e) => {
    console.warn('Quest data missing', e);
  });
  return quest.loading;
}

/** 中文 Wiki 任务页地址（任务 id 与 tarkov.dev 同源，可直接拼） */
function zhWikiUrl(taskId) {
  return `https://www.eftarkov.com/task/${taskId}`;
}

/** English wiki page for a quest: tarkov.dev's link, or a wiki search by name. */
function questWikiUrl(task) {
  if (task && /^https:\/\/escapefromtarkov\.fandom\.com\//.test(String(task.wiki || ''))) return task.wiki;
  return `https://escapefromtarkov.fandom.com/wiki/Special:Search?search=${encodeURIComponent((task && task.name) || '')}`;
}

// ---------------------------------------------------------------------------
// 任务线（questline）
// ---------------------------------------------------------------------------
// 数据：quest.dump.tasks 的 requires（前置任务 id）。切链/合并系列的规则全在
// renderer/common/quest-lines.js（纯函数，单测见 test/quest-lines.test.js）。
//
// **两套勾选语义必须分清**：
//   - quest.checked    = "我任务栏里还有它"（勾了就把地点画到地图上）；
//   - questLine.done   = "这一环已经做完了"（任务线弹窗里的勾选框）。
// 「截图添加任务」勾的是前者（游戏任务栏里还在的任务），所以一条线上**第一个还在任务栏里
// 的环节之前**的那些，按定义已经做完了 —— 这就是 qlSyncFromActive() 的推断依据。
// 推断结果落进 questLine.done（会存盘），OCR 浮窗的"任务需求"也靠它过滤掉已完成的任务。
/**
 * 【临时诊断开关】把任务线从主路径上摘掉 —— 2026-11-11 用户要求
 * "暂时让任务线的代码剥离，我自己测试"。
 *
 * 起因：用户报"自从新装了任务线自动展开任务之后，手动展开任务就会卡顿"。
 * 探针实测（tools/probe-quest-expand*.js，用真实配置 + 真实地图）：
 *   手动展开任务行 0.2ms / 开合任务栏 0.1ms / 展开线头 0.2ms  ← 都不卡
 *   勾选任务 95ms / 切筛选 56ms / 点任务线节点（自动展开+定位）97ms  ← 都卡
 * 卡的都是 `refreshQuests()` 整表重画（560 行 innerHTML 全拆全建），而任务线自己
 * （qlStepOf 线性扫描）全程只占 1.6~2.9ms —— 所以"剥离任务线"多半**不能**修掉卡顿，
 * 但这是用户要做的对照实验，得给他一个干净的开关。
 *
 * 实测结论（2026-11-11 16:08 那次用户自测，app.log 里 7 条 `[lag]`）：**剥离后照样卡**，
 * 810/669/1839/2538/1964/1907/2018ms 全落在启动后 22 秒内，且全是**主进程**卡
 * （渲染层一条 ≥300ms 的长任务都没有）—— 所以卡顿跟任务线无关，开关留在 false，
 * 以后再怀疑任务线时可以直接翻成 true 做对照。
 *
 * true  = 任务线不参与：按钮禁用、不建 337 条线、勾选后不做推断（连 250ms 后的二次重画也没有）、
 *         任务行上没有「完成」按钮和「已完成」角标、完成/撤销不再连带前置与后续环节。
 *         **只摘行为和渲染，不删代码**；done/skip/ignored 照旧读进来（filterTasks 照旧用它们
 *         过滤，这样列表行数和剥离前完全一致，对比才干净），「已完成 / 不想做/失败」两个筛选照旧能用。
 * false = 原样恢复。
 */
const QUEST_LINE_DETACHED = false;

const questLine = {
  lines: null,          // buildQuestLines() 的结果（任务库加载后建一次）
  graph: null,          // buildQuestGraph() 的结果（连线图用）
  done: new Set(),      // 已完成的任务 id（手动勾的 + 自动推断的）
  skip: new Set(),      // 手动取消过勾选的（挡住自动推断，别再勾回来）
  ignored: new Set(),   // 「不想做/失败」的任务 id（点下去会顺手取消勾选；和 done 完全独立）
  expanded: new Set(),  // 展开的线 id
  autoHide: true,       // 自动隐藏已完成（默认开：做完的环节/整条线都收起来）
  showSingle: false,    // 是否显示"只有一步"的孤立任务线
  query: '',
  view: 'list',         // 'list' 列表（默认，逐条打勾最顺手）/ 'graph' 连线图
  focus: null,          // 连线图里选中的任务 id
  zoom: 1,              // 连线图缩放（1 = 100%，用户要求的默认值；不再按视口自动适应）
  scopeAll: false,      // false = 只画任务栏里还在的（+前置/后继）；true = 全部前置关系
  qg: null,             // 连线图这一版的布局与节点集合（缩放/高亮靠它就地改，不重画）
};
window.__questLine = questLine; // 可视化自检用

/** 建一次任务线（任务库加载后；失败就当没有，不影响其它功能） */
function qlEnsureLines() {
  // 剥离态：不建线（337 条线的构建 + 之后每次 qlStepOf 的扫描全都不发生）。
  // 返回 [] 而不是 null —— 所有调用方都是按"空数组 = 没有任务线"处理的，不会再建一次。
  if (QUEST_LINE_DETACHED) return [];
  if (questLine.lines) return questLine.lines;
  if (!quest.dump) return [];
  questLine.lines = buildQuestLines(quest.dump.tasks || [], quest.tradersById);
  return questLine.lines;
}

/**
 * 用"当前勾选的任务"推断完成进度（打开弹窗、截图批量勾选之后各调一次）。
 * 只加不减：已经勾上的保持，手动取消过的（skip）跳过 —— 用户的手动选择永远优先。
 * @returns {boolean} 有没有新增
 */
function qlSyncFromActive() {
  const lines = qlEnsureLines();
  if (!lines.length) return false;
  // 1) **按线推断**：一条线上第一个"还在任务栏里"的环节之前的那些，按定义已经做完了。
  //    线的顺序是 buildQuestLines 排好的（系列按序号、链按前置），所以这里最准。
  const auto = inferDoneFromActive(lines, quest.checked);
  // 2) 再补一遍**图闭包**：跨线的硬前置（收藏家这种有 5 个前置的汇合点）按线推不到，
  //    用 requires 往上爬一遍补上；系列兜底也在这层（同名系列缺前置时靠序号补）。
  const graph = qlEnsureGraph();
  if (graph) for (const id of inferDoneFromGraph(graph, quest.checked)) auto.add(id);
  let changed = false;
  for (const id of auto) {
    if (questLine.skip.has(id) || questLine.done.has(id)) continue;
    questLine.done.add(id);
    changed = true;
  }
  if (changed) {
    saveQuestCfg();
    // 已完成 = 任务列表里默认不显示，推断出新的就得立刻刷（不然关掉弹窗还挂在那儿）
    refreshQuests();
  }
  return changed;
}

/** 勾选/取消任务之后延迟推断一次（连点十几下不要每次都全量重算） */
let qlSyncTimer = null;
function qlScheduleSync() {
  // 剥离态：连这个 250ms 后的二次推断也不做 —— 它会再调一次 refreshQuests()，
  // 也就是"点一下勾选框，250ms 后又整表重画一遍"，对照实验里必须一起去掉。
  if (QUEST_LINE_DETACHED) return;
  clearTimeout(qlSyncTimer);
  qlSyncTimer = setTimeout(() => { qlSyncTimer = null; qlSyncFromActive(); }, 250);
}

/**
 * 某个真实任务 id 在任务线里落在哪一环。
 * 同一任务在 dump 里可能有多份记录（同商人+同名+同级），quest-lines 会把它们并成一个环节、
 * 其余 id 记成别名 —— 所以拿别名 id 来问也得能找到那一环，不然"详情里点已完成"就白点了。
 * @returns {{line: object, step: object, ids: string[]}|null}
 */
function qlStepOf(taskId) {
  const id = String(taskId || '');
  if (!id) return null;
  for (const line of qlEnsureLines()) {
    for (const step of line.tasks) {
      const ids = step.ids && step.ids.length ? step.ids : [String(step.id)];
      if (ids.includes(id)) return { line, step, ids };
    }
  }
  return null;
}

/** 这个任务（含别名）是不是已经记成已完成 */
function qlIsDone(taskId) {
  const hit = qlStepOf(taskId);
  if (hit) return hit.ids.some((id) => questLine.done.has(id));
  return questLine.done.has(String(taskId || ''));
}

/** 这个任务（含别名）是不是已经被标成「不想做/失败」。
 *  和 qlIsDone 同一个套路：别名 id 里任意一个在集合里就算 —— 同一任务在 dump 里可能有多份记录，
 *  只认主 id 的话，从任务栏点进去和从任务线点进去会得到两个答案。 */
function qlIsIgnored(taskId) {
  const hit = qlStepOf(taskId);
  if (hit) return hit.ids.some((id) => questLine.ignored.has(id));
  return questLine.ignored.has(String(taskId || ''));
}

/**
 * 一个任务"后面"的那些任务：顺序线里排在它后面的环节 + requires 图里的后继闭包。
 *
 * 两条线索都要走 —— 惩罚者 1→6 这种系列任务之间往往没有 requires 连线
 * （见 common/quest-lines.js 顶部的说明），只爬图会漏掉一整条系列线。
 * @returns {Set<string>} 后置任务的真实 id（不含自己）
 */
/** 任务 id -> 商人 id（连带时判断"是不是同一个商人发的"；同商人的任务并行，不互斥） */
function qlTraderOf(taskId) {
  const id = String(taskId || '');
  if (!id) return '';
  const list = (quest.dump && quest.dump.tasks) || [];
  const t = list.find((x) => x && String(x.id) === id);
  return (t && String(t.trader || '')) || '';
}

function qlDownstreamIds(taskId) {
  const out = new Set();
  const key = String(taskId || '');
  if (!key) return out;
  // 1) 同一条顺序线里排在后面的环节
  const hit = qlStepOf(taskId);
  if (hit && hit.line) {
    for (const step of stepsAfter(hit.line, key)) {
      const ids = step.ids && step.ids.length ? step.ids : [String(step.id)];
      for (const id of ids) out.add(String(id));
    }
  }
  // 2) requires 图的后继闭包（跨线的硬前置关系）
  //    用户 2026-11-15 发现的规律：**同一个商人发布的任务之间不互斥** ——
    //    「化学品 - 4」和「收买人心」都是 Skier 的，两条线可以并行做，不该互相连带；
    //    而「出于好奇」「大客户」跟它们不同商人，才是真的二选一分支。
    //    所以这里跳过与当前任务同 trader 的后继。
  const graph = qlEnsureGraph();
  if (graph) {
    const selfTrader = qlTraderOf(key);
    for (const id of successorClosure(graph, key)) {
      if (selfTrader && qlTraderOf(id) === selfTrader) continue;
      out.add(String(id));
    }
  }
  out.delete(key);
  return out;
}

/**
 * 「不想做/失败」的**唯一写入口**。
 *
 * 和「已完成」是两回事：不动 done —— 它表示"这任务我不做了"。
 * 但**会顺手取消勾选**（用户要求）：放弃了就别再往地图上画，
 * 勾选一摘，地图标记和底栏「本图要带」里的钥匙/物品也跟着消失，
 * 否则会出现"已经说不做了，地图上还画着它的地点、清单里还让你带它的钥匙"。
 * 撤销「不想做/失败」**不会**把勾选加回来（当初是用户自己勾的，得他自己再勾一次）。
 *
 * 标上「不想做/失败」= 这条线我不做了，所以**后置任务一起标上**：
 * 前面那一环都放弃了，后面按定义根本接不到，留着它们占列表只是噪音。
 * 已经做完的后置不覆盖 —— 那是既成事实，别拿"放弃"盖掉。
 * 别名 id 一起写进去（同一任务在 dump 里可能有多份记录）。
 * @returns {boolean} 值有没有真的变
 */
function qlSetTaskIgnored(taskId, ignored) {
  const hit = qlStepOf(taskId);
  const ids = hit ? hit.ids : [String(taskId || '')];
  if (!ids[0]) return false;
  const want = Boolean(ignored);
  if (ids.some((id) => questLine.ignored.has(id)) === want) return false;

  for (const id of ids) {
    if (want) {
      questLine.ignored.add(id);
      quest.checked.delete(id); // 放弃 = 不再画到图上（refreshQuests 里会重画图层和「要带」清单）
    } else {
      questLine.ignored.delete(id);
    }
  }

  // 往后连带：只动"还没做完、也还没标过"的，别把既成事实和手动改过的覆盖掉
  let cascaded = 0;
  if (want) {
    for (const id of qlDownstreamIds(taskId)) {
      if (questLine.done.has(id) || questLine.ignored.has(id)) continue;
      questLine.ignored.add(id);
      quest.checked.delete(id);
      cascaded++;
    }
  }

  saveQuestCfg();
  refreshQuests(); // 默认不显示「不想做/失败」的任务，这一行马上从列表里消失
  // 任务线弹窗开着就一起重画 —— 它按 questLine.ignored 画红色删除线，
  // 不重画的话点了「不想做/失败」任务线里毫无变化（用户 2026-11-15 报的）。
  qlRepaintSoon();
  // 一下连带几十个任务，不说一句用户会以为任务数据丢了
  if (cascaded) storyToast(`Also marked the ${cascaded} later quests in this line as "skipped / failed"`);
  return true;
}

/**
 * 手动把任务记成已完成 / 撤销（任务行「详情」下方的「完成」、任务线弹窗统一走这里）。
 * 只改"这一环"；**前置连带由本函数统一负责**（见下面的 cascade）—— 任何入口把任务
 * 标成完成，前置都会跟着标上，不用调用方记得先调 qlMarkPrereqs()。
 * 手动设过的一律进 skip 黑名单：挡住 qlSyncFromActive 的自动推断，
 * 否则用户刚点掉的那个勾，下次批量勾选又被自动勾回来。
 * @param {{silent?: boolean, at?: {x: number, y: number}, cascade?: boolean, advance?: boolean}} [opts]
 *   silent  = 批量改的时候先别刷界面（调用方收尾）；
 *   at      = 这次是从屏幕哪个点点的，变成"已完成"时在那儿放朵烟花（撤销不放）；
 *   cascade = 要不要连带前置。默认 true；qlMarkPrereqs 内部递归时传 false 防重入。
 *   advance = 要不要把"任务栏勾选"挪到下一环（见 qlAdvanceActive）。默认 false：
 *             整条线「全部完成」和前置连带都会连环调用本函数，那里挪勾选会把
 *             中间每一环的下一环全勾上（做完 6 环，任务栏里勾着 5 个），所以只给
 *             "用户点了一颗完成按钮"的入口显式打开。
 * @returns {boolean} 状态有没有真的变
 */
/**
 * 刚标完成的节点先留在图上 2 秒（绿色划掉），让用户看见"前置确实一起标了"，
 * 之后再按「隐藏已完成」的开关收起来。只影响画图，不改任何进度。
 */
let qgFreshTimer = 0;
function qgHoldFresh(ids) {
  questLine.justDone = new Set(ids);
  clearTimeout(qgFreshTimer);
  qgFreshTimer = setTimeout(() => {
    questLine.justDone = null;
    const dlg = $('#questline-dialog');
    if (dlg && dlg.open && questLine.view === 'graph') renderQuestGraph();
  }, 2000);
}

function qlSetTaskDone(taskId, done, { silent = false, at = null, cascade = true, advance = false } = {}) {
  const hit = qlStepOf(taskId);
  const ids = hit ? hit.ids : [String(taskId || '')];
  if (!ids[0]) return false;
  const want = Boolean(done);
  if (ids.some((id) => questLine.done.has(id)) === want) return false;
  const doneBefore = new Set(questLine.done);   // 用来找"这次刚标上的"，好让它们先露个脸
  for (const id of ids) {
    if (want) { questLine.done.add(id); questLine.skip.delete(id); }
    else { questLine.done.delete(id); questLine.skip.add(id); }
  }
  // 完成 = 前置按定义也做完了。放在这里而不是各个按钮里，是为了"所有任务"都成立：
  // 任务行、任务线每一环、整条线批量完成、以后新增的入口，全都自动带上。
  // 递归只走一层：qlMarkPrereqs 拿到的是**传递闭包**，内部调用时 cascade=false。
  if (want && cascade) qlMarkPrereqs(taskId);
  // 取消 = 后面按定义也做不完了：这条线往后的每一环一起取消已完成（用户要求）。
  // 和前置连带严格对称 —— 都在这里做，所以任务线、任务行、连线图三个入口行为一致。
  if (!want && cascade) qlUnmarkDownstream(taskId);
  // 完成 = 这一环离开任务栏、下一环进任务栏（用户要求的那一下）。撤销时不倒着挪 ——
  // 撤销只是改进度，用户没说"我要重新去做上一环"。
  if (want && advance) qlAdvanceActive(taskId);
  // 这次新标上的（自己 + 连带的前置）先留在图里露个脸：
  // 用户 2026-11-13："出于好奇点完成，前置化学品-4 不起效果" —— 其实标上了，
  // 但「隐藏已完成」立刻把它收走，看起来像没生效。2 秒后再按设置收起。
  const fresh = [...questLine.done].filter((x) => !doneBefore.has(x));
  if (fresh.length) qgHoldFresh(fresh);
  // 整条线「全部完成」要连改十几环：逐环刷界面会把列表重画十几遍，silent 交给调用方收尾
  if (silent) return true;
  saveQuestCfg();
  refreshQuests(); // 任务面板里默认不显示已完成的任务
  const dlg = $('#questline-dialog');
  if (dlg && dlg.open) qlRender();
  // 烟花放最后：上面几步会重画 DOM，先放的话粒子还在飞、按钮已经被换掉了
  if (want && at) burstFireworks(at.x, at.y);
  return true;
}

/**
 * 点「完成」之后，把"我还在做它"这个身份挪到下一环：
 * 这一环取消勾选（做完了，游戏任务栏里也没它了），下一环勾上（接着做）。
 *
 * 用户原话（2026-11-11）："我点击完成惩罚者-4（当前任务），应该会自动取消勾选
 * 惩罚者-4(当前任务)，并勾选（后置任务）惩罚者-5"。
 *
 * 为什么以前不行：`qlSetTaskDone` 只写 questLine.done（进度），从不碰 quest.checked
 * （任务栏勾选）。两套状态各走各的，于是做完的那一环还勾着、地图上继续画它已经做完的地点，
 * 下一环又没人勾、地图上一片空白 —— 用户只能自己手点两下，还得记得点。
 *
 * 判定全在 quest-lines.js 的 activeShiftOnDone（纯函数，可单测）：
 * 取消这一环的**所有别名 id**（同一任务在 dump 里可能有多份记录），
 * 勾上"这环之后第一个没做完、也没标不想做/失败"的环节（跳着做任务时不会把你勾回前面去）。
 * 归堆组（猎人之路那种按名字归堆、彼此没先后关系）没有"下一环"，只取消勾选。
 *
 * **最后一环是特例**（用户原话 2026-11-11）："如果任务线中，一整条线最后的任务点击了完成，
 * 那么前面的所有任务都取消勾选，并且自动完成"。做到最后一环 = 整条线做完了，所以
 * `finish` 为真时：整条线每一环都取消勾选，并且把前面每一环一起标成已完成 ——
 * **连"手动取消过"（skip）的也一起**，否则进度条会停在 5/6、整条线也不会被
 * 「自动隐藏已完成」收起来，看着像没生效。
 * @returns {boolean} 勾选或进度有没有真的变
 */
function qlAdvanceActive(taskId) {
  if (QUEST_LINE_DETACHED) return false; // 剥离态：不把任务栏勾选挪到下一环
  const hit = qlStepOf(taskId);
  if (!hit) return false;
  const shift = activeShiftOnDone(hit.line, taskId, questLine.done, questLine.ignored);
  let changed = false;
  for (const id of shift.uncheck) if (setQuestChecked(id, false)) changed = true;
  if (shift.check && setQuestChecked(shift.check, true)) changed = true;
  if (shift.finish) {
    for (const t of hit.line.tasks) {
      const ids = t.ids && t.ids.length ? t.ids : [t.id];
      if (ids.some((id) => questLine.done.has(id))) continue;
      for (const id of ids) { questLine.done.add(id); questLine.skip.delete(id); }
      changed = true;
    }
  }
  return changed;
}

/**
 * 点完「完成」之后，把这一环的**下一个**亮出来：滚到它、闪一下。
 *
 * 用户要求："任务线点击完成，自动把下一个任务标记"。
 * 标记本身是渲染时算出来的（`nextStepOf` -> `.ql-step.next` + 「下一个」标签），
 * 这里补的是"看得见"那半截：列表滚到那一行、闪一下，眼睛不用自己去找。
 * 已经看得见就不滚 —— 列表自己跳来跳去比不标还烦。
 */
function qlRevealNext(prevTaskId) {
  if (QUEST_LINE_DETACHED) return; // 剥离态：没有任务线可亮
  const hit = qlStepOf(prevTaskId);
  if (!hit || !hit.line) return;
  const next = nextStepOf(hit.line, questLine.done, questLine.ignored);
  if (!next) return; // 整条线做完了 / 后面全是「不想做/失败」：没什么可标的
  const row = qlStepEl(next);
  if (!row) return;  // 被自动隐藏或这条线没显示出来
  const box = $('#ql-list');
  if (box) {
    const rb = row.getBoundingClientRect();
    const bb = box.getBoundingClientRect();
    if (rb.top < bb.top || rb.bottom > bb.bottom) {
      box.scrollTop += rb.top - bb.top - Math.max(0, (bb.height - rb.height) / 3);
    }
  }
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1400);
}

/** 某一环在列表里的 DOM（查不到 = 被自动隐藏 / 收起 / 这条线没显示） */
function qlStepEl(step) {
  if (!step) return null;
  const id = String(step.id == null ? '' : step.id);
  if (!id) return null;
  const box = $('#ql-list');
  if (!box) return null;
  return box.querySelector(`.ql-step[data-task="${id}"]`);
}

/**
 * 任务线里的「勾选」= 把这个任务加进左边任务栏（`quest.checked`）。
 *
 * 和「已完成」是**两套独立状态**，别再混：
 *   - 勾选：我还在做它 —— 地图上画出它的地点、任务栏里有它、OCR 需求清单会算它；
 *   - 完成：这一环已经做完 —— 只记进度。
 * 写入口统一走 setQuestChecked，这里补上刷新 / 存盘 / 自动推断（勾上就说明前面几环做完了）。
 * @returns {boolean} 值有没有真的变
 */
function qlSetTaskChecked(taskId, on) {
  if (!setQuestChecked(taskId, on)) return false;
  refreshQuests();
  saveQuestCfg();
  qlScheduleSync();
  return true;
}

/**
 * 把一个任务标成已完成时，把它的**前置**一起标掉（传递闭包，见 `prereqClosure`）。
 *
 * 两条线索都要走，缺一条就会漏：
 *  1. **顺序线**（stepsBefore）：系列任务（化学品 - 1/2/3/4、同事 - 1/2/3）之间
 *     在数据里常常没有 requires 连线，靠序号串起来的那条线才是唯一线索；
 *  2. **requires 闭包**（requiresClosure）：跨线的硬前置（收藏家有 5 个前置、
 *     分布在不同商人）不在同一条线上，按线推不到，只能顺着 requires 往上爬。
 *
 * **必须一路爬到不动点**（历史 bug）：以前每标一环都用 cascade:false 停手，
 * 于是"前置的前置"会漏 —— 完成 `对空遮断` 时，`电池换新` 标上了，但 `电池换新`
 * 上游的 `横插一杠 / 半满半空 …` 整串没标。一个前置有几个后置跟它是不是前置无关：
 * 只要有一个后置做完了，它就做完了，所以这里不对后继数量做任何判断。
 *
 * 为什么必须连带：能做到第 N 环说明前面早就做完了。只勾第 N 环的话，进度条会停在
 * 「3/10」、OCR 查价浮窗还会拿前面几环的物品需求劝你留东西 —— 用户报的就是这个。
 *
 * 两个例外不动：
 *   - 手动撤销过的（questLine.skip）：用户明确说过"这一环我没做"，别替他勾回来；
 *   - 已经完成的：不用重复写盘（但**会继续往上爬**，否则它自己的前置永远补不上）。
 * 归堆组（sequential: false）由 stepsBefore 直接返回空数组 —— 组里没有先后关系，
 * 这时候只能靠 requires 闭包（没有 requires 就真的没有前置，一条都不连带）。
 * @returns {number} 连带标了几环
 */
function qlMarkPrereqs(taskId) {
  if (QUEST_LINE_DETACHED) return 0; // 剥离态：不连带前置，也不建关系图
  const lines = qlEnsureLines();
  const graph = qlEnsureGraph();
  if (!lines.length && !graph) return 0;
  const targets = prereqClosure(lines, graph, [taskId]);
  let n = 0;
  for (const id of targets) {
    // 按"环节"判定，不按单个 id：同一环可能有多份记录（别名）。
    const hit = qlStepOf(id);
    const ids = hit ? hit.ids : [id];
    if (ids.some((x) => questLine.done.has(x))) continue;
    // 以前这里还有一条"手动撤销过就跳过"（skip 黑名单）。用户 2026-11-13 指出不对：
    // "出于好奇点完成，前置化学品-4 不起效果……完成一个后置就应该算成功"。
    // 道理上也是：点了后续的「完成」，前置按定义必然已经做完；skip 只该拦"自动推断"，
    // 不该拦用户明确点下的完成动作（qlSetTaskDone 会顺手把 skip 清掉）。
    if (qlSetTaskDone(id, true, { silent: true, cascade: false })) n++;
  }
  return n;
}

/**
 * 取消某一环的「已完成」时，把**后面**那些环一起取消（`qlMarkPrereqs` 的镜像）。
 *
 * 用户原话（2026-11-11）："如果任务线前面的任务取消了已完成，那么后面的一并取消已完成"。
 * 道理和前置连带是同一个：做不到第 2 环，第 3~6 环按定义也不可能做完。
 * 只改第 2 环的话，进度条还停在「5/6」、整条线还被算成快做完了，前后矛盾。
 *
 * 后面那些环怎么找：`qlDownstreamIds()` —— 同一条顺序线上排在后面的环节
 * **+ requires 图的后继闭包**（跨线的硬前置，比如某条线的前置挂在另一条线的任务上）。
 * 和「不想做/失败」的连带用的是同一个函数，两个动作的波及范围必须一致，否则用户会看到
 * "标不想做/失败会连带 6 个、取消已完成只连带 4 个"这种莫名其妙的差别。
 *
 * 连带取消的环**一律写进 skip 黑名单**：不写的话，qlSyncFromActive 下一次推断
 * （"任务栏里第一个还在做的环节之前都算做完"）会立刻把它们又勾回来 ——
 * 用户会看到刚点掉的勾自己长回来。代价是：之后手动完成更后面的一环时，
 * 这些被连带取消的环不会被前置连带重新勾上（得自己再点一次），
 * 和"手动取消过的那一环"待遇一致。
 * 归堆组（sequential: false）没有先后关系，`stepsAfter` 返回空，只走 requires 闭包。
 * @returns {number} 连带取消了几环
 */
function qlUnmarkDownstream(taskId) {
  if (QUEST_LINE_DETACHED) return 0; // 剥离态：不连带取消后续环节
  let n = 0;
  for (const id of qlDownstreamIds(taskId)) {
    const hit = qlStepOf(id);
    const ids = hit ? hit.ids : [id];
    if (!ids.some((x) => questLine.done.has(x))) continue;
    // 按"环节"整环处理：别名 id 一起摘，一起进黑名单（同一任务在 dump 里可能有多份记录）
    for (const x of ids) { questLine.done.delete(x); questLine.skip.add(x); }
    n++;
  }
  return n;
}

function renderQuestLines() {
  const box = $('#ql-list');
  if (!box) return;
  const lines = qlEnsureLines();
  const countEl = $('#ql-count');
  const keepScroll = box.scrollTop;
  if (!lines.length) {
    box.innerHTML = '<div class="ql-empty">Quest data hasn\'t loaded yet; wait a moment or reload the page.</div>';
    if (countEl) countEl.textContent = '';
    return;
  }

  const activeIds = quest.checked;
  // 列表内容没变就别重建：切到「列表 / 连线图」时以前每次都把 75 条线、500+ 行 DOM
  // 全部重新生成（实测 19ms），其实只是切显隐。签名带上所有会影响行内容的集合，
  // 集合内容变了（不只数量）也会重画；「截图添任务」走的是 refreshQuests() 全量路径，
  // 不经过这里，不受影响。
  const sig = [
    questLine.query, questLine.showSingle ? 1 : 0, questLine.autoHide ? 1 : 0,
    [...questLine.done].sort().join(','), [...activeIds].sort().join(','),
    [...questLine.expanded].sort().join(','), [...questLine.ignored].sort().join(','),
  ].join('#');
  if (questLine.listSig === sig && box.childElementCount) return;
  questLine.listSig = sig;
  let shownLines = 0;
  let doneLines = 0;    // 整条线做完、被自动收起来的
  let html = '';
  for (const line of lines) {
    if (!questLine.showSingle && line.tasks.length < 2) continue;
    if (!lineMatchesQuery(line, questLine.query)) continue;
    const prog = lineProgress(line, questLine.done);
    const allDone = prog.total > 0 && prog.done === prog.total;
    if (allDone && questLine.autoHide) {
      // 自动隐藏已完成：整条线都做完了就不再占着列表（底部有一行汇总，点一下能看回来）
      doneLines++;
      continue;
    }
    shownLines++;
    const pct = prog.total ? Math.round((prog.done / prog.total) * 100) : 0;
    const expanded = questLine.expanded.has(line.id) || allDone;
    // 顺序链才标序号：按前缀归堆的组（猎人之路 ×15）彼此没有先后关系，标 1/2/3 会误导
    const numbered = line.sequential !== false;

    const rows = [];
    // 这条线"下一个该做"的环节：点完一环之后要自动标出来的就是它（用户要求）。
    // 归堆组返回 null（彼此没有先后关系，标"下一个"是凭空造顺序）。
    const nextStep = nextStepOf(line, questLine.done, questLine.ignored);
    line.tasks.forEach((t, i) => {
      const ids = t.ids && t.ids.length ? t.ids : [String(t.id)];
      const done = ids.some((id) => questLine.done.has(id));
      const active = ids.some((id) => activeIds.has(id));
      const checked = ids.some((id) => quest.checked.has(id));
      // 「不想做/失败」：这一环已经放弃了（`qlSetTaskIgnored` 写的那个集合）。
      // 和 done 完全独立 —— 放弃不等于做完，做完也不等于放弃，两个标记可以同时不存在，
      // 但不会同时存在（标放弃时会顺手取消勾选，标完成时不动 ignored）。
      const ignored = ids.some((id) => questLine.ignored.has(id));
      const isNext = nextStep === t;
      if (done && questLine.autoHide && !(questLine.justDone && ids.some((id) => questLine.justDone.has(id)))) return;
      const tags = [
        isNext ? '<span class="ql-tag next">Next</span>' : '',
        active ? '<span class="ql-tag now">In progress</span>' : '',
        done ? '<span class="ql-tag done">Completed</span>' : '',
        ignored ? '<span class="ql-tag ignored">Skipped / failed</span>' : '',
        t.level ? `<span class="ql-tag lv">Lv${t.level}</span>` : '',
      ].filter(Boolean).join('');
      rows.push(`<div class="ql-step${done ? ' done' : ''}${active ? ' active' : ''}${isNext ? ' next' : ''}${ignored ? ' ignored' : ''}" data-task="${escapeHtml(t.id)}"${isNext ? ' data-next="1"' : ''} title="Click the row to find it in the quest panel">
        <label class="ql-check" title="Check = add this quest to the quest panel (its locations are drawn on the map). Completing it is the button on the right — a different thing">
          <input type="checkbox" data-check="${escapeHtml(t.id)}"${checked ? ' checked' : ''} />
          <span>${numbered ? i + 1 : '·'}</span>
        </label>
        <span class="ql-step-body">
          <span class="ql-step-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}${t.stepHint ? `<i class="ql-step-hint">${escapeHtml(t.stepHint)}</i>` : ''}</span>
          <span class="ql-step-tags">${tags}</span>
        </span>
        <span class="ql-step-actions">
          <button type="button" class="quest-ignore-btn${ignored ? ' on' : ''}" data-toggle-ignore="${escapeHtml(t.id)}" title="${ignored ? 'Undo "skipped / failed": this step returns to the list (it won\'t be re-checked automatically)' : 'Skipped / failed: drop this step, uncheck it and hide it from the quest list (the "Skipped / failed" filter shows it again)'}">${ignored ? 'Undo' : 'Skip / failed'}</button>
          <button type="button" class="ql-done-btn${done ? ' on' : ''}" data-toggle-done="${escapeHtml(t.id)}" title="${done ? 'Undo "completed" (this step becomes not done)' : 'Mark this step completed'}">${done ? 'Undo' : 'Done'}</button>
        </span>
      </div>`);
    });

    const emptyRow = rows.length
      ? ''
      : `<div class="ql-step-empty">${prog.total && prog.done === prog.total
        ? 'This line is all done (turn off "Hide completed" above to see every step)'
        : 'Nothing to show in this line yet'}</div>`;

    const pending = line.tasks.length - prog.done;
    html += `<div class="ql-line${expanded ? '' : ' collapsed'}${allDone ? ' done' : ''}" data-line="${escapeHtml(line.id)}">
      <div class="ql-line-head"${numbered ? '' : ' title="These quests aren\'t prerequisites of each other, just grouped by name (completion isn\'t inferred from order)"'}>
        <span class="ql-caret">${expanded ? '▼' : '▶'}</span>
        <span class="ql-name">${escapeHtml(line.name)}${line.series ? `<span class="ql-x">×${line.tasks.length}</span>` : ''}${numbered ? '' : '<span class="ql-x">group</span>'}</span>
        <span class="ql-trader">${escapeHtml(line.traderName || 'Other')}</span>
        <span class="ql-bar"><i style="width:${pct}%"></i></span>
        <span class="ql-num"><b>${prog.done}</b>/${prog.total}</span>
        <button type="button" class="ql-done-btn ql-line-done${allDone ? ' on' : ''}" data-toggle-line="${escapeHtml(line.id)}" title="${allDone ? 'Undo "completed" for the whole line' : `Mark the remaining ${pending} steps of this line completed`}">${allDone ? 'Undo' : 'All done'}</button>
      </div>
      <div class="ql-steps">${rows.join('')}${emptyRow}</div>
    </div>`;
  }

  // 底部汇总：被自动收起来的线，给一句话说清楚它们去哪了
  if (doneLines) {
    html += `<div class="ql-hidden-note"><b>${doneLines}</b> completed lines are hidden.
      <button type="button" class="ql-chip" id="ql-showdone">Show completed</button></div>`;
  }

  box.innerHTML = html || '<div class="ql-empty">No matching quest lines: try another search, or turn on "Single quests".</div>';
  box.scrollTop = keepScroll;
  if (countEl) countEl.textContent = `${shownLines} lines · completed ${questLine.done.size}`;

  // 展开/收起：只改 class，不重画（重画会把滚动位置和刚点的动画一起丢掉）
  for (const head of box.querySelectorAll('.ql-line-head')) {
    head.addEventListener('click', (e) => {
      if (e.target.closest('.ql-done-btn')) return;
      const el = head.closest('.ql-line');
      const id = el.getAttribute('data-line');
      const collapsed = el.classList.toggle('collapsed');
      if (collapsed) questLine.expanded.delete(id);
      else questLine.expanded.add(id);
      head.querySelector('.ql-caret').textContent = collapsed ? '▶' : '▼';
      saveQuestCfg();
    });
  }
  // 勾选框 = 把这个任务加进左边任务栏（quest.checked）；「完成」是右下角那颗按钮，两套状态
  for (const cb of box.querySelectorAll('input[data-check]')) {
    cb.addEventListener('change', () => {
      const id = cb.getAttribute('data-check');
      if (!qlSetTaskChecked(id, cb.checked)) return;
      qlRender();
    });
  }
  // 每环右下角那颗小的「不想做/失败 / 撤销」（用户要求："任务线'完成'左侧加一个小的'不想做/失败'"）。
  // 走的是和任务行明细左下角那颗**同一个入口** `qlSetTaskIgnored`：
  // 顺手取消勾选（地图上不再画它的地点）+ 把这条线后面的环节一起标成放弃（那才是"放弃"的意思）。
  // 撤销只是把 ignored 摘掉，**不会**把勾选加回来 —— 当初是用户自己勾的，得他自己再勾一次。
  for (const btn of box.querySelectorAll('.ql-step .quest-ignore-btn')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation(); // 别让整行的"定位到任务栏"跟着触发
      const id = btn.getAttribute('data-toggle-ignore');
      const want = !qlIsIgnored(id);
      if (!qlSetTaskIgnored(id, want)) return;
      // qlSetTaskIgnored 内部只刷了左边任务栏；这边这一环的「不想做/失败」标签/按钮文案也得跟着变
      qlRender();
      if (want) flashQuestStat('Marked "skipped / failed" · unchecked and no longer drawn (the "Skipped / failed" filter shows it again)');
    });
  }
  // 每环右侧的「完成 / 撤销」按钮（比勾选框好点，手不用瞄准那个小方块）
  for (const btn of box.querySelectorAll('.ql-step .ql-done-btn')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-toggle-done');
      const want = !qlIsDone(id);
      const at = centerOf(btn); // 重画之前取，不然这颗按钮已经被换掉了
      // 点「完成」= 这一环过去了，下一环得让人看得见：先把这条线展开。
      // 收起状态下"标下一个"等于标了个看不见的东西。
      if (want) {
        const hit = qlStepOf(id);
        if (hit && hit.line && !questLine.expanded.has(hit.line.id)) {
          questLine.expanded.add(hit.line.id);
          saveQuestCfg();
        }
      }
      // 前置连带在 qlSetTaskDone 里统一做，这里不用再手动调
      // advance：做完这一环，任务栏勾选自动挪到下一环（用户要求的那一下）
      if (qlSetTaskDone(id, want, { at, advance: true }) && want) qlRevealNext(id);
    });
  }
  // 点某一环 = 在左边任务栏里定位它（窗口不关，右边留着看进度，左边跳过去看任务详情）。
  // 勾选框和「完成」按钮自己拦了冒泡/单独处理，这里再兜一层，别让勾进度顺带把列表滚走。
  for (const step of box.querySelectorAll('.ql-step')) {
    step.addEventListener('click', (e) => {
      if (e.target.closest('.ql-check, .ql-done-btn')) return;
      const id = step.getAttribute('data-task');
      if (id) focusQuest(id, { fromLine: true });
    });
  }
  // 整条线的「全部完成 / 撤销」：一次改十几环，最后在按钮那儿放一朵大的
  for (const btn of box.querySelectorAll('.ql-line-done')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const line = lines.find((l) => String(l.id) === btn.getAttribute('data-toggle-line'));
      if (!line) return;
      // 坐标必须在 qlRender 之前取：重画会把这颗按钮换掉，之后再量就是一堆 0
      const at = centerOf(btn);
      const allDone = lineProgress(line, questLine.done).done === line.tasks.length;
      for (const t of line.tasks) qlSetTaskDone(t.id, !allDone, { silent: true });
      // 整条线做完 = 任务栏里不该再留着它的任何一环（和单环「完成」同一个道理：
      // 做完的任务还勾着，地图会一直画着它已经做完的地点）。撤销不往回勾。
      if (!allDone) {
        for (const t of line.tasks) {
          for (const id of (t.ids && t.ids.length ? t.ids : [t.id])) setQuestChecked(id, false);
        }
      }
      saveQuestCfg();
      refreshQuests();
      qlRender();
      if (!allDone && at) burstFireworks(at.x, at.y, { count: 64, power: 8.4 });
    });
  }
  // 底部汇总里的「看已完成的」
  const showDone = box.querySelector('#ql-showdone');
  if (showDone) showDone.addEventListener('click', () => {
    questLine.autoHide = false;
    qlSyncHideDoneBtn();
    saveQuestCfg();
    qlRender();
  });
}

/** 「隐藏已完成」按钮的亮灭：亮 = 正在隐藏（默认开，和以前勾选框的默认值一致）。
 *  标签保持「隐藏已完成」不变，跟旁边那几个 chip 一个套路（亮着 = 这个筛选在生效）。 */
function qlSyncHideDoneBtn() {
  const on = questLine.autoHide !== false;
  const qgBtn = $('#qg-hidedone');
  if (qgBtn) qgBtn.classList.toggle('active', on);
  const btn = $('#ql-hidedone');
  if (!btn) return;
  btn.classList.toggle('active', on);
  btn.title = on
    ? 'Hiding completed steps from the list and the graph. Click to show everything'
    : 'Showing everything, completed steps too. Click to hide completed ones';
}

/** 建一次关系图（任务库加载后；失败就当没有，不影响列表模式） */
function qlEnsureGraph() {
  if (questLine.graph) return questLine.graph;
  if (!quest.dump) return null;
  questLine.graph = buildQuestGraph(quest.dump.tasks || [], quest.tradersById);
  return questLine.graph;
}

/** 两种视图共用的重绘入口（开关状态变了就调它，别直接调某一个） */
/**
 * 稍后重画任务线弹窗（合并高频调用）。
 *
 * 任务线里的「进行中 / 已完成 / 不想做失败」全是按 quest.checked / questLine.done /
 * questLine.ignored 现算的 —— 任何一处改了这几套集合，弹窗开着就必须重画一次，
 * 否则界面上毫无变化（用户 2026-11-15 连着报了两处：点「清空」、点「不想做/失败」）。
 * 用定时器合并：批量勾选 500 个任务也只会重画一次。
 */
let qlRepaintTimer = null;
function qlRepaintSoon() {
  if (qlRepaintTimer) return;
  qlRepaintTimer = setTimeout(() => {
    qlRepaintTimer = null;
    const dlg = document.getElementById('questline-dialog');
    if (dlg && dlg.open) qlRender();
  }, 60);
}

function qlRender() {
  if (QUEST_LINE_DETACHED) return; // 剥离态：窗口打不开，也就没有可重绘的东西
  if (questLine.view === 'list') renderQuestLines();
  else renderQuestGraph();
}

const QG_MIN_ZOOM = 0.3;
const QG_MAX_ZOOM = 2;

/** 连线图：边用 SVG 铺在底层，节点是绝对定位的 div（省略号交给 CSS） */
function renderQuestGraph() {
  const space = $('#qg-space');
  const canvas = $('#qg-canvas');
  const bar = $('#qg-bar');
  const countEl = $('#ql-count');
  if (!space || !canvas || !bar) return;
  // 作废上一版布局：下面任何一个提前 return（空态）都不能让 qgApplyZoom / qgApplyFocus
  // 拿着过期布局去改 DOM
  questLine.qg = null;
  const g = qlEnsureGraph();
  if (!g) {
    canvas.innerHTML = '<div class="ql-empty">Quest data hasn\'t loaded yet; wait a moment or reload the page.</div>';
    return;
  }
  // 默认只画"任务栏里还在的任务 + 它们的前置/后继"：全部 257 个有连线的任务一次铺开是个毛线球
  const seeds = questLine.scopeAll ? [] : [...quest.checked];
  const picked = graphIdsFor(g, questLine.query, seeds);
  // 「隐藏已完成」在连线图里也要管用（以前只对列表生效，勾选框怎么点图都不变，看着像坏了）。
  // 摘掉已完成的节点，剩下的节点和它们之间的箭头重新布局。
  const hideDone = questLine.autoHide !== false;
  const freshDone = questLine.justDone;
  const ids = hideDone
    ? new Set([...picked.ids].filter((id) => !questLine.done.has(id) || (freshDone && freshDone.has(id))))
    : picked.ids;
  const hit = picked.focus;
  // 用户 2026-11-13："逐光而行这种，是aaa-xxx，没勾选看全部，也没选中还是会出现" ——
  // 没勾任务、没搜索、也没点「看全部」时，不该把 257 个有连线的任务全铺出来（那本来是个毛线球）。
  // 空态里保留工具条并写明「看全部」在哪，否则用户会以为连线图坏了。
  if (!questLine.scopeAll && !questLine.query && quest.checked.size === 0) {
    canvas.innerHTML = '<div class="ql-empty">No quests checked in the quest panel yet.<br />'
      + 'Check a quest and its prerequisites are drawn here, or click "Show all" below to browse every linked quest.</div>';
    space.style.width = '';
    space.style.height = '';
    // 上一版布局可能把 canvas 写成 0px 宽（空图 width=0），不清掉的话提示文字会一字一排
    canvas.style.width = '100%';
    canvas.style.height = '';
    canvas.style.transform = '';
    questLine.qg = { L: { nodes: [], edges: [], width: 0, height: 0, cols: 0 }, ids: new Set(), hit: new Set(), iso: new Set(), z: 1 };
    qgRenderBar();
    if (countEl) countEl.textContent = '0 quests';
    return;
  }
  if (picked.ids.size && !ids.size) {
    // 全被隐藏了：说清楚是被「隐藏已完成」收走的，别让人以为任务库空了
    canvas.innerHTML = '<div class="ql-empty">These quests are all marked completed, so "Hide completed" hides them.<br />'
      + 'Turn off "Hide completed" at the top to see them again.</div>';
    space.style.width = '';
    space.style.height = '';
    canvas.style.width = '100%';
    canvas.style.height = '';
    canvas.style.transform = '';
    bar.innerHTML = '';
    if (countEl) countEl.textContent = '';
    return;
  }
  // 「单步任务」：图上一条边都没有的孤立任务（没前置也没后继）。用户报过
  // "单步任务，在连线图下不起效果" —— 这颗开关以前只接了列表视图，连线图里点了完全没反应。
  // 2026-11-12 起连线图里**总是**画（排在主图下方），这颗开关只在列表视图用；
  // 搜索时**不补**：搜索是精确定位，把 246 个散点挤进来只会把搜索结果推远。
  // 另外：属于**多环节任务线**的孤立节点不进单步区（用户："为什么猎人之路 - 流浪汉没有任务线？"），
  // 「猎人之路 - 流浪汉」在数据里没有 requires，图上是孤立点，但它明明是「猎人之路」这条 16 环线的一环。
  const lineMember = new Set();
  const lineIdOf = new Map();          // 任务 -> 所属线 id（判断"这条线在不在图上"）
  for (const ln of qlEnsureLines()) {
    const steps = ln.tasks || [];
    if (steps.length < 2) continue;      // 只有一环的"线"不算，那种就是单步任务
    for (const t of steps) {
      for (const id of (t.ids && t.ids.length ? t.ids : [t.id]).map(String)) {
        lineMember.add(id);
        if (!lineIdOf.has(id)) lineIdOf.set(id, ln.id);
      }
    }
  }
  const isoAll = isolatedIds(g, new Set(g.byId.keys()));
  const isoExtra = questLine.query ? new Set()
    : new Set([...isoAll]
      .filter((id) => !lineMember.has(id))
      .filter((id) => (questLine.showSingle || questLine.scopeAll || quest.checked.has(id))
        && !(hideDone && questLine.done.has(id))));
  // 那些"在线上但图上孤立"的节点要留在主图里，不能漏画 —— 但**只限这条线本身已经在图上**。
  // 用户 2026-11-13："逐光而行这种，是aaa-xxx，没勾选看全部，也没选中还是会出现"：
  // 以前只要节点属于某条线就无条件塞进来，于是整条线一条边都没有的系列（苏共之辉 / 新起点 /
  // 神秘货物 / 挖矿…）也一直挂在默认视图里，明明没勾、没搜、也没选中。
  const lineOnCanvas = new Set();
  for (const ln of qlEnsureLines()) {
    for (const t of ln.tasks || []) {
      const idsOfStep = (t.ids && t.ids.length ? t.ids : [t.id]).map(String);
      if (idsOfStep.some((id) => ids.has(id))) { lineOnCanvas.add(ln.id); break; }
    }
  }
  const lineOnly = questLine.query ? new Set()
    : new Set([...isoAll].filter((id) => lineMember.has(id) && lineOnCanvas.has(lineIdOf.get(id))));
  const qlines = qlEnsureLines();
  const drawIds = new Set([...ids, ...isoExtra, ...lineOnly]);
  // 同一任务在 dump 里可能有多份记录（「纺织业 - 1」有两条 id，各自带一条 -2），
  // 图上是**两条平行链**，于是画面上出现两个「纺织业 - 1」。buildQuestLines 早就把它们
  // 并成一个环节（`t.ids`），但 drawIds 用的是原始 id。
  // 这里每个环节只留一个代表，其余 id 作为**别名**交给布局：边重定向到代表节点、重复边去重。
  // （用户 2026-11-13："咋有俩纺织业"）
  const alias = new Map();
  for (const ln of qlines) {
    for (const t of ln.tasks || []) {
      const stepIds = (t.ids && t.ids.length ? t.ids : [t.id]).map(String);
      if (stepIds.length < 2) continue;
      const keep = stepIds.find((id) => drawIds.has(id));
      if (!keep) continue;
      for (const id of stepIds) if (id !== keep && drawIds.has(id)) alias.set(id, keep);
    }
  }
  if (alias.size) {
    for (const id of alias.keys()) { drawIds.delete(id); isoExtra.delete(id); }
  }
  if (!drawIds.size) {
    canvas.innerHTML = '<div class="ql-empty">No matching quests.<br />Search for a quest name — its prerequisites and follow-ups come along.</div>';
    space.style.width = '';
    space.style.height = '';
    bar.innerHTML = '';
    if (countEl) countEl.textContent = '';
    return;
  }

  const lineIdList = qlEnsureLines().map((ln) => (ln.tasks || []).flatMap(
    (st) => (st.ids && st.ids.length ? st.ids : [st.id]).map(String),
  )).filter((a) => a.length);
  const L = layoutQuestGraph(g, drawIds, { isolated: isoExtra, lines: lineIdList, pinned: quest.checked, alias, orphan: lineOnly });
  // 记下这一版布局：之后缩放 / 点节点高亮都只改 style 和 class，不再整张重画。
  // 用户报过"展开和缩小任务会导致卡顿"—— 以前滚轮每滚一格、每点一下节点都会
  // canvas.innerHTML 重建 300~800 个节点 + 200 多条 SVG 路径、再重新绑一堆监听，
  // 实测（单步任务打开时）一次 16~17ms，连续滚轮直接掉帧。
  questLine.qg = { L, ids: drawIds, hit, iso: isoExtra, z: 1 };
  qgPaint();
  qgApplyZoom();
  qgRenderBar();
}

/** 单步任务那一块延迟插入的令牌：每次重画 +1，上一批的 rAF 自动作废（防止塞进新画布） */
let qgIsoToken = 0;
/** 已经真正插进 DOM 的那一批（rAF 和兜底定时器都会来抢，谁先到谁插，另一个空转） */
let qgIsoDone = 0;

/** 整张重画（节点 + 箭头 + 计数）。只在"要画的节点集合真的变了"时调用 */
/** 整张重画（节点 + 箭头 + 计数）。只在"要画的节点集合真的变了"时调用 */
function qgPaint() {
  const canvas = $('#qg-canvas');
  const countEl = $('#ql-count');
  const q = questLine.qg;
  if (!canvas || !q) return;
  // 这个函数里没有 `g`（图只在 qlRender 里建）—— 互斥任务要显示对方名字，
  // 得自己拿一次。之前这里直接写 `g.byId` 抛 ReferenceError，
  // 整个绘制中断，**一个节点都画不出来**（用户 2026-11-13："任务线里面一个任务都没了"）。
  const g = qlEnsureGraph();
  const L = q.L;
  const paths = [];
  for (const e of L.edges) {
    const bothDone = questLine.done.has(e.from) && questLine.done.has(e.to);
    // data-from / data-to：高亮要能就地改 class。以前是靠重画整张图来体现高亮，
    // 点一下节点就 16ms，连续操作直接卡。
    paths.push(`<path class="qg-edge${bothDone ? ' done' : ''}" data-from="${escapeHtml(e.from)}" data-to="${escapeHtml(e.to)}" d="${edgePath(e, L.nodes)}" />`);
  }
  const nodes = [];
  const isoNodes = [];   // 单步任务那一块，下一帧再插（见函数末尾的 rAF）
  const focusId = questLine.focus;

  // ---------------------------------------------------------------- 线的公共前缀
  // 用户 2026-11-12："如果是 aaa-bbb，把 aaa 放在整个线前面吧"，随后澄清
  // **"大字放在任务线前面，不是任务线第一个"** —— 不是塞进第一个框，而是在整条线
  // 左外侧立一块标题（惩罚者 1/2/3/4 左边一个「惩罚者」），所有框里只写后缀。
  // 布局那边给左边留了 TITLE_W 一列（见 quest-graph.js），这里把标题画进去。
  // 一次遍历把「任务 -> 所在线」建出来，避免每颗节点都去 qlStepOf 里线性扫。
  const lineOfTask = new Map();   // 任务 id -> 线
  for (const ln of qlEnsureLines()) {
    for (const t of ln.tasks || []) {
      const ids = (t.ids && t.ids.length ? t.ids : [t.id]).map(String);
      for (const id of ids) if (!lineOfTask.has(id)) lineOfTask.set(id, ln);
    }
  }
  /** 这条线所有环节共有的前缀（「湿活 - 1」「湿活 - 2」→「湿活」）；不统一就返回空串 */
  const linePrefix = (ln) => {
    // 缓存键用 `__prefix2`：旧版本算过 `__prefix = ''` 的线还留在内存里，
    // 换个键名让新加的"用线名兜底"逻辑一定生效（不然得重启两次才看得出差别）。
    if (ln.__prefix2 !== undefined) return ln.__prefix2;
    let p = null;
    for (const t of ln.tasks || []) {
      const m = /^(.*?)\s*[-－—:：]\s*(.+)$/.exec(t.name || '');
      const h = m ? m[1].trim() : '';
      if (!h) { p = ''; break; }          // 有一环没前缀 -> 整条线都不省
      if (p === null) p = h;
      else if (p !== h) { p = ''; break; }
    }
    // 环节标题不统一（典型：「猎人之路 - 支配者」+「生存者之路 - 冷血 / 雕鸮」），
    // 退而求其次用**线的名字**的前半段当标题 —— 总比整行光秃秃没标题强。
    // 但线名本身没有横杠的（「暗中破坏」这种独立任务）就别硬造标题了，
    // 否则标题和框里的名字一模一样，纯属占地方。
    if (!p && ln.name) {
      const m = /^(.*?)\s*[-－—:：]\s*(.+)$/.exec(ln.name);
      if (m) p = m[1].trim();
    }
    ln.__prefix2 = p || '';
    return ln.__prefix2;
  };
  /** 横排块（rest:前缀）里的节点：它们不属于"线上那条链"，标题要单独给整块立 */
  const isRestNode = (n) => typeof n.group === 'string' && n.group.startsWith('rest:');
  // 每条线最左边那颗（同列取最上面那颗）：标题就贴在它左边
  const lineLeftMost = new Map();   // 线 -> 节点
  for (const n of L.nodes) {
    if (n.single) continue;          // 单步任务不接线，没有"线标题"可言
    if (isRestNode(n)) continue;     // 横排块有自己的标题，别把线的标题锚到它身上
    const ln = lineOfTask.get(n.id);
    if (!ln) continue;
    const cur = lineLeftMost.get(ln);
    if (!cur || n.x < cur.x || (n.x === cur.x && n.y < cur.y)) lineLeftMost.set(ln, n);
  }

  // 标题能不能真的放下去？只有左边**真空着**才行。
  // 反例（用户 2026-11-13："生存者之路-战地军医有bug"）：那条线只有 2 个环节
  // （战地军医 / 瘾君子），但它俩排在第 8 列 —— 左边紧挨着的是**别的线的任务**（雕鸮）。
  // 标题硬贴上去就盖住别人的框。实测 28 条带标题的线里 **11 条**会压到别的节点。
  // 放不下就不立标题，这条线退回"框内两行"（系列小字 + 名字大字），绝不重叠。
  const titleNode = new Map();   // 线 -> 标题锚点（能放下才有）
  // 图上这条线画出来几颗？只有 1 颗的线（"aaa - bbb" 孤零零一个任务）不立标题 ——
  // 用户 2026-11-13："虽然存在 aaa-xxx，但是前后只有它单个任务的话，aaa 就不提前"。
  // 一个任务谈不上"一条线"，抽个标题出去反而让它看起来像有前后环节。
  // 注意**横排块（rest:xxx）不算进线里**：枪匠 13 个交枪任务内部没有箭头，除了
  // HK MP5 有外部边留在线上，其余 12 个被排到下方横排。以前把 rest 也算进 drawnPerLine，
  // 于是"枪匠"标题被贴到 HK MP5 左边，下面整整一块反而没名字（用户 2026-11-13 报的）。
  const drawnPerLine = new Map();
  for (const n of L.nodes) {
    if (n.single || isRestNode(n)) continue;
    const ln = lineOfTask.get(n.id);
    if (ln) drawnPerLine.set(ln, (drawnPerLine.get(ln) || 0) + 1);
  }
  for (const [ln, node] of lineLeftMost) {
    if ((drawnPerLine.get(ln) || 0) < 3) continue;
    if (!linePrefix(ln)) continue;
    const lx = node.x - TITLE_W;
    if (lx < 0) continue;
    // 严格判定：标题占 [lx, lx+TITLE_W)，跟任何节点相交就不立。
    // 以前这里有个 `-10` 的容忍（因为 TITLE_W 比列距大 10px），结果「货运延误」
    // 正好卡在那 10px 里被挡住 —— 现在 TITLE_W 已降到 180 < 列距 190，不用容忍了。
    const clash = L.nodes.some((o) => o.id !== node.id
      && o.x < lx + TITLE_W && o.x + NODE_W > lx
      && o.y < node.y + NODE_H && o.y + NODE_H > node.y);
    if (!clash) titleNode.set(ln, node);
  }

  for (const n of L.nodes) {
    const done = questLine.done.has(n.id);
    const active = quest.checked.has(n.id);
    // 用户 2026-11-15："如果是不想做/失败，任务线内的任务上画类似于「已完成」的线，但是是红色的"
    const ignored = questLine.ignored.has(n.id);
    const cls = ['qg-node'];
    if (done) cls.push('done');
    if (ignored) cls.push('ignored');
    if (active) cls.push('active');
    if (q.hit.has(n.id)) cls.push('hit');
    if (n.single) cls.push('single');
    // 单步那块是下一帧才插的，插完不会再扫一遍高亮 —— 选中态直接烘进 class
    if (n.single && focusId === n.id) cls.push('focus');
    const title = [n.name, n.traderName, n.level ? `Lv${n.level}` : '', n.single ? 'single quest (no prerequisites / follow-ups)' : '',
      done ? 'completed' : '', active ? 'in the quest panel' : '', ignored ? 'Skip / failed' : '']
      .filter(Boolean).join(' · ');
    // 名字拆两栏：「湿活-3」「疗养之旅 - 6」「塔科夫神射手 - 5」这类"标题 - 后缀"的。
    // 2026-11-12："如果是 aaa-bbb，把 aaa 放在整个线前面吧" + "大字放在任务线前面，
    // 不是任务线第一个" —— 系列名统一抽到**线左侧的标题**上（见下面的 lineTitles），
    // 框里**一律只写后缀**，包括第一个框。前缀算不出来的线（各环节标题不统一）
    // 才退回"框内两行"的老样子。
    const m2 = /^(.*?)\s*[-－—:：]\s*(.+)$/.exec(n.name);
    const tail = m2 ? m2[2].trim() : '';
    const head = m2 ? m2[1].trim() : '';
    const isNum = /^\d+$/.test(tail);
    const ln = lineOfTask.get(n.id) || null;
    // 只有**真的立起了标题**的线，框里才只写后缀；标题放不下的线（见 titleNode）
    // 继续用"框内两行"，不然系列名就彻底丢了。
    const hasTitle = Boolean(ln) && titleNode.has(ln);
    // 图上只有一颗的线（"aaa - bbb" 孤零零一个任务）：前缀不提前，**也不拆成小字+大字**，
    // 整串用正常字号显示、放不下就折行（用户 2026-11-13："aaa 就不提前，并且字体正常"）。
    const onlyOne = Boolean(ln) && (drawnPerLine.get(ln) || 0) < 3;
    let nameHtml;
    if (head && tail && onlyOne) {
      nameHtml = `<span class="qg-name"><b class="qg-main wrap">${escapeHtml(n.name)}</b></span>`;
    } else if (head && tail && hasTitle) {
      // 前缀已经立在线左边了，这里只留后缀；独占一行，字号能再放大一档
      nameHtml = `<span class="qg-name is-num"><b class="qg-main solo${isNum ? ' num' : ''}">${escapeHtml(tail)}</b></span>`;
    } else if (head && tail) {
      nameHtml = `<span class="qg-name${isNum ? ' is-num' : ''}"><i class="qg-series">${escapeHtml(head)}</i><b class="qg-main${isNum ? ' num' : ''}">${escapeHtml(tail)}</b></span>`;
    } else {
      nameHtml = `<span class="qg-name"><b class="qg-main wrap">${escapeHtml(n.name)}</b></span>`;
    }
    // 勾选框：**只要还没完成就显示**（用户 2026-11-12："还没完成的任务，还是把勾选框开开"）。
    // 之前还要求"前置都做完了"才给框，实际用起来是"想做哪条都得先点开前置"，
    // 干脆放开：已完成的不给框，其余全给。
    const showCheck = !done;
    const html = `<div class="${cls.join(' ')}" data-id="${escapeHtml(n.id)}"${n.group ? ` data-group="${escapeHtml(n.group)}"` : ''} style="left:${n.x}px;top:${n.y}px" title="${escapeHtml(title)}">
      ${showCheck ? `<label class="qg-check" title="Check = add this quest to the quest panel (its locations are drawn on the map). Marking it completed is done below after selecting it — a different thing">
        <input type="checkbox" data-check="${escapeHtml(n.id)}"${active ? ' checked' : ''} />
      </label>` : ''}
      ${nameHtml}
      ${n.level ? `<span class="qg-lv">${n.level}</span>` : ''}
    </div>`;
    (n.single ? isoNodes : nodes).push(html);
  }
  // 线标题：贴在每条线最左边那颗的**外侧**（左一列 TITLE_W），框里不再写系列名。
  // 同一个前缀、同一位置只立一块 —— 同系列被切成两条线时不至于叠两层字。
  // 横排块（枪匠 12 把枪、猎人之路 17 个…）也要有标题：它们内部没有箭头，被排在主图
  // 下方的一块里，按前缀分组。以前只有"线上那条线"会立标题，于是枪匠标题跑到 HK MP5
  // 旁边，下面一整块反而没名字（用户 2026-11-13："枪匠标题提前出现在了hk-mp5上面，
  // 结果下面一堆没出现"）。这里给每个 rest 块补一块标题，贴在该块最左上那颗的外侧。
  const restBest = new Map();   // 前缀 -> 该块最左上那颗
  for (const n of L.nodes) {
    if (n.single || !isRestNode(n)) continue;
    const key = n.group.slice(5);
    const cur = restBest.get(key);
    if (!cur || n.y < cur.y || (n.y === cur.y && n.x < cur.x)) restBest.set(key, n);
  }
  const titles = [];
  const titleSeen = new Set();
  for (const [ln, node] of titleNode) {
    const p = linePrefix(ln);
    if (!p) continue;
    const key = `${p}@${node.x},${node.y}`;
    if (titleSeen.has(key)) continue;
    titleSeen.add(key);
    titles.push(`<div class="qg-line-title" style="left:${node.x - TITLE_W}px;top:${node.y}px;width:${TITLE_W}px;height:${NODE_H}px;line-height:${NODE_H}px" title="${escapeHtml(p)}">${escapeHtml(p)}</div>`);
  }
  for (const [p, node] of restBest) {
    if (!p) continue;
    const lx = node.x - TITLE_W;
    if (lx < 0) continue;
    const key = `${p}@${node.x},${node.y}`;
    if (titleSeen.has(key)) continue;
    titleSeen.add(key);
    titles.push(`<div class="qg-line-title" style="left:${lx}px;top:${node.y}px;width:${TITLE_W}px;height:${NODE_H}px;line-height:${NODE_H}px" title="${escapeHtml(p)}">${escapeHtml(p)}</div>`);
  }
  canvas.innerHTML = `<svg class="qg-svg" width="${L.width}" height="${L.height}" viewBox="0 0 ${L.width} ${L.height}">${paths.join('')}</svg>${titles.join('')}${nodes.join('')}`;
  // 用户 2026-11-15：主图和最下方"单步任务长方形"之间画一条虚线，线上写「单步任务」
  if (isoNodes.length) {
    const isoTopY = Math.min(...L.nodes.filter((n) => n.single).map((n) => n.y));
    if (Number.isFinite(isoTopY)) {
      canvas.insertAdjacentHTML('beforeend',
        `<div class="qg-single-sep" style="top:${Math.round(isoTopY - 20)}px;width:${L.width}px"><span>Single quests</span></div>`);
    }
  }
  qgBindNodes();
  qgApplyFocus();

  // 单步任务那一块（真数据 246 颗）下一帧再插。一次插 500+ 颗节点会让这一下阻塞 40ms+，
  // 拆两帧每帧只做一半（用户原话："单步任务点开是卡的"，实测点击阻塞 61ms）。
  // 主图先出来、单步那块晚一帧，肉眼看不出来；事件是委托在 canvas 上的，晚插的节点照样能点。
  const token = ++qgIsoToken;
  if (isoNodes.length) {
    const insertIso = () => {
      if (token !== qgIsoToken) return;   // 这期间又重画了，这批已经过期
      if (qgIsoDone === token) return;    // 另一条路已经插过了，别插两遍
      qgIsoDone = token;
      const c = $('#qg-canvas');
      if (c) {
        c.insertAdjacentHTML('beforeend', isoNodes.join(''));
        // 高亮用的节点索引是插入前建的（不含单步任务），作废掉，下次高亮重建
        const cur = questLine.qg;
        if (cur) { cur.nodeEls = null; cur.edgeEls = null; }
      }
    };
    requestAnimationFrame(insertIso);
    // 兜底：窗口被遮住 / 最小化时 rAF 根本不跑（实测 500ms 一次都没触发），
    // 单步任务就永远不出现 —— 用户看到的是"点了「单步任务」没反应"。定时器照跑。
    setTimeout(insertIso, 50);
  }

  const doneCount = L.nodes.filter((n) => questLine.done.has(n.id)).length;
  const singlePart = q.iso.size ? ` · single ${q.iso.size}` : '';
  if (countEl) countEl.textContent = `${L.nodes.length} quests · ${L.edges.length} links · completed ${doneCount}${singlePart}`;
}

/** 节点上的监听（点选中 / 勾选进任务栏）。只绑一次，事件委托到画布上 */
function qgBindNodes() {
  const canvas = $('#qg-canvas');
  if (!canvas || canvas.dataset.qgBound === '1') return;
  // 事件挂在 canvas 上，不给每颗节点单独绑 —— 单步任务打开时要画 556 颗节点，
  // 以前是 556×2 个监听（点选 + 勾选），光绑监听就要十几毫秒，而且**每次重画都得重绑一遍**。
  // 用户报过"单步任务点开是卡的"（实测一次点击阻塞 61ms），这是其中最大的一块。
  // canvas 本身不会被 innerHTML 换掉（换的是它的内容），所以绑定一次就够。
  canvas.dataset.qgBound = '1';

  canvas.addEventListener('click', (e) => {
    // 勾选框自己处理（改完成状态），别把它当成"选中这个节点"
    if (e.target.closest('.qg-check')) return;
    const el = e.target.closest('.qg-node');
    if (!el) return;
    e.stopPropagation();
    const id = el.getAttribute('data-id');
    const same = questLine.focus === id;
    questLine.focus = same ? null : id;
    // 只改 class + 刷工具条，不重画整张图（这是"点一下就卡"的元凶）
    qgApplyFocus();
    qgRenderBar();
    // 选中即定位：左边任务栏立刻滚到它（取消选中时不跳，免得来回晃）
    if (!same) focusQuest(id, { fromLine: true });
  });

  // 节点左侧的勾选框 = 加进任务栏（quest.checked），不是「已完成」
  canvas.addEventListener('change', (e) => {
    const box = e.target.closest('.qg-check input');
    if (!box) return;
    const id = box.getAttribute('data-check');
    if (!qlSetTaskChecked(id, box.checked)) return;
    renderQuestGraph(); // 勾选会改变"画哪些节点"（进行中 + 前后继），这个必须整张重画
  });
}

/**
 * 点中某一环 = 高亮**它这一整段关系**（用户要求："点击某个任务之后，不能只是前置后置高亮，
 * 要整条线高亮"；后来又补了一句："如果任务线有多个前置，会导致无法全部高亮"）。
 * 所以亮的是两块：
 *   ① **整条线**：buildQuestLines 切出来的那串（惩罚者 1→6、枪匠大师 1→13…），玩家心里"这条线"；
 *   ② **requires 图的上下游传递闭包**：一条线有多个前置时，切链会在分叉/汇合点断开，
 *      光按"线"亮不全 —— 那几个前置自己就是别的线的尾巴，得顺着 requires 爬过去一起亮。
 * 闭包有多大：实测 503 个任务里中位 1 个、90% 在 12 个以内、最大 28 个，不会点亮半张图。
 * 节点可能没全画出来（搜索 / 只看进行中会筛掉一部分），所以只标画出来的那些，缺的不补。
 */
function qgFocusIds(focusId) {
  const out = new Set();
  if (!focusId) return out;
  const lineHit = qlStepOf(focusId);
  const seedIds = lineHit ? lineHit.ids : [String(focusId)];
  for (const id of seedIds) out.add(String(id));
  if (lineHit && lineHit.line) {
    for (const t of lineHit.line.tasks) {
      for (const id of (t.ids && t.ids.length ? t.ids : [t.id])) out.add(String(id));
    }
  }
  const graph = qlEnsureGraph();
  if (graph) {
    for (const id of prereqClosure(qlEnsureLines(), graph, seedIds)) out.add(String(id));
    for (const id of successorClosure(graph, focusId)) out.add(String(id));
  }
  return out;
}

/** 只改 class：选中哪颗、哪条线亮。不重建 DOM —— 滚轮/点击都走这条快路径 */
function qgApplyFocus() {
  const canvas = $('#qg-canvas');
  const q = questLine.qg;
  if (!canvas || !q) return;
  const focusId = questLine.focus && q.ids.has(questLine.focus) ? questLine.focus : null;
  // 没有选中、上一次也没选中 —— 这一遍扫描什么都不会改，直接跳过。
  if (!focusId && !q.lastFocus) return;
  q.lastFocus = focusId;
  const lit = qgFocusIds(focusId);

  if (!q.nodeEls) {
    q.nodeEls = new Map([...canvas.querySelectorAll('.qg-node')]
      .map((el) => [el.getAttribute('data-id'), el]));
  }
  if (!q.edgeEls) {
    q.edgeEls = [...canvas.querySelectorAll('.qg-edge')].map((el) => ({
      el, from: el.getAttribute('data-from'), to: el.getAttribute('data-to'),
    }));
  }
  // 只碰"状态真的变了"的元素（556 颗节点逐个 toggle 一次点击 79ms，用户报过卡）
  const prevLit = q.litPrev || new Set();
  const prevFocus = q.focusPrev || null;
  for (const id of prevLit) if (!lit.has(id)) { const el = q.nodeEls.get(id); if (el) el.classList.remove('line'); }
  for (const id of lit) if (!prevLit.has(id)) { const el = q.nodeEls.get(id); if (el) el.classList.add('line'); }
  if (prevFocus && prevFocus !== focusId) { const el = q.nodeEls.get(prevFocus); if (el) el.classList.remove('focus'); }
  if (focusId && prevFocus !== focusId) { const el = q.nodeEls.get(focusId); if (el) el.classList.add('focus'); }
  q.litPrev = lit;
  q.focusPrev = focusId;

  const onEdges = new Set();
  const lineEdges = new Set();
  for (const e of q.edgeEls) {
    if (focusId && (e.from === focusId || e.to === focusId)) onEdges.add(e);
    if (lit.has(e.from) && lit.has(e.to)) lineEdges.add(e);
  }
  const prevOn = q.onPrev || new Set();
  const prevLine = q.linePrev || new Set();
  for (const e of prevOn) if (!onEdges.has(e)) e.el.classList.remove('on');
  for (const e of onEdges) if (!prevOn.has(e)) e.el.classList.add('on');
  for (const e of prevLine) if (!lineEdges.has(e)) e.el.classList.remove('line');
  for (const e of lineEdges) if (!prevLine.has(e)) e.el.classList.add('line');
  // 红线的层级：SVG 里 **z-index 无效**，只能靠 DOM 顺序 —— 把高亮的路径挪到末尾，
  // 它才会画在普通线之上（用户 2026-11-13："亮红应该在最前，现在不是会被线挡住"）。
  // 先挪 .line，再挪更粗的 .on；否则后追加的暗红整线会盖住亮红直连边。
  const svg = canvas.querySelector('.qg-svg');
  if (svg) {
    for (const e of lineEdges) if (!onEdges.has(e) && e.el.parentNode === svg) svg.appendChild(e.el);
    for (const e of onEdges) if (e.el.parentNode === svg && svg.lastElementChild !== e.el) svg.appendChild(e.el);
  }
  q.onPrev = onEdges;
  q.linePrev = lineEdges;
}

/**
 * 只改缩放：transform + 滚动区尺寸 + 百分比标签。**不重画节点**。
 * 滚轮每滚一格都整张重画过一次（实测 16~17ms/次），这是"缩小卡顿"的直接原因。
 */
/**
 * 只改缩放：transform + 滚动区尺寸 + 百分比标签。**不重画节点**。
 * 滚轮每滚一格都整张重画过一次（实测 16~17ms/次），这是"缩小卡顿"的直接原因。
 */
function qgApplyZoom() {
  const space = $('#qg-space');
  const canvas = $('#qg-canvas');
  const q = questLine.qg;
  if (!space || !canvas || !q) return;
  const z = Math.min(QG_MAX_ZOOM, Math.max(QG_MIN_ZOOM, Number(questLine.zoom) || 1));
  q.z = z;
  const L = q.L;
  // space 负责撑出滚动条（transform 不改布局尺寸，所以得手动算）
  // +36 = .qg-space 左右/上下各 18px 的 padding（全局是 border-box，得自己加回来，
  // 否则缩放后的画布右下角有 36px 永远滚不到）
  //
  // 2026-11-12 用户："连线图可以移动的范围应该调大，让最右侧的任务也能显示在左侧"。
  // 只按内容尺寸撑的话，最右边那一列最多滚到"贴右边缘"；再补上一屏的余量，
  // 就能把它拖到左边来（看图时想把某条链拉到眼前，不用反复缩放了）。
  const vp = $('#qg-viewport');
  const padX = vp ? Math.max(0, vp.clientWidth - NODE_W * z - 36) : 0;
  const padY = vp ? Math.max(0, vp.clientHeight - NODE_H * z - 36) : 0;
  // 左右各留**半屏**余量（用户 2026-11-13："左边太宽了，右边不够宽"）。
  // 上一版把一整屏余量全堆在左边，最左那条线确实能拖到中间，但右边就贴死了。
  // 现在对半分：任意一侧都能拖出半屏空白，中间的线也能拖到正中。
  const halfX = Math.round(padX / 2);
  space.style.width = `${Math.round(L.width * z) + 36 + halfX * 2}px`;
  space.style.height = `${Math.round(L.height * z) + 36 + Math.round(padY)}px`;
  space.style.paddingLeft = `${18 + halfX}px`;
  space.style.paddingRight = `${18 + halfX}px`;
  canvas.style.width = `${L.width}px`;
  canvas.style.height = `${L.height}px`;
  canvas.style.transform = `scale(${z})`;
  const label = $('#qg-zoom');
  if (label) label.textContent = `${Math.round(z * 100)}%`;
}

/**
 * 以屏幕坐标 (clientX, clientY) 为锚点缩放：鼠标指着哪颗，放大/缩小后它还在指针底下。
 * `.qg-canvas` 的 transform-origin 是 0 0，所以内容坐标 = (scroll + 指针 - padding) / zoom。
 */
function qgZoomAt(nextZoom, clientX, clientY) {
  const vp = $('#qg-viewport');
  const space = $('#qg-space');
  const q = questLine.qg;
  const z0 = Number(questLine.zoom) || 1;
  const z1 = Math.min(QG_MAX_ZOOM, Math.max(QG_MIN_ZOOM, Math.round(nextZoom * 100) / 100));
  if (!vp || !space || !q || !q.L || z1 === z0) return;
  const padL = parseFloat(getComputedStyle(space).paddingLeft) || 18;
  const padT = parseFloat(getComputedStyle(space).paddingTop) || 18;
  const r = vp.getBoundingClientRect();
  const mx = clientX - r.left, my = clientY - r.top;
  const cx = (vp.scrollLeft + mx - padL) / z0;
  const cy = (vp.scrollTop + my - padT) / z0;
  questLine.zoom = z1;
  qgApplyZoom();
  // 左右半屏余量会随缩放重算，padding 变了 —— 重新取一次再回填滚动位置
  const padL2 = parseFloat(getComputedStyle(space).paddingLeft) || 18;
  const padT2 = parseFloat(getComputedStyle(space).paddingTop) || 18;
  vp.scrollLeft = cx * z1 + padL2 - mx;
  vp.scrollTop = cy * z1 + padT2 - my;
}

/** 底部工具条：缩放 + 选中节点的详情（完成按钮钉在右下角，和列表里那颗一样） */
function qgRenderBar() {
  const bar = $('#qg-bar');
  const q = questLine.qg;
  if (!bar || !q) return;
  const g = qlEnsureGraph();
  if (!g) return;
  const focusId = questLine.focus && q.ids.has(questLine.focus) ? questLine.focus : null;
  const sel = focusId ? g.byId.get(focusId) : null;
  const selDone = !!(sel && questLine.done.has(sel.id));
  const selIgnored = !!(sel && qlIsIgnored(sel.id));
  // 用户 2026-11-13："任务线的下面部分UI只要一排就好，不然太大了" ——
  // 缩放、看全部、任务名、操作按钮全塞进同一行；名字过长就省略，不再多占两行高度。
  const selHtml = sel
    ? `<div class="qg-sel">
        <b class="qg-sel-name" title="${escapeHtml(sel.name)}">${escapeHtml(sel.name)}</b>
        <span class="qg-meta">${escapeHtml(sel.traderName || 'Other')}${sel.level ? ` · Lv${sel.level}` : ''} · ${(g.reqs.get(sel.id) || []).length} before · ${(g.succ.get(sel.id) || []).length} after</span>
        <span class="qg-sel-actions">
          <button type="button" id="qg-locate" title="Find this quest in the quest panel">Find</button>
          <button type="button" id="qg-clear" title="Deselect">Deselect</button>
          <button type="button" id="qg-ignore" class="quest-ignore-btn${selIgnored ? ' on' : ''}" title="${selIgnored ? 'Undo "skipped / failed": this quest returns to the list (it won\'t be re-checked automatically)' : 'Skipped / failed: drop this step, uncheck it and hide it from the quest list (the "Skipped / failed" filter shows it again)'}">${selIgnored ? 'Undo' : 'Skip / failed'}</button>
          <button type="button" id="qg-done" class="ql-done-btn${selDone ? ' on' : ''}" title="${selDone ? 'Undo "completed" (this step becomes not done)' : 'Mark this step completed (progress only; doesn\'t change the quest markers on the map)'}">${selDone ? 'Undo' : 'Done'}</button>
        </span>
      </div>`
    // 没选中节点时这块整个不输出：用户 2026-11-11 要求"任务线窗口的描述都删了"，
    // 以前这里常驻一句"点一个节点看它的前置/后继，滚轮缩放，按住空白处拖动。"
    : '';
  // 「看全部 / 只看进行中」始终给出来：没勾任务时也能主动浏览全部连线任务，
  // 否则默认空态里没有任何入口（用户 2026-11-13 的默认视图不该自己铺满）。
  const scopeBtn = questLine.query
    ? '<button type="button" id="qg-all" title="Clear the search and go back to your checked quests">Show all</button>'
    : `<button type="button" id="qg-scope" title="${questLine.scopeAll ? 'Only quests in your quest panel (with their prerequisites)' : 'Every linked quest, not just the ones in your quest panel'}">${questLine.scopeAll ? 'In progress only' : 'Show all'}</button>`;
  // 用户 2026-11-15：把「隐藏已完成」放到「只看进行中」右边（连线图里最常按的两个开关挨着）
  const hideDoneBtn = `<button type="button" id="qg-hidedone" class="ql-chip${questLine.autoHide !== false ? ' active' : ''}" title="Remove completed steps from the graph (finished lines collapse); click to show everything">Hide completed</button>`;
  bar.innerHTML = `<div class="qg-sel-row">
      <div class="qg-zoom-controls"><button type="button" id="qg-out" title="Zoom out">−</button>
        <span class="qg-zoom" id="qg-zoom">${Math.round(q.z * 100)}%</span>
        <button type="button" id="qg-in" title="Zoom in">+</button></div>
      ${scopeBtn}${hideDoneBtn}
      ${selHtml}
    </div>`;

  const zoomBy = (k) => {
    // 按钮缩放锚在视口中心（滚轮锚在鼠标位置），不然连点几下目标就飘走了
    const vp = $('#qg-viewport');
    if (vp) {
      const r = vp.getBoundingClientRect();
      qgZoomAt(questLine.zoom * k, r.left + r.width / 2, r.top + r.height / 2);
      return;
    }
    questLine.zoom = Math.min(QG_MAX_ZOOM, Math.max(QG_MIN_ZOOM, Math.round(questLine.zoom * k * 100) / 100));
    qgApplyZoom();   // 只改 transform，不重画（重画一次 16ms，滚轮连点会掉帧）
  };
  const out = $('#qg-out'); if (out) out.addEventListener('click', () => zoomBy(1 / 1.2));
  const inn = $('#qg-in'); if (inn) inn.addEventListener('click', () => zoomBy(1.2));
  const all = $('#qg-all');
  if (all) all.addEventListener('click', () => {
    questLine.query = '';
    const qEl = $('#ql-q');
    if (qEl) qEl.value = '';
    renderQuestGraph();
  });
  const scope = $('#qg-scope');
  if (scope) scope.addEventListener('click', () => {
    questLine.scopeAll = !questLine.scopeAll;
    renderQuestGraph();
  });
  // 连线图里的「隐藏已完成」复用列表那颗按钮的完整逻辑（含存盘），不另写一份
  const hd = $('#qg-hidedone');
  if (hd) hd.addEventListener('click', () => {
    const listBtn = $('#ql-hidedone');
    if (listBtn) { listBtn.click(); return; }
    questLine.autoHide = questLine.autoHide === false;
    qlRender();
  });
  const doneBox = $('#qg-done');
  if (doneBox) doneBox.addEventListener('click', () => {
    const id = questLine.focus;
    if (!id) return;
    const at = centerOf(doneBox); // 重画之前取，不然这颗按钮已经被换掉了
    const on = !questLine.done.has(id);
    // advance：和列表视图的「完成」同一套 —— 这一环离开任务栏、下一环接上
    if (!qlSetTaskDone(id, on, { at, advance: true })) return;
    // 勾选挪了 = 地图上画的任务点变了，左边任务栏也换了行，两处都得刷
    refreshQuests();
    // 点完立刻重画：这个节点和它上游的前置都要马上变成「已完成」，
    // 不能等下一次交互 —— 不然看着像"只标了这一个，前置没动"。
    renderQuestGraph();
  });
  const clearBtn = $('#qg-clear');
  if (clearBtn) clearBtn.addEventListener('click', () => {
    questLine.focus = null;
    qgApplyFocus();
    qgRenderBar();
  });
  // 「不想做/失败」（在「完成」左边那颗小的）：和列表视图里那颗走同一个入口
  const ignoreBox = $('#qg-ignore');
  if (ignoreBox) ignoreBox.addEventListener('click', () => {
    const id = questLine.focus;
    if (!id) return;
    const want = !qlIsIgnored(id);
    if (!qlSetTaskIgnored(id, want)) return;
    // 放弃 = 它不再算"进行中"，图里画哪些节点可能要变（scopeAll 关着时按任务栏里的算），
    // 所以整张重画一次；工具条也跟着换文案（不想做/失败 ↔ 撤销）
    renderQuestGraph();
    if (want) flashQuestStat('Marked "skipped / failed" · unchecked and no longer drawn (the "Skipped / failed" filter shows it again)');
  });
  // 选中节点 -> 在左边任务栏里定位它（同样走 focusQuest 的 fromLine 分支，筛选会自动让路）
  const locateBtn = $('#qg-locate');
  if (locateBtn) locateBtn.addEventListener('click', () => {
    const id = questLine.focus;
    if (id) focusQuest(id, { fromLine: true });
  });
}

/**
 * 把任务线窗口贴到 workarea 的右边。
 * top 必须现算：顶栏会随窗口宽度换行，写死的 top 迟早盖住常驻标注工具条。
 */
/**
 * 把任务线窗口贴到 workarea 的右边。
 * top 必须现算：顶栏会随窗口宽度换行，写死的 top 迟早盖住常驻标注工具条。
 */
function qlPlaceWindow(dlg) {
  const area = $('#workarea');
  const top = area ? area.getBoundingClientRect().top : 0;
  dlg.style.setProperty('--ql-top', `${Math.max(0, Math.round(top)) + 8}px`);
  // 用户 2026-11-12："任务线窗口再大一点，与任务栏和任务详情隔了多远，任务详情就和任务线窗口
  // 隔多远"，随后明确"左边缘距离任务的详情窗口一定距离"。
  // 以前是固定 920px、离任务栏 465px，中间一大片空白；现在左边缘贴到任务栏右边 +24px，
  // 右边距保持 12px，窗口吃掉那段空白（任务栏收起来时回落到 CSS 里的 920px/64vw）。
  const panel = $('#quest-panel');
  const panelOpen = panel && !panel.classList.contains('collapsed');
  if (panelOpen) {
    const r = panel.getBoundingClientRect();
    dlg.style.left = `${Math.round(r.right) + 24}px`;
    dlg.style.right = '12px';
    dlg.style.width = 'auto';
  } else {
    dlg.style.left = '';
    dlg.style.right = '';
    dlg.style.width = '';
  }
}

async function qlOpen() {
  if (QUEST_LINE_DETACHED) return; // 剥离态：任务线窗口不开（按钮本身也已禁用）
  const dlg = $('#questline-dialog');
  if (!dlg) return;
  if (!dlg.open) {
    // show() 而不是 showModal()：模态会加一层遮罩、还会把背后的界面变成 inert，
    // 而这里要的正是"窗口在右边、背后照常能点能拖"。
    dlg.show();
    qlPlaceWindow(dlg);
    // 用户 2026-11-13：任务线开着的时候，主界面那颗「任务栏」按钮不给点 ——
    // 两个窗口并排时误点会把它收起来，任务线右边就突然空出一大块。
    const qBtn = $('#btn-quests');
    if (qBtn) qBtn.disabled = true;
  }
  if (!quest.dump) {
    // 两个容器都写一份：当前显示哪个取决于视图设置，别让"正在载入"落在隐藏的那个里
    const loading = '<div class="ql-empty">Loading quest data…</div>';
    const l = $('#ql-list');
    if (l) l.innerHTML = loading;
    const c = $('#qg-canvas');
    if (c) c.innerHTML = loading;
    try { await ensureQuestData(); } catch { /* 数据缺失：render 里会给出说明 */ }
  }
  // 打开时按当前勾选再推断一次（换过任务栏、截图批量勾选之后都能对上）
  qlSyncFromActive();
  // 没展开过任何线：默认把"有进行中环节"的线展开，一进来就看到自己走到哪了
  if (!questLine.expanded.size) {
    for (const l of qlEnsureLines()) {
      if (l.tasks.some((t) => quest.checked.has(t.id))) questLine.expanded.add(l.id);
    }
    saveQuestCfg();
  }
  // 从截图批量勾选进来的任务：直接聚焦到它，省得自己在一堆节点里翻
  if (questLine.view === 'graph' && !questLine.focus && questLine.query === '') {
    const active = [...quest.checked];
    if (active.length === 1) questLine.focus = active[0];
  }
  applyQuestLineView();
  qlRender();
  // 刚打开时把视图挪到"该看的地方"（用户 2026-11-13："任务线刚打开应该移到合适的位置"）。
  // 左边留了半屏空白（为了让最左那条线也能拖到中间），不校正的话一打开就是一片空的。
  if (questLine.view === 'graph') qgRevealFocus();
}

/**
 * 打开任务线时的初始视野：
 *  - 有选中任务 -> 把它滚到视口正中；
 *  - 没有 -> 回到内容左上角（跳过左边那屏空白）。
 * 只在打开时调，重画/缩放时不动用户的滚动位置。
 */
function qgRevealFocus() {
  const vp = $('#qg-viewport');
  const space = $('#qg-space');
  const q = questLine.qg;
  if (!vp || !space || !q || !q.L) return;
  const padL = parseFloat(getComputedStyle(space).paddingLeft) || 18;
  const padT = parseFloat(getComputedStyle(space).paddingTop) || 18;
  const z = Number(questLine.zoom) || 1;
  const node = questLine.focus ? q.L.nodes.find((n) => n.id === questLine.focus) : null;
  if (node) {
    vp.scrollLeft = padL + (node.x + NODE_W / 2) * z - vp.clientWidth / 2;
    vp.scrollTop = padT + (node.y + NODE_H / 2) * z - vp.clientHeight / 2;
  } else {
    // 内容原点是 (padL, padT)；再让出 18px，别贴着边
    vp.scrollLeft = Math.max(0, padL - 18);
    vp.scrollTop = Math.max(0, padT - 18);
  }
}

function qlClose() {
  const dlg = $('#questline-dialog');
  if (dlg && dlg.open) dlg.close();
  // 任务线关了，「任务栏」按钮恢复可用（打开时被禁用以防误收起）。
  const qBtn = $('#btn-quests');
  if (qBtn) qBtn.disabled = false;
}

/** 视图切换：只切显隐和按钮态（重画交给 qlRender） */
function applyQuestLineView() {
  const graph = $('#ql-graph');
  const list = $('#ql-list');
  const isGraph = questLine.view !== 'list';
  if (graph) graph.classList.toggle('hidden', !isGraph);
  if (list) list.classList.toggle('hidden', isGraph);
  const gb = $('#ql-view-graph');
  const lb = $('#ql-view-list');
  if (gb) gb.classList.toggle('active', isGraph);
  if (lb) lb.classList.toggle('active', !isGraph);
  // 用户 2026-11-12："单步任务按钮 连线图模式下不要显示" —— 连线图里单步任务按规则
  // 排在主图下方，不需要这个开关；它只在列表视图里有用（把孤立任务也列出来）。
  const singleChip = $('#ql-single');
  if (singleChip) singleChip.classList.toggle('hidden', isGraph);
}

function qlInit() {
  const open = $('#questline-open');
  if (QUEST_LINE_DETACHED) {
    // 剥离态：按钮留着但按不动，并且写明原因 —— 藏掉的话用户会以为功能丢了、
    // 或者怀疑自己跑的还是旧版；写着"已临时剥离"就一眼看出是这次改动。
    if (open) {
      open.disabled = true;
      open.textContent = 'Quest lines (disabled)';
      open.title = 'Quest line code is switched off (QUEST_LINE_DETACHED in renderer/map.js) '
        + 'for testing. Set it back to false to restore it.';
      open.style.opacity = '0.55';
      open.style.cursor = 'not-allowed';
    }
    return;
  }
  if (open) open.addEventListener('click', qlOpen);
  const close = $('#ql-close');
  if (close) close.addEventListener('click', qlClose);
  const dlg = $('#questline-dialog');
  if (dlg) {
    // 非模态 dialog 不会自己响应 Esc（cancel 事件只对 showModal() 生效），下面手动接
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); qlClose(); });
    // 兜底：任何路径关掉 dialog（Esc / 代码 close）都要把「任务栏」按钮放回来，
    // 否则按钮会一直灰着，看着像整个任务栏坏了。
    dlg.addEventListener('close', () => { const qBtn = $('#btn-quests'); if (qBtn) qBtn.disabled = false; });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const d = $('#questline-dialog');
    if (!d || !d.open) return;
    // 搜索框里按 Esc：先清搜索，再按一次才关窗
    const q = $('#ql-q');
    if (q && document.activeElement === q && q.value) {
      q.value = '';
      questLine.query = '';
      qlRender();
      return;
    }
    qlClose();
  });
  // 顶栏换行 / 窗口缩放之后重新贴一次右边
  window.addEventListener('resize', () => {
    const d = $('#questline-dialog');
    if (d && d.open) qlPlaceWindow(d);
  });

  const q = $('#ql-q');
  if (q) {
    q.value = questLine.query;
    q.addEventListener('input', () => {
      // 状态立刻更新（别的分支要读 questLine.query），但**重绘防抖**：
      // 中文输入法打一个字要连发好几个 input，每个都整张重画会一顿一顿的。
      // 另外 100ms 也顺手把"快速连打"合并成一次重绘。
      questLine.query = q.value;
      clearTimeout(questLine.searchTimer);
      questLine.searchTimer = setTimeout(() => qlRender(), 100);
    });
  }
  // 视图切换：连线图 / 列表
  const gb = $('#ql-view-graph');
  if (gb) gb.addEventListener('click', () => {
    if (questLine.view === 'graph') return;
    questLine.view = 'graph';
    applyQuestLineView();
    saveQuestCfg();
    qlRender();
  });
  const lb = $('#ql-view-list');
  if (lb) lb.addEventListener('click', () => {
    if (questLine.view === 'list') return;
    questLine.view = 'list';
    applyQuestLineView();
    saveQuestCfg();
    qlRender();
  });
  applyQuestLineView();

  // 连线图的滚轮缩放 / 空白处拖动平移（只挂一次；节点是整批重画的，别往节点上挂）
  const vp = $('#qg-viewport');
  if (vp) {
    vp.addEventListener('wheel', (e) => {
      if (questLine.view === 'list') return;
      e.preventDefault();
      const k = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      // 以鼠标位置为锚点缩放（用户 2026-11-13："任务线缩放，要依据鼠标位置缩放"）：
      // 以前只改 transform，锚点固定在左上角，想放大看右边那条线，一滚它就跑出视野了。
      qgZoomAt(questLine.zoom * k, e.clientX, e.clientY);
    }, { passive: false });
    let drag = null;
    vp.addEventListener('mousedown', (e) => {
      if (e.target.closest('.qg-node')) return;
      drag = { x: e.clientX, y: e.clientY, l: vp.scrollLeft, t: vp.scrollTop };
      vp.classList.add('dragging');
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      vp.scrollLeft = drag.l - (e.clientX - drag.x);
      vp.scrollTop = drag.t - (e.clientY - drag.y);
    });
    window.addEventListener('mouseup', () => {
      if (!drag) return;
      drag = null;
      vp.classList.remove('dragging');
    });
  }

  // 「隐藏已完成」：开关按钮（以前是勾选框，两个视图里都看不出它到底管没管用）
  const hideDoneBtn = $('#ql-hidedone');
  if (hideDoneBtn) {
    qlSyncHideDoneBtn();
    hideDoneBtn.addEventListener('click', () => {
      questLine.autoHide = !questLine.autoHide;
      qlSyncHideDoneBtn();
      saveQuestCfg();
      qlRender();
    });
  }
  const single = $('#ql-single');
  if (single) {
    single.classList.toggle('active', questLine.showSingle);
    single.addEventListener('click', () => {
      questLine.showSingle = !questLine.showSingle;
      single.classList.toggle('active', questLine.showSingle);
      saveQuestCfg();
      qlRender();
    });
  }
  const reset = $('#ql-reset');
  if (reset) {
    reset.addEventListener('click', () => {
      // 用户 2026-11-15：重置也要把「不想做/失败」一起清掉 —— 否则清完任务线里还是红的
      if (!questLine.done.size && !questLine.ignored.size) return;
      const bits = [];
      if (questLine.done.size) bits.push(`${questLine.done.size} completed`);
      if (questLine.ignored.size) bits.push(`${questLine.ignored.size} skipped / failed`);
      if (!confirm(`Clear all ${bits.join(' + ')}? (Checked quests in the quest panel stay checked.)`)) return;
      questLine.done.clear();
      questLine.skip.clear();
      questLine.ignored.clear();   // 红色删除线也一起清掉
      saveQuestCfg();
      refreshQuests(); // 全部放回任务列表
      qlRender();
    });
  }
}

// ---------------------------------------------------------------------------
// 剧情（storyline）
// ---------------------------------------------------------------------------
// 数据：data/storylines.json（eftarkov 剧情页的离线快照，tools/fetch-storylines.js 生成）
// 勾选进度：settings.story.checked（本机保存，跟任务勾选一样走 config:set）
//
// 为什么勾选状态要带剧情 id 前缀：分支步骤的 objId 是 `choice:<key>` 这种手写串
// （"case_choice" 之类），跨剧情可能重名，不加前缀会串进度。
const STORY_KIND = { goal: 'Objective', item: 'Items to collect', key: 'Keys needed', choice: 'Choice' };

const story = {
  data: null,
  loading: null,
  // 剧情进度**按模式分开存**（用户 2026-11-21：「剧情也是 PVE/PVP/PVPS 分开的吧？不是的话应该分开」）。
  // checked/choices 永远是"当前模式"那一份的**同一个引用**（切模式见 applyStoryProgress），
  // 所以下面所有增删都直接落在该模式的存档上，别整体重设这两个变量。
  byMode: null,         // {regular|pve|pvps: {checked:Set, choices:Object}}
  progressMode: null,   // 当前挂着的模式
  checked: new Set(),   // `${storyId}:${objId}`
  choices: {},          // `${storyId}:${objId}` -> 选中的选项 value（路线选择）
  index: null,          // objId -> [{story, step, key}]，日志靠它把任务 id 对回剧情步骤
  current: null,        // 当前展开的剧情 id
  worldOffset: { x: 0, z: 0 }, // 上游剧情点整体世界坐标偏移（story-point-fixes.json 的 _offset）
  saveTimer: null,
  toastTimer: null,
};
window.__story = story; // 可视化自检用

const storyKey = (sl, step) => `${sl.id}:${step.objId}`;
// 前置抉择卡片可能出现在别的剧情页（门票 里的「是否上交箱子」属于陨落星辰）：
// 抓取时会给这种 step 标 sourceStoryId，选择要存到来源剧情名下。
const storyChoiceKey = (sl, step) => `${(step && step.sourceStoryId) || sl.id}:${step.objId}`;

/**
 * 原站用 preview_choices 让服务端按选择重新渲染整页；本地把每条组合抓成 variants。
 * 选中条件最多的那个变体（基础变体 when={} 永远兜底）。
 */
function storyVariantFor(sl) {
  let best = null;
  let bestScore = -1;
  for (const v of sl.variants || []) {
    const when = (v && v.when) || {};
    let ok = true;
    for (const [k, want] of Object.entries(when)) {
      if (story.choices[k] !== want) { ok = false; break; }
    }
    if (!ok) continue;
    const score = Object.keys(when).length;
    if (score > bestScore) { best = v; bestScore = score; }
  }
  return best;
}

function storyVisibleSteps(sl) {
  const v = storyVariantFor(sl);
  return (v && Array.isArray(v.steps) && v.steps.length) ? v.steps : (sl.steps || []);
}

function storyProgress(sl) {
  const steps = storyVisibleSteps(sl);
  const total = steps.length;
  let done = 0;
  for (const s of steps) {
    // 路线选择步骤只要选中了一个选项就算完成；普通步骤仍看勾选框。
    if (s.kind === 'choice' ? Boolean(story.choices[storyChoiceKey(sl, s)]) : story.checked.has(storyKey(sl, s))) done++;
  }
  return { done, total };
}

/** 载入剧情快照（失败就当没有，不影响地图其它功能） */
function loadStorylines() {
  if (story.data) return Promise.resolve(story.data);
  if (story.loading) return story.loading;
  story.loading = (async () => {
    try {
      const res = await fetch('data/storylines.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      story.data = await res.json();
      // 上游标记点是 SVG 像素，个别点和实际游戏坐标偏差很大（用户报的 Paradigm 航运文件
      // 偏了约 55m）。人工修正放独立文件，重新抓 storylines.json 不会把它覆盖。
      try {
        const fixRes = await fetch('data/story-point-fixes.json');
        if (fixRes.ok) {
          const fixes = await fixRes.json();
          const off = fixes && fixes._offset;
          if (off && Number.isFinite(Number(off.x)) && Number.isFinite(Number(off.z))) {
            story.worldOffset = { x: Number(off.x), z: Number(off.z) };
          }
          for (const sl of story.data.storylines || []) {
            for (const st of sl.steps || []) {
              const byMarker = fixes && fixes[st.objId];
              if (!byMarker) continue;
              for (const m of st.maps || []) {
                const f = byMarker[m.markerId];
                if (f) Object.assign(m, f);
              }
            }
          }
        }
      } catch { /* 修正文件缺失不影响剧情主数据 */ }
      // 路线分支：独立文件，避免覆盖上游抓的 storylines.json；缺失就退回默认页。
      try {
        const brRes = await fetch('data/storylines-branches.json');
        if (brRes.ok) {
          const br = await brRes.json();
          for (const sl of story.data.storylines || []) {
            if (br && br.variants && Array.isArray(br.variants[sl.id])) sl.variants = br.variants[sl.id];
          }
        }
      } catch { /* 分支文件缺失不影响默认剧情 */ }
      // 数据齐了才能建 objId -> 步骤 的索引（日志同步靠它）
      buildStoryIndex();
    } catch (e) {
      console.warn('Storyline data missing', e);
      story.data = null;
      story.index = null;
    }
    return story.data;
  })();
  return story.loading;
}

/**
 * 剧情进度的按模式存取（结构照抄任务的 quest.byMode，见 applyQuestProgress 的注释）。
 *
 * 老存档只有一份全局的 `story.checked / choices`（没有 byMode）：迁移时只放进**当前模式**，
 * 其它模式从空开始。以前试过"复制到三个模式"，结果 PVP 直接显示成 PVE 的进度
 * （用户 2026-11-22 报「主线剧情是三个模式混乱的」）—— 复制只是不丢数据，但会把模式搞乱，
 * 而模式的区分本来就是这个功能的意义。
 */
const STORY_MODES = ['regular', 'pve', 'pvps'];

function loadStoryByMode(cfg, activeMode) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const raw = c.byMode && typeof c.byMode === 'object' ? c.byMode : null;
  const hasMode = raw && STORY_MODES.some((k) => raw[k] && typeof raw[k] === 'object');
  const active = STORY_MODES.includes(normMode(activeMode)) ? normMode(activeMode) : 'pve';
  const out = {};
  for (const k of STORY_MODES) {
    // 老存档：全局那一份只给"当时在用的模式"，别的模式空着
    const src = hasMode ? (raw[k] || {}) : (k === active ? c : {});
    out[k] = {
      checked: new Set(Array.isArray(src.checked) ? src.checked : []),
      choices: (src.choices && typeof src.choices === 'object' && !Array.isArray(src.choices))
        ? { ...src.choices } : {},
    };
  }
  return out;
}

function applyStoryProgress(mode) {
  const m = normMode(mode);
  if (!story.byMode) story.byMode = loadStoryByMode((state.cfg && state.cfg.story) || {}, m);
  const b = story.byMode[m] || (story.byMode[m] = { checked: new Set(), choices: {} });
  story.progressMode = m;
  story.checked = b.checked;      // 同一个引用：增删直接落在该模式的存档上
  story.choices = b.choices;
  return m;
}

function serializeStoryByMode(byMode) {
  const out = {};
  for (const k of STORY_MODES) {
    const b = byMode && byMode[k];
    out[k] = {
      checked: b ? [...b.checked] : [],
      choices: b ? { ...b.choices } : {},
    };
  }
  return out;
}

/**
 * objId -> 剧情步骤的索引：日志里只有任务 id，靠它找回"这是哪条剧情的第几步"。
 * 分支选择那种 `choice:xxx` 手写 objId 不是任务 id，跳过。
 */
function buildStoryIndex() {
  const index = new Map();
  for (const sl of (story.data && story.data.storylines) || []) {
    for (const step of sl.steps || []) {
      const id = String(step.objId || '');
      if (!/^[0-9a-f]{24}$/i.test(id)) continue;
      if (!index.has(id)) index.set(id, []);
      index.get(id).push({ story: sl, step, key: storyKey(sl, step) });
    }
  }
  story.index = index;
  return index;
}

function saveStoryCfg() {
  clearTimeout(story.saveTimer);
  story.saveTimer = setTimeout(() => {
    api.setConfig({
      story: {
        byMode: serializeStoryByMode(story.byMode),
        // 老版本只读这两个字段（当前模式的镜像），留着不费事，也方便回退
        checked: [...story.checked],
        choices: { ...story.choices },
      },
    }).catch(() => {});
  }, 400);
}

/**
 * 顶部横栏提示（用户 2026-11-30）：比 storyToast 更显眼，且能停久一点。
 * 点一下关掉，6 秒后自动收起。
 */
function showQuestNotice(text) {
  const el = $('#quest-notice');
  if (!el) { storyToast(text); return; }
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(showQuestNotice._timer);
  showQuestNotice._timer = setTimeout(() => el.classList.add('hidden'), 6000);
}
$('#quest-notice')?.addEventListener('click', () => $('#quest-notice')?.classList.add('hidden'));

function storyToast(text) {
  const el = $('#story-toast');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(story.toastTimer);
  story.toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

/** 数据里的相对路径（storyline-icons/…、storyline-images/…）-> app:// 协议 */
const storyAsset = (p) => {
  const s = String(p == null ? '' : p);
  if (!s) return '';
  return /^(?:app:|https?:|data:)/i.test(s) ? s : `data/${s}`;
};

/** 塞进单引号 HTML 属性里的 JSON（escapeHtml 不转单引号，标题里有一个就会把属性截断） */
const storyAttrJson = (v) => escapeHtml(JSON.stringify(v)).replace(/'/g, '&#39;');

function storyIconHtml(sl) {
  // 图标是构建期下到 data/storyline-icons 的 webp。缺图时 img 会被摘掉，
  // 只剩深色方块占位（CSP 禁内联事件，所以 error 监听在 JS 里绑）。
  return `<span class="story-ico"><img src="data/${escapeHtml(sl.icon)}" alt=""></span>`;
}

function renderStoryList() {
  const box = $('#story-list');
  const count = $('#story-count');
  if (!box) return;
  const list = (story.data && story.data.storylines) || [];
  if (count) count.textContent = list.length ? `${list.length} storylines` : '';
  if (!list.length) {
    box.innerHTML = '<div class="story-empty">Storyline data is missing (data/storylines.json).</div>';
    return;
  }
  box.innerHTML = list.map((sl) => {
    const { done, total } = storyProgress(sl);
    const pct = total ? Math.round((done / total) * 100) : 0;
    return `<button type="button" class="story-card${total && done === total ? ' done' : ''}" data-story="${escapeHtml(sl.id)}">
      ${storyIconHtml(sl)}
      <span class="story-main">
        <span class="story-name">${escapeHtml(sl.name)}</span>
        <span class="story-bar"><i style="width:${pct}%"></i></span>
      </span>
      <span class="story-num"><b>${done}</b> / ${total}</span>
    </button>`;
  }).join('');
  // 图标加载失败就摘掉 img，只留深色方块（别在列表里留一排破图）
  for (const img of box.querySelectorAll('.story-ico img')) {
    img.addEventListener('error', () => img.remove());
  }
  for (const b of box.querySelectorAll('.story-card')) {
    b.addEventListener('click', () => openStory(b.getAttribute('data-story')));
  }
}

function renderStorySteps(sl) {
  const box = $('#story-steps');
  const prog = $('#story-detail-progress');
  if (!box) return;
  const { done, total } = storyProgress(sl);
  if (prog) prog.textContent = `${done} / ${total}`;

  const visibleSteps = storyVisibleSteps(sl);
  box.innerHTML = visibleSteps.map((s, visibleIndex) => {
    const on = story.checked.has(storyKey(sl, s));
    const badge = STORY_KIND[s.kind] || '';
    const items = (s.items || []).length
      ? `<div class="story-items">${s.items.map((i) => `<span class="story-item">${escapeHtml(i.name)}${i.count ? ` × ${i.count}` : ''}</span>`).join('')}</div>`
      : '';
    // 路线选择：和原站一样是按钮，点一下选中/取消；选择结果存 settings.story.choices。
    const choiceKey = storyChoiceKey(sl, s);
    const chosen = story.choices[choiceKey] || '';
    const opts = (s.options || []).length
      ? `<div class="story-opts">${s.options.map((o) => `<button type="button" class="story-opt${chosen === o.value ? ' on' : ''}" data-choice="${escapeHtml(s.objId)}" data-source-story="${escapeHtml(s.sourceStoryId || '')}" data-value="${escapeHtml(o.value)}"><b>${escapeHtml(o.title)}</b>${o.desc ? `<span>${escapeHtml(o.desc)}</span>` : ''}</button>`).join('')}</div>`
      : '';
    // 攻略正文：guideHtml 是**构建期白名单清洗过**的富文本（只留 p/br/strong/em/ul/li/img，
    // 属性全剥），所以这里可以安全 innerHTML；图片路径换成 app:// 协议，并挂上放大用的 data-shot。
    const shots = (s.images || []).map(storyAsset);
    const guide = s.guideHtml
      ? `<div class="story-guide rich">${s.guideHtml.replace(/<img src="([^"]+)"/g, (m, p) => `<img src="${storyAsset(p)}" alt="" loading="lazy" data-shot="${escapeHtml(p)}"`)}</div>`
      : (s.guide ? `<div class="story-guide">${escapeHtml(s.guide)}</div>` : '');
    // 地图按钮：坐标是上游标记点的像素坐标 + 图幅像素，除一下就是归一化坐标 ——
    // 渲染层再 unproject 成世界坐标，就能精确落到我们的底图上（实测误差 ~1.4% 图宽）。
    const maps = (s.maps && s.maps.length) ? s.maps : (s.map ? [s.map] : []);
    // 同一步骤可能有多个刷新点（同一件物品刷在好几处，最多 7 个），也可能跨好几张图。
    // 用户 2026-11-20："直接显示全部的刷新点，而不是一个点一个定位" ——
    // 所以**按地图分组**：一张图一个按钮，点一次把这图上的点全画出来。
    const mapGroups = storyPointGroups(maps);
    const jump = mapGroups.map(([mapId, group], gi) => {
      const points = group.map((m) => ({
        x: m.x, y: m.y, w: m.w, h: m.h, floor: m.floor,
        worldX: m.worldX, worldY: m.worldY, worldZ: m.worldZ,
      }));
      const payload = { mapId, name: group[0].mapName, title: s.title, points };
      const place = mapGroups.length > 1 ? `Find on map ${gi + 1}` : 'Find on map';
      const label = points.length > 1 ? `${place} (${points.length} spots)` : place;
      const floors = [...new Set(group.map((m) => m.floor).filter(Boolean))].join(', ');
      const tip = `${group[0].mapName || ''}${floors ? ` · ${floors}` : ''}${points.length > 1 ? ` · ${points.length} spots` : ''}`;
      return `<button type="button" class="story-jump" data-jump='${storyAttrJson(payload)}' title="${escapeHtml(tip || 'Find on map')}">${label}</button>`;
    }).join('');
    return `<div class="story-step${on ? ' done' : ''}${s.kind === 'choice' ? ' choice' : ''}" data-pos="${visibleIndex}" data-shots='${storyAttrJson(shots)}'>
      <label class="story-check" title="Check = done">
        <input type="checkbox" data-obj="${escapeHtml(storyKey(sl, s))}"${on ? ' checked' : ''}>
        <span>${visibleIndex + 1}</span>
      </label>
      <div class="story-body">
        <div class="story-step-title">${escapeHtml(s.title)}${badge ? `<span class="story-kind">${badge}</span>` : ''}${jump}</div>
        ${guide}
        ${items}${opts}
      </div>
    </div>`;
  }).join('');

  /**
   * 勾选/取消勾选后的**级联**（用户 2026-11-20）：
   *   「序号高的点击了完成，那么前面的也要自动完成；前面的取消完成，那么后面的也要取消」。
   * 举例：塔科夫之旅的「使用对讲机联系港口守军」(18) 勾上，
   *       「想办法与港口终点站的守军联系」(17)、「找到港口终点站的入口」(16) 一起勾上；
   *       反过来取消 17，18 也跟着取消。
   *
   * 顺序按**界面上看到的顺序**（visibleSteps，含分支变体），不是原始 index ——
   * 分支会把某些步骤藏起来，拿 index 比大小会跳过用户眼前那几行。
   * 路线选择步骤的完成态由选项决定（见 storyProgress），这里照样跟着勾/取消，
   * 只是进度分子仍按选项算 —— 和用户手点那个勾选框的既有行为一致。
   */
  const applyCascade = (pos, on) => {
    for (const i of storyCascadeTargets(visibleSteps.length, pos, on)) {
      const k = storyKey(sl, visibleSteps[i]);
      if (on) story.checked.add(k); else story.checked.delete(k);
    }
  };

  /** 把 story.checked 的结果刷回每一行（级联会一次改好几行，别只改被点的那一行） */
  const repaintSteps = () => {
    for (const row of box.querySelectorAll('.story-step')) {
      const pos = Number(row.getAttribute('data-pos'));
      const step = visibleSteps[pos];
      if (!step) continue;
      const isOn = story.checked.has(storyKey(sl, step));
      const input = row.querySelector('input[data-obj]');
      if (input) input.checked = isOn;
      row.classList.toggle('done', isOn);
    }
    const p = storyProgress(sl);
    if (prog) prog.textContent = `${p.done} / ${p.total}`;
  };

  for (const cb of box.querySelectorAll('input[data-obj]')) {
    cb.addEventListener('change', () => {
      const key = cb.getAttribute('data-obj');
      const pos = Number(cb.closest('.story-step')?.getAttribute('data-pos'));
      if (cb.checked) story.checked.add(key); else story.checked.delete(key);
      applyCascade(pos, cb.checked);
      repaintSteps();
      saveStoryCfg();
    });
  }
  // 路线选择按钮：点选/取消，存盘；同一组只保留一个选中值。
  for (const b of box.querySelectorAll('.story-opt[data-choice]')) {
    b.addEventListener('click', () => {
      const key = `${b.getAttribute('data-source-story') || sl.id}:${b.getAttribute('data-choice')}`;
      const value = b.getAttribute('data-value') || '';
      if (!value) return;
      if (story.choices[key] === value) delete story.choices[key];
      else story.choices[key] = value;
      const group = b.closest('.story-opts');
      if (group) {
        for (const x of group.querySelectorAll('.story-opt')) {
          x.classList.toggle('on', story.choices[key] === x.getAttribute('data-value'));
        }
      }
      saveStoryCfg();
      // 选择可能改变后续步骤（门票 24 -> 53/60 步），立刻按新变体重画。
      renderStorySteps(sl);
    });
  }
  for (const b of box.querySelectorAll('.story-jump')) {
    b.addEventListener('click', () => {
      let ds = null;
      try { ds = JSON.parse(b.getAttribute('data-jump') || 'null'); } catch { ds = null; }
      if (ds) jumpToStoryMap(ds);
    });
  }
  // 攻略截图：点一下放大（图都在本机 data/ 下，离线也能看）
  for (const img of box.querySelectorAll('.story-guide img')) {
    img.addEventListener('click', () => {
      const row = img.closest('.story-step');
      let list = [];
      try { list = JSON.parse(row?.getAttribute('data-shots') || '[]'); } catch { list = []; }
      const src = img.getAttribute('src');
      const i = list.indexOf(src);
      storyShowShot(list.length ? list : [src], i >= 0 ? i : 0);
    });
    // 缺图时别留破图（构建期没下到这个文件 / 用户删了 data）
    img.addEventListener('error', () => img.classList.add('missing'));
  }
}

// ---------------------------------------------------------------- 截图放大
const shot = { list: [], index: 0 };

function storyShowShot(list, index) {
  const dlg = $('#story-shot-dialog');
  const img = $('#story-shot-img');
  if (!dlg || !img) return;
  shot.list = Array.isArray(list) && list.length ? list : [];
  shot.index = Math.max(0, Math.min(shot.list.length - 1, index || 0));
  if (!shot.list.length) return;
  img.src = shot.list[shot.index];
  const num = $('#story-shot-num');
  if (num) num.textContent = shot.list.length > 1 ? `${shot.index + 1} / ${shot.list.length}` : '';
  const prev = $('#story-shot-prev');
  const next = $('#story-shot-next');
  if (prev) prev.disabled = shot.list.length < 2;
  if (next) next.disabled = shot.list.length < 2;
  if (!dlg.open) dlg.showModal();
}

function storyShotStep(delta) {
  if (shot.list.length < 2) return;
  shot.index = (shot.index + delta + shot.list.length) % shot.list.length;
  storyShowShot(shot.list, shot.index);
}

function openStory(id) {
  const sl = ((story.data && story.data.storylines) || []).find((x) => x.id === id);
  if (!sl) return;
  story.current = id;
  $('#story-list').classList.add('hidden');
  $('#story-detail').classList.remove('hidden');
  $('#story-detail-title').textContent = sl.name;
  renderStorySteps(sl);
}

function storyShowList() {
  story.current = null;
  $('#story-detail').classList.add('hidden');
  $('#story-list').classList.remove('hidden');
  renderStoryList(); // 进度可能变了，回来重新算一遍
}

async function storyOpen() {
  const dlg = $('#story-dialog');
  if (!dlg) return;
  if (!story.data) {
    $('#story-list').innerHTML = '<div class="story-empty">Loading storyline data…</div>';
    dlg.showModal();
    await loadStorylines();
  }
  storyShowList();
  if (!dlg.open) dlg.showModal();
}

function storyClose() {
  const dlg = $('#story-dialog');
  if (dlg && dlg.open) dlg.close();
}

/**
 * 跳到剧情步骤对应的地图**并精确落点**。
 *
 * 坐标怎么来的：上游 eftarkov 的标记点给了 `data-marker-x/y` 和 `data-map-width/height`，
 * x/w、y/h 就是归一化坐标（0~1）。这不是猜的 —— 拿两边 36 个相同任务的点位比过，
 * 归一化空间基本重合（平均偏差 1.4% 图宽，最大偏差来自两边取点方式不同）。
 * 所以流程是：归一化 -> 我们的地图像素 -> unproject 成世界坐标 -> focusWorld + 图钉。
 *
 * 切图是异步的（主进程广播 -> 渲染层 loadMapDetail），所以先把落点存进
 * pendingStoryPin，等 state.detail 换成目标图后再应用；同图跳转则立刻应用。
 */
let pendingStoryPin = null;

function jumpToStoryMap(ds) {
  if (!ds || !ds.mapId) return;
  // 一个按钮可能带好几个点（同一件物品的多个刷新点）—— 全部收集起来一次画完
  const raw = Array.isArray(ds.points) && ds.points.length ? ds.points : [ds];
  const points = [];
  for (const p of raw) {
    const w = Number(p.w);
    const h = Number(p.h);
    const x = Number(p.x);
    const y = Number(p.y);
    const hasWorld = Number.isFinite(Number(p.worldX)) && Number.isFinite(Number(p.worldZ));
    const ok = Number.isFinite(x) && Number.isFinite(y) && w > 0 && h > 0;
    if (!hasWorld && !ok) continue;
    points.push({
      u: ok ? x / w : null,
      v: ok ? y / h : null,
      floor: p.floor || null,
      worldX: p.worldX, worldY: p.worldY, worldZ: p.worldZ,
    });
  }
  storyClose();
  pendingStoryPin = points.length ? { mapId: ds.mapId, label: ds.title || '', points } : null;
  api.selectMap({ id: ds.mapId });
  // 同一张图不会重新加载 -> 直接应用；跨图则由 applyPendingStoryPin 在图装好后接手
  applyPendingStoryPin();
  if (!points.length) storyToast('This step has no exact spot; switched to its map');
}

/** 图装好了才落点（否则拿不到投影/像素范围，会算出一个荒唐的坐标） */
function applyPendingStoryPin() {
  if (!pendingStoryPin) return;
  const pin = pendingStoryPin;
  if (!state.detail || state.detail.id !== pin.mapId) return;
  const pb = view.px;
  if (!pb || !(pb.width > 0) || !(pb.height > 0)) {
    // 窗口刚还原 / 图还在解码：下一帧再试，别把落点丢了
    pin.tries = (pin.tries || 0) + 1;
    if (pin.tries <= 20) requestAnimationFrame(applyPendingStoryPin);
    else pendingStoryPin = null;
    return;
  }
  const proj = makeProjection(state.detail);
  const out = [];
  for (const p of pin.points || []) {
    // 人工修正过 / 已换算过的世界坐标直接用，别再走 SVG 像素反投影（上游标记点本身偏了）
    if (Number.isFinite(Number(p.worldX)) && Number.isFinite(Number(p.worldZ))) {
      out.push({ x: Number(p.worldX), z: Number(p.worldZ), label: pin.label });
      continue;
    }
    if (!Number.isFinite(p.u) || !Number.isFinite(p.v)) continue;
    const world = proj.unproject(pb.minX + p.u * pb.width, pb.minY + p.v * pb.height);
    if (!Number.isFinite(world.x) || !Number.isFinite(world.z)) continue;
    // 没换算过的点仍按老规矩加全局偏移（story-point-fixes 的 _offset，现在通常是 0）
    out.push({ x: world.x + story.worldOffset.x, z: world.z + story.worldOffset.z, label: pin.label });
  }
  pendingStoryPin = null;
  if (!out.length) return;
  view.setStoryPin(out);
  // 多个点时聚焦到它们的中心，并按包围盒放大视野 —— 否则几个点全在屏幕外
  const cx = out.reduce((s, p) => s + p.x, 0) / out.length;
  const cz = out.reduce((s, p) => s + p.z, 0) / out.length;
  let span = 0;
  if (out.length > 1) {
    const xs = out.map((p) => p.x), zs = out.map((p) => p.z);
    span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs)) * 1.8 + 60;
  }
  focusWorld(cx, cz, span || undefined);
  storyToast(out.length > 1
    ? `Marked ${out.length} spots on the map: ${pin.label}`
    : `Marked on the map: ${pin.label}`);
}

function initStories() {
  const cfg = (state.cfg && state.cfg.story) || {};
  story.byMode = loadStoryByMode(cfg, state.gameMode);
  applyStoryProgress(state.gameMode);
  if (story.data) buildStoryIndex();   // 数据已经加载过就先建索引

  const open = $('#story-open');
  // The storyline guide only exists in Chinese, so the English site has no Story button:
  // skip the wiring and the ~600 KB prefetch below.
  if (!open) return;
  open.addEventListener('click', storyOpen);
  // 清空**本模式**的剧情进度（用户 2026-11-22）：老存档那份全局进度迁移时进了当前模式，
  // 想换个模式重来就得有地方清。勾错了也用它。
  const reset = $('#story-reset');
  if (reset) {
    reset.addEventListener('click', () => {
      const mode = story.progressMode || normMode(state.gameMode);
      const label = mode === 'regular' ? 'PVP' : mode === 'pvps' ? 'PVPS' : 'PVE';
      const n = story.checked.size;
      const c = Object.keys(story.choices).length;
      if (!n && !c) return;
      if (!confirm(`Clear ${label} storyline progress? (${n} checked steps${c ? ` + ${c} route choices` : ''}; other modes are not affected)`)) return;
      story.checked.clear();                       // 指向 byMode[mode].checked 的同一个引用
      for (const k of Object.keys(story.choices)) delete story.choices[k];
      saveStoryCfg();
      renderStoryList();
      storyToast(`Cleared ${label} storyline progress`);
    });
  }
  const close = $('#story-close');
  if (close) close.addEventListener('click', storyClose);
  const back = $('#story-back');
  if (back) back.addEventListener('click', storyShowList);
  const dlg = $('#story-dialog');
  // Esc 关掉时退回列表，下次打开不会停在上次的详情页
  if (dlg) dlg.addEventListener('cancel', (e) => { e.preventDefault(); storyClose(); storyShowList(); });
  if (dlg) dlg.addEventListener('close', storyShowList);

  // 截图放大框
  const sd = $('#story-shot-dialog');
  if (sd) {
    const closeShot = $('#story-shot-close');
    if (closeShot) closeShot.addEventListener('click', () => sd.close());
    const prev = $('#story-shot-prev');
    const next = $('#story-shot-next');
    if (prev) prev.addEventListener('click', () => storyShotStep(-1));
    if (next) next.addEventListener('click', () => storyShotStep(1));
    sd.addEventListener('click', (e) => { if (e.target === sd) sd.close(); });
    sd.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') { e.preventDefault(); storyShotStep(-1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); storyShotStep(1); }
    });
  }

  loadStorylines(); // 预取，点按钮时不用等
}

/** 载入任务攻略快照（data/task-guides.json，构建期抓取；失败就当作没有攻略，不影响地图） */
function ensureGuideData() {
  if (quest.guides) return Promise.resolve(quest.guides);
  if (quest.guidesLoading) return quest.guidesLoading;
  quest.guidesLoading = (async () => {
    try {
      const res = await fetch('data/task-guides.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const dump = await res.json();
      quest.guides = dump.guides || {};
      quest.guideMeta = { fetchedAt: dump.fetchedAt || null, siteName: dump.siteName || 'Chinese Tarkov wiki', siteUrl: dump.siteUrl || 'https://www.eftarkov.com' };
    } catch (e) {
      console.warn('Quest guide data missing', e);
      quest.guides = {};
    }
    return quest.guides;
  })();
  return quest.guidesLoading;
}

function guideOf(taskId) {
  return (quest.guides && quest.guides[taskId]) || null;
}

/**
 * 载入轻量价格索引（data/price-index.json，fetch-economy 产出）。
 * 主窗口不读 8MB 的 economy-dump —— 这里只为了给任务卡算个总价。
 */
function ensurePriceIndex() {
  if (quest.priceIndex) return Promise.resolve(quest.priceIndex);
  if (quest.priceIndexLoading) return quest.priceIndexLoading;
  quest.priceIndexLoading = (async () => {
    try {
      const res = await fetch('data/price-index.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      quest.priceIndex = await res.json();
    } catch (e) {
      console.warn('Price index missing', e);
      quest.priceIndex = { data: {} };
    }
    return quest.priceIndex;
  })();
  return quest.priceIndexLoading;
}

const fmtRub = (n) => (n == null ? '—' : Math.round(n).toLocaleString('en-US') + ' ₽');

/**
 * 「任务要交的物资值多少钱」：拿 wiki 任务页里的物品需求（物品 id + 数量）乘当前价。
 * PVP/PVE/PVPS 用同一个生效模式（日志判定或设置里锁定），所以数字和资料库里看到的一致。
 */
function questValueHtml(guide) {
  const idx = quest.priceIndex && quest.priceIndex.data;
  const reqs = (guide && guide.itemRequirements) || [];
  if (!idx || !reqs.length) return '';
  // price-index 一行 9 个数：[PVP 当前/24h均价/商人收购] [PVE …] [PVPS …]（tools/fetch-economy.js 产出）。
  // 旧快照只有前 6 个（没有 PVPS），那种情况退回 PVP，别让赛季模式显示成"全都没有跳蚤价"。
  // 认不出模式时按**默认 PVE**（3）取价，和 main.js 的 DEFAULT_MODE 保持一致。
  const OFF = { regular: 0, pve: 3, pvps: 6 };
  const off = OFF[state.gameMode] ?? 3;
  const pick = (rec) => {
    if (!rec) return null;
    const o = off + 2 >= rec.length ? 0 : off;
    return rec[o] ?? rec[o + 1] ?? rec[o + 2] ?? null;
  };
  const lines = [];
  let total = 0;
  let counted = 0;
  let unknown = 0;
  for (const r of reqs) {
    if (!r.itemId) continue;
    const unit = pick(idx[r.itemId]);
    const cnt = Number(r.count) || 1;
    const name = r.name ? String(r.name).replace(/\s*[Xx×]\s*\d+$/, '') : questItemName(r.itemId);
    if (unit == null) { unknown++; lines.push(`<div class="row qv-line">${escapeHtml(name)} ×${cnt} · <span class="qv-na">no flea price</span></div>`); continue; }
    total += unit * cnt;
    counted++;
    lines.push(`<div class="row qv-line">${escapeHtml(name)} ×${cnt} · <b>${fmtRub(unit * cnt)}</b></div>`);
  }
  if (!counted && !unknown) return '';
  const head = counted
    ? `${counted} items · about <b>${fmtRub(total)}</b> (${modeLabel(state.gameMode)} prices now)`
    : 'Required items (none have a flea price)';
  const tail = unknown && counted ? ` · ${unknown} more without a flea price not counted` : '';
  return `<div class="qg-block qv-block"><div class="qg-title">Value of required items</div><div class="row qv-head">${head}${tail}</div>${lines.join('')}</div>`;
}

/**
 * Guide block. The Chinese wiki walkthrough text isn't carried over (see tools/translate-data.mjs);
 * what's left is language-independent: trader loyalty hints and the guide screenshots.
 * The full walkthrough is one click away on the English wiki (the card's "Wiki" button).
 */
function questGuideHtml(guide) {
  if (!guide) return '';
  const parts = [];
  if (guide.hints && guide.hints.length) {
    parts.push(`<div class="qg-hint"><b>Unlock</b> ${escapeHtml(guide.hints.join('; '))}</div>`);
  }
  if (guide.shots && guide.shots.length) {
    const imgs = guide.shots.map((id) => `<img data-shot="${escapeHtml(id)}" alt="">`).join('');
    parts.push(`<div class="qg-block"><div class="qg-title">Guide screenshots</div><div class="qg-rich qg-shots">${imgs}</div></div>`);
  }
  if (!parts.length) return '';
  // 攻略内容整体套一个可滚动容器：卡片本身高度可控，关闭/操作按钮永远在视口里
  return `<div class="qg-wrap">${parts.join('\n')}</div>`;
}

/** 攻略里的地图深链 / 物品链接 / 截图：接上本软件自己的能力 */
function wireGuideContent(card) {
  for (const img of card.querySelectorAll('.qg-rich img[data-shot]')) {
    const name = img.getAttribute('data-shot');
    img.loading = 'lazy';
    img.src = `data/task-shots/${name}.webp`;
    img.addEventListener('click', () => openShotViewer(`task-shots/${name}.webp`, 'Guide screenshot'));
    img.addEventListener('error', () => { img.style.display = 'none'; });
  }
  for (const a of card.querySelectorAll('.qg-rich a[data-map]')) {
    // 用户 2026-11-15："跳转功能也别留，图钉也别留，这没用！"
    // 这条是攻略正文从 Wiki 带过来的 `<a data-map>📍在地图上查看</a>`（不是我们画的按钮，
    // 所以前两次按「在地图上查看」搜源码都搜不到）。整条删掉，并把包着它的「【】」一起收掉。
    const prev = a.previousSibling;
    const next = a.nextSibling;
    if (prev && prev.nodeType === 3) prev.nodeValue = String(prev.nodeValue).replace(/【\s*$/, '');
    if (next && next.nodeType === 3) next.nodeValue = String(next.nodeValue).replace(/^\s*】/, '');
    a.remove();
  }
  for (const a of card.querySelectorAll('.qg-rich a[data-item]')) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const id = a.getAttribute('data-item');
      if (api.openLibrary) api.openLibrary({ tab: 'items', id });
      else api.openExternal(`https://www.eftarkov.com/item/${id}`);
    });
  }
  for (const a of card.querySelectorAll('.qg-rich a[data-task]')) {
    a.addEventListener('click', (e) => { e.preventDefault(); focusQuest(a.getAttribute('data-task')); });
  }
  for (const a of card.querySelectorAll('.qg-rich a[href^="http"]')) {
    a.addEventListener('click', (e) => { e.preventDefault(); api.openExternal(a.getAttribute('href')); });
  }
}

function saveQuestCfg() {
  clearTimeout(quest.saveTimer);
  quest.saveTimer = setTimeout(() => {
    // 进度（checked / done / doneSkip / ignored）按模式分开存：三份一起写。
    // **必须三份都带上** —— 主进程 config:set 对 quests 是整体替换（浅合并），
    // 只传当前模式会把另外两个模式的存档抹掉。
    const byMode = serializeByMode(quest.byMode);
    api.setConfig({
      quests: {
        byMode,
        hiddenObjectives: [...quest.hiddenObjectives],
        open: quest.ui.open !== false,
        mapOnly: quest.ui.mapOnly !== false,
        locationOnly: quest.ui.locationOnly !== false,
        // 关键：必须带上 filtersRev。主进程 config:set 对 quests 是整体替换，
        // 少写这个键 -> 下次启动 migrateQuestFilters 认为还是老存档，把三个筛选又拨回出厂值。
        filtersRev: 2,
        showKill: Boolean(quest.ui.showKill),
        taskColors: quest.ui.taskColors === true,
        logSync: quest.ui.logSync !== false,
        // 按商人分组（默认开）：关掉就是一张平铺的大列表，行上会补商人名
        groupByTrader: quest.ui.groupBy !== 'none',
        groupBy: quest.ui.groupBy || 'trader',
        profileByMode: quest.ui.profileByMode || {},
        checkedOnly: Boolean(quest.ui.checkedOnly),
        showDone: Boolean(quest.ui.showDone),
        trader: quest.ui.trader || '',
        levelMax: Number(quest.ui.levelMax) || 0,
        opacity: Number(quest.ui.opacity) || 0.18,
        // 底栏「本图要带」的收起/展开（记住上次的选择）
        carryOpen: quest.ui.carryOpen !== false,
        // 任务线：展开的线 + 视图偏好（进度在 byMode 里，见上）
        showIgnored: Boolean(quest.ui.showIgnored),
        lineExpanded: [...questLine.expanded],
        lineAutoHide: questLine.autoHide !== false,
        lineSingle: Boolean(questLine.showSingle),
        lineView: questLine.view === 'graph' ? 'graph' : 'list',
      },
    }).catch(() => {});
  }, 400);
}

function currentMapId() {
  return state.detail ? state.detail.id : null;
}

/** 当前地图上、已勾选、有地点可画的任务 -> 交给渲染层
 *  注意：这里刻意不受侧边栏的搜索/筛选影响 —— 地图上永远显示"你勾选的全部"，
 *  否则一搜索就会把地图上的标记也一起搜没，很容易以为勾选丢了。
 *  队友勾选的任务也一起画（房间共享）：**同一个任务两人都勾了只画一次**，
 *  鼠标悬停在标记上能看到是谁勾的。 */
/** 同一张图多个已勾选任务的颜色盘（深色主题下都能分清） */
const QUEST_TASK_COLORS = [
  '#22d3ee', '#f59e0b', '#a78bfa', '#34d399', '#f472b6', '#60a5fa',
  '#facc15', '#fb7185', '#2dd4bf', '#c084fc', '#4ade80', '#f97316',
];

function syncQuestLayer() {
  const mapId = currentMapId();
  if (!mapId || !quest.dump) {
    quest.taskColors = new Map();
    quest.colorCoded = false;
    syncQuestColorStrips();
    view.setQuests([]);
    return 0;
  }
  const ownersOf = new Map();
  for (const id of quest.checked) ownersOf.set(id, new Set(['']));

  const items = [];
  for (const task of quest.dump.tasks || []) {
    const owners = ownersOf.get(task.id);
    if (!owners) continue;
    const loc = taskLocation(task, mapId, { showKill: quest.ui.showKill, hiddenObjectives: quest.hiddenObjectives });
    if (!loc.zones.length && !loc.spots.length) continue;
    const tr = quest.tradersById.get(task.trader);
    const peers = [...owners].filter(Boolean);
    items.push({
      id: task.id,
      label: `${task.name}${tr ? ` · ${tr.name}` : ''}`,
      zones: loc.zones,
      spots: loc.spots,
      mine: owners.has(''),
      peers,
    });
    if (items.length >= MAX_DRAWN_TASKS) break;
  }
  // 同一张图有 2 个以上已勾选、有地点的任务才分色；只有一个就保持原来的橙色，
  // 免得用户看到"只有一个任务却突然变色"。
  quest.taskColors = new Map();
  quest.colorCoded = quest.ui.taskColors === true && items.length >= 2;
  if (quest.colorCoded) {
    items.forEach((it, i) => {
      it.color = QUEST_TASK_COLORS[i % QUEST_TASK_COLORS.length];
      quest.taskColors.set(it.id, it.color);
    });
  }
  view.setQuests(items);
  syncQuestColorStrips();
  return items.length;
}

/** 把颜色同步到已经画出来的任务行右侧条带（勾选后不整表重画也要立刻变色） */
function syncQuestColorStrips() {
  for (const row of document.querySelectorAll('.quest-row')) {
    const strip = row.querySelector('.quest-row-color');
    if (!strip) continue;
    const color = quest.colorCoded ? quest.taskColors.get(row.dataset.taskId) : null;
    if (color) {
      strip.style.background = color;
      strip.classList.add('show');
      strip.title = 'This quest\'s color on the map';
    } else {
      strip.classList.remove('show');
      strip.style.background = '';
      strip.removeAttribute('title');
    }
  }
}

/** 重画侧边栏 + 同步地图图层 */
/**
 * 重画任务面板。
 *
 * `listOnly: true` = **只更新列表**（搜索框用）。搜索词不影响地图标记、图例、地图下拉里的
 * 勾选数、底栏「本图要带」，所以这四样一律跳过 —— `syncQuestLayer()` 要遍历全部 559 个任务
 * 重算地点（`taskLocation()` 是几何计算），是这一整段里最贵的一步。
 * 用户报"搜索逻辑会导致卡顿"，实测（历史探针）勾选/切筛选一次 refreshQuests 就要 95ms，
 * 而搜索只需要重画那 560 行列表。
 */
/**
 * 勾选/取消勾选后只更新本组标题的「✓N / total」。
 *
 * 用户 2026-11-15："一点击勾选，任务栏就会跳动一下，不要这样"。
 * 原来勾一下就是 refreshQuests() 整表重建（560 行 innerHTML 全拆全建），
 * 滚动位置、sticky 标题、行高都会抖一下。普通勾选只影响这几个地方，没必要重建。
 */
function updateQuestGroupCount(row) {
  const sec = row && row.closest ? row.closest('.quest-trader-group') : null;
  if (!sec) return;
  const el = sec.querySelector('.quest-trader-count');
  if (!el) return;
  const rows = [...sec.querySelectorAll('.quest-row')];
  const total = rows.length;
  const checked = rows.filter((r) => quest.checked.has(String(r.dataset.taskId))).length;
  el.innerHTML = checked
    ? `<span class="quest-trader-checked">✓${checked}</span> / ${total}`
    : String(total);
}

/** 轻量刷新状态栏的勾选数（勾选时不重算 filtered，只改数字） */
function refreshQuestStatLight() {
  const stat = $('#quest-stat');
  if (stat) stat.textContent = stat.textContent.replace(/已勾选 \d+/, `checked ${quest.checked.size}`);
}

function refreshQuests({ listOnly = false } = {}) {
  const panel = $('#quest-panel');
  const list = $('#quest-list');
  const keepScroll = list.scrollTop;
  quest.lastMapId = currentMapId();

  if (!quest.dump) {
    list.innerHTML = '<div class="quest-empty">Loading quest data…</div>';
    $('#quest-stat').textContent = 'Not loaded';
    renderQuestCarry(); // 没数据就没有"要带"清单，顺手把底栏藏掉
    return;
  }

  const tasks = quest.dump.tasks || [];
  const mapId = currentMapId();
  // 队友勾选的任务（房间共享）：筛选「队友勾选」用 ids，列表角标/展开明细用 byTask
  const filterOpts = {
    query: quest.ui.query,
    traderId: quest.ui.trader,
    mapId,
    mapOnly: quest.ui.mapOnly !== false,
    locationOnly: quest.ui.locationOnly !== false,
    checkedOnly: Boolean(quest.ui.checkedOnly),
    checked: quest.checked,
    showKill: Boolean(quest.ui.showKill),
    levelMax: Number(quest.ui.levelMax) || 0,
    // 已完成的任务默认从列表里隐掉（勾选没动，地图上照旧画）
    doneIds: questLine.done,
    showDone: Boolean(quest.ui.showDone),
    // 「不想做/失败」同理：默认隐掉，打开筛选才看得到（那是撤销的地方）
    ignoredIds: questLine.ignored,
    showIgnored: Boolean(quest.ui.showIgnored),
  };
  const filtered = filterTasks(tasks, quest.tradersById, filterOpts);
  // 列表空了但"其实只是被已完成/不想做/失败筛掉了"：得说清楚，否则用户以为任务数据丢了。
  // 注意这两个开关现在是"只看"语义（见 filterTasks 的注释），所以只在**都没开**时才提示，
  // 否则用户已经在看那份清单了，再提示"点上面的已完成就能看回来"是自相矛盾的。
  const noStatusFilter = !filterOpts.showDone && !filterOpts.showIgnored;
  // 这两个数字只为了"列表空了但其实是已完成/不想做/失败被隐藏了"那句提示。
  // 有搜索词时不光算它没用（空列表该说"没有匹配的任务"），而且要多跑两遍全量 filterTasks。
  const hiddenDoneCount = (!filterOpts.query && !filtered.length && noStatusFilter && filterOpts.doneIds.size)
    ? filterTasks(tasks, quest.tradersById, { ...filterOpts, showDone: true }).length
    : 0;
  const hiddenIgnoredCount = (!filterOpts.query && !filtered.length && noStatusFilter && filterOpts.ignoredIds.size)
    ? filterTasks(tasks, quest.tradersById, { ...filterOpts, showIgnored: true }).length
    : 0;
  let drawn;
  if (listOnly && quest.lastDrawn != null) {
    drawn = quest.lastDrawn;   // 搜索只改列表：地图那一坨一个都不重算
  } else {
    drawn = syncQuestLayer();
    quest.lastDrawn = drawn;
    renderQuestCarry(); // 底栏「本图要带」跟着勾选/取消勾选/切图一起变
    renderLegend(); // 任务/玩家图例项的数量要跟着更新（"地图上有的图例里必有"）
    renderMapSelect(); // 下拉里每张地图后面的"已勾选任务数"也要跟着变
  }

  list.innerHTML = '';
  if (!tasks.length) {
    list.innerHTML = '<div class="quest-empty">Quest data didn\'t load; try reloading the page.</div>';
  } else if (!filtered.length) {
    let hint;
    if (hiddenDoneCount || hiddenIgnoredCount) {
      const parts = [];
      if (hiddenDoneCount) parts.push(`${hiddenDoneCount} <b>completed</b>`);
      if (hiddenIgnoredCount) parts.push(`${hiddenIgnoredCount} <b>skipped / failed</b>`);
      hint = `With these filters only ${parts.join(' / ')} quests are left, and they're hidden by default.<br>Click "Completed" / "Skipped / failed" above to see that list.`;
    } else if (!noStatusFilter) {
      // 已经开着一个状态筛选，但这份清单是空的：别说"被隐藏了"，直接告诉他这份清单里没有
      const which = quest.ui.showDone && quest.ui.showIgnored ? 'Completed / Skipped / failed' : (quest.ui.showDone ? 'completed' : 'Skip / failed');
      hint = `The "${which}" list has no quests matching these filters.<br>It only shows quests marked that way; try turning off "This map" or "Has location".`;
    } else if (quest.ui.checkedOnly) {
      hint = 'No quests checked yet.<br>Turn off the "Checked" filter, search for a quest and tick its box.';
    } else {
      hint = (quest.ui.mapOnly !== false && mapId) ? 'No quests on this map match the filters.<br>Try turning off "This map" or "Has location".' : 'No matching quests; try another search.';
    }
    list.innerHTML = `<div class="quest-empty">${hint}</div>`;
  } else {
    // 不再截断行数：任务库一共 500 多条，以前只画前 400 行，
    // 关掉「本图」看全部时最后那一百个任务就永远看不见了。
    if (quest.ui.groupBy === 'none') {
      // 不分商人：全部任务平铺成一张列表，按等级/名字排（行上补商人名，否则看不出是谁给的任务）
      const flat = [...filtered].sort((a, b) => (a.level || 0) - (b.level || 0) || String(a.name).localeCompare(String(b.name), 'en'));
      const rows = document.createElement('div');
      rows.className = 'quest-rows quest-rows-flat';
      for (const t of flat) rows.appendChild(questRow(t, mapId, { showTrader: true }));
      list.appendChild(rows);
    } else if (quest.ui.groupBy === 'map') {
      // One section per map (current map first). With "This map" on, only this map's section.
      const groups = groupTasksByMap(filtered, questMapOrder(), {
        onlyMapId: quest.ui.mapOnly !== false ? mapId : null,
        firstMapId: mapId,
      });
      const frag = document.createDocumentFragment();
      for (const g of groups) frag.appendChild(questTraderSection(g, mapId, { showTrader: true }));
      list.appendChild(frag);
    } else {
      const groups = groupTasks(filtered, quest.tradersById);
      const frag = document.createDocumentFragment();
      for (const g of groups) frag.appendChild(questTraderSection(g, mapId));
      list.appendChild(frag);
    }
  }
  syncQuestColorStrips();
  list.scrollTop = keepScroll;

  // 状态栏
  const mapName = state.detail ? state.detail.name : null;
  const checkedOnMap = [...quest.checked].filter((id) => {
    const t = tasks.find((x) => x.id === id);
    return t && mapId && (t.maps || []).includes(mapId);
  }).length;
  $('#quest-stat').textContent = mapName
    ? `This map: ${filtered.length} · checked ${quest.checked.size} (${checkedOnMap} here) · drawn ${drawn}`
    : `${tasks.length} quests · checked ${quest.checked.size} (waiting for a map)`;
  // 以前这里还有一条横幅（"勾选的 N 个任务在这张图上没有位置 · 切到 XX · 另有 M 个任务
  // 公开数据里没有坐标"）。用户原话（2026-11-11）："把任务栏里面的『勾选的xx任务在这张图上
  // 没有位置  切到xxx 另有xx个任务公开数据里没有坐标』去掉"。
  // 位置信息现在只在**任务行**上（`位置在 XX` / `无坐标` 角标）+ 展开明细里的切图按钮，
  // 不再在列表底部额外挂一条常驻提示。
}

/**
 * 一个商人分组。
 * 以前商人下面还按"起始/前期/中期/后期/终局"再分一层小节 —— 用户明确要求去掉：
 * 同一个商人的任务直接平铺，按等级从小到大排（同等级按名字），
 * 想看进度就靠行上的「Lv」角标和「链N」角标，不再多一层折叠。
 */
/** Maps for "By map" grouping, in the map picker's order (plus names for any map not in it). */
function questMapOrder() {
  const out = (state.maps || []).map((m) => ({ id: m.id, name: m.name }));
  const known = new Set(out.map((m) => m.id));
  for (const [id, m] of Object.entries((quest.dump && quest.dump.maps) || {})) {
    if (!known.has(id)) out.push({ id, name: (m && m.name) || id });
  }
  return out;
}

function questTraderSection(group, mapId, rowOpts = {}) {
  const sec = document.createElement('section');
  sec.className = 'quest-trader-group';
  const collapsed = quest.collapsedTraders.has(group.trader.id);
  sec.classList.toggle('collapsed', collapsed);

  const checkedInGroup = group.tasks.filter((t) => quest.checked.has(t.id)).length;
  const head = document.createElement('div');
  head.className = 'quest-trader-head';
  head.innerHTML = `
    <span class="legend-caret">${collapsed ? '▶' : '▼'}</span>
    <span class="quest-trader-name"></span>
    <span class="quest-trader-en"></span>
    <span class="quest-trader-count"></span>`;
  head.querySelector('.quest-trader-name').textContent = group.trader.name;
  // English data: name and nickname are usually the same, so only show a different nickname
  head.querySelector('.quest-trader-en').textContent = group.trader.nickname && group.trader.nickname !== group.trader.name ? group.trader.nickname : '';
  const countEl = head.querySelector('.quest-trader-count');
  countEl.innerHTML = checkedInGroup
    ? `<span class="quest-trader-checked">✓${checkedInGroup}</span> / ${group.count}`
    : String(group.count);
  head.addEventListener('click', () => {
    const willCollapse = !quest.collapsedTraders.has(group.trader.id);
    if (willCollapse) quest.collapsedTraders.add(group.trader.id);
    else quest.collapsedTraders.delete(group.trader.id);
    sec.classList.toggle('collapsed', willCollapse);
    head.querySelector('.legend-caret').textContent = willCollapse ? '▶' : '▼';
    // 用户 2026-11-15：在某个商人组中间点折叠，内容一收，视口会落到下一个商人的
    // 任务中间。折叠后把这一组的标题对齐到任务栏顶部 —— 下面正好接下一个商人的条。
    if (willCollapse) {
      const list = $('#quest-list');
      if (list) {
        requestAnimationFrame(() => {
          // sec 不是 sticky，它的 rect 反映真实内容位置；用内容坐标算，滚动位置多深都准
          const top = sec.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
          list.scrollTop = Math.max(0, top);
        });
      }
    }
  });
  sec.appendChild(head);

  const rows = document.createElement('div');
  rows.className = 'quest-rows';
  // 整组全画：不再按总行数截断（见 refreshQuests 里的说明）
  for (const task of group.tasks) rows.appendChild(questRow(task, mapId, rowOpts));
  sec.appendChild(rows);
  return sec;
}

// Small line icons for quest badges (instead of emoji)
const ICON_KEY = '<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3M15 8l2 2"/></svg>';
const ICON_BOX = '<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><path d="M3 7l9-4 9 4-9 4Z"/><path d="M3 7v10l9 4 9-4V7M12 11v10"/></svg>';

/** 单个任务行 */
function questRow(task, mapId, opts = {}) {
  const row = document.createElement('div');
  const checked = quest.checked.has(task.id);
  row.className = 'quest-row' + (checked ? ' checked' : '');
  row.dataset.taskId = task.id;
  // 等级写到行上：验收/调试直接读 DOM 就行，不用回 dump 里按 id 反查
  // （补录层曾经让同一个 id 出现两条，反查永远只返回第一条 —— 看着像"列表没按等级排"）
  row.dataset.level = String(Number(task.level) || 0);

  // 注意：这里用 div 而不是 label —— label 会让"点任务名"变成切换勾选框，
  // 而点击任务名应该是展开目标明细、点方框才是勾选。
  const main = document.createElement('div');
  main.className = 'quest-row-main';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = checked;
  box.addEventListener('change', () => {
    setQuestChecked(task.id, box.checked);
    row.classList.toggle('checked', box.checked);
    // "By map" lists a multi-map quest under each of its maps: keep the other copies in step.
    for (const other of document.querySelectorAll(`#quest-list .quest-row[data-task-id="${task.id}"]`)) {
      if (other === row) continue;
      other.classList.toggle('checked', box.checked);
      const otherBox = other.querySelector('.quest-check-hit input');
      if (otherBox) otherBox.checked = box.checked;
      updateQuestGroupCount(other);
    }
    if (quest.ui.checkedOnly) {
      // 「只看已勾选」开着：勾掉一个它就该从列表里消失，只能重画
      refreshQuests();
    } else {
      // 普通勾选只影响：本组标题计数 / 地图任务点 / 图例计数 / 地图下拉勾选数 / 底栏要带。
      // 不重建列表 —— 用户 2026-11-15："一点击勾选，任务栏就会跳动一下，不要这样"。
      updateQuestGroupCount(row);
      syncQuestLayer();
      renderQuestCarry();
      renderLegend();
      renderMapSelect();
      refreshQuestStatLight();
    }
    saveQuestCfg();
    // 勾上 = 我正在做这个任务 -> 任务线上它前面的环节按定义已经做完了，顺手推断一次
    qlScheduleSync();
  });

  // 勾选框热区（用户 2026-11-15："判定范围大些，把勾选框下面、任务描述左边空白部分利用上"）：
  // 包一层 <label> —— 点它内部任何位置都等于点勾选框，所以下方空白和与文字之间的间隙都能用上。
  // 只包勾选框、不包任务名（包了任务名就会"点名字 = 勾选"，那是另一条明确不要的行为）。
  const checkHit = document.createElement('label');
  checkHit.className = 'quest-check-hit';
  checkHit.appendChild(box);

  const text = document.createElement('div');
  text.className = 'quest-row-text';
  const name = document.createElement('div');
  name.className = 'quest-row-name';
  name.textContent = task.name;
  name.title = `${task.name}\n${questWikiUrl(task)}`;
  const sub = document.createElement('div');
  sub.className = 'quest-row-sub';
  sub.textContent = taskSummary(task, mapId, quest.dump.maps, { showKill: quest.ui.showKill });
  const badges = document.createElement('div');
  badges.className = 'quest-row-badges';
  // 本图有没有可画的东西：没有就说清楚位置在别的图（或者公开数据里压根没坐标）
  const loc = taskLocation(task, mapId, { showKill: quest.ui.showKill });
  let locBadge = '';
  if (!loc.zones.length && !loc.spots.length) {
    const names = otherMapsWithLocation(task, mapId, { showKill: quest.ui.showKill })
      .slice(0, 2)
      .map((m) => mapNameOf(m.mapId))
      .join('/');
    locBadge = names
      ? `<span class="qbadge elsewhere" title="No location on this map; expand to switch to the right map">${escapeHtml(names)}</span>`
      : '<span class="qbadge nocord" title="The quest data has no coordinates for this quest, only text objectives">No location</span>';
    row.classList.add('no-loc');
  }
  // 「进图要带」的角标：要钥匙 / 要带物品的任务在折叠状态下也能一眼看出来（黄色）
  const bring = questBringList(task, questItemName);
  const bringBadge = bring.empty
    ? ''
    : `<span class="qbadge bring" title="Expand for what to bring: ${escapeHtml([formatBringKeys(bring.keys), bring.items.map((i) => i.name).join(', ')].filter(Boolean).join(' · '))}">${bring.keys.length ? ICON_KEY : ICON_BOX}${bring.keys.length + bring.items.length}</span>`;
  // 谁勾了这个任务：自己勾的给「我」角标，队友勾的按他的颜色给一个名字角标
  const mineChecked = quest.checked.has(task.id);
  const ownerBadge = mineChecked ? '<span class="qbadge mine" title="You checked this quest">✓</span>' : '';
  badges.innerHTML = `
    ${opts.showTrader ? `<span class="qbadge trader" title="Trader who gives this quest">${escapeHtml((quest.tradersById.get(task.trader) || {}).name || 'Other')}</span>` : ''}
    ${task.level > 0 ? `<span class="qbadge lv">Lv${task.level}</span>` : ''}
    ${task.kappa ? '<span class="qbadge kappa">Kappa</span>' : ''}
    ${!QUEST_LINE_DETACHED && questLine.done.has(task.id) ? '<span class="qbadge done" title="Marked completed in quest lines; turn off the \"Completed\" filter above to hide this row">Completed</span>' : ''}
    ${ownerBadge}
    ${bringBadge}
    ${locBadge}`;
  text.append(name, sub, badges);
  // 同一张图多个已勾选任务时，右侧「详情 / 完成」左边显示一条任务颜色。
  const colorStrip = document.createElement('span');
  colorStrip.className = 'quest-row-color';
  colorStrip.setAttribute('aria-hidden', 'true');
  // 右侧「详情」：和地图上点任务点弹出的是**同一张卡**（中文说明 / 攻略 / 截图 / 奖励 / Wiki 链接），
  // 这样不用先在地图上找到这个任务的标记也能看攻略。
  const actions = document.createElement('div');
  actions.className = 'quest-row-actions';
  const detailBtn = document.createElement('button');
  detailBtn.type = 'button';
  detailBtn.className = 'quest-detail-btn';
  detailBtn.textContent = 'Details';
  detailBtn.title = 'Open quest details: objectives, guide screenshots, required items, wiki';
  detailBtn.addEventListener('click', (e) => {
    e.stopPropagation(); // 别顺手把这一行展开/收起
    showQuestCard({ id: task.id, label: task.name }, null);
  });
  actions.appendChild(detailBtn);
  // 「已完成」就放在「详情」正下方（用户指定的位置）：
  // 挂在展开明细底部的话，一行展开后它会掉到整个块的最右下角，找不到；
  // 放这儿则不管展不展开都固定在这一行右上角。
  // 剥离态：这颗「完成」按钮整个不画（它写的就是任务线进度，摘掉任务线就没有意义了）。
  // 注意「已完成」筛选仍然照旧工作 —— done 集合还是从配置里读进来的。
  if (!QUEST_LINE_DETACHED) {
    const rowDone = qlIsDone(task.id);
    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'quest-row-done' + (rowDone ? ' on' : '');
    doneBtn.textContent = rowDone ? 'completed' : 'Done';
    doneBtn.title = rowDone
      ? 'Click to undo: un-completes this step in quest lines'
      : 'Mark completed: ticks this step in quest lines and hides it from the quest list';
    doneBtn.addEventListener('click', (e) => {
      e.stopPropagation(); // 别顺手把这一行展开/收起
      const want = !qlIsDone(task.id);
      const at = centerOf(doneBtn); // 必须在重画之前取：qlSetTaskDone 会把这一行整个换掉
      const before = want ? qlMarkPrereqs(task.id) : 0; // 顺序线 + requires 闭包，一起标（数量用来提示）
      // advance：任务行上的「完成」和任务线里的「完成」是同一件事，勾选也得挪到下一环
      if (!qlSetTaskDone(task.id, want, { at, advance: true })) return;
      // 标记完成 = 这一行马上从列表里消失（已完成默认不显示），不提示一句会像"点丢了"
      if (want) {
        flashQuestStat(before
          ? `Marked completed, together with ${before} prerequisite steps (hidden by "Hide completed"; turn it off to see them)`
          : 'Marked completed · hidden from the quest list (the "Completed" filter shows it again)');
      }
    });
    actions.appendChild(doneBtn);
  }
  main.append(checkHit, text, colorStrip, actions);
  row.appendChild(main);

  // 展开：目标明细（点任务名展开，勾选框不触发）
  main.addEventListener('click', (e) => {
    // 勾选框外面包了一层 label（放大热区）：点它的任何位置都算"勾选"，不要顺手展开这一行
    if (e.target === box || checkHit.contains(e.target)) return;
    if (quest.expanded.has(task.id)) quest.expanded.delete(task.id);
    else quest.expanded.add(task.id);
    const old = row.querySelector('.quest-detail');
    if (old) old.remove();
    else row.appendChild(questDetail(task, mapId));
  });
  if (quest.expanded.has(task.id)) row.appendChild(questDetail(task, mapId));
  return row;
}

/** 目标明细：类型 + 中文描述 + （有地点时）定位按钮 */
function questDetail(task, mapId) {
  const wrap = document.createElement('div');
  wrap.className = 'quest-detail';
  // 最上面先给「进图要带」：钥匙 / 要带进图放置·使用的物品（黄色高亮，一眼能看到）
  const bring = questBringList(task, questItemName);
  if (!bring.empty) wrap.appendChild(questBringBox(bring));
  const loc = taskLocation(task, mapId, { showKill: quest.ui.showKill, hiddenObjectives: quest.hiddenObjectives });
  const located = [...loc.zones.map((z) => z), ...loc.spots.map((s) => s)];
  for (const o of task.objectives || []) {
    const line = document.createElement('div');
    line.className = 'quest-obj' + (o.optional ? ' optional' : '');
    // 这个目标在当前地图上有没有点可去（只有"有地点"的目标才给显示/隐藏勾选框，
    // 否则"上交物品/达到等级"这类纯文字目标勾了没反应，反而让人困惑）
    // 同一目标可能有多个可完成地点（油料快车 = 4 辆油罐车）：全收起来，
    // 「定位」默认去第一个，下面的箭头循环切换到其余几个。
    const targets = [...(o.zones || []), ...(o.spots || [])].filter((p) => !mapId || p.map === mapId);
    const target = targets[0] || null;

    // 次要目标显示/隐藏勾选框：勾选 = 在地图上显示（默认），取消 = 不再显示它的地点
    if (target && o.id) {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'quest-obj-box';
      box.checked = !quest.hiddenObjectives.has(o.id);
      box.title = 'Untick to hide this objective\'s location on the map';
      box.addEventListener('click', (e) => {
        e.stopPropagation(); // 不触发任务行的展开/收起
        if (box.checked) quest.hiddenObjectives.delete(o.id);
        else quest.hiddenObjectives.add(o.id);
        line.classList.toggle('obj-hidden', !box.checked);
        syncQuestLayer();     // 立即重画地图上的任务点
        renderQuestCarry();   // 底栏「本图要带」也要跟着变（否则取消勾选目标后清单还留着它的东西）
        saveQuestCfg();       // 持久化
      });
      line.appendChild(box);
    }

    const tag = document.createElement('span');
    tag.className = 'quest-obj-type';
    tag.textContent = typeLabel(o.type) + (o.count > 1 ? ` ×${o.count}` : '');
    const txt = document.createElement('span');
    txt.className = 'quest-obj-text';
    txt.textContent = o.text || '(no description)';
    line.append(tag, txt);

    if (target) {
      const go = document.createElement('button');
      go.className = 'quest-obj-go';
      go.textContent = 'Show';
      go.title = 'Center this location on the map';
      go.addEventListener('click', (e) => {
        e.stopPropagation();
        focusWorld(target.x, target.z);
      });
      line.appendChild(go);
    }
    if (o.id && quest.hiddenObjectives.has(o.id)) line.classList.add('obj-hidden');
    wrap.appendChild(line);
    // 定位下面一个箭头：同一个次要目标换了地点也能一一定位过去（用户 2026-11-14）。
    // 只在真有多个点时显示，按钮上带「第几个 / 共几个」，点一下换下一个并立刻定位。
    if (targets.length > 1) {
      const alt = document.createElement('div');
      alt.className = 'quest-obj-alt';
      let idx = 0;
      const next = document.createElement('button');
      next.type = 'button';
      next.className = 'quest-obj-next';
      next.textContent = '▶ 1/' + targets.length;
      next.title = 'This objective can be done in several places; click for the next one';
      next.addEventListener('click', (e) => {
        e.stopPropagation();   // 别触发任务行的展开/收起
        idx = (idx + 1) % targets.length;
        next.textContent = '▶ ' + (idx + 1) + '/' + targets.length;
        focusWorld(targets[idx].x, targets[idx].z);
      });
      alt.appendChild(next);
      wrap.appendChild(alt);
    }
  }
  if (!task.objectives || !task.objectives.length) {
    const none = document.createElement('div');
    none.className = 'quest-obj';
    none.textContent = '(no objective data)';
    wrap.appendChild(none);
  }
  if (!located.length) {
    const none = document.createElement('div');
    none.className = 'quest-obj quest-obj-none';
    if (!mapId) {
      none.textContent = 'No map selected yet, can\'t show it';
    } else {
      const others = otherMapsWithLocation(task, mapId, { showKill: quest.ui.showKill });
      if (others.length) {
        none.textContent = `This map (${mapNameOf(mapId)}) has no location for this quest. Switch to:`;
        for (const m of others.slice(0, 3)) {
          const go = document.createElement('button');
          go.type = 'button';
          go.className = 'quest-obj-go';
          go.textContent = `Go to ${mapNameOf(m.mapId)} (${m.zones + m.spots} spots)`;
          go.addEventListener('click', (e) => {
            e.stopPropagation();
            api.selectMap({ id: m.mapId });
          });
          none.appendChild(go);
        }
      } else {
        none.textContent = 'The quest data has no coordinates for this quest (only text objectives such as "hand over items" or "reach a level")';
      }
    }
    wrap.appendChild(none);
  }

  // 左下角「不想做/失败」：看完目标发现不打算做了，就地把它从列表里摘掉，不用再去翻筛选。
  // 点下去会**顺手取消勾选**（地图上不再画它的地点、「本图要带」里也不再算它的钥匙/物品）。
  // 只是那一刻的一次性动作：之后在列表里（筛选「不想做/失败」打开后）照样能再勾回来。
  const acts = document.createElement('div');
  acts.className = 'quest-detail-actions';
  const ignored = questLine.ignored.has(task.id);
  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.className = 'quest-ignore-btn' + (ignored ? ' on' : '');
  skipBtn.textContent = ignored ? 'Marked skipped / failed — click to restore' : 'Skip / failed';
  skipBtn.title = ignored
    ? 'Restore: back to the quest list (it isn\'t re-checked automatically; check it again if you need it)'
    : 'Skipped / failed: uncheck it and hide it from the quest list (the "Skipped / failed" filter shows it again, and you can re-check it later)';
  skipBtn.addEventListener('click', (e) => {
    e.stopPropagation(); // 别把这一行收起/展开
    const want = !questLine.ignored.has(task.id);
    if (!qlSetTaskIgnored(task.id, want)) return;
    // 标完这一行就从列表里消失了，不提示一句会像"点丢了"
    if (want) flashQuestStat('Marked "skipped / failed" · unchecked and no longer drawn (the "Skipped / failed" filter shows it again)');
  });
  acts.appendChild(skipBtn);
  wrap.appendChild(acts);

  return wrap;
}

/** 状态栏临时说一句话，过几秒自动回到 refreshQuests 写的那句 */
let questStatTimer = null;
function flashQuestStat(text) {
  const el = $('#quest-stat');
  if (!el) return;
  if (!questStatTimer) el.dataset.keep = el.textContent;
  el.textContent = text;
  clearTimeout(questStatTimer);
  questStatTimer = setTimeout(() => {
    questStatTimer = null;
    if (el.dataset.keep != null) {
      el.textContent = el.dataset.keep;
      delete el.dataset.keep;
    }
  }, 2800);
}

/**
 * 「进图要带」块的 HTML（信息卡片用 innerHTML，侧边栏用 DOM 节点，样式是同一套）。
 * 只列真正要带进战局的东西：钥匙（同组是"或"关系）+ 放置/使用类任务物品。
 */
function questBringHtml(bring) {
  if (!bring || bring.empty) return '';
  const rows = [];
  if (bring.keys.length) {
    rows.push(`<div class="qb-row qb-keys"><span class="qb-tag">Keys</span>${escapeHtml(formatBringKeys(bring.keys))}</div>`);
  }
  if (bring.items.length) {
    // 数量一律写出来（和底栏「本图要带」保持一致）
    const txt = bring.items.map((it) => `${escapeHtml(it.name)} ×${it.count}`).join(', ');
    rows.push(`<div class="qb-row qb-items"><span class="qb-tag">Items</span>${txt}</div>`);
  }
  return `<div class="quest-bring"><div class="qb-title">Bring into the raid</div>${rows.join('')}</div>`;
}

/**
 * 「进图要带」黄色高亮块（任务明细最上面那一块）。
 */
function questBringBox(bring) {
  const wrap = document.createElement('div');
  wrap.innerHTML = questBringHtml(bring);
  return wrap.firstElementChild || wrap;
}

/**
 * 任务栏最底端的「本图要带」：把**当前地图上已勾选任务**要带的钥匙 + 物品汇总成一条常驻清单。
 *
 * 与任务明细里的「进图要带」的区别是跨任务合并：
 *  - 同一把钥匙 / 同一个物品只出现一次，数量累加（3 个任务各要 1 个标记器 -> 标记器 ×3）；
 *  - 目标级取消勾选（hiddenObjectives）整条跳过，它的钥匙/物品立刻从清单里消失；
 *  - 任务本身取消勾选同理（mapBringList 只看 checked）。
 * 所以每次 refreshQuests 都要重算——勾选、取消勾选、切图、改筛选都走同一条路。
 */
function renderQuestCarry() {
  const box = $('#quest-carry');
  const body = $('#qcarry-body');
  const count = $('#qcarry-count');
  if (!box || !body || !count) return;

  const mapId = currentMapId();
  const bring = mapId && quest.dump
    ? mapBringList(quest.dump.tasks || [], mapId, {
        checked: quest.checked,
        hiddenObjectives: quest.hiddenObjectives,
        itemName: questItemName,
      })
    : { keys: [], items: [], unknown: 0, empty: true };

  if (bring.empty) {
    // 没勾任务 / 勾的任务都不用带东西 / 还没识别出地图 -> 整条隐藏，别占地方
    box.classList.add('hidden');
    body.innerHTML = '';
    count.textContent = '';
    return;
  }
  box.classList.remove('hidden');

  const frag = document.createDocumentFragment();
  const chipsRow = (label, chips) => {
    const row = document.createElement('div');
    row.className = 'qcarry-row';
    const tag = document.createElement('span');
    tag.className = 'qcarry-label';
    tag.textContent = label;
    const wrap = document.createElement('div');
    wrap.className = 'qcarry-chips';
    for (const c of chips) wrap.appendChild(c);
    row.appendChild(tag);
    row.appendChild(wrap);
    return row;
  };

  if (bring.keys.length) {
    // 同一格里的多个钥匙是"或"关系（这把或那把都能开），保留原来的写法
    const chips = bring.keys.map((k) => {
      const chip = document.createElement('span');
      chip.className = 'qcarry-chip';
      chip.textContent = k.names.join(' or ');
      if (k.tasks.length) chip.title = `For: ${k.tasks.join(', ')}`;
      return chip;
    });
    frag.appendChild(chipsRow('Key', chips));
  }

  if (bring.items.length) {
    const chips = bring.items.map((it) => {
      const chip = document.createElement('span');
      chip.className = 'qcarry-chip';
      chip.appendChild(document.createTextNode(it.name));
      // 数量一律写出来（×1 也写）：用户要的就是"到底带几个"，
      // 只在 >1 时显示会让人以为单个物品没算数量
      const n = document.createElement('b');
      n.textContent = ` ×${it.count}`;
      chip.appendChild(n);
      if (it.alt > 1) {
        // itemIds 有多个 = 任意一种都行，只拿第一个当代表，这里标出还有几种可选
        const alt = document.createElement('span');
        alt.className = 'qcarry-alt';
        alt.textContent = ` (${it.alt} options)`;
        chip.appendChild(alt);
      }
      const tip = [];
      if (it.tasks.length) tip.push(`For: ${it.tasks.join(', ')}`);
      if (it.alt > 1) tip.push(`${it.alt} similar items, any of them works`);
      if (tip.length) chip.title = tip.join('\n');
      return chip;
    });
    frag.appendChild(chipsRow('Items', chips));
  }

  if (bring.unknown) {
    // 公开数据里查不到名字的物品（数量少但存在）：说一句，不显示裸 id
    const note = document.createElement('div');
    note.className = 'qcarry-note';
    note.textContent = `${bring.unknown} more items with unknown names not listed`;
    frag.appendChild(note);
  }

  body.innerHTML = '';
  body.appendChild(frag);
  count.textContent = `Keys ${bring.keys.length} · items ${bring.items.length}`;
  applyCarryCollapsed();
}

/** 「本图要带」的收起/展开（状态存 settings.quests.carryOpen，下次打开还是这样） */
function applyCarryCollapsed() {
  const body = $('#qcarry-body');
  const caret = $('#qcarry-caret');
  if (!body) return;
  const collapsed = quest.ui.carryOpen === false;
  body.classList.toggle('hidden', collapsed);
  if (caret) caret.textContent = collapsed ? '▶' : '▼';
}

/**
 * 侧边栏里点某个任务（或点地图上的区域点、点任务线里的一环）：展开并滚动到它。
 *
 * opts.fromLine = 从「任务线」窗口跳过来的。这条路要保证**一定看得见**那一行，
 * 因为任务线里的一环往往早就做完了，而「已完成」默认是不进任务栏列表的
 * （见 filterTasks 的"只看"语义），不放开筛选就只是滚到一片空白。
 */
function focusQuest(taskId, opts = {}) {
  if (!taskId || !quest.dump) return;
  const fromLine = Boolean(opts.fromLine);
  const id = String(taskId);
  setQuestPanelOpen(true);
  quest.expanded.add(id);

  // 任务可能被筛选条件挡着，先放开过滤再找
  if (quest.ui.checkedOnly && !quest.checked.has(id)) { quest.ui.checkedOnly = false; $('#qc-checked').classList.remove('active'); }
  if (quest.ui.trader) { quest.ui.trader = ''; $('#quest-trader').value = ''; }
  if (quest.ui.levelMax) { quest.ui.levelMax = 0; $('#quest-level').value = '0'; }

  // 商人分组折叠着的话，那一行虽然在 DOM 里但 display:none，scrollIntoView 等于没滚
  const task = (quest.dump.tasks || []).find((t) => String(t.id) === id);
  if (task && task.trader) quest.collapsedTraders.delete(task.trader);
  // same for "By map" sections
  if (task) for (const m of (task.maps && task.maps.length ? task.maps : ['any'])) quest.collapsedTraders.delete(`map:${m}`);

  // 「已完成」「不想做/失败」是"只看"语义：定位谁就把列表切到谁所在的那份清单。
  // 必须**双向**同步 —— 之前只在目标是已完成/不想做/失败时打开，定位一个普通任务时不会关掉，
  // 于是列表里只剩已完成的行，要定位的任务根本不在 DOM 里（用户报的"定位不到"）。
  const isDone = questLine.done.has(id);
  const isIgnored = questLine.ignored.has(id);
  if (quest.ui.showDone !== isDone || quest.ui.showIgnored !== isIgnored) {
    quest.ui.showDone = isDone;
    quest.ui.showIgnored = isIgnored;
    $('#qc-done').classList.toggle('active', isDone);
    $('#qc-ignored').classList.toggle('active', isIgnored);
  }

  refreshQuests();
  let row = $(`#quest-list .quest-row[data-task-id="${id}"]`);
  // 还没找到（搜索词 / 本图 / 有地点把它挡在外面）：从任务线跳过来时再放开一轮
  if (!row && fromLine) {
    if (quest.ui.query) { quest.ui.query = ''; $('#quest-q').value = ''; }
    if (quest.ui.mapOnly) { quest.ui.mapOnly = false; $('#qc-map').classList.remove('active'); }
    if (quest.ui.locationOnly) { quest.ui.locationOnly = false; $('#qc-loc').classList.remove('active'); }
    refreshQuests();
    row = $(`#quest-list .quest-row[data-task-id="${id}"]`);
  }
  if (row) {
    row.scrollIntoView({ block: 'center' });
    row.classList.add('hot');
    setTimeout(() => row.classList.remove('hot'), 2200);
  }
}

/**
 * 资料库「在地图上查看」：目标点对应的图已经装好了才聚焦。
 * 切图是异步的（applyMainState 里 await loadMapDetail），所以不能收到事件就立刻聚焦。
 */
function applyPendingFocus() {
  if (!pendingFocus) return;
  if (!state.detail || state.detail.id !== pendingFocus.mapId) return;
  const target = pendingFocus;
  if (!Number.isFinite(target.x) || !Number.isFinite(target.z)) { pendingFocus = null; return; }
  // 窗口刚从最小化还原时 #map-root 可能还是 0×0，focusWorld 会算出荒谬的缩放。
  // 这种情况先留着 pendingFocus，下一帧再试。
  const rect = $('#map-root').getBoundingClientRect();
  if (!rect.width || !rect.height) {
    target.tries = (target.tries || 0) + 1;
    if (target.tries <= 12) { requestAnimationFrame(applyPendingFocus); return; }
  }
  pendingFocus = null;
  focusWorld(target.x, target.z);
  // 兜底：万一还有一次 setMap 在聚焦之后才落地（会把视口重置成"整图适配"），
  // 下一帧发现视野偏了就再聚焦一次。跨图跳转以前就是死在这一步。
  requestAnimationFrame(() => {
    if (!state.detail || state.detail.id !== target.mapId) return;
    const proj = makeProjection(state.detail);
    const p = proj.project(target.x, target.z);
    const vp = view.getViewport();
    if (Math.hypot(vp.cx - p.x, vp.cy - p.y) > 1) focusWorld(target.x, target.z);
  });
}

/** 把世界坐标移到地图中央（定位按钮用；顺便关掉"自动居中"，否则下一张截图就把视野抢回去） */
function focusWorld(x, z, spanMeters) {
  if (!state.detail) return;
  const proj = makeProjection(state.detail);
  const p = proj.project(x, z);
  const vp = view.getViewport();
  const rect = $('#map-root').getBoundingClientRect();
  // 目标：约 45m 跨度铺满短边（用投影的像素/米比例算，兼容旋转过的地图）
  // 多个剧情点一次全画出来时传更大的 span，否则几个点全在视野外（用户 2026-11-20）
  const span = Number(spanMeters) > 0 ? Number(spanMeters) : 45;
  const a = proj.project(0, 0);
  const b = proj.project(45, 0);
  const c = proj.project(0, 45);
  const perMeter = Math.max(Math.hypot(b.x - a.x, b.y - a.y), Math.hypot(c.x - a.x, c.y - a.y)) / 45 || 0.2;
  const target = Math.min(rect.width, rect.height) / (span * perMeter);
  const scale = Math.max(vp.scale, Math.min(60, target));
  // rot 一律 0：主地图永久正北，别把上一次（或恢复出来的）旋转角带进新视野
  view.setViewport({ cx: p.x, cy: p.y, scale, rot: 0 });
  view.setViewMode({ follow: false });   // 手动定位到某点后先别跟玩家跑（下次定位会接回来）
}

// ---------------------------------------------------------------------------
// Progress page (web fork): how far you are and what you can do next.
// The numbers come from common/progress-model.js; this is the UI around them.
// Level / faction / trader loyalty are saved per game mode (PVE and PVP are separate characters).
// ---------------------------------------------------------------------------
const PG_MAX_PER_MAP = 6;
const progressUi = { traderFilter: '', expandedMaps: new Set() };

function progressMode() {
  return normMode(quest.progressMode || state.gameMode);
}

function progressProfile() {
  const p = (quest.ui.profileByMode || {})[progressMode()];
  return p && typeof p === 'object' ? p : {};
}

function setProgressProfile(patch) {
  const all = { ...(quest.ui.profileByMode || {}) };
  const mode = progressMode();
  all[mode] = { ...(all[mode] || {}), ...patch };
  quest.ui.profileByMode = all;
  saveQuestCfg();
}

async function progressOpen() {
  const dlg = $('#progress-dialog');
  if (!dlg) return;
  if (!dlg.open) dlg.showModal();
  if (!quest.dump) {
    $('#pg-av-list').innerHTML = '<div class="pg-empty">Loading quest data…</div>';
    try { await ensureQuestData(); } catch { /* renderProgress shows nothing */ }
  }
  renderProgress();
}

function pgBar(label, done, total, title) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return `<div class="pg-bar" title="${escapeHtml(title || '')}">
    <div class="pg-bar-label"><span>${escapeHtml(label)}</span><b>${done} / ${total}</b><span class="pg-pct">${pct}%</span></div>
    <div class="pg-track"><div class="pg-fill" style="width:${pct}%"></div></div>
  </div>`;
}

function pgRow(t, active) {
  const trader = (quest.tradersById.get(t.trader) || {}).name || 'Other';
  const id = escapeHtml(t.id);
  return `<div class="pg-row${active ? ' active' : ''}">
    <label class="pg-check" title="${active ? 'Tracking: in your quest panel and drawn on the map' : 'Track it: add it to the quest panel and draw it on the map'}"><input type="checkbox" data-pg-check="${id}"${active ? ' checked' : ''}></label>
    <button type="button" class="pg-name" data-pg-show="${id}" title="Show it on the map">${escapeHtml(t.name)}</button>
    <span class="pg-meta">${t.level ? `Lv${t.level} · ` : ''}${escapeHtml(trader)}${t.kappa ? ' · <b class="pg-kappa">Kappa</b>' : ''}</span>
    <button type="button" class="pg-act" data-pg-chain="${id}" title="See its quest line: what comes before and after">Chain</button>
    <button type="button" class="pg-act pg-done" data-pg-done="${id}" title="Mark completed">Done</button>
  </div>`;
}

function renderProgress() {
  const dlg = $('#progress-dialog');
  if (!dlg || !dlg.open || !quest.dump) return;
  const prof = progressProfile();
  const traderLevels = prof.traderLevels || {};
  $('#pg-mode').textContent = `· ${modeLabel(progressMode())}`;
  const levelEl = $('#pg-level');
  if (!progressUi.typingLevel) levelEl.value = prof.level ? String(prof.level) : '';
  $('#pg-faction').value = prof.faction || '';

  const p = computeProgress(quest.dump.tasks || [], {
    done: questLine.done,
    checked: quest.checked,
    ignored: questLine.ignored,
    level: Number(prof.level) || 0,
    faction: prof.faction || null,
    traderLevels,
    lines: qlEnsureLines(),
  });

  // 1) two headline bars
  let bars = pgBar('All quests', p.done, p.total, "Completed quests. Halloween event quests and the other faction's quests aren't counted.");
  if (p.kappa.total) {
    bars += pgBar('Kappa · Collector chain', p.kappa.done, p.kappa.total, 'Quests tarkov.dev marks as required for the Kappa container: Collector and the quests before it.');
  }
  $('#pg-bars').innerHTML = bars + (p.failed ? `<div class="pg-failed">${p.failed} skipped / failed</div>` : '');

  // 2) traders: progress bar + loyalty level
  const traders = [...p.traders.entries()]
    .map(([id, c]) => ({ id, ...c, t: quest.tradersById.get(id) || { id, name: 'Other' } }))
    .sort((a, b) => traderOrderIndex(a.t) - traderOrderIndex(b.t) || String(a.t.name).localeCompare(String(b.t.name), 'en'));
  $('#pg-traders').innerHTML = traders.map((r) => {
    const pct = r.total ? Math.round((r.done / r.total) * 100) : 0;
    const ll = Number(traderLevels[r.id]) || 0;
    const id = escapeHtml(r.id);
    return `<div class="pg-trader${progressUi.traderFilter === r.id ? ' on' : ''}">
      <button type="button" class="pg-trader-name" data-pg-filter="${id}" title="Show only ${escapeHtml(r.t.name)}'s quests">${escapeHtml(r.t.name)}</button>
      <div class="pg-track small"><div class="pg-fill" style="width:${pct}%"></div></div>
      <span class="pg-trader-n">${r.done}/${r.total}</span>
      <select class="pg-ll" data-pg-ll="${id}" title="Your loyalty level with ${escapeHtml(r.t.name)} (— = don't filter)">
        <option value="">—</option>${[1, 2, 3, 4].map((n) => `<option value="${n}"${ll === n ? ' selected' : ''}>LL${n}</option>`).join('')}
      </select>
    </div>`;
  }).join('');

  // 3) available now, grouped by map (current map first); tracked quests first in each map
  const tf = progressUi.traderFilter;
  const avail = tf ? p.available.filter((a) => a.task.trader === tf) : p.available;
  $('#pg-av-count').textContent = String(avail.length);
  $('#pg-av-filter').innerHTML = tf
    ? `${escapeHtml((quest.tradersById.get(tf) || {}).name || 'Other')} only <button type="button" data-pg-filter="" title="Show every trader">×</button>`
    : '';
  const activeIds = new Set(avail.filter((a) => a.active).map((a) => a.task.id));
  const groups = groupTasksByMap(avail.map((a) => a.task), questMapOrder(), { firstMapId: currentMapId() });
  const list = $('#pg-av-list');
  if (!groups.length) {
    list.innerHTML = `<div class="pg-empty">${p.total && p.done === p.total ? 'Every quest is done.' : 'Nothing available with these settings.'}</div>`;
    return;
  }
  list.innerHTML = groups.map((g) => {
    const tasks = [...g.tasks].sort((a, b) => (activeIds.has(b.id) - activeIds.has(a.id))
      || (a.level || 0) - (b.level || 0) || String(a.name).localeCompare(String(b.name), 'en'));
    const key = escapeHtml(g.trader.id);
    const open = progressUi.expandedMaps.has(g.trader.id);
    const shown = open ? tasks : tasks.slice(0, PG_MAX_PER_MAP);
    const more = tasks.length - shown.length;
    return `<div class="pg-map">
      <div class="pg-map-head"><span>${escapeHtml(g.trader.name)}</span><span class="pg-count">${tasks.length}</span></div>
      ${shown.map((t) => pgRow(t, activeIds.has(t.id))).join('')}
      ${more > 0 ? `<button type="button" class="pg-more" data-pg-more="${key}">+${more} more</button>` : ''}
      ${open && tasks.length > PG_MAX_PER_MAP ? `<button type="button" class="pg-more" data-pg-less="${key}">Show fewer</button>` : ''}
    </div>`;
  }).join('');
}

/** Resolves once the map page has loaded the given map (map switches are asynchronous). */
function waitForMap(mapId, ms = 8000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      if ((state.detail && state.detail.id === mapId) || Date.now() - t0 > ms) resolve();
      else setTimeout(tick, 100);
    };
    tick();
  });
}

/** "Show it on the map": close the page, switch to the quest's map if needed, open its card. */
async function progressShowQuest(id) {
  const t = (quest.dump.tasks || []).find((x) => x.id === id);
  if (!t) return;
  $('#progress-dialog').close();
  const cur = currentMapId();
  const onMaps = (t.maps || []).filter((m) => (state.maps || []).some((x) => x.id === m));
  if (onMaps.length && !onMaps.includes(cur)) {
    await api.selectMap({ id: onMaps[0] });
    await waitForMap(onMaps[0]);
  }
  focusQuest(id);
  showQuestCard({ id, label: t.name }, null);
}

/** "Chain": open Quest lines searched for this quest (shows what comes before and after it). */
async function progressShowChain(id) {
  const t = (quest.dump.tasks || []).find((x) => x.id === id);
  if (!t) return;
  $('#progress-dialog').close();
  await qlOpen();
  const q = $('#ql-q');
  if (q) {
    q.value = t.name;
    q.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

function initProgress() {
  const dlg = $('#progress-dialog');
  if (!dlg) return;
  $('#btn-progress').addEventListener('click', progressOpen);
  $('#pg-close').addEventListener('click', () => dlg.close());
  // Apply the level as you type (short delay). Not on "change": that fires when the box loses
  // focus, i.e. on the mousedown of your next click, and re-rendering then swallows that click.
  let levelTimer = null;
  $('#pg-level').addEventListener('input', (e) => {
    clearTimeout(levelTimer);
    progressUi.typingLevel = true;   // don't overwrite what's being typed while re-rendering
    levelTimer = setTimeout(() => {
      progressUi.typingLevel = false;
      const n = Math.max(0, Math.min(79, Math.round(Number(e.target.value) || 0)));
      if ((Number(progressProfile().level) || 0) === n) return;
      setProgressProfile({ level: n || null });
      renderProgress();
    }, 350);
  });
  $('#pg-faction').addEventListener('change', (e) => {
    setProgressProfile({ faction: e.target.value || null });
    renderProgress();
  });
  dlg.addEventListener('change', (e) => {
    const ll = e.target.closest('[data-pg-ll]');
    if (ll) {
      const levels = { ...(progressProfile().traderLevels || {}) };
      const v = Number(ll.value) || 0;
      if (v) levels[ll.dataset.pgLl] = v;
      else delete levels[ll.dataset.pgLl];
      setProgressProfile({ traderLevels: levels });
      renderProgress();
      return;
    }
    const box = e.target.closest('[data-pg-check]');
    if (box) {
      setQuestChecked(box.dataset.pgCheck, box.checked);
      refreshQuests();
      saveQuestCfg();
      qlScheduleSync();
      renderProgress();
    }
  });
  dlg.addEventListener('click', (e) => {
    const el = e.target.closest('[data-pg-filter],[data-pg-more],[data-pg-less],[data-pg-show],[data-pg-chain],[data-pg-done]');
    if (!el) return;
    const d = el.dataset;
    if ('pgFilter' in d) {
      progressUi.traderFilter = progressUi.traderFilter === d.pgFilter ? '' : d.pgFilter;
      renderProgress();
    } else if (d.pgMore) {
      progressUi.expandedMaps.add(d.pgMore);
      renderProgress();
    } else if (d.pgLess) {
      progressUi.expandedMaps.delete(d.pgLess);
      renderProgress();
    } else if (d.pgShow) {
      progressShowQuest(d.pgShow);
    } else if (d.pgChain) {
      progressShowChain(d.pgChain);
    } else if (d.pgDone) {
      qlSetTaskDone(d.pgDone, true, { advance: true, at: centerOf(el) });
      renderProgress();
    }
  });
}

init().catch((e) => {
  console.error(e);
  // 初始化失败：把"正在加载…"换成真实错误，别让用户对着假进度干等（用户 2026-11-25）
  const bh = document.getElementById('boot-hint');
  if (bh) bh.textContent = 'Failed to start: ' + ((e && e.message) || e);
  document.querySelector('#empty-hint p').textContent = 'Failed to start: ' + e.message;
  $('#empty-hint').classList.add('show');
});

// ── 设置模块折叠（用户 2026-11-14）──────────────────────────────────
// 每个卡片标题点一下就收起内容；状态记在 localStorage，下次打开保持原样。
// key 用 id / data-sec / 标题的第一个文本节点 —— 「房间（联机）」的标题里还挂着
// 会变的「未联机 / 已联机」span，拿整个 textContent 当 key 会让折叠状态随机失效。
function initSettingsCollapse() {
  const KEY = 'tarkov-settings-collapsed';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch {}
  // .settings-row2 里的卡片（功能开关）也要能折叠 —— 它不在 .settings-grid 下（用户 2026-11-26）
  const cards = document.querySelectorAll('.settings-mode, .settings-grid > .settings-card, .settings-row2 > .settings-card');
  for (const card of cards) {
    const h = card.querySelector('h3');
    if (!h) continue;
    const k = card.id || card.dataset.sec ||
      (h.firstChild && h.firstChild.textContent.trim()) || h.textContent.trim();
    const caret = document.createElement('span');
    caret.className = 'sec-caret';
    h.classList.add('sec-toggle');
    h.appendChild(caret);
    const apply = (on) => {
      card.classList.toggle('collapsed', on);
      caret.textContent = on ? '▶' : '▼';
      saved[k] = on;
    };
    apply(!!saved[k]);
    h.addEventListener('click', () => {
      apply(!card.classList.contains('collapsed'));
      try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch {}
    });
  }
}
initSettingsCollapse();
