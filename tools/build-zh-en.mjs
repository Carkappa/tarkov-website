#!/usr/bin/env node
// Builds a Chinese -> English dictionary by pairing upstream Aquamap's Chinese data snapshots
// with this repo's English data, matched by id (maps, extracts, keys, items, quests, objectives,
// traders, bosses, loot containers ...). The result translates upstream's hand-made overlay
// files (extract conditions, key locations, storyline item names ...) without retyping names.
//
// Usage: node tools/build-zh-en.mjs <upstream-aquamap-checkout>
// Output: tools/i18n/zh-en.generated.json  { "<中文>": "<English>", ... }
// Run it again after fetching new English data or merging a newer upstream snapshot.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const upstream = process.argv[2];
if (!upstream) {
  console.error('usage: node tools/build-zh-en.mjs <upstream-aquamap-checkout>');
  process.exit(1);
}
const CJK = /[㐀-鿿]/;
const read = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, 'data', f), 'utf-8'));
const zhData = (f) => read(upstream, f);
const enData = (f) => read(REPO, f);

const dict = new Map();      // zh -> Map(en -> count)
function pair(zh, en) {
  if (typeof zh !== 'string' || typeof en !== 'string') return;
  zh = zh.trim(); en = en.trim();
  if (!zh || !en || !CJK.test(zh) || CJK.test(en)) return;
  if (!dict.has(zh)) dict.set(zh, new Map());
  const m = dict.get(zh);
  m.set(en, (m.get(en) || 0) + 1);
}
const byId = (list, key = 'id') => new Map((list || []).filter(Boolean).map((x) => [typeof key === 'function' ? key(x) : x[key], x]));

// ---- maps ----
{
  const zh = zhData('maps-dump.json');
  const en = byId(enData('maps-dump.json').maps.map((m) => m.detail));
  for (const m of zh.maps) {
    const z = m.detail;
    const e = en.get(z.id);
    if (!e) continue;
    pair(z.name, e.name);
    pair(m.name, e.name);
    for (const [k, key] of [['extracts', 'id'], ['transits', 'id'], ['switches', 'id']]) {
      const eb = byId(e[k], key);
      for (const x of z[k] || []) {
        const y = eb.get(x[key]);
        if (!y) continue;
        pair(x.name, y.name);
        pair(x.description, y.description);
      }
    }
    const lockKeys = byId((e.locks || []).map((l) => l.key).filter(Boolean));
    for (const l of z.locks || []) {
      const y = l.key && lockKeys.get(l.key.id);
      if (y) { pair(l.key.name, y.name); pair(l.key.shortName, y.shortName); }
    }
    const containers = byId((e.lootContainers || []).map((c) => c.lootContainer).filter(Boolean));
    for (const c of z.lootContainers || []) {
      const y = c.lootContainer && containers.get(c.lootContainer.id);
      if (y) pair(c.lootContainer.name, y.name);
    }
    const weapons = byId((e.stationaryWeapons || []).map((w) => w.stationaryWeapon).filter(Boolean));
    for (const w of z.stationaryWeapons || []) {
      const y = w.stationaryWeapon && weapons.get(w.stationaryWeapon.id);
      if (y) { pair(w.stationaryWeapon.name, y.name); pair(w.stationaryWeapon.shortName, y.shortName); }
    }
    // labels have no id: same index + same position = same label
    (z.labels || []).forEach((l, i) => {
      const y = (e.labels || [])[i];
      if (y && JSON.stringify(y.position) === JSON.stringify(l.position)) pair(l.text, y.text);
    });
    (z.layers || []).forEach((l, i) => { const y = (e.layers || [])[i]; if (y) pair(l.name, y.name); });
    (z.btrStops || []).forEach((st, i) => { const y = (e.btrStops || [])[i]; if (y) pair(st.name, y.name); });
    const bosses = byId((e.bosses || []).map((b) => b.boss).filter(Boolean));
    for (const b of z.bosses || []) {
      const y = b.boss && bosses.get(b.boss.id);
      if (y) pair(b.boss.name, y.name);
    }
  }
}

// ---- quests ----
{
  const zh = zhData('quests-dump.json');
  const en = enData('quests-dump.json');
  const tasks = byId(en.tasks);
  for (const t of zh.tasks) {
    const e = tasks.get(t.id);
    if (!e) continue;
    pair(t.name, e.name);
    const objs = byId(e.objectives);
    for (const o of t.objectives || []) { const y = objs.get(o.id); if (y) pair(o.text, y.text); }
  }
  const traders = byId(en.traders);
  for (const t of zh.traders || []) { const y = traders.get(t.id); if (y) pair(t.name, y.name); }
  for (const [id, name] of Object.entries(zh.items || {})) pair(name, (en.items || {})[id]);
  for (const [id, m] of Object.entries(zh.maps || {})) { const y = (en.maps || {})[id]; if (y) pair(m.name, y.name); }
}

// ---- items (upstream economy has both name and nameEn) ----
{
  const zh = zhData('economy-dump.json');
  const en = byId(enData('economy-dump.json').items);
  for (const it of zh.items || []) {
    const y = en.get(it.id);
    pair(it.name, (y && y.name) || it.nameEn);
    pair(it.short, (y && y.short) || it.shortEn);
  }
  const cats = byId(enData('economy-dump.json').categories);
  for (const c of zh.categories || []) { const y = cats.get(c.id); if (y) pair(c.name, y.name); }
  const traders = enData('economy-dump.json').traders || {};
  for (const [id, t] of Object.entries(zh.traders || {})) if (traders[id]) pair(t.name, traders[id].name);
}

// ---- bosses, season documents ----
{
  const zh = zhData('bosses-dump.json');
  const en = enData('bosses-dump.json');
  for (const mode of Object.keys(zh.modes || {})) {
    const eb = byId((en.modes || {})[mode]);
    for (const b of zh.modes[mode] || []) {
      const y = eb.get(b.id);
      if (!y) continue;
      pair(b.name, y.name);
      (b.mapNames || []).forEach((n, i) => pair(n, (y.mapNames || [])[i]));
    }
  }
}
{
  const zh = zhData('season-documents.json');
  const en = enData('season-documents.json');
  for (const [id, t] of Object.entries(zh.types || {})) {
    const y = (en.types || {})[id];
    if (y) { pair(t.name, y.name); pair(t.shortName, y.shortName); }
  }
}

// ---- pick the most common English for each Chinese string ----
const out = {};
let conflicts = 0;
for (const [zh, ens] of [...dict].sort((a, b) => a[0].localeCompare(b[0], 'zh'))) {
  const best = [...ens].sort((a, b) => b[1] - a[1])[0][0];
  out[zh] = best;
  if (ens.size > 1) conflicts++;
}
const dest = path.join(REPO, 'tools', 'i18n', 'zh-en.generated.json');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, JSON.stringify(out, null, 1));
console.log(`wrote ${path.relative(REPO, dest)}: ${Object.keys(out).length} entries (${conflicts} with more than one English form; most common kept)`);
