'use strict';

import { MapView, MARKER_GROUPS, makeProjection, isNewLocation, rightPinSignature } from './common/map-view.js';
import { filterTasks, groupTasks, groupTasksByMap, taskLocation, typeLabel, typeGroup, questBringList, formatBringKeys, mapBringList, questsFingerprint, checkedCountByMap as questCountsByMap } from './common/quest-filter.js';
import { LIVE_FIELDS, liveEventFor, readLiveValue, patchFor, setPath, fieldOf } from './common/settings-live.js';
import { chanceSpotsText } from './common/key-chance.js';
import { floorLabel } from './common/floor-names.js';
import { createScaleStore } from './common/map-scale-store.js';
import { traderOrderIndex } from './common/trader-order.js';
import { buildQuestLines, lineProgress, inferDoneFromActive, lineMatchesQuery, stepsAfter, nextStepOf, activeShiftOnDone } from './common/quest-lines.js';
import { buildQuestGraph, inferDoneFromGraph, successorClosure, prereqClosure } from './common/quest-graph.js';
import { burstFireworks, centerOf } from './common/fireworks.js';
import { QUEST_MODES, normMode, loadProgressByMode, serializeByMode } from './common/quest-progress.js';
import { storyCascadeTargets, storyPointGroups } from './common/story-progress.js';
import { computeProgress } from './common/progress-model.js';
import { initShortcuts, openModal } from './shortcuts.js';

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
  // initQuests() below picks the quest save by game mode: give it the real one, not the PVP fallback
  // (the first state event comes later, and the quest list would show the wrong mode until then).
  if (state.applyState && state.applyState.gameMode) state.gameMode = state.applyState.gameMode;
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
  initKeyboardShortcuts();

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
  $('#set-quest-kill').checked = Boolean(quest.ui.showKill);
  $('#quest-group').value = quest.ui.groupBy || 'trader';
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
  // Every state event carries the whole state: only act on a reset / log result that is new.
  if (s.questReset && s.questReset.seq !== quest.lastResetSeq) {
    quest.lastResetSeq = s.questReset.seq;
    resetQuestProgress(s.questReset);
  }
  if (s.questLogProgress !== undefined && s.questLogProgress !== state.questLogProgress) applyQuestLogProgress(s.questLogProgress);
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
    paintLogState();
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

  // Enter finishes a route (drawing mode only). Undo (Ctrl+Z) is a keyboard shortcut: initKeyboardShortcuts.
  window.addEventListener('keydown', (e) => {
    if (!anno.active || e.key !== 'Enter') return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SELECT') return;
    view.finishPath();
  });
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts: what each one does. The keys, the "Keyboard shortcuts" window and the
// key handling are in shortcuts.js / common/shortcut-keys.js. Return false = nothing happened
// (the key then goes on to the browser as usual).
// ---------------------------------------------------------------------------
let shortcuts = null;

function initKeyboardShortcuts() {
  // A window shortcut (Progress, Library, Settings, this list) closes whatever window is open
  // first; pressed again it closes its own window.
  const closeOtherWindows = (keep) => {
    const m = openModal();
    if (!m || m === keep) return;
    if (m.id === 'library-panel') api.closeLibrary();
    else m.close();
  };
  const toggleWindow = (dlg, open) => {
    if (dlg && dlg.open) { dlg.close(); return; }
    closeOtherWindows(dlg);
    open();
  };
  const stepSelect = (sel, dir, wrap) => {
    const opts = [...sel.options].filter((o) => o.value && !o.disabled);
    if (opts.length < 2) return null;
    const i = opts.findIndex((o) => o.value === sel.value);
    let j = i < 0 ? 0 : i + dir;
    if (wrap) j = (j + opts.length) % opts.length;
    else j = Math.max(0, Math.min(opts.length - 1, j));
    return j === i ? null : opts[j].value;
  };
  const stepMap = (dir) => {
    const next = stepSelect($('#map-select'), dir, true);
    if (next) api.selectMap({ id: next });
  };
  const stepFloor = (dir) => {
    const sel = $('#floor-select');
    if (!sel || sel.disabled) { storyToast('This map has only one floor'); return; }
    const next = stepSelect(sel, dir, false);
    if (!next) return;
    sel.value = next;
    pickFloor(next);
  };
  const actions = {
    quests: () => $('#btn-quests').click(),
    searchQuests: () => {
      setQuestPanelOpen(true);
      saveQuestCfg();
      $('#quest-q').focus();
      $('#quest-q').select();
    },
    legend: () => $('#btn-legend').click(),
    questLines: () => $('#questline-open').click(),
    progress: () => toggleWindow($('#progress-dialog'), () => $('#btn-progress').click()),
    library: () => {
      const d = $('#library-panel');
      if (d && d.open) { api.closeLibrary(); return; }
      closeOtherWindows(null);
      api.openLibrary({});
    },
    settings: () => toggleWindow($('#settings-dialog'), openSettings),
    help: () => toggleWindow($('#shortcuts-dialog'), () => shortcuts.open()),
    nextMap: () => stepMap(1),
    prevMap: () => stepMap(-1),
    nextFloor: () => stepFloor(1),
    prevFloor: () => stepFloor(-1),
    zoomIn: () => { view.wheelZoom(-1); },
    zoomOut: () => { view.wheelZoom(1); },
    centerMe: () => {
      if (!view.player) { storyToast('No position yet: load a screenshot or connect the game'); return; }
      view.setViewMode({ follow: true });
    },
    renderMode: () => {
      const sw = $('#render-mode-switch');
      if (!sw || sw.classList.contains('hidden')) { storyToast('This map has no satellite view'); return; }
      setRenderMode(state.cfg && state.cfg.mapRenderMode === 'tiles' ? 'svg' : 'tiles');
    },
    ruler: () => $('#btn-measure').click(),
    draw: () => $('#btn-draw').click(),
    undoDrawing: () => {
      if (!anno.active) return false;   // not drawing: leave Ctrl+Z to the browser
      view.undoAnno();
      renderLegend();
    },
    loadScreenshot: () => $('#btn-import').click(),
  };
  shortcuts = initShortcuts({
    overrides: state.cfg && state.cfg.shortcuts,
    save: (overrides) => {
      if (state.cfg) state.cfg.shortcuts = overrides;
      api.setConfig({ shortcuts: overrides }).catch(() => {});
    },
    run: (id, e) => (actions[id] ? actions[id](e) : false),
  });
  if (api.onLibraryKey) api.onLibraryKey(shortcuts.onKey);
  $('#btn-shortcuts').addEventListener('click', (e) => { e.currentTarget.blur(); shortcuts.open(); });
  $('#settings-shortcuts').addEventListener('click', () => {
    $('#settings-dialog').close();
    shortcuts.open();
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
  open: true, mapOnly: false, locationOnly: false, showKill: false, checkedOnly: false, keyOnly: false,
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

/**
 * Prestige / new-wipe prompts already answered ("mode@time"), so it isn't asked on every visit.
 * Saved with the settings (questLogDismissed); the desktop app only remembered it until restart.
 */
const prestigeDismissed = {
  has: (key) => Array.isArray(state.cfg && state.cfg.questLogDismissed) && state.cfg.questLogDismissed.includes(key),
  add: (key) => {
    const list = [...((state.cfg && Array.isArray(state.cfg.questLogDismissed)) ? state.cfg.questLogDismissed : []), key].slice(-20);
    state.cfg = { ...(state.cfg || {}), questLogDismissed: list };
    api.setConfig({ questLogDismissed: list });
  },
};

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
    // The reset is for one mode; it may not be the one on screen.
    const target = info && info.mode ? normMode(info.mode) : quest.progressMode;
    const p = quest.byMode && quest.byMode[target];
    if (!p) return;
    for (const set of [p.checked, p.done, p.doneSkip, p.ignored]) if (set) set.clear();
    if (quest.dump) refreshQuests();
    saveQuestCfg();
    qlRepaintSoon();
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
  const logs = state.folders && state.folders.logs;
  const off = quest.ui && quest.ui.logSync === false;
  if (!logs || logs.state !== 'watching') {
    el.textContent = 'Connect the Logs folder above to sync quests from the game.';
    return;
  }
  if (!p || !p.at) {
    el.textContent = 'Reading the logs…';
    return;
  }
  const t = new Date(p.at).toLocaleTimeString('en-US', { hour12: false });
  const n = Number(p.count) || 0;
  const mode = normMode(quest.progressMode || state.gameMode);
  const m = p.modes && p.modes[mode];
  const sessions = p.info && p.info.sessions ? ` in ${p.info.sessions} game session${p.info.sessions === 1 ? '' : 's'}` : '';
  const here = m ? ` · ${modeLabel(mode)}: ${m.done.length} done, ${m.checked.length} in progress` : ` · nothing for ${modeLabel(mode)} yet`;
  const cut = m && m.cutoff ? ` · counting from ${new Date(m.cutoff).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : '';
  el.textContent = `${off ? 'Paused · ' : ''}Last read ${t} · ${n} quest message${n === 1 ? '' : 's'}${sessions}${here}${cut}`;
  if (p.error) el.textContent += ` · Problem reading: ${p.error}`;
}

/**
 * Quests the logs say are done before others: the "complete" prerequisites of `seeds`, all the way up.
 * Only requirements that must be *completed* count (a few quests only need another one accepted or failed).
 */
function logPrereqClosure(seeds) {
  const out = new Set();
  const stack = [...seeds];
  while (stack.length) {
    const t = quest.taskById && quest.taskById.get(String(stack.pop()));
    if (!t) continue;
    const reqs = Array.isArray(t.requiresStatus) ? t.requiresStatus
      : (t.requires || []).map((task) => ({ task, status: ['complete'] }));
    for (const r of reqs) {
      const st = Array.isArray(r.status) && r.status.length ? r.status : ['complete'];
      if (st.some((x) => x !== 'complete')) continue;
      const id = String(r.task || '');
      if (!id || seeds.has(id) || out.has(id)) continue;
      out.add(id);
      stack.push(id);
    }
  }
  return out;
}

function questNameOf(id) {
  const t = quest.taskById && quest.taskById.get(String(id));
  return (t && t.name) || 'Unknown quest';
}

/**
 * Put the log result (built in backend/api.js from the game's notification logs) on the quest marks
 * of each game mode (PVP and PVE are separate saves; the one on screen is redrawn). Rules:
 *  - in the logs as started -> tracked; completed -> Done; failed -> Skipped;
 *  - quests you skipped yourself are left alone (except by a notification that arrives live, below);
 *  - everything a started / completed quest required is marked Done too ("fill in earlier quests"),
 *    unless you un-marked it yourself (doneSkip) or skipped it;
 *  - notifications that arrive while the page is open are the newest facts: they win over your own
 *    marks, and a message says what changed.
 */
function applyQuestLogProgress(data) {
  state.questLogProgress = data || null;
  paintLogState();
  if (!data || !quest.dump || !quest.byMode || !quest.ui || quest.ui.logSync === false) return false;
  const current = normMode(quest.progressMode || state.gameMode);
  const known = quest.taskById || new Map();
  const modes = data.modes || {};
  const liveText = [];
  let stats = null;
  let changed = false;

  // 1) Live notifications, once each.
  if (data.liveSeq && data.liveSeq !== quest.logLiveSeq) {
    quest.logLiveSeq = data.liveSeq;
    for (const ev of data.live || []) {
      const id = String(ev.questId || '');
      const p = quest.byMode[ev.mode];
      const m = modes[ev.mode];
      if (!p || !known.has(id)) continue;
      if (m && m.cutoff && ev.dt && ev.dt < m.cutoff) continue;
      const tag = ev.mode === current ? '' : `${modeLabel(ev.mode)} · `;
      if (ev.status === 'completed') {
        p.ignored.delete(id); p.doneSkip.delete(id); p.done.add(id); p.checked.delete(id);
        liveText.push(`${tag}Completed: ${questNameOf(id)}`);
      } else if (ev.status === 'failed') {
        p.checked.delete(id); p.done.delete(id); p.ignored.add(id);
        liveText.push(`${tag}Failed: ${questNameOf(id)}`);
      } else if (ev.status === 'started') {
        p.ignored.delete(id); p.doneSkip.delete(id);
        if (!p.done.has(id)) p.checked.add(id);
        liveText.push(`${tag}Started: ${questNameOf(id)}${tag ? '' : ' (now on the map)'}`);
      }
      changed = true;
    }
  }

  // 2) The whole picture from every session read, mode by mode.
  for (const [mode, m] of Object.entries(modes)) {
    const p = quest.byMode[mode];
    if (!p || !m) continue;
    const st = { done: 0, tracked: 0, failed: 0, filled: 0 };
    for (const id of m.done || []) {
      // Your own "skipped" mark is never undone by old log entries.
      if (!known.has(id) || p.ignored.has(id) || p.doneSkip.has(id)) continue;
      if (!p.done.has(id)) { p.done.add(id); st.done++; }
      p.checked.delete(id);
    }
    for (const id of m.failed || []) {
      if (!known.has(id) || p.done.has(id)) continue;
      if (!p.ignored.has(id)) { p.ignored.add(id); st.failed++; }
      p.checked.delete(id);
    }
    for (const id of m.checked || []) {
      if (!known.has(id) || p.done.has(id) || p.ignored.has(id) || p.doneSkip.has(id) || p.checked.has(id)) continue;
      p.checked.add(id);
      st.tracked++;
      // You untracked it on this visit and the logs put it back: say how to drop it for good.
      if (mode === current && userUnchecked.has(id)) {
        showQuestNotice(`Quest sync tracked ${questNameOf(id)} again: you have it in the game. To drop it here, press Skip on it.`);
        userUnchecked.delete(id);
      }
    }
    // 3) Fill in earlier quests: you can only have accepted or finished these after their requirements.
    const seeds = new Set([...(m.done || []), ...(m.checked || [])].filter((id) => known.has(id) && !p.ignored.has(id)));
    for (const id of logPrereqClosure(seeds)) {
      const hit = qlStepOf(id);
      const ids = hit ? hit.ids : [id];
      if (ids.some((x) => p.done.has(x) || p.doneSkip.has(x) || p.ignored.has(x))) continue;
      for (const x of ids) { p.done.add(x); p.checked.delete(x); }
      st.filled++;
    }
    if (st.done || st.tracked || st.failed || st.filled) changed = true;
    if (mode === current) stats = st;
  }

  // Story chapters (on-screen mode) follow the quests the logs say are done.
  const m = modes[current];
  let storyChanged = false;
  if (m && story.index && story.index.size) {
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
    renderProgress();
  }
  if (liveText.length) {
    showQuestNotice(liveText.join(' · '));
  } else if (stats && (stats.done || stats.tracked || stats.failed || stats.filled)) {
    const parts = [];
    if (stats.done) parts.push(`${stats.done} done`);
    if (stats.tracked) parts.push(`${stats.tracked} in progress`);
    if (stats.failed) parts.push(`${stats.failed} failed`);
    if (stats.filled) parts.push(`${stats.filled} earlier quest${stats.filled === 1 ? '' : 's'} marked done`);
    showQuestNotice(`Synced from your game logs (${modeLabel(current)}): ${parts.join(', ')}`);
  }
  if (m && m.prestige && m.prestige.prestige) checkPrestigeSoon();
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
  // (it also asks about a detected prestige / new wipe in this mode)
  if (state.questLogProgress) applyQuestLogProgress(state.questLogProgress);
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
 * Answer from the prestige / new-wipe window: store the cutoff for that mode.
 * The backend then sends a reset for that mode (clears its quest marks) together with the log result
 * rebuilt from after the cutoff, so the marks come back from the new character's notifications.
 */
async function handlePrestigeResult(pres) {
  if (pres !== 'cutoff' && pres !== 'manual') { quest.pendingCutoff = null; return; }
  const c = quest.pendingCutoff;
  quest.pendingCutoff = null;
  if (!c || !c.at) return;
  try {
    await api.questLogCutoff({ mode: c.mode, at: c.at });
    const when = new Date(c.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    showQuestNotice(`${modeLabel(c.mode)} quests cleared. Quest sync now reads the logs from ${when} on.`);
  } catch (e) {
    console.warn('[questlog] cutoff failed', e);
  }
}

/** Ask about a detected prestige / new wipe once the page has settled (one window at a time). */
function checkPrestigeSoon() {
  if (checkPrestigeSoon.timer || checkPrestigeSoon.busy) return;
  checkPrestigeSoon.timer = setTimeout(async () => {
    checkPrestigeSoon.timer = null;
    if (!quest.ui || quest.ui.logSync === false || !state.questLogProgress) return;
    if (document.querySelector('dialog[open]')) { checkPrestigeSoon(); return; }   // wait for other windows
    checkPrestigeSoon.busy = true;
    try {
      const pres = await askPrestigeNotice();
      if (pres !== 'cancel' && pres !== 'skip') await handlePrestigeResult(pres);
    } catch (e) {
      console.warn('[prestige] check failed', e);
    } finally {
      checkPrestigeSoon.busy = false;
    }
  }, 1500);
}

/**
 * The prestige / new-wipe window.
 * @param {{force?:boolean}} [opts] force = opened with "New wipe or prestige…" in Settings, even if nothing was detected
 * @returns {Promise<'cancel'|'keep'|'cutoff'|'manual'|'skip'>} skip = nothing detected / already answered
 */
async function askPrestigeNotice(opts = {}) {
  const force = Boolean(opts && opts.force);
  const mode = normMode(quest.progressMode || state.gameMode);
  const prog = state.questLogProgress && state.questLogProgress.modes && state.questLogProgress.modes[mode];
  const pres = (prog && prog.prestige) || null;
  quest.pendingCutoff = null;
  const detected = Boolean(pres && pres.prestige);
  if (!detected && !force) return 'skip';
  // The same reset is only asked about once (saved), a newer one asks again.
  const presKey = `${mode}@${(pres && pres.at) || 0}`;
  if (!force && prestigeDismissed.has(presKey)) return 'skip';
  const dlg = $('#prestige-dialog');
  if (!dlg || typeof dlg.showModal !== 'function' || dlg.open) return 'skip';
  if (!force) prestigeDismissed.add(presKey);

  const label = modeLabel(mode);
  const fmt = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : 'unknown time');
  const hasAt = Number.isFinite(Number(pres && pres.at)) && Number(pres.at) > 0;
  const rep = (pres && pres.repeated && pres.repeated[0]) || null;
  const repName = rep ? questNameOf(rep.questId) : '';

  let why = '';
  if (pres && pres.source === 'reaccepted') {
    why = `${repName} was accepted again after you had completed it. That only happens on a fresh character, after a wipe or a prestige.`;
  } else if (pres && pres.source === 'starter') {
    why = 'The six quests a new character starts with were handed out again.';
  } else if (detected) {
    why = rep ? `${repName} was accepted ${rep.count} times.` : 'Some quests were accepted more than once.';
  }
  const boundary = hasAt
    ? `The new character seems to start at ${fmt(pres.at)}; change it below if that's wrong.`
    : 'Pick when the new character started.';

  $('#prestige-title').textContent = detected ? `New wipe or prestige in ${label}?` : `New wipe or prestige in ${label}`;
  $('#prestige-text').textContent = detected
    ? `${why} The logs still hold the old character's quests, and reading them as they are would mark old quests as done or in progress. ${boundary}`
    : `Pick when your new ${label} character started. Quest messages from before that are ignored, and your ${label} quest marks are cleared so sync can rebuild them.`;

  const timeInput = $('#prestige-time');
  const toLocalInput = (ms) => {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  if (timeInput) timeInput.value = hasAt ? toLocalInput(pres.at) : '';
  const keepBtn = dlg.querySelector('button[value="keep"]');
  if (keepBtn) keepBtn.hidden = !detected;

  quest.pendingCutoff = { mode, at: hasAt ? pres.at : null };
  const ret = await new Promise((resolve) => {
    const onClose = () => {
      dlg.removeEventListener('close', onClose);
      resolve(dlg.returnValue || 'cancel');   // Esc = cancel
    };
    dlg.returnValue = '';
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });
  if (ret === 'cutoff') {
    const picked = timeInput && timeInput.value ? new Date(timeInput.value).getTime() : NaN;
    if (!Number.isFinite(picked) || picked <= 0) return 'cancel';
    quest.pendingCutoff = { mode, at: picked };
  }
  return ['cancel', 'keep', 'cutoff'].includes(ret) ? ret : 'cancel';
}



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
  // The graph view was removed: the window is always the "next up" list.
  questLine.view = 'list';
  questLine.filter = ['todo', 'active', 'done'].includes(cfg.lineFilter) ? cfg.lineFilter : 'todo';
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

  // Quest sync from the game logs (Settings -> Game folders): on by default; the switch pauses it.
  const syncBox = $('#set-log-sync');
  const paintLogSync = () => {
    if (syncBox) syncBox.checked = quest.ui.logSync !== false;
    paintLogState();
  };
  const applyLogSync = () => {
    if (state.questLogProgress) applyQuestLogProgress(state.questLogProgress);
    api.questLogSync().then((data) => { if (data) applyQuestLogProgress(data); }).catch(() => {});
  };
  if (syncBox) {
    syncBox.addEventListener('change', async () => {
      const turningOn = syncBox.checked;
      quest.ui.logSync = turningOn;
      saveQuestCfg();
      paintLogSync();
      if (!turningOn) return;
      // A prestige / new wipe in the logs would bring the old character's quests back: ask first.
      const pres = await askPrestigeNotice();
      if (pres === 'cancel') {
        quest.ui.logSync = false;
        saveQuestCfg();
        paintLogSync();
        return;
      }
      await handlePrestigeResult(pres);
      applyLogSync();
    });
  }
  paintLogSync();

  // "Read again": after moving or editing log files, read every session again.
  const setLogRefresh = $('#set-log-refresh');
  if (setLogRefresh) {
    setLogRefresh.addEventListener('click', async () => {
      const el = $('#set-log-state');
      if (el) el.textContent = 'Reading the logs again…';
      setLogRefresh.disabled = true;
      try {
        const data = await api.questLogSync();
        if (data) applyQuestLogProgress(data);
        paintLogState();
      } catch (e) {
        console.warn('[questlog] read again failed', e);
        if (el) el.textContent = 'Reading the logs failed. Try Disconnect and Connect again.';
      } finally {
        setLogRefresh.disabled = false;
      }
    });
  }

  // "New wipe or prestige…": set where the new character starts without waiting for detection.
  const setLogPrestige = $('#set-log-prestige');
  if (setLogPrestige) {
    setLogPrestige.addEventListener('click', async () => {
      const pres = await askPrestigeNotice({ force: true });
      if (pres === 'cancel' || pres === 'skip') return;
      await handlePrestigeResult(pres);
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

  // The panel has four filters (This map / Tracked / Has a key / Done). The old trader, level
  // and "has location" filters are gone, so a value saved by an older version must not keep
  // filtering the list with no control left to turn it off.
  quest.ui.trader = '';
  quest.ui.levelMax = 0;
  quest.ui.locationOnly = false;
  // "Done" lists finished and skipped quests together (they used to be two separate filters).
  quest.ui.showDone = quest.ui.showIgnored = Boolean(quest.ui.showDone || quest.ui.showIgnored);
  syncQuestChips();
  for (const [sel, key] of QUEST_CHIPS) {
    $(sel).addEventListener('click', () => {
      quest.ui[key] = !quest.ui[key];
      if (key === 'showDone') quest.ui.showIgnored = quest.ui.showDone;
      syncQuestChips();
      refreshQuests();
      saveQuestCfg();
    });
  }
  qrWireList();

  // Settings → Quest list: grouping, kill objectives, clear all
  const groupSel = $('#quest-group');
  groupSel.value = quest.ui.groupBy;
  groupSel.addEventListener('change', () => {
    quest.ui.groupBy = groupSel.value;
    quest.ui.groupByTrader = groupSel.value !== 'none';
    refreshQuests({ listOnly: true });   // grouping only changes the list, not the map
    saveQuestCfg();
  });
  const killBox = $('#set-quest-kill');
  killBox.checked = Boolean(quest.ui.showKill);
  killBox.addEventListener('change', () => {
    quest.ui.showKill = killBox.checked;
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
    const detail = `${counts.checked} tracked · ${counts.done} done · ${counts.skip + counts.ignored} skipped`;
    const syncing = quest.ui.logSync !== false && state.folders && state.folders.logs && state.folders.logs.state === 'watching';
    const syncNote = syncing ? '\nQuest sync will only read game log entries from now on for this mode.' : '';
    if (!confirm(`Clear all ${modeLabel(quest.progressMode)} quests (${detail})?\nThe quest markers disappear from the map too.${syncNote}`)) return;
    quest.checked.clear();
    if (questLine.done) questLine.done.clear();
    if (questLine.skip) questLine.skip.clear();
    if (questLine.ignored) questLine.ignored.clear();
    // Older log entries no longer count for this mode, or quest sync would put them straight back.
    try { api.clearAllQuests && api.clearAllQuests({ mode: quest.progressMode }); } catch {}
    refreshQuests();
    saveQuestCfg();
    // 任务线弹窗开着就一起重画 —— 它按 quest.checked 算「进行中/已完成」，不重画的话
    // 里面还留着刚才那套绿线，得关掉重开才刷新（用户 2026-11-15 报的就是这个）。
    qlRepaintSoon();
  });

  // Ctrl+F (search quests) is a keyboard shortcut now: see initKeyboardShortcuts.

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
    quest.taskById = new Map((dump.tasks || []).map((t) => [String(t.id), t]));
    // A log result that arrived before the quest list did: apply it now.
    if (state.questLogProgress) setTimeout(() => applyQuestLogProgress(state.questLogProgress), 0);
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
  view: 'list',         // always 'list' now (the graph view was removed)
  filter: 'todo',       // Quest lines window: 'todo' (not finished) / 'active' (started) / 'done' (finished)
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
    if (dlg && dlg.open) qlRender();   // a line finished 2 s ago can now leave the "To do" list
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
  const sel = CSS.escape(id);
  return box.querySelector(`.qn-next[data-next="${sel}"]`) || box.querySelector(`.qn-step[data-step="${sel}"]`);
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

// ---- Quest lines window: a "next up" list grouped by trader ----
// Each line shows step dots and its next quest with Track / Done, so nothing needs opening.
// Opening a line lists every step (tick = done, plus Track / Skip on hover).

const qnIds = (t) => (t.ids && t.ids.length ? t.ids : [String(t.id)]).map(String);

function qnStepState(t) {
  const ids = qnIds(t);
  return {
    done: ids.some((id) => questLine.done.has(id)),
    skipped: ids.some((id) => questLine.ignored.has(id)),
    tracked: ids.some((id) => quest.checked.has(id)),
  };
}

/** "Postman Pat - Part" -> "Postman Pat" (series lines are named after the shared part of their steps). */
function qnLineName(line) {
  const n = String(line.name || '').replace(/\s*[-–—:]?\s*Part\s*$/i, '').replace(/\s*[-–—:]\s*$/, '').trim();
  return n || String(line.name || 'Quest line');
}

function qnLineInfo(line) {
  const steps = line.tasks.map((t) => ({ t, ...qnStepState(t) }));
  const done = steps.filter((s) => s.done).length;
  const left = steps.filter((s) => !s.done && !s.skipped).length;
  return {
    steps,
    done,
    total: steps.length,
    left,
    finished: steps.length > 0 && left === 0,
    started: steps.some((s) => s.done || s.tracked || s.skipped),
    next: nextStepOf(line, questLine.done, questLine.ignored),
  };
}

function qnStepHtml(line, s, i, info) {
  const t = s.t;
  const id = escapeHtml(t.id);
  const isNext = info.next === t;
  const cls = ['qn-step', s.done && 'done', s.skipped && 'skip', isNext && 'next', s.tracked && 'track'].filter(Boolean).join(' ');
  return `<li class="${cls}" data-step="${id}">
    <button type="button" class="qn-tick" data-done="${id}" aria-pressed="${s.done}" aria-label="${s.done ? 'Mark not done' : 'Mark done'}" title="${s.done ? 'Mark not done' : 'Mark done'}"></button>
    <span class="qn-step-n">${line.sequential !== false ? i + 1 : '·'}</span>
    <button type="button" class="qn-task" data-focus="${id}" title="Show it in the quest panel">${escapeHtml(t.name)}${t.stepHint ? ` <i>${escapeHtml(t.stepHint)}</i>` : ''}</button>
    ${s.tracked ? '<span class="qn-pill">Tracking</span>' : ''}${s.skipped ? '<span class="qn-pill skip">Skipped</span>' : ''}
    <span class="qn-step-acts">
      ${s.done || s.skipped ? '' : `<button type="button" class="qn-mini" data-track="${id}">${s.tracked ? 'Untrack' : 'Track'}</button>`}
      ${s.done ? '' : `<button type="button" class="qn-mini" data-skip="${id}" title="${s.skipped ? 'Put this step back in the line' : 'Skipped or failed: drop this step and stop tracking it'}">${s.skipped ? 'Unskip' : 'Skip'}</button>`}
    </span>
  </li>`;
}

function qnLineHtml(line, info, open) {
  const lid = escapeHtml(line.id);
  const ordered = line.sequential !== false;
  const dots = info.steps.map((s) => {
    const cls = s.done ? 'done' : s.skipped ? 'skip' : info.next === s.t ? 'next' : s.tracked ? 'track' : '';
    return `<i${cls ? ` class="${cls}"` : ''}></i>`;
  }).join('');
  let nextRow = '';
  // An open line lists every step (next one highlighted), so the "Next" row would only repeat it.
  const showNext = !open && !info.finished;
  if (showNext && ordered && info.next) {
    const t = info.next;
    const id = escapeHtml(t.id);
    const st = qnStepState(t);
    nextRow = `<div class="qn-next" data-next="${id}">
      <span class="qn-next-label">Next</span>
      <button type="button" class="qn-task" data-focus="${id}" title="Show it in the quest panel">${escapeHtml(t.name)}</button>
      ${t.level ? `<span class="qn-lv">Lv ${t.level}</span>` : ''}
      <span class="qn-acts">
        <button type="button" class="qn-btn qn-track${st.tracked ? ' on' : ''}" data-track="${id}" aria-pressed="${st.tracked}" title="${st.tracked ? 'Stop showing it on the map' : 'Show its objectives on the map and in the quest panel'}">${st.tracked ? 'Tracking' : 'Track'}</button>
        <button type="button" class="qn-btn qn-done" data-done="${id}" title="Finished it: mark it done and move on to the next step">Done</button>
      </span>
    </div>`;
  } else if (showNext) {
    nextRow = `<div class="qn-next qn-any"><span class="qn-next-label">Any order</span><span class="qn-left">${info.left} left · open the line to tick them off</span></div>`;
  }
  const body = open
    ? `<ol class="qn-steps">${info.steps.map((s, i) => qnStepHtml(line, s, i, info)).join('')}</ol>
      <div class="qn-line-foot"><button type="button" class="qn-link" data-line-done="${lid}">${info.finished ? 'Undo the whole line' : 'Mark the whole line done'}</button></div>`
    : '';
  const state = info.finished ? ' finished' : info.started ? ' started' : '';
  return `<div class="qn-line${state}${open ? ' open' : ''}" data-line="${lid}">
    <button type="button" class="qn-line-head" data-toggle-line="${lid}" aria-expanded="${open}" title="${open ? 'Hide the steps' : 'Show every step'}">
      <span class="qn-name">${escapeHtml(qnLineName(line))}</span>
      <span class="qn-dots" aria-hidden="true">${dots}</span>
      <span class="qn-count">${info.done}/${info.total}</span>
      <svg class="qn-chev" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
    ${nextRow}${body}
  </div>`;
}

const QN_EMPTY = {
  todo: 'Every quest line is finished.',
  active: 'Nothing in progress yet. Press <b>Track</b> or <b>Done</b> on a line to start it.',
  done: 'No finished lines yet.',
};

function renderQuestLines() {
  const box = $('#ql-list');
  if (!box) return;
  const lines = qlEnsureLines();
  const countEl = $('#ql-count');
  if (!lines.length) {
    box.innerHTML = '<div class="qn-empty">Quest data hasn\'t loaded yet; wait a moment or reload the page.</div>';
    if (countEl) countEl.textContent = '';
    return;
  }
  const query = String(questLine.query || '').trim();
  const filter = ['todo', 'active', 'done'].includes(questLine.filter) ? questLine.filter : 'todo';
  const fresh = questLine.justDone;
  let inProgress = 0;
  let finished = 0;
  const groups = [];
  for (const line of lines) {
    const multi = line.tasks.length > 1;
    if (!multi && !query) continue;   // single quests only show up when searched for
    const info = qnLineInfo(line);
    if (multi) {
      if (info.finished) finished++;
      else if (info.started) inProgress++;
    }
    if (query) {
      if (!lineMatchesQuery(line, query)) continue;
    } else {
      // A line finished a moment ago stays put for 2 s so the click visibly lands.
      const justFinished = info.finished && fresh && line.tasks.some((t) => qnIds(t).some((id) => fresh.has(id)));
      const finishedNow = info.finished && !justFinished;
      if (filter === 'todo' && finishedNow) continue;
      if (filter === 'active' && (!info.started || finishedNow)) continue;
      if (filter === 'done' && !info.finished) continue;
    }
    const open = Boolean(query) || questLine.expanded.has(line.id);
    const trader = line.traderName || 'Other';
    let g = groups[groups.length - 1];
    if (!g || g.trader !== trader) { g = { trader, items: [] }; groups.push(g); }
    g.items.push(qnLineHtml(line, info, open));
  }

  if (countEl) countEl.innerHTML = `<b>${inProgress}</b> in progress · ${finished} finished`;
  // A search looks through every line, so the To do / In progress / Finished filter is on hold.
  const tools = document.querySelector('#questline-dialog .qn-tools');
  if (tools) tools.classList.toggle('searching', Boolean(query));
  const keepScroll = box.scrollTop;
  box.innerHTML = groups.length
    ? groups.map((g) => `<section class="qn-trader"><h3>${escapeHtml(g.trader)} <span>${g.items.length}</span></h3>${g.items.join('')}</section>`).join('')
    : `<div class="qn-empty">${query ? `No quest lines match "${escapeHtml(query)}".` : QN_EMPTY[filter]}</div>`;
  box.scrollTop = keepScroll;
}

function qlSyncFilterBtns() {
  const filter = questLine.filter || 'todo';
  for (const b of document.querySelectorAll('[data-ql-filter]')) {
    const on = b.dataset.qlFilter === filter;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  }
}

/** One click handler for the whole list (rows are rebuilt on every render). */
function qnWireList() {
  const box = $('#ql-list');
  if (!box) return;
  box.addEventListener('click', (e) => {
    const el = e.target.closest('button');
    if (!el || !box.contains(el)) return;
    const d = el.dataset;
    if (d.toggleLine) {
      if (questLine.expanded.has(d.toggleLine)) questLine.expanded.delete(d.toggleLine);
      else questLine.expanded.add(d.toggleLine);
      saveQuestCfg();
      qlRender();
    } else if (d.focus) {
      focusQuest(d.focus, { fromLine: true });
    } else if (d.track) {
      const hit = qlStepOf(d.track);
      const ids = hit ? hit.ids : [d.track];
      const on = !ids.some((id) => quest.checked.has(id));
      if (on) qlSetTaskChecked(d.track, true);
      else for (const id of ids) qlSetTaskChecked(id, false);
      qlRender();
    } else if (d.done) {
      const want = !qlIsDone(d.done);
      const at = centerOf(el);   // before the re-render replaces the button
      if (qlSetTaskDone(d.done, want, { at, advance: true }) && want) qlRevealNext(d.done);
    } else if (d.skip) {
      const want = !qlIsIgnored(d.skip);
      if (!qlSetTaskIgnored(d.skip, want)) return;
      qlRender();
      if (want) flashQuestStat('Marked "skipped / failed": no longer tracked or drawn (the "Skipped / failed" filter shows it again)');
    } else if (d.lineDone) {
      const line = qlEnsureLines().find((l) => String(l.id) === d.lineDone);
      if (!line) return;
      const at = centerOf(el);
      const allDone = lineProgress(line, questLine.done).done === line.tasks.length;
      for (const t of line.tasks) qlSetTaskDone(t.id, !allDone, { silent: true });
      // A finished line has nothing left to track on the map.
      if (!allDone) for (const t of line.tasks) for (const id of qnIds(t)) setQuestChecked(id, false);
      qgHoldFresh(line.tasks.flatMap(qnIds));
      saveQuestCfg();
      refreshQuests();
      qlRender();
      if (!allDone && at) burstFireworks(at.x, at.y, { count: 64, power: 8.4 });
    }
  });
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
  renderQuestLines();
}

function qlPlaceWindow(dlg) {
  // Sits on the right under the top bar (the bar can wrap, so measure it). Width comes from CSS.
  const area = $('#workarea');
  const top = area ? area.getBoundingClientRect().top : 0;
  dlg.style.setProperty('--ql-top', `${Math.max(0, Math.round(top)) + 8}px`);
}

async function qlOpen() {
  if (QUEST_LINE_DETACHED) return;
  const dlg = $('#questline-dialog');
  if (!dlg) return;
  if (!dlg.open) {
    // show(), not showModal(): the map behind stays usable.
    dlg.show();
    qlPlaceWindow(dlg);
  }
  if (!quest.dump) {
    const l = $('#ql-list');
    if (l) l.innerHTML = '<div class="qn-empty">Loading quest data…</div>';
    try { await ensureQuestData(); } catch { /* the render explains what's missing */ }
  }
  // Re-infer progress from the tracked quests (they may have changed since last time).
  qlSyncFromActive();
  qlSyncFilterBtns();
  qlRender();
}

function qlClose() {
  const dlg = $('#questline-dialog');
  if (dlg && dlg.open) dlg.close();
}

function qlInit() {
  const open = $('#questline-open');
  if (QUEST_LINE_DETACHED) {
    if (open) open.disabled = true;
    return;
  }
  if (open) open.addEventListener('click', () => {
    const d = $('#questline-dialog');
    if (d && d.open) qlClose();
    else qlOpen();
  });
  const close = $('#ql-close');
  if (close) close.addEventListener('click', qlClose);
  const dlg = $('#questline-dialog');
  // A non-modal dialog gets no "cancel" on Esc: handle Esc here (first press clears the search).
  if (dlg) dlg.addEventListener('cancel', (e) => { e.preventDefault(); qlClose(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const d = $('#questline-dialog');
    if (!d || !d.open) return;
    const q = $('#ql-q');
    if (q && document.activeElement === q && q.value) {
      q.value = '';
      questLine.query = '';
      qlRender();
      return;
    }
    qlClose();
  });
  window.addEventListener('resize', () => {
    const d = $('#questline-dialog');
    if (d && d.open) qlPlaceWindow(d);
  });

  const q = $('#ql-q');
  if (q) {
    q.value = questLine.query;
    q.addEventListener('input', () => {
      questLine.query = q.value;
      clearTimeout(questLine.searchTimer);
      questLine.searchTimer = setTimeout(() => qlRender(), 100);
    });
  }
  for (const b of document.querySelectorAll('[data-ql-filter]')) {
    b.addEventListener('click', () => {
      if (questLine.filter === b.dataset.qlFilter) return;
      questLine.filter = b.dataset.qlFilter;
      qlSyncFilterBtns();
      saveQuestCfg();
      const list = $('#ql-list');
      if (list) list.scrollTop = 0;
      qlRender();
    });
  }
  qlSyncFilterBtns();
  qnWireList();

  const reset = $('#ql-reset');
  if (reset) {
    reset.addEventListener('click', () => {
      if (!questLine.done.size && !questLine.ignored.size) return;
      const bits = [];
      if (questLine.done.size) bits.push(`${questLine.done.size} done`);
      if (questLine.ignored.size) bits.push(`${questLine.ignored.size} skipped`);
      if (!confirm(`Clear every quest line mark (${bits.join(' + ')})? Tracked quests stay tracked.`)) return;
      questLine.done.clear();
      questLine.skip.clear();
      questLine.ignored.clear();
      saveQuestCfg();
      refreshQuests();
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
  story.saveTimer = setTimeout(writeStoryCfg, 400);
}

function writeStoryCfg() {
  clearTimeout(story.saveTimer);
  story.saveTimer = null;
  api.setConfig({
    story: {
      byMode: serializeStoryByMode(story.byMode),
      // 老版本只读这两个字段（当前模式的镜像），留着不费事，也方便回退
      checked: [...story.checked],
      choices: { ...story.choices },
    },
  }).catch(() => {});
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
  quest.saveTimer = setTimeout(writeQuestCfg, 400);
}

// Closing or switching away from the tab: save waiting quest / story changes now instead of
// after the 0.4 s wait, or the last click before closing would be lost.
function flushPendingSaves() {
  if (quest.saveTimer) writeQuestCfg();
  if (story.saveTimer) writeStoryCfg();
  if (api.flushSaves) api.flushSaves();
}
addEventListener('pagehide', flushPendingSaves);
addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushPendingSaves(); });

function writeQuestCfg() {
  clearTimeout(quest.saveTimer);
  quest.saveTimer = null;
  {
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
        keyOnly: Boolean(quest.ui.keyOnly),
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
        lineFilter: questLine.filter || 'todo',
      },
    }).catch(() => {});
  }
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

// ---------------------------------------------------------------------------
// Quest panel list (design: B's header + chips, A's cards, B's numbered steps)
//   row:    round Track button · name (Barlow Condensed) · map pills + "2 steps · 1 key" · Done
//   opened: numbered steps with the key / items each one needs, then Show on map · Guide · Wiki · Skip
// Clicks are handled once on #quest-list (qrWireList), not per row.
// ---------------------------------------------------------------------------

/** The four filter chips: [button, quest.ui key]. "Done" also drives showIgnored (see initQuests). */
const QUEST_CHIPS = [['#qc-map', 'mapOnly'], ['#qc-checked', 'checkedOnly'], ['#qc-key', 'keyOnly'], ['#qc-done', 'showDone']];

function syncQuestChips() {
  for (const [sel, key] of QUEST_CHIPS) {
    const btn = $(sel);
    if (!btn) continue;
    const on = Boolean(quest.ui[key]);
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  }
}

// Line icons (stroke = currentColor)
const ICON_KEY = '<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3M15 8l2 2"/></svg>';
const ICON_BOX = '<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><path d="M3 7l9-4 9 4-9 4Z"/><path d="M3 7v10l9 4 9-4V7M12 11v10"/></svg>';
const ICON_TRACK = '<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/><circle class="qr-track-dot" cx="12" cy="12" r="2.5"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>';
const ICON_CHECK = '<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><path d="M5 12l5 5 9-10"/></svg>';
const ICON_UNDO = '<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
const ICON_EYE = '<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
const ICON_EYE_OFF = '<svg class="ico" aria-hidden="true" viewBox="0 0 24 24"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.9 10.9 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.2M6.6 6.6A17.3 17.3 0 0 0 2 12s3.5 7 10 7a9.8 9.8 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
const ICON_CHEVRON = '<svg class="ico qt-chev" aria-hidden="true" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Keys / items a quest needs (cached per quest object: the panel asks for it on every render). */
const questBringCache = new WeakMap();
function questBringOf(task) {
  let b = questBringCache.get(task);
  if (!b) {
    b = questBringList(task, questItemName);
    questBringCache.set(task, b);
  }
  return b;
}

/** Map names inside objective text are shown in bold ("... near Gate 3 on <b>Factory</b>"). */
const reEscape = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let questMapNameRe = null;
function boldMapNames(text) {
  if (questMapNameRe === null && quest.dump) {
    const names = [...new Set(Object.values(quest.dump.maps || {}).map((m) => m && m.name).filter(Boolean))]
      .sort((a, b) => b.length - a.length);
    const alt = names.map((n) => reEscape(escapeHtml(n))).join('|');
    questMapNameRe = names.length ? new RegExp('\\b(' + alt + ')\\b', 'g') : false;
  }
  const html = escapeHtml(text);
  return questMapNameRe ? html.replace(questMapNameRe, '<b>$1</b>') : html;
}

/** Map pills on a row: the map you are on first (highlighted), at most two, then "+N". */
function questMapPills(task, mapId) {
  const maps = quest.dump.maps || {};
  const ids = [...(task.maps || [])].sort((a, b) => (b === mapId) - (a === mapId));
  const seen = new Set();
  const list = [];
  for (const id of ids) {
    const n = maps[id] && maps[id].name;
    if (!n || seen.has(n)) continue;
    seen.add(n);
    list.push({ n, here: id === mapId });
  }
  if (!list.length) return '<span class="qr-map any">Any map</span>';
  const shown = list.slice(0, 2).map((m) => `<span class="qr-map${m.here ? ' here' : ''}">${escapeHtml(m.n)}</span>`).join('');
  const rest = list.slice(2);
  return shown + (rest.length ? `<span class="qr-map more" title="${escapeHtml(rest.map((m) => m.n).join(', '))}">+${rest.length}</span>` : '');
}

/** Plain-language facts after the pills: "Lv 12 · 2 steps · 1 key". */
function questFactsText(task) {
  const objs = task.objectives || [];
  const required = objs.filter((o) => !o.optional).length;
  const optional = objs.length - required;
  const bring = questBringOf(task);
  const parts = [];
  if (task.level > 0) parts.push(`Lv ${task.level}`);
  if (required) parts.push(plural(required, 'step') + (optional ? ` + ${optional} optional` : ''));
  else if (optional) parts.push(`${plural(optional, 'optional step')}`);
  if (bring.keys.length) parts.push(plural(bring.keys.length, 'key'));
  if (bring.items.length) parts.push(`${plural(bring.items.length, 'item')} to bring`);
  if (!objs.some((o) => (o.zones && o.zones.length) || (o.spots && o.spots.length))) parts.push('no map marker');
  return parts.join(' · ');
}

function questGroupCountHtml(tracked, total) {
  const all = plural(total, 'quest');
  return tracked ? `<span class="quest-trader-checked">${tracked} tracked</span> · ${all}` : all;
}

/** After tracking / untracking: only the group heading's count changes (no full redraw). */
function updateQuestGroupCount(row) {
  const sec = row && row.closest ? row.closest('.quest-trader-group') : null;
  if (!sec) return;
  const el = sec.querySelector('.quest-trader-count');
  if (!el) return;
  const rows = [...sec.querySelectorAll('.quest-row')];
  const tracked = rows.filter((r) => quest.checked.has(String(r.dataset.taskId))).length;
  el.innerHTML = questGroupCountHtml(tracked, rows.length);
}

/** Footer line: "Customs · 2 tracked here · 31 shown". */
function questStatText() {
  if (!quest.dump) return 'Not loaded';
  const shown = quest.lastListCount || 0;
  const mapId = currentMapId();
  const tracked = quest.checked.size;
  if (!mapId || !state.detail) return `${shown} shown · ${tracked} tracked`;
  let here = 0;
  for (const id of quest.checked) {
    const t = quest.taskById && quest.taskById.get(String(id));
    if (t && (t.maps || []).includes(mapId)) here++;
  }
  return `${state.detail.name} · ${here} tracked here${tracked > here ? ` (${tracked} in all)` : ''} · ${shown} shown`;
}

function refreshQuestStatLight() {
  const stat = $('#quest-stat');
  if (!stat) return;
  // A short message (flashQuestStat) is showing: update the line that comes back after it.
  if (questStatTimer) stat.dataset.keep = questStatText();
  else stat.textContent = questStatText();
}

/** Why the list is empty, and which filter to turn off. */
function questEmptyHint(o, hiddenDone) {
  if (hiddenDone) {
    return hiddenDone === 1
      ? 'The only quest left here is done or skipped.<br>Turn on <b>Done</b> to see it.'
      : `The ${hiddenDone} quests left here are done or skipped.<br>Turn on <b>Done</b> to see them.`;
  }
  if (o.checkedOnly && !quest.checked.size) return 'You are not tracking any quests yet.<br>Turn off <b>Tracked</b>, then press the round button next to a quest.';
  if (o.showDone && !o.query) return 'Nothing here is done or skipped yet.<br>Press <b>Done</b> on a quest and it moves to this list.';
  if (o.query) return 'No quests match your search.';
  const off = [];
  if (o.mapOnly && o.mapId) off.push('This map');
  if (o.checkedOnly) off.push('Tracked');
  if (quest.ui.keyOnly) off.push('Has a key');
  if (off.length) return `No quests match.<br>Try turning off ${off.map((x) => `<b>${x}</b>`).join(' or ')}.`;
  return 'No quests to show.';
}

/**
 * Redraw the quest panel and sync the map layer.
 * `listOnly: true` (search box, grouping) skips the map layer, legend, map picker and
 * "Bring to this map": none of them depend on the search, and syncQuestLayer is the slow part.
 */
function refreshQuests({ listOnly = false } = {}) {
  const list = $('#quest-list');
  const keepScroll = list.scrollTop;
  quest.lastMapId = currentMapId();

  if (!quest.dump) {
    list.innerHTML = '<div class="quest-empty">Loading quest data…</div>';
    $('#quest-stat').textContent = 'Not loaded';
    renderQuestCarry();
    return;
  }

  const tasks = quest.dump.tasks || [];
  const mapId = currentMapId();
  const filterOpts = {
    query: quest.ui.query,
    mapId,
    mapOnly: Boolean(quest.ui.mapOnly),
    locationOnly: false,
    checkedOnly: Boolean(quest.ui.checkedOnly),
    checked: quest.checked,
    showKill: Boolean(quest.ui.showKill),
    // Done and skipped quests stay out of the list unless "Done" is on (then only they show).
    doneIds: questLine.done,
    showDone: Boolean(quest.ui.showDone),
    ignoredIds: questLine.ignored,
    showIgnored: Boolean(quest.ui.showIgnored),
  };
  const keyOnly = Boolean(quest.ui.keyOnly);
  const run = (opts) => {
    const out = filterTasks(tasks, quest.tradersById, opts);
    return keyOnly ? out.filter((t) => questBringOf(t).keys.length) : out;
  };
  const filtered = run(filterOpts);
  // Empty only because everything left is done / skipped? Then say so (needs one more pass).
  const doneView = filterOpts.showDone || filterOpts.showIgnored;
  const hiddenDone = (!filterOpts.query && !filtered.length && !doneView && (questLine.done.size || questLine.ignored.size))
    ? run({ ...filterOpts, showDone: true, showIgnored: true }).length
    : 0;

  let drawn;
  if (listOnly && quest.lastDrawn != null) {
    drawn = quest.lastDrawn;
  } else {
    drawn = syncQuestLayer();
    quest.lastDrawn = drawn;
    renderQuestCarry();
    renderLegend();
    renderMapSelect();
  }

  list.innerHTML = '';
  if (!tasks.length) {
    list.innerHTML = '<div class="quest-empty">Quest data didn\'t load; try reloading the page.</div>';
  } else if (!filtered.length) {
    list.innerHTML = `<div class="quest-empty">${questEmptyHint(filterOpts, hiddenDone)}</div>`;
  } else if (quest.ui.groupBy === 'none') {
    const flat = [...filtered].sort((a, b) => (a.level || 0) - (b.level || 0) || String(a.name).localeCompare(String(b.name), 'en'));
    const rows = document.createElement('div');
    rows.className = 'quest-rows quest-rows-flat';
    for (const t of flat) rows.appendChild(questRow(t, mapId, { showTrader: true }));
    list.appendChild(rows);
  } else if (quest.ui.groupBy === 'map') {
    // One section per map (current map first). With "This map" on, only this map's section.
    const groups = groupTasksByMap(filtered, questMapOrder(), {
      onlyMapId: quest.ui.mapOnly ? mapId : null,
      firstMapId: mapId,
    });
    const frag = document.createDocumentFragment();
    for (const g of groups) frag.appendChild(questTraderSection(g, mapId, { showTrader: true }));
    list.appendChild(frag);
  } else {
    const frag = document.createDocumentFragment();
    for (const g of groupTasks(filtered, quest.tradersById)) frag.appendChild(questTraderSection(g, mapId));
    list.appendChild(frag);
  }
  syncQuestColorStrips();
  list.scrollTop = keepScroll;
  quest.lastListCount = filtered.length;
  refreshQuestStatLight();
}

/** Maps for "By map" grouping, in the map picker's order (plus names for any map not in it). */
function questMapOrder() {
  const out = (state.maps || []).map((m) => ({ id: m.id, name: m.name }));
  const known = new Set(out.map((m) => m.id));
  for (const [id, m] of Object.entries((quest.dump && quest.dump.maps) || {})) {
    if (!known.has(id)) out.push({ id, name: (m && m.name) || id });
  }
  return out;
}

/** One trader (or map) section: a sticky heading that folds the section, then its rows. */
function questTraderSection(group, mapId, rowOpts = {}) {
  const sec = document.createElement('section');
  sec.className = 'quest-trader-group';
  const collapsed = quest.collapsedTraders.has(group.trader.id);
  sec.classList.toggle('collapsed', collapsed);

  const tracked = group.tasks.filter((t) => quest.checked.has(t.id)).length;
  const nick = group.trader.nickname && group.trader.nickname !== group.trader.name ? group.trader.nickname : '';
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'quest-trader-head';
  head.setAttribute('aria-expanded', String(!collapsed));
  head.innerHTML = `<span class="quest-trader-name">${escapeHtml(group.trader.name)}</span>`
    + (nick ? `<span class="quest-trader-en">${escapeHtml(nick)}</span>` : '')
    + `<span class="quest-trader-count">${questGroupCountHtml(tracked, group.count)}</span>${ICON_CHEVRON}`;
  head.addEventListener('click', () => {
    const willCollapse = !quest.collapsedTraders.has(group.trader.id);
    if (willCollapse) quest.collapsedTraders.add(group.trader.id);
    else quest.collapsedTraders.delete(group.trader.id);
    sec.classList.toggle('collapsed', willCollapse);
    head.setAttribute('aria-expanded', String(!willCollapse));
    // Folding from the middle of a long section: bring its heading back to the top of the list.
    if (willCollapse) {
      const list = $('#quest-list');
      if (list) {
        requestAnimationFrame(() => {
          const top = sec.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
          list.scrollTop = Math.max(0, top);
        });
      }
    }
  });
  sec.appendChild(head);

  const rows = document.createElement('div');
  rows.className = 'quest-rows';
  for (const task of group.tasks) rows.appendChild(questRow(task, mapId, rowOpts));
  sec.appendChild(rows);
  return sec;
}

/** Row element -> its quest (the data can hold two records with the same id, so not by id). */
const qrTask = new WeakMap();

const trackTitle = (on) => (on ? 'Tracking: drawn on the map. Click to stop tracking' : 'Track: draw this quest on the map');

/** One quest row. */
function questRow(task, mapId, opts = {}) {
  const id = String(task.id);
  const tracked = quest.checked.has(id);
  const done = qlIsDone(id);
  const skipped = questLine.ignored.has(id);
  const open = quest.expanded.has(id);
  const row = document.createElement('div');
  row.className = 'quest-row' + (tracked ? ' checked' : '') + (open ? ' open' : '') + (done ? ' is-done' : '') + (skipped ? ' is-skipped' : '');
  row.dataset.taskId = id;
  row.dataset.level = String(Number(task.level) || 0);
  qrTask.set(row, task);

  const name = escapeHtml(task.name);
  const status = done ? '<span class="qr-status">Done</span>' : (skipped ? '<span class="qr-status">Skipped</span>' : '');
  const trader = opts.showTrader ? `<span class="qr-trader">${escapeHtml((quest.tradersById.get(task.trader) || {}).name || 'Other')}</span>` : '';
  const kappa = task.kappa ? '<span class="qr-tag" title="Needed for the Kappa container">Kappa</span>' : '';
  row.innerHTML = `<span class="quest-row-color" aria-hidden="true"></span>
    <div class="qr-main">
      <button type="button" class="qr-track" data-act="track" aria-pressed="${tracked}" aria-label="${tracked ? 'Stop tracking' : 'Track'} ${name}" title="${trackTitle(tracked)}">${ICON_TRACK}</button>
      <div class="qr-text">
        <button type="button" class="qr-name" data-act="toggle" aria-expanded="${open}">${name}</button>
        <div class="qr-meta">${status}${trader}${questMapPills(task, mapId)}<span class="qr-facts">${escapeHtml(questFactsText(task))}</span>${kappa}</div>
      </div>
      <button type="button" class="qr-done${done ? ' on' : ''}" data-act="done" aria-label="${done ? 'Undo done' : 'Done'}: ${name}" title="${done ? 'Undo: put this quest back in your list' : 'Done: hides it from the list and moves its quest line on'}">${done ? ICON_UNDO : ICON_CHECK}<span class="qr-done-label">${done ? 'Undo' : 'Done'}</span></button>
    </div>`;
  if (open) row.appendChild(questDetail(task, mapId));
  return row;
}

/** Points of one step on the given map (zones and item spots). */
function questStepTargets(o, mapId) {
  if (!mapId || !o) return [];
  return [...(o.zones || []), ...(o.spots || [])].filter((p) => p.map === mapId);
}

/** Where "Show on map" goes: a point on this map, else the first other map that has one. */
function questShowTarget(task, mapId) {
  const showKill = Boolean(quest.ui.showKill);
  if (mapId) {
    const loc = taskLocation(task, mapId, { showKill, hiddenObjectives: quest.hiddenObjectives });
    const pts = [...loc.zones, ...loc.spots];
    if (pts.length) return { here: true, mapId, pt: pts[0] };
  }
  // Not on this map: the map of the first step that has a marker (steps are in quest order).
  for (const o of task.objectives || []) {
    if (typeGroup(o.type) === 'kill' && !showKill) continue;
    const pt = [...(o.zones || []), ...(o.spots || [])].find((p) => p.map && p.map !== mapId);
    if (pt) return { here: false, mapId: pt.map, pt };
  }
  return null;
}

/** Item names in a step: quest-only items (a package picked up earlier) have no name in the data. */
const stepItemName = (id) => (quest.dump && quest.dump.items && quest.dump.items[id]) || 'Quest item';

function questStepHtml(o, i, mapId) {
  const need = questBringList({ objectives: [o] }, stepItemName);
  const needs = [
    ...need.keys.map((g) => `<div class="qd-need">${ICON_KEY}<span>${escapeHtml(g.join(' or '))}</span></div>`),
    ...need.items.map((it) => `<div class="qd-need">${ICON_BOX}<span>${escapeHtml(it.name)}${it.count > 1 ? ` ×${it.count}` : ''}</span></div>`),
  ].join('');
  const targets = questStepTargets(o, mapId);
  const hidden = Boolean(o.id && quest.hiddenObjectives.has(o.id));
  let acts = '';
  if (targets.length) {
    const many = targets.length > 1;
    acts = `<div class="qd-step-acts">
        <button type="button" class="qd-go" data-act="step-go" data-obj="${i}" title="${many ? `This step can be done in ${targets.length} places. Click again for the next one` : 'Center this step on the map'}">${many ? `Show 1/${targets.length}` : 'Show'}</button>`
      + (o.id ? `<button type="button" class="qd-eye" data-act="step-hide" data-obj="${i}" aria-pressed="${hidden}" aria-label="${hidden ? 'Draw this step on the map' : 'Hide this step on the map'}" title="${hidden ? 'Hidden from the map. Click to draw it again' : 'Hide this step on the map'}">${hidden ? ICON_EYE_OFF : ICON_EYE}</button>` : '')
      + '</div>';
  }
  return `<li class="qd-step${o.optional ? ' optional' : ''}${hidden ? ' obj-hidden' : ''}">
      <span class="qd-n" aria-hidden="true">${i + 1}</span>
      <div class="qd-body"><div class="qd-text">${boldMapNames(o.text || '(no description)')}${o.optional ? ' <span class="qd-opt">optional</span>' : ''}</div>${needs}</div>
      ${acts}
    </li>`;
}

/** Opened quest: numbered steps, then Show on map · Guide · Wiki · Skip. */
function questDetail(task, mapId) {
  const wrap = document.createElement('div');
  wrap.className = 'quest-detail';
  const objs = task.objectives || [];
  const steps = objs.map((o, i) => questStepHtml(o, i, mapId)).join('');
  const target = questShowTarget(task, mapId);
  const show = target
    ? `<button type="button" class="qd-link qd-show" data-act="show-map" title="Track this quest and center it on the map">${target.here ? 'Show on map' : `Go to ${escapeHtml(mapNameOf(target.mapId))}`}</button>`
    : '<span class="qd-nomark" title="The quest data has no coordinates for this quest">No map marker</span>';
  const skipped = questLine.ignored.has(String(task.id));
  wrap.innerHTML = `${steps ? `<ol class="qd-steps">${steps}</ol>` : '<p class="qd-none">No objective data for this quest.</p>'}
    <div class="qd-links">${show}<button type="button" class="qd-link quest-detail-btn" data-act="guide" title="Guide screenshots, unlock requirements, prerequisites and rewards">Guide</button><a class="qd-link" href="${escapeHtml(questWikiUrl(task))}" target="_blank" rel="noopener noreferrer">Wiki</a>`
    + `<button type="button" class="qd-link qd-skip" data-act="skip" title="${skipped ? 'Put this quest back in your list' : 'Not doing it (or failed): stop tracking it and move it to Done'}">${skipped ? 'Unskip' : 'Skip'}</button></div>`;
  return wrap;
}

function qrToggleOpen(row, task) {
  const id = String(task.id);
  const open = !quest.expanded.has(id);
  if (open) quest.expanded.add(id);
  else quest.expanded.delete(id);
  row.classList.toggle('open', open);
  const nameBtn = row.querySelector('.qr-name');
  if (nameBtn) nameBtn.setAttribute('aria-expanded', String(open));
  const old = row.querySelector('.quest-detail');
  if (old) old.remove();
  if (open) row.appendChild(questDetail(task, currentMapId()));
}

/** Track / untrack from the list: repaint the row(s) in place, no full redraw (it would jump). */
function qrSetTracked(taskId, on) {
  const id = String(taskId);
  if (!setQuestChecked(id, on)) return;
  for (const r of document.querySelectorAll(`#quest-list .quest-row[data-task-id="${id}"]`)) {
    r.classList.toggle('checked', on);
    const b = r.querySelector('.qr-track');
    if (b) {
      b.setAttribute('aria-pressed', String(on));
      b.setAttribute('aria-label', `${on ? 'Stop tracking' : 'Track'} ${(qrTask.get(r) || {}).name || ''}`);
      b.title = trackTitle(on);
    }
    updateQuestGroupCount(r);
  }
  if (quest.ui.checkedOnly) {
    refreshQuests();   // "Tracked" is on: an untracked quest has to leave the list
  } else {
    syncQuestLayer();
    renderQuestCarry();
    renderLegend();
    renderMapSelect();
    refreshQuestStatLight();
  }
  saveQuestCfg();
  qlScheduleSync();    // tracking a quest marks the earlier steps of its quest line done
}

function qrWireList() {
  const list = $('#quest-list');
  list.addEventListener('click', (e) => {
    const row = e.target.closest('.quest-row');
    if (!row || !list.contains(row)) return;
    const task = qrTask.get(row);
    if (!task) return;
    const id = String(task.id);
    const actEl = e.target.closest('[data-act]');
    // Anywhere on the row's top part opens / closes it; the buttons do their own thing.
    const act = actEl ? actEl.dataset.act : (e.target.closest('.qr-main') ? 'toggle' : null);
    if (!act) return;
    switch (act) {
      case 'toggle':
        qrToggleOpen(row, task);
        break;
      case 'track':
        qrSetTracked(id, !quest.checked.has(id));
        break;
      case 'done': {
        const want = !qlIsDone(id);
        const at = centerOf(actEl);   // before the redraw replaces the button
        const before = want ? qlMarkPrereqs(id) : 0;
        if (!qlSetTaskDone(id, want, { at, advance: true })) return;
        if (want) {
          flashQuestStat(before
            ? `Done, with ${plural(before, 'earlier quest')}. They are under Done`
            : 'Done. It is under Done now');
        }
        break;
      }
      case 'skip': {
        const want = !questLine.ignored.has(id);
        if (!qlSetTaskIgnored(id, want)) return;
        if (want) flashQuestStat('Skipped and no longer tracked. It is under Done');
        break;
      }
      case 'guide':
        showQuestCard({ id: task.id, label: task.name }, null);
        break;
      case 'show-map': {
        const t = questShowTarget(task, currentMapId());
        if (!t) return;
        if (!quest.checked.has(id)) qrSetTracked(id, true);   // untracked quests aren't drawn
        if (t.here) {
          focusWorld(t.pt.x, t.pt.z);
        } else {
          if (t.pt) pendingFocus = { mapId: t.mapId, x: Number(t.pt.x), z: Number(t.pt.z) };
          api.selectMap({ id: t.mapId });
        }
        break;
      }
      case 'step-go': {
        const targets = questStepTargets((task.objectives || [])[Number(actEl.dataset.obj)], currentMapId());
        if (!targets.length) return;
        const idx = (Number(actEl.dataset.next) || 0) % targets.length;
        if (!quest.checked.has(id)) qrSetTracked(id, true);
        focusWorld(targets[idx].x, targets[idx].z);
        if (targets.length > 1) {
          const next = (idx + 1) % targets.length;
          actEl.dataset.next = String(next);
          actEl.textContent = `Show ${next + 1}/${targets.length}`;
        }
        break;
      }
      case 'step-hide': {
        const o = (task.objectives || [])[Number(actEl.dataset.obj)];
        if (!o || !o.id) return;
        const hide = !quest.hiddenObjectives.has(o.id);
        if (hide) quest.hiddenObjectives.add(o.id);
        else quest.hiddenObjectives.delete(o.id);
        const li = actEl.closest('.qd-step');
        if (li) li.classList.toggle('obj-hidden', hide);
        actEl.setAttribute('aria-pressed', String(hide));
        actEl.setAttribute('aria-label', hide ? 'Draw this step on the map' : 'Hide this step on the map');
        actEl.title = hide ? 'Hidden from the map. Click to draw it again' : 'Hide this step on the map';
        actEl.innerHTML = hide ? ICON_EYE_OFF : ICON_EYE;
        syncQuestLayer();
        renderQuestCarry();
        saveQuestCfg();
        break;
      }
      default:
        return;
    }
  });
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

  const task = (quest.dump.tasks || []).find((t) => String(t.id) === id);
  // The quest may be filtered out: lift the filters that hide it.
  if (quest.ui.checkedOnly && !quest.checked.has(id)) quest.ui.checkedOnly = false;
  if (quest.ui.keyOnly && !(task && questBringOf(task).keys.length)) quest.ui.keyOnly = false;

  // 商人分组折叠着的话，那一行虽然在 DOM 里但 display:none，scrollIntoView 等于没滚
  if (task && task.trader) quest.collapsedTraders.delete(task.trader);
  // same for "By map" sections
  if (task) for (const m of (task.maps && task.maps.length ? task.maps : ['any'])) quest.collapsedTraders.delete(`map:${m}`);

  // 「已完成」「不想做/失败」是"只看"语义：定位谁就把列表切到谁所在的那份清单。
  // 必须**双向**同步 —— 之前只在目标是已完成/不想做/失败时打开，定位一个普通任务时不会关掉，
  // 于是列表里只剩已完成的行，要定位的任务根本不在 DOM 里（用户报的"定位不到"）。
  // "Done" lists done and skipped quests together: switch to the list the quest is in.
  const inDone = questLine.done.has(id) || questLine.ignored.has(id);
  quest.ui.showDone = quest.ui.showIgnored = inDone;
  syncQuestChips();

  refreshQuests();
  let row = $(`#quest-list .quest-row[data-task-id="${id}"]`);
  // 还没找到（搜索词 / 本图 / 有地点把它挡在外面）：从任务线跳过来时再放开一轮
  if (!row && fromLine) {
    if (quest.ui.query) { quest.ui.query = ''; $('#quest-q').value = ''; }
    quest.ui.mapOnly = false;
    syncQuestChips();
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
