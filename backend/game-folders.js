// The game's Screenshots and Logs folders, through the File System Access API (Chrome / Edge).
//
// Replaces the desktop app's "screenshots directory" / "logs directory" settings. The browser
// hands us a folder only after the user picks it, so we keep the handles in IndexedDB and ask
// again ("Allow") when the browser wants a fresh permission on a later visit.
// The actual polling runs in folder-worker.js.
const DB_NAME = 'aquamap';
const STORE = 'folders';
const KINDS = ['screenshots', 'logs'];

export const supported = typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbOp(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => { db.close(); resolve(req && req.result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

const saveHandle = (kind, handle) => idbOp('readwrite', (s) => s.put(handle, kind));
const loadHandle = (kind) => idbOp('readonly', (s) => s.get(kind)).catch(() => null);
const deleteHandle = (kind) => idbOp('readwrite', (s) => s.delete(kind)).catch(() => {});

async function hasSessions(dir) {
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'directory' && /^log_\d{4}\./.test(name)) return true;
  }
  return false;
}

// People often pick the game folder instead of its Logs folder: look one or two levels down.
async function findLogsDir(picked) {
  if (await hasSessions(picked)) return picked;
  for (const path of [['build', 'Logs'], ['Logs'], ['logs']]) {
    try {
      let d = picked;
      for (const part of path) d = await d.getDirectoryHandle(part);
      if (await hasSessions(d)) return d;
    } catch { /* not there */ }
  }
  return null;
}

// A browser can't step up to a folder's parent, so if someone opens one session folder we can only explain.
function notLogsDirError(picked) {
  if (/^log_\d{4}\./.test(picked.name)) {
    return `"${picked.name}" is one game session. Pick the folder that contains it instead: Logs, e.g. C:\\Battlestate Games\\Escape from Tarkov\\Logs.`;
  }
  return `"${picked.name}" doesn't look like the game's Logs folder (it has no log_… session folders inside). Pick the Logs folder in your game install, e.g. C:\\Battlestate Games\\Escape from Tarkov\\Logs, or the game folder itself.`;
}

/**
 * @param {object} hooks
 *   onStatus(folders)  folder states changed: { supported, screenshots: {state,name,...}, logs: {...} }
 *   onPosition(pos)    a new screenshot with coordinates
 *   onLogEvent(ev)     a parsed game log line
 *   getAutoDelete()    whether screenshots should be deleted after reading
 */
export function createGameFolders(hooks) {
  const status = {
    supported,
    screenshots: { state: 'none' },
    logs: { state: 'none' },
  };
  const handles = {};
  let worker = null;
  let modeSeq = 0;
  const modeWaiters = new Map();
  const questWaiters = new Map();

  function emit() { hooks.onStatus({ ...status, screenshots: { ...status.screenshots }, logs: { ...status.logs } }); }
  function setStatus(kind, s) { status[kind] = s; emit(); }

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker(new URL('./folder-worker.js', import.meta.url), { type: 'module' });
    worker.addEventListener('message', (e) => {
      const msg = e.data || {};
      // A check already running when a folder is disconnected can still report afterwards: drop it.
      if (msg.type === 'position') { if (handles.screenshots) hooks.onPosition(msg.pos); }
      else if (msg.type === 'log-event') { if (handles.logs) hooks.onLogEvent(msg.ev); }
      else if (msg.type === 'status') {
        if (handles[msg.kind]) setStatus(msg.kind, { ...msg.status, name: msg.status.name || handles[msg.kind].name });
      }
      else if (msg.type === 'mode') {
        const done = modeWaiters.get(msg.id);
        modeWaiters.delete(msg.id);
        if (done) done({ mode: msg.mode, detail: msg.detail });
      }
      else if (msg.type === 'quest-events') {
        if (handles.logs && hooks.onQuestEvents) hooks.onQuestEvents(msg);
        const done = msg.id != null ? questWaiters.get(msg.id) : null;
        if (done) { questWaiters.delete(msg.id); done(msg); }
      }
    });
    worker.addEventListener('error', (e) => console.error('[folders] worker error', e.message || e));
    return worker;
  }

  function permMode(kind) {
    return kind === 'screenshots' && hooks.getAutoDelete() ? 'readwrite' : 'read';
  }

  function startWatching(kind) {
    const handle = handles[kind];
    // Tell the worker first: status listeners may immediately ask it things (e.g. the game mode).
    ensureWorker().postMessage({ type: 'watch', kind, handle, autoDelete: kind === 'screenshots' && hooks.getAutoDelete() });
    setStatus(kind, { state: 'watching', name: handle.name });
  }

  /** On page load: resume folders the browser still lets us read without asking. */
  async function init() {
    if (!supported) { emit(); return; }
    for (const kind of KINDS) {
      const handle = await loadHandle(kind);
      if (!handle) continue;
      handles[kind] = handle;
      let perm = 'prompt';
      try { perm = await handle.queryPermission({ mode: permMode(kind) }); } catch {}
      if (perm === 'granted') startWatching(kind);
      else setStatus(kind, { state: 'needs-permission', name: handle.name });
    }
    emit();
  }

  /** Button click: re-allow a remembered folder, or pick one. Must run inside a user gesture. */
  async function connect(kind) {
    if (!supported) return { error: 'This browser cannot read folders. Use Chrome or Edge, or "Load screenshot" in the top bar.' };
    const mode = permMode(kind);
    const known = handles[kind];
    if (known && status[kind].state === 'needs-permission') {
      if (await known.requestPermission({ mode }) === 'granted') { startWatching(kind); return { ok: true, name: known.name }; }
    }
    let picked;
    try {
      picked = await window.showDirectoryPicker({ id: `eft-${kind}`, mode, startIn: kind === 'screenshots' ? 'documents' : undefined });
    } catch (e) {
      if (e && e.name === 'AbortError') return null;   // user closed the picker
      throw e;
    }
    let handle = picked;
    if (kind === 'logs') {
      handle = await findLogsDir(picked);
      if (!handle) return { error: notLogsDirError(picked) };
    }
    handles[kind] = handle;
    await saveHandle(kind, handle);
    startWatching(kind);
    return { ok: true, name: handle.name };
  }

  /**
   * Use a folder handle we already have (a folder dropped onto the page, or a test folder):
   * same checks and storage as picking it in the dialog.
   */
  async function connectHandle(kind, picked) {
    if (!KINDS.includes(kind) || !picked || picked.kind !== 'directory') return { error: 'Not a folder' };
    let handle = picked;
    if (kind === 'logs') {
      handle = await findLogsDir(picked);
      if (!handle) return { error: notLogsDirError(picked) };
    }
    handles[kind] = handle;
    await saveHandle(kind, handle).catch(() => {});
    startWatching(kind);
    return { ok: true, name: handle.name };
  }

  /** Called when "delete screenshots" is switched on: needs write access (inside the click). */
  async function setAutoDelete(on) {
    const h = handles.screenshots;
    if (on && h) {
      try {
        if (await h.queryPermission({ mode: 'readwrite' }) !== 'granted') await h.requestPermission({ mode: 'readwrite' });
      } catch { /* no user gesture: it'll ask on the next Connect */ }
    }
    if (worker) worker.postMessage({ type: 'auto-delete', on: !!on });
  }

  function detectMode() {
    if (!worker || status.logs.state !== 'watching') return Promise.resolve({ mode: null, detail: null });
    const id = ++modeSeq;
    return new Promise((resolve) => {
      modeWaiters.set(id, resolve);
      worker.postMessage({ type: 'detect-mode', id });
      setTimeout(() => { if (modeWaiters.delete(id)) resolve({ mode: null, detail: null }); }, 15000);
    });
  }

  /** Read the quest notifications in every session again; resolves with the worker's answer (or null). */
  function rescanQuests() {
    if (!worker || status.logs.state !== 'watching') return Promise.resolve(null);
    const id = ++modeSeq;
    return new Promise((resolve) => {
      questWaiters.set(id, resolve);
      worker.postMessage({ type: 'quest-rescan', id });
      setTimeout(() => { if (questWaiters.delete(id)) resolve(null); }, 60000);
    });
  }

  /** Stop following a folder and forget it: it isn't resumed on the next visit until connected again. */
  async function disconnect(kind) {
    if (!KINDS.includes(kind)) return;
    delete handles[kind];
    if (worker) worker.postMessage({ type: 'unwatch', kind });
    await deleteHandle(kind);
    setStatus(kind, { state: 'none' });
  }

  async function forgetAll() {
    for (const kind of KINDS) await disconnect(kind);
  }

  return { init, connect, connectHandle, disconnect, setAutoDelete, detectMode, rescanQuests, forgetAll, status: () => status };
}
