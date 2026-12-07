// Keyboard shortcuts: the key handler, the "Keyboard shortcuts" window (the in-site docs, where
// keys can also be changed) and the "Shortcut: Q" line in button tooltips.
// The list of actions and the key logic are in common/shortcut-keys.js; what each action does is
// passed in by map.js (`run`).
import {
  SHORTCUTS, SHORTCUT_GROUPS, FIXED_KEYS, MAX_KEYS, comboFromEvent, keyLabels, reservedReason,
  shortcutById, cleanOverrides, keysFor, isDefault, bindingMap, assignKey, removeKey, resetAction, ariaKeys,
} from './common/shortcut-keys.js';

const esc = (s) => String(s == null ? '' : s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c]));

/** "Ctrl+F" as key caps. */
export const kbdHtml = (combo) => keyLabels(combo).map((k) => `<kbd>${esc(k)}</kbd>`).join('<span class="kbd-plus">+</span>');
const keyText = (combo) => keyLabels(combo).join('+');

/** Typing into a field: single-key shortcuts must not fire (keys with Ctrl / Alt still do). */
function isTyping(t) {
  if (!t || !t.tagName) return false;
  if (t.isContentEditable) return true;
  const tag = t.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  return !['checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'file', 'image'].includes(String(t.type || '').toLowerCase());
}

/** The open modal window (Settings, Progress, Library, this list…), if any. */
export function openModal() {
  return [...document.querySelectorAll('dialog[open]')].find((d) => d.matches(':modal')) || null;
}

/**
 * @param {object} o
 * @param {object} o.overrides saved user keys {id: [keys]}
 * @param {(overrides: object) => void} o.save
 * @param {(id: string, e: KeyboardEvent) => (boolean|void)} o.run does the action; false = nothing happened
 */
export function initShortcuts({ overrides, save, run }) {
  let user = cleanOverrides(overrides);
  let bindings = bindingMap(user);
  let recording = null;   // { id, slot, btn }
  const dlg = document.querySelector('#shortcuts-dialog');
  const body = dlg.querySelector('#sc-body');
  const msg = dlg.querySelector('#sc-msg');
  const intro = dlg.querySelector('#sc-intro');

  const say = (text) => { msg.textContent = text; };
  const commit = (next) => {
    user = next;
    bindings = bindingMap(user);
    save({ ...user });
    paintTitles();
    render();
  };

  // ---- the key handler (main page, and the library page through api.onLibraryKey) ----
  function onKey(e) {
    if (recording || e.defaultPrevented || e.isComposing) return;
    const combo = comboFromEvent(e);
    if (!combo) return;
    const id = bindings.get(combo);
    if (!id) return;
    const def = shortcutById(id);
    if (e.repeat && !def.repeat) { e.preventDefault(); return; }
    if (isTyping(e.target) && !/^(Ctrl|Alt)\+/.test(combo)) return;
    if (openModal() && !def.global) return;
    if (run(id, e) === false) return;
    e.preventDefault();
  }
  window.addEventListener('keydown', onKey);

  // ---- the window: every shortcut with what it does; click a key to change it ----
  function rowHtml(s) {
    const keys = keysFor(s.id, user);
    const changed = !isDefault(s.id, user);
    const slots = keys.map((k, i) => `<button type="button" class="sc-key" data-slot="${i}" aria-label="${esc(s.label)}: ${esc(keyText(k))}. Click to change">${kbdHtml(k)}</button>`);
    if (keys.length < MAX_KEYS) {
      slots.push(`<button type="button" class="sc-key sc-add" data-slot="${keys.length}" aria-label="Add a key for ${esc(s.label)}" title="Add ${keys.length ? 'a second' : 'a'} key">${keys.length ? '+' : 'Add key'}</button>`);
    }
    const defaults = s.keys.length ? s.keys.map(keyText).join(' or ') : 'no key';
    return `<div class="sc-row${changed ? ' changed' : ''}" data-id="${s.id}">
        <div class="sc-what"><div class="sc-label">${esc(s.label)}${changed ? '<span class="sc-changed">changed</span>' : ''}</div><div class="sc-doc">${esc(s.doc)}</div></div>
        <div class="sc-keys">${slots.join('')}</div>
        <button type="button" class="sc-reset" data-reset${changed ? '' : ' hidden'} title="Back to the default: ${esc(defaults)}">Reset</button>
      </div>`;
  }

  function render() {
    const helpKey = keysFor('help', user)[0];
    intro.innerHTML = `${helpKey ? `Press ${kbdHtml(helpKey)} anywhere to open this list. ` : ''}`
      + '<b>To change a key</b>, click it and press the new one. <b>+</b> adds a second key. '
      + 'Your keys are saved in this browser and in the Settings backup.<br>'
      + 'Single keys pause while you type in a search box. Keys with <kbd>Ctrl</kbd> or <kbd>Alt</kbd> still work there.';
    const groups = SHORTCUT_GROUPS.map((g) => `<section class="sc-group" aria-labelledby="sc-g-${g.id}">
        <h3 id="sc-g-${g.id}">${esc(g.label)}</h3>
        ${SHORTCUTS.filter((s) => s.group === g.id).map(rowHtml).join('')}
      </section>`).join('');
    const fixed = `<section class="sc-group sc-fixed" aria-labelledby="sc-g-fixed">
        <h3 id="sc-g-fixed">Fixed keys</h3>
        <p class="sc-note">These always do the same thing and can't be changed.</p>
        ${FIXED_KEYS.map((f) => `<div class="sc-row"><div class="sc-what"><div class="sc-doc">${esc(f.doc)}</div></div><div class="sc-keys">${f.keys.map((k) => `<kbd>${esc(k)}</kbd>`).join(' ')}</div></div>`).join('')}
      </section>`;
    body.innerHTML = groups + fixed;
  }

  function stopRecording() {
    if (!recording) return;
    const { btn } = recording;
    recording = null;
    if (btn && btn.isConnected) btn.classList.remove('recording');
  }

  function startRecording(btn) {
    stopRecording();
    const row = btn.closest('.sc-row');
    const id = row.dataset.id;
    const slot = Number(btn.dataset.slot);
    const s = shortcutById(id);
    const has = slot < keysFor(id, user).length;
    recording = { id, slot, btn };
    btn.classList.add('recording');
    btn.innerHTML = 'Press a key…';
    say(`Press the new key for "${s.label}". Esc cancels${has ? ', Backspace removes this key' : ''}.`);
  }

  // Capture phase, so nothing else (Esc closing the window, the map's own keys) sees the key.
  window.addEventListener('keydown', (e) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();
    const { id, slot } = recording;
    const s = shortcutById(id);
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
    if (e.key === 'Escape' && plain) {
      stopRecording();
      render();
      say('Cancelled. Nothing changed.');
      return;
    }
    if ((e.key === 'Backspace' || e.key === 'Delete') && plain) {
      stopRecording();
      if (slot < keysFor(id, user).length) {
        commit(removeKey(user, id, slot));
        say(`Removed. "${s.label}" ${keysFor(id, user).length ? `still has ${keyText(keysFor(id, user)[0])}` : 'has no key now'}.`);
      } else {
        render();
        say('Cancelled. Nothing changed.');
      }
      return;
    }
    const combo = comboFromEvent(e);
    if (!combo) return;   // a modifier on its own: keep waiting for the key
    const why = reservedReason(combo);
    if (why) { say(`${why} Pick another key, or press Esc to cancel.`); return; }
    const r = assignKey(user, id, slot, combo);
    stopRecording();
    commit(r.overrides);
    const other = r.movedFrom ? shortcutById(r.movedFrom) : null;
    say(other
      ? `${keyText(combo)} now does "${s.label}". It was taken off "${other.label}".`
      : `${keyText(combo)} now does "${s.label}".`);
    const again = body.querySelector(`.sc-row[data-id="${id}"] .sc-key`);
    if (again) again.focus();
  }, true);

  body.addEventListener('click', (e) => {
    const key = e.target.closest('.sc-key');
    if (key) { startRecording(key); return; }
    stopRecording();
    const reset = e.target.closest('[data-reset]');
    if (reset) {
      const id = reset.closest('.sc-row').dataset.id;
      commit(resetAction(user, id));
      say(`"${shortcutById(id).label}" is back to ${keysFor(id, user).map(keyText).join(' or ') || 'no key'}.`);
    }
  });
  dlg.addEventListener('cancel', (e) => { if (recording) e.preventDefault(); });
  dlg.addEventListener('close', () => { stopRecording(); say(''); });
  dlg.querySelector('#sc-close').addEventListener('click', () => dlg.close());
  dlg.querySelector('#sc-reset-all').addEventListener('click', () => {
    stopRecording();
    if (!Object.keys(user).length) { say('All shortcuts already use their default keys.'); return; }
    commit({});
    say('All shortcuts are back to their default keys.');
  });

  // ---- "Shortcut: Q" in the tooltips of buttons that have one (data-shortcut="id") ----
  function paintTitles() {
    for (const el of document.querySelectorAll('[data-shortcut]')) {
      if (el.dataset.baseTitle == null) el.dataset.baseTitle = el.getAttribute('title') || '';
      const keys = keysFor(el.dataset.shortcut, user);
      const base = el.dataset.baseTitle;
      if (keys.length) {
        el.title = `${base}${base ? '\n' : ''}Shortcut: ${keys.map(keyText).join(' or ')}`;
        el.setAttribute('aria-keyshortcuts', keys.map(ariaKeys).join(' '));
      } else {
        el.title = base;
        el.removeAttribute('aria-keyshortcuts');
      }
    }
  }
  paintTitles();
  render();

  return {
    onKey,
    open() {
      render();
      say('');
      if (!dlg.open) dlg.showModal();
    },
    keysFor: (id) => keysFor(id, user),
  };
}
