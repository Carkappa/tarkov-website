#!/usr/bin/env node
// Builds the runtime data files the website loads, from the raw snapshots in data/.
//
// The desktop app merged its hand-made correction files (manual extracts, boss fixes,
// extract conditions, quest overlay...) into the dumps every time it started. A static
// site can't do that on the server, so we do it once here and commit the result:
//
//   data/maps.json        maps-dump.json + all map overlays (what the map page renders)
//   data/maps-index.json  small list of maps for the map picker / map switching
//   data/quests.json      quests-dump.json + quests-overlay.json
//
// Usage: npm run build:data
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(REPO, 'data');

const mapsData = require('./lib/aquamap/maps-data.js');
const questsData = require('./lib/aquamap/quests-data.js');
const { RAIDCODE_TO_MAPKEY, RAIDCODE_TO_MAPID } = require('./lib/aquamap/constants.js');

function writeJson(name, obj) {
  const file = path.join(DATA, name);
  const body = JSON.stringify(obj);
  fs.writeFileSync(file, body);
  console.log(`wrote data/${name} (${(body.length / 1024 / 1024).toFixed(2)} MB)`);
}

// ---- maps ----
const loaded = mapsData.load(path.join(DATA, 'maps-dump.json'), { dataRoot: DATA });
writeJson('maps.json', loaded.raw);

const byKey = {};
for (const [k, d] of loaded.byKey) byKey[k] = d.id;
writeJson('maps-index.json', {
  fetchedAt: loaded.fetchedAt,
  list: mapsData.listMaps(),
  // key -> map id, main maps take priority over event variants (same rule as the desktop app)
  byKey,
  // log raid codes -> map key / map id, used to switch maps automatically from game logs
  raidCodeToKey: RAIDCODE_TO_MAPKEY,
  raidCodeToId: RAIDCODE_TO_MAPID,
  variants: loaded.maps.map((m) => m.detail).filter((d) => d && mapsData.isVariantMap(d)).map((d) => d.id),
});

// ---- quests ----
const quests = JSON.parse(fs.readFileSync(path.join(DATA, 'quests-dump.json'), 'utf-8'));
const ov = questsData.applyQuestsOverlay(quests, DATA);
console.log(`quest overlay: +${ov.applied} added, ${ov.patched || 0} patched, ${ov.skipped} skipped`);
writeJson('quests.json', quests);
