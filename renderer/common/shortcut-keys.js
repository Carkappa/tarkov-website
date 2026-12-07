// Keyboard shortcuts: the list of actions with their default keys, plus the pure logic
// (key event -> "Ctrl+Shift+K" string, user overrides, conflicts). The UI is renderer/shortcuts.js;
// what each action does lives in map.js (initKeyboardShortcuts).
//
// A binding is a string: modifiers in the order Ctrl, Alt, Shift, then the key.
//   letters are upper case ("Q", "Shift+M"), digits as is, named keys as KeyboardEvent.key
//   ("PageUp", "ArrowLeft", "F2"), "Space", and symbols as typed ("?", "[", "=").
//   Shift is only written for letters, digits and named keys: for symbols it is already part of
//   the character ("?" is Shift+/ on a US keyboard), so "Shift+?" never appears.
//   Cmd on a Mac counts as Ctrl.

export const SHORTCUT_GROUPS = [
  { id: 'windows', label: 'Panels and windows' },
  { id: 'map', label: 'Map' },
  { id: 'tools', label: 'Tools' },
];

/**
 * Every customizable shortcut. `keys` are the defaults (at most MAX_KEYS).
 * `global`: also works while a window (Settings, Progress, Library, this list) is open; it then
 * closes that window first. The others only work on the map itself.
 * `repeat`: keeps firing while the key is held (zoom).
 */
export const SHORTCUTS = [
  { id: 'quests', group: 'windows', label: 'Quest panel', keys: ['Q'],
    doc: 'Shows or hides the quest panel on the left.' },
  { id: 'searchQuests', group: 'windows', label: 'Search quests', keys: ['Ctrl+F', '/'],
    doc: 'Opens the quest panel and puts the cursor in its search box.' },
  { id: 'legend', group: 'windows', label: 'Map legend', keys: ['L'],
    doc: 'Shows or hides the legend on the right, where you choose which markers are drawn.' },
  { id: 'questLines', group: 'windows', label: 'Quest lines', keys: ['J'],
    doc: 'Opens or closes the Quest lines window: every chain of quests with its next step.' },
  { id: 'progress', group: 'windows', label: 'Progress', keys: ['P'], global: true,
    doc: 'Opens or closes your progress page: how far you are and what you can do next.' },
  { id: 'library', group: 'windows', label: 'Item library', keys: ['I'], global: true,
    doc: 'Opens or closes the library: prices, ammo, keys, hideout, crafts and barters.' },
  { id: 'settings', group: 'windows', label: 'Settings', keys: [','], global: true,
    doc: 'Opens or closes Settings.' },
  { id: 'help', group: 'windows', label: 'Keyboard shortcuts', keys: ['?'], global: true,
    doc: 'Opens this list, where you can also change the keys.' },

  { id: 'nextMap', group: 'map', label: 'Next map', keys: ['M'],
    doc: 'Switches to the next map in the Map list.' },
  { id: 'prevMap', group: 'map', label: 'Previous map', keys: ['Shift+M'],
    doc: 'Switches to the previous map in the Map list.' },
  { id: 'nextFloor', group: 'map', label: 'Next floor', keys: [']'],
    doc: 'On maps with several floors, picks the next entry in the Floor list ("Auto" follows your height).' },
  { id: 'prevFloor', group: 'map', label: 'Previous floor', keys: ['['],
    doc: 'On maps with several floors, picks the previous entry in the Floor list.' },
  { id: 'zoomIn', group: 'map', label: 'Zoom in', keys: ['=', '+'], repeat: true,
    doc: 'Zooms in on the middle of the map. Hold to keep zooming.' },
  { id: 'zoomOut', group: 'map', label: 'Zoom out', keys: ['-'], repeat: true,
    doc: 'Zooms out from the middle of the map. Hold to keep zooming.' },
  { id: 'centerMe', group: 'map', label: 'Center on me', keys: ['C'],
    doc: 'Moves the map back to your position and follows it again, after you dragged the map away.' },
  { id: 'renderMode', group: 'map', label: 'Satellite / Vector', keys: ['V'],
    doc: 'Switches between satellite imagery and the drawn map, on maps that have both.' },

  { id: 'ruler', group: 'tools', label: 'Ruler', keys: ['R'],
    doc: 'Turns the ruler on or off: click two points on the map to measure the distance.' },
  { id: 'draw', group: 'tools', label: 'Drawing tools', keys: ['D'],
    doc: 'Shows or hides the drawing tools (pen, route, shapes). Drawings are saved for each map.' },
  { id: 'undoDrawing', group: 'tools', label: 'Undo drawing', keys: ['Ctrl+Z'],
    doc: 'While the drawing tools are open: removes your last drawing on this map.' },
  { id: 'loadScreenshot', group: 'tools', label: 'Load screenshot', keys: ['O'],
    doc: 'Opens a file picker for a game screenshot. Your position is read from its file name.' },
];

/** Keys that always do the same thing and can't be changed (shown at the bottom of the list). */
export const FIXED_KEYS = [
  { keys: ['Esc'], doc: 'Closes the open window or card and cancels the ruler. While drawing, the first press drops the line you are drawing and the second leaves drawing mode.' },
  { keys: ['Enter'], doc: 'While drawing a route: finishes the route.' },
  { keys: ['Shift'], doc: 'Hold while drawing an ellipse to get a circle.' },
  { keys: ['Mouse wheel'], doc: 'Zooms the map at the mouse pointer.' },
  { keys: ['Tab'], doc: 'Moves between buttons and fields.' },
];

export const MAX_KEYS = 2;

/** Combinations a shortcut can't use, and why. */
const RESERVED = new Map([
  ['Esc', 'Esc closes windows, so it can\'t be a shortcut.'],
  ['Tab', 'Tab moves between buttons and fields, so it can\'t be a shortcut.'],
  ['Shift+Tab', 'Shift+Tab moves between buttons and fields, so it can\'t be a shortcut.'],
  ['Enter', 'Enter presses the focused button, so it can\'t be a shortcut.'],
  ['Space', 'Space presses the focused button, so it can\'t be a shortcut.'],
]);
for (const k of ['Ctrl+W', 'Ctrl+T', 'Ctrl+N', 'Ctrl+R', 'Ctrl+L', 'Ctrl+Tab', 'F5', 'F11', 'F12', 'Ctrl+Shift+I', 'Ctrl+Shift+T', 'Ctrl+Shift+N']) {
  RESERVED.set(k, `${k} belongs to the browser.`);
}

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'OS', 'Dead', 'Unidentified', 'Process']);

/** KeyboardEvent -> binding string, or null for a lone modifier / unusable key. */
export function comboFromEvent(e) {
  const key = e && e.key;
  if (!key || MODIFIER_KEYS.has(key)) return null;
  if (e.ctrlKey && e.altKey && !e.metaKey) return null;   // AltGr on European keyboards
  let name;
  if (key === ' ' || key === 'Spacebar') name = 'Space';
  else if (key === 'Escape' || key === 'Esc') name = 'Esc';
  else if (key.length === 1) name = /[a-z]/i.test(key) ? key.toUpperCase() : key;
  else name = key;
  const isSymbol = key.length === 1 && !/[a-z0-9 ]/i.test(key);
  const mods = [];
  if (e.ctrlKey || e.metaKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey && !isSymbol) mods.push('Shift');
  return [...mods, name].join('+');
}

/** "Ctrl+Shift+M" -> ['Ctrl', 'Shift', 'M']; "Ctrl++" -> ['Ctrl', '+']. */
export function keyParts(combo) {
  const s = String(combo || '');
  const m = /^((?:(?:Ctrl|Alt|Shift)\+)*)(.+)$/.exec(s);
  if (!m) return [s];
  const mods = m[1] ? m[1].split('+').filter(Boolean) : [];
  return [...mods, m[2]];
}

const KEY_LABELS = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  PageUp: 'Page Up', PageDown: 'Page Down', Delete: 'Del', Backspace: 'Backspace', Insert: 'Ins',
};
/** Display labels for one binding: ['Ctrl', 'F']. */
export function keyLabels(combo) {
  return keyParts(combo).map((p) => KEY_LABELS[p] || p);
}

/** Why a combination can't be used, or '' if it can. */
export function reservedReason(combo) {
  return RESERVED.get(combo) || '';
}

const BY_ID = new Map(SHORTCUTS.map((s) => [s.id, s]));
export const shortcutById = (id) => BY_ID.get(id) || null;

/** Saved overrides {id: [keys]} -> a clean copy (unknown ids, bad values and duplicates dropped). */
export function cleanOverrides(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, keys] of Object.entries(raw)) {
    if (!BY_ID.has(id) || !Array.isArray(keys)) continue;
    const list = [...new Set(keys.filter((k) => typeof k === 'string' && k && !RESERVED.has(k)))].slice(0, MAX_KEYS);
    out[id] = list;
  }
  return out;
}

/** The keys an action uses now: the user's choice, or the default. */
export function keysFor(id, overrides) {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, id)) return overrides[id].slice();
  const s = BY_ID.get(id);
  return s ? s.keys.slice() : [];
}

export function isDefault(id, overrides) {
  const s = BY_ID.get(id);
  return Boolean(s) && keysFor(id, overrides).join('\n') === s.keys.join('\n');
}

/** binding -> action id, for every action (first one wins if a saved file has a clash). */
export function bindingMap(overrides) {
  const map = new Map();
  for (const s of SHORTCUTS) {
    for (const k of keysFor(s.id, overrides)) if (!map.has(k)) map.set(k, s.id);
  }
  return map;
}

/** Store an action's keys; an action back on its defaults is dropped from the overrides. */
function setKeys(overrides, id, keys) {
  const s = BY_ID.get(id);
  if (s && keys.join('\n') === s.keys.join('\n')) delete overrides[id];
  else overrides[id] = keys;
}

/**
 * Put `combo` in slot `slot` of action `id` (slot = keys.length adds a key).
 * The same combination is taken away from any other action.
 * @returns {{overrides: object, movedFrom: string|null}} new overrides + the action that lost it
 */
export function assignKey(overrides, id, slot, combo) {
  const next = { ...cleanOverrides(overrides) };
  let movedFrom = null;
  for (const s of SHORTCUTS) {
    if (s.id === id) continue;
    const keys = keysFor(s.id, next);
    if (keys.includes(combo)) {
      setKeys(next, s.id, keys.filter((k) => k !== combo));
      movedFrom = s.id;
    }
  }
  const keys = keysFor(id, next).filter((k, i) => k !== combo || i === slot);
  if (slot >= keys.length) keys.push(combo);
  else keys[slot] = combo;
  setKeys(next, id, [...new Set(keys)].slice(0, MAX_KEYS));
  return { overrides: next, movedFrom };
}

/** Remove the key in `slot` of action `id`. */
export function removeKey(overrides, id, slot) {
  const next = { ...cleanOverrides(overrides) };
  const keys = keysFor(id, next);
  keys.splice(slot, 1);
  setKeys(next, id, keys);
  return next;
}

/** Back to the default keys for one action. Its defaults are taken away from any other action. */
export function resetAction(overrides, id) {
  let next = { ...cleanOverrides(overrides) };
  delete next[id];
  for (const k of keysFor(id, next)) {
    for (const s of SHORTCUTS) {
      if (s.id === id) continue;
      const keys = keysFor(s.id, next);
      if (keys.includes(k)) setKeys(next, s.id, keys.filter((x) => x !== k));
    }
  }
  return next;
}

/** aria-keyshortcuts value for a binding ("Ctrl+Shift+M" -> "Control+Shift+M"). */
export function ariaKeys(combo) {
  return keyParts(combo).map((p) => (p === 'Ctrl' ? 'Control' : p === 'Esc' ? 'Escape' : p === 'Space' ? 'Space' : p)).join('+');
}
