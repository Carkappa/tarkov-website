// Map drawings (pen / path / line / arrow / ellipse / rect), stored per map in localStorage.
// Validation rules are upstream src/annotations.js; only storage changed (file -> localStorage).
const STORAGE_KEY = 'aquamap.annotations';

const KINDS = new Set(['pen', 'path', 'line', 'arrow', 'ellipse', 'rect']);
const MAX_STROKES_PER_MAP = 400;
const MAX_POINTS_PER_STROKE = 3000;
const MAX_MAPS = 200;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

let DATA = {};

function newId() {
  const b = crypto.getRandomValues(new Uint8Array(3));
  return `${Date.now().toString(36)}${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}

function clampWidth(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 4;
  return Math.max(1, Math.min(20, Math.round(n)));
}

function sanitizePoint(p) {
  if (!p || typeof p !== 'object') return null;
  const x = Number(p.x);
  const z = Number(p.z);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  return { x: Math.round(x * 100) / 100, z: Math.round(z * 100) / 100 };
}

function sanitizeStroke(s) {
  if (!s || typeof s !== 'object') return null;
  if (!KINDS.has(s.kind)) return null;
  const pts = Array.isArray(s.pts) ? s.pts.map(sanitizePoint).filter(Boolean) : [];
  if (pts.length < 2) return null;
  return {
    id: ID_RE.test(String(s.id || '')) ? String(s.id) : newId(),
    kind: s.kind,
    color: COLOR_RE.test(String(s.color)) ? String(s.color).toLowerCase() : '#f87171',
    width: clampWidth(s.width),
    pts: pts.slice(0, MAX_POINTS_PER_STROKE),
  };
}

export function sanitize(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let maps = 0;
  for (const [mapId, list] of Object.entries(raw)) {
    if (typeof mapId !== 'string' || !mapId) continue;
    if (maps++ >= MAX_MAPS) break;
    if (!Array.isArray(list)) continue;
    const strokes = list.map(sanitizeStroke).filter(Boolean).slice(0, MAX_STROKES_PER_MAP);
    if (strokes.length) out[mapId] = strokes;
  }
  return out;
}

export function load() {
  try { DATA = sanitize(JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')); } catch { DATA = {}; }
  return DATA;
}

export function get() {
  return DATA;
}

let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(DATA)); } catch (e) {
    console.warn('[annotations] could not save', e);
  }
}

export function set(next, { now = false } = {}) {
  DATA = sanitize(next);
  clearTimeout(saveTimer);
  if (now) saveNow();
  else saveTimer = setTimeout(saveNow, 500);
  return DATA;
}

// Don't lose the last stroke if the tab is closed inside the save delay.
addEventListener('pagehide', () => { if (saveTimer) saveNow(); });
