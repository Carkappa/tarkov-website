#!/usr/bin/env node
// Translates Chinese text in data JSON files to English, in place.
//
// Dictionaries (later ones win):
//   tools/i18n/zh-en.generated.json   names paired by id from upstream's Chinese data (build-zh-en.mjs)
//   tools/i18n/manual.json            hand translations for everything else
// plus a few patterns (floor names, "name(ZoneCode)", "item X 3" ...).
//
// Usage: node tools/translate-data.mjs [--check] <data/file.json> [...]
//   --check  don't write, only report what is still untranslated
// Untranslated strings are written to .tmp/untranslated.json ({ "<中文>": ["file", ...] }) so they
// can be translated and added to tools/i18n/manual.json, then the tool is run again.
//
// data/task-guides.json is special: its Chinese walkthrough text is dropped (see slimGuides).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CJK = /[㐀-鿿]/;
const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const files = args.filter((a) => !a.startsWith('--'));

const loadDict = (rel) => {
  const f = path.join(REPO, rel);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : {};
};
const DICT = { ...loadDict('tools/i18n/zh-en.generated.json'), ...loadDict('tools/i18n/manual.json') };

const FLOOR_RE = /^(地下)?\s*(-?\d+)\s*(层|楼)$/;
const PATTERNS = [
  // floors: 1层 -> Floor 1, 地下1层 -> Basement 1
  [FLOOR_RE, (m) => (m[1] ? `Basement ${m[2]}` : `Floor ${m[2]}`)],
  [/^(地下室|地下)$/, () => 'Basement'],
  [/^等级\s*(\d+)\+?$/, (m) => `Level ${m[1]}+`],
  [/^必须达到商人好感\s*LL(\d)$/, (m) => `Requires trader loyalty LL${m[1]}`],
  // "宿舍(ZoneDormitory)" -> "Dorms (ZoneDormitory)"
  [/^(.+?)\s*[（(]([A-Za-z0-9_]+)[）)]$/, (m) => (tr(m[1]) !== m[1] ? `${tr(m[1])} (${m[2]})` : null)],
  // "观察室钥匙刷点#3" -> "Observation room key spawn #3"
  [/^(.+?)\s*(刷新点|刷点)\s*(#\d+)?$/, (m) => (tr(m[1]) !== m[1] ? `${tr(m[1])} spawn${m[3] ? ` ${m[3]}` : ''}` : null)],
  // "卢布 X 20000" / "item ×3"
  [/^(.+?)\s*[Xx×]\s*([\d,]+)$/, (m) => (tr(m[1]) !== m[1] ? `${tr(m[1])} ×${m[2]}` : null)],
  // "A / B" lists of names
  [/^(.+?)\s*\/\s*(.+)$/, (m) => { const a = tr(m[1]); const b = tr(m[2]); return a !== m[1] && !CJK.test(a) && !CJK.test(b) ? `${a} / ${b}` : null; }],
  // "A、B、C" lists of names
  [/^[^、]+(、[^、]+)+$/, (m) => { const parts = m[0].split('、').map(tr); return parts.some((p) => CJK.test(p)) ? null : parts.join(', '); }],
];

function tr(s) {
  if (typeof s !== 'string' || !CJK.test(s)) return s;
  const key = s.trim();
  if (Object.prototype.hasOwnProperty.call(DICT, key)) return s.replace(key, DICT[key]);
  for (const [re, fn] of PATTERNS) {
    const m = re.exec(key);
    if (!m) continue;
    const out = fn(m);
    if (out != null && !CJK.test(out)) return out;
  }
  return s;
}

const missing = new Map();   // zh -> Set(files)
function note(s, file) {
  if (!missing.has(s)) missing.set(s, new Set());
  missing.get(s).add(file);
}

function translateTree(o, file) {
  if (typeof o === 'string') {
    const t = tr(o);
    if (CJK.test(t)) note(o.trim(), file);
    return t;
  }
  if (Array.isArray(o)) return o.map((v) => translateTree(v, file));
  if (o && typeof o === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      const nk = tr(k);
      if (CJK.test(nk)) note(k, file);
      out[nk] = translateTree(v, file);
    }
    return out;
  }
  return o;
}

/**
 * The quest guides are walkthroughs from the Chinese Tarkov wiki (~300k characters).
 * We keep what doesn't need the text: the guide screenshots, the "show on map" spots,
 * required items (ids and counts) and trader loyalty hints. The walkthrough itself is
 * linked on the English wiki from the quest card instead.
 */
function slimGuides(dump) {
  const guides = {};
  for (const [id, g] of Object.entries(dump.guides || {})) {
    const mapLinks = [];
    for (const m of String(g.guideHtml || '').matchAll(/data-map="([^"]+)"(?:\s+data-marker="([^"]+)")?/g)) {
      mapLinks.push({ map: m[1], marker: m[2] || null });
    }
    const items = (g.itemRequirements || []).filter((r) => r && r.itemId).map((r) => {
      const m = /[Xx×]\s*([\d,]+)\s*$/.exec(String(r.name || ''));
      const count = r.count != null ? Number(r.count) : (m ? Number(m[1].replace(/,/g, '')) : 1);
      return { itemId: r.itemId, count: Number.isFinite(count) && count > 0 ? count : 1, foundInRaid: !!r.foundInRaid };
    });
    const hints = (g.hints || []).map((h) => tr(h)).filter((h) => !CJK.test(h));
    const out = { shots: g.shots || [] };
    if (g.illustration) out.illustration = g.illustration;
    if (hints.length) out.hints = hints;
    if (items.length) out.itemRequirements = items;
    if (mapLinks.length) out.mapLinks = mapLinks;
    guides[id] = out;
  }
  return {
    fetchedAt: dump.fetchedAt,
    source: dump.source,
    siteName: 'Chinese Tarkov wiki (eftarkov.com)',
    siteUrl: dump.siteUrl || 'https://www.eftarkov.com',
    attribution: 'Guide screenshots from the Chinese Tarkov wiki (https://www.eftarkov.com); content © its authors.',
    count: Object.keys(guides).length,
    guides,
  };
}

for (const rel of files) {
  const full = path.resolve(REPO, rel);
  let data = JSON.parse(fs.readFileSync(full, 'utf-8'));
  if (path.basename(full) === 'task-guides.json' && data.guides && Object.values(data.guides).some((g) => g.guideHtml)) {
    data = slimGuides(data);
  }
  const out = translateTree(data, rel);
  if (!CHECK) {
    const pretty = /\n\s/.test(fs.readFileSync(full, 'utf-8').slice(0, 200));
    fs.writeFileSync(full, pretty ? JSON.stringify(out, null, 2) : JSON.stringify(out));
  }
}

const report = {};
for (const [s, fs_] of [...missing].sort((a, b) => a[0].localeCompare(b[0], 'zh'))) report[s] = [...fs_];
fs.mkdirSync(path.join(REPO, '.tmp'), { recursive: true });
fs.writeFileSync(path.join(REPO, '.tmp', 'untranslated.json'), JSON.stringify(report, null, 1));
console.log(`${CHECK ? 'checked' : 'translated'} ${files.length} file(s); ${missing.size} distinct strings still Chinese -> .tmp/untranslated.json`);
