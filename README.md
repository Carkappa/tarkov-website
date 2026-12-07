# Raidbook

An Escape from Tarkov map, quest tracker and item library that runs in the browser.
It is a single-player web conversion of the open-source desktop app
[Aqua Map](https://github.com/Watermiao1/Aquamap) (MIT).

## What it does

- **Map**: extracts, transits, bosses, locked doors and their keys, loot containers, hazards. The legend chooses what is shown.
- **Your position**: from game screenshots. EFT puts your coordinates in the screenshot file name.
- **Quests**: grouped by trader or by map. Checking a quest draws its objectives on the map.
- **Progress**: overall and per-trader progress, plus the quests you can take now.
- **Library**: items, ammo, armor, keys, hideout, crafts, barters and bosses, with flea and trader prices.
- **Drawings**: pen, route, line, arrow and shapes, saved per map.

Everything you change is stored in your own browser. Use **Settings → Your data → Export** to back it up or move it to another PC.

## Connecting the game (Chrome or Edge)

Click **Connect game** and choose your `Documents\Escape from Tarkov\Screenshots` folder and the game's `Logs` folder
(for example `C:\Battlestate Games\Escape from Tarkov\Logs`; pick `Logs` itself, not a `log_…` folder inside it).
**Disconnect** next to each folder stops following it.
With both connected, the site follows the map you load into and moves your marker each time you take a screenshot
(the default screenshot key is Print Screen). Firefox and Safari can't watch folders; use **Load screenshot** there instead.

## Running it locally

Requires Node.js 20 or newer.

```sh
npm ci
npm run serve        # http://127.0.0.1:8080
```

| Script | What it does |
| --- | --- |
| `npm run build:data` | Merges the raw snapshots in `data/` into the files the site loads |
| `npm run dist` | Builds the publishable site into `dist/` |
| `npm run check -- --script=tools/e2e/smoke.mjs` | Runs a browser test (needs Chrome or Edge installed) |

## Publishing

`.github/workflows/pages.yml` builds and deploys to GitHub Pages on every push to `main`.
It also refreshes prices from [tarkov.dev](https://tarkov.dev) every 6 hours.
In the repository settings, set **Pages → Source** to **GitHub Actions**.

The site asks search engines not to index it. Anyone who has the link can still open it.

## Credits

- Map data, quests and prices: [tarkov.dev](https://tarkov.dev) and the data sources credited in the original app.
- Original desktop app: Aqua Map by Watermiao1 / NepPure, MIT licensed (see `LICENSE`).
- Fonts: IBM Plex, SIL Open Font License (see `fonts/OFL-IBM-Plex.txt`).

Escape from Tarkov is a trademark of Battlestate Games. This project is not affiliated with Battlestate Games.
