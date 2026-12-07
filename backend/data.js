// Shared, memoized JSON loading for the data/ folder.
// Paths are relative to the site root (index.html / library.html both live there).
const cache = new Map();

/** Resolve a data path against the site root, also when called from a page in a subfolder. */
export function dataUrl(rel) {
  return new URL(rel, SITE_ROOT).href;
}

// backend/ sits one level below the site root.
const SITE_ROOT = new URL('../', import.meta.url);

export function loadJson(rel) {
  if (!cache.has(rel)) {
    const p = fetch(dataUrl(rel)).then((r) => {
      if (!r.ok) throw new Error(`${rel}: HTTP ${r.status}`);
      return r.json();
    });
    // Don't cache failures: a flaky connection shouldn't break the page until reload.
    p.catch(() => cache.delete(rel));
    cache.set(rel, p);
  }
  return cache.get(rel);
}

export function forgetJson(rel) {
  cache.delete(rel);
}
