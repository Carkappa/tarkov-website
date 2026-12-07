// The item library (prices, keys, bosses, hideout...) was a second desktop window.
// On the web it opens as a full-screen panel over the map, with library.html in an iframe.
// The iframe is created once and kept, so reopening is instant and keeps the open tab/search.
let dialog = null;
let frameKeyHandler = null;

/** Called with every keydown inside the library page (used by the keyboard shortcuts). */
export function onFrameKey(fn) { frameKeyHandler = fn; }

function ensureDialog() {
  if (dialog) return dialog;
  dialog = document.createElement('dialog');
  dialog.id = 'library-panel';
  dialog.className = 'library-panel';
  dialog.innerHTML = `
    <button type="button" class="library-panel-close" title="Close library (Esc)" aria-label="Close library">✕</button>
    <iframe src="library.html" title="Item library"></iframe>`;
  dialog.querySelector('.library-panel-close').addEventListener('click', close);
  // Key presses inside the library page don't reach the main page: hand them to the
  // keyboard shortcuts (same origin, so the iframe's window is reachable).
  const frame = dialog.querySelector('iframe');
  frame.addEventListener('load', () => {
    try { frame.contentWindow.addEventListener('keydown', (e) => { if (frameKeyHandler) frameKeyHandler(e); }); } catch {}
  });
  document.body.appendChild(dialog);
  return dialog;
}

export function open() {
  const d = ensureDialog();
  if (!d.open) d.showModal();
  const frame = d.querySelector('iframe');
  try { frame.contentWindow.focus(); } catch {}
}

export function close() {
  if (dialog && dialog.open) dialog.close();
}
