# The Floor Is Lava — FloorHeat Planner

[![CI](https://github.com/o0mdg0o/the-floor-is-lava/actions/workflows/ci.yml/badge.svg)](https://github.com/o0mdg0o/the-floor-is-lava/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Docker](https://img.shields.io/badge/run-docker%20compose-2496ED)
![Standards](https://img.shields.io/badge/standards-EN%201264%20%C2%B7%20NF%20DTU%2065.14-d2492a)

> Draw your floor plan, get the underfloor heating pipe layout: loops, feeders, manifold ports, flows and balancing — every pipe in one plane, checked against the standards.

![Editor with the example project](docs/screenshots/editor.png)

Web app to draw rooms and generate the **pipe layout of a hydronic underfloor heating system** (pipes embedded in screed, "type A"), with live sizing and compliance checks against **NF DTU 65.14**, **NF EN 1264** and the French **arrêté du 23 juin 1978**.

All pipes are laid **in a single layer**: no pipe ever crosses or overlaps another one, feeders included. A final geometric check of every pipe guarantees it, or reports the exact places where it is not possible.

Runs in Docker, no external dependency, no Internet access needed.

## Screenshots

| Room properties and EN 1264 sizing | Results, supply / return colouring |
| --- | --- |
| ![Room properties](docs/screenshots/room-properties.png) | ![Results](docs/screenshots/results-supply-return.png) |
| **Compliance checks with references** | **Printable report (PDF)** |
| ![Checks](docs/screenshots/checks.png) | ![Print report](docs/screenshots/print-report.png) |

## Quick start

```bash
docker compose up -d --build
```

Open <http://localhost:8080>.

Without Compose:

```bash
docker build -t floorheat-planner .
docker run -d --name floorheat-planner -p 8080:8080 -v floorheat-data:/data --restart unless-stopped floorheat-planner
```

Projects are saved automatically on the server in the `floorheat-data` volume (`/data/*.json`).
Backup: `docker run --rm -v floorheat-data:/data -v "$PWD":/backup alpine tar czf /backup/floorheat-data.tgz -C /data .`

Without Docker: `node server.js` (Node 18+), then <http://localhost:8080>. Opening `index.html` directly also works; projects are then stored in the browser.

## Workflow

1. Optional — **Plan image**: load a scanned plan, then click two points of a known distance to set the scale.
2. Draw the hallway / landing where only feeders pass as a room of type **Passage / feeder zone** (no loop is laid there; feeders run there preferably).
3. Draw each heated room with **Room** (point by point, orthogonal by default, type a length + Enter) or **Rect room**. Draw rooms along the inner face of the walls; rooms must not overlap.
4. Mark every covered surface with **Unheated**: kitchen units, bathtub, shower tray, island, fixed wardrobes.
5. Place one or more **Manifolds** against a wall (nothing can pass behind a manifold). The outlet direction is chosen automatically (best layout) or set by hand.
6. For each room enter the indoor temperature, the **heat loss Φ** from your EN 12831 calculation (a 50 W/m² placeholder is flagged until you replace it), the floor covering, the spacing and the pattern.
7. Read **Results**, fix every item in **Checks**, then **Print** (PDF) or export (JSON, SVG plan at 1:50, CSV).

### Keyboard

| Key | Action |
| --- | --- |
| V / H / R / Shift+R / O / M / D / C | Select / Pan / Room / Rect room / Unheated zone / Manifold / Measure / Scale |
| F | Zoom to fit |
| While drawing | digits + Enter = segment length (cm, or `2.5m`); Shift = free angle; Alt = no grid snap; Backspace = remove last point; Enter = close; Esc = cancel |
| Select mode | drag vertices (●) or edges (◆); double-click an edge to add a vertex; Del = delete vertex / shape |
| Ctrl+Z / Ctrl+Y / Ctrl+S | Undo / Redo / Save |
| Space+drag, middle mouse, wheel | Pan, pan, zoom |

## What is computed

### Single-layer routing of the feeders (manifold → loops)
In a screed, pipes are clipped on the insulation in one plane: two pipes can never cross or be stacked. The app therefore:
1. builds the floor area pipes can use (rooms, wall thicknesses up to 300 mm bridged at thresholds, minus unheated zones) and a routing grid;
2. routes the feeders of every circuit on a **shortest-path tree** rooted at the manifold outlet — tree branches never cross — preferring passage zones, wall sides and few wall crossings (doors);
3. sizes and **reserves a corridor** for each bundle (2 pipes per circuit at the feeder pitch + margins) before the loops are laid, so loops never occupy the feeder paths; zones split by a corridor get their own loop;
4. lays the loops, then routes the final feeders inside the corridors to the real loop connection points;
5. draws each bundle with a **planar ordering** of its pipes (Euler-tour order of the end points): pipes keep their position along a straight run and change position only at a turn, so bundles never cross;
6. **verifies** all pipes: any crossing, any pipe of another circuit closer than 0.75 × min(feeder pitch, loop pitch), any feeder closer than the wall clearance → error with red marks on the plan; a loop that cannot be connected without crossing is reported as such.

When the manifold outlet is on *Automatic*, the four directions are tried and the best layout is kept. The routing is a heuristic: on difficult plans (manifold in a small room, narrow passages, many circuits) it may report conflicts instead of finding a solution — move the manifold, draw the hallway as a passage zone, widen the passage or force the number of circuits.

### Layout
- Pipe axis placed at `max(clearance + D/2, spacing/2)` from walls and unheated zones (NF DTU 65.14: ≥ 5 cm between pipe and finished wall / covered surface).
- The heated zone of each room is split into convex cells; each cell receives a **counter-flow bifilar spiral** (recommended, even surface temperature) or a **meander** with its return run along the entry side.
- Optional local pitch fitting (−15 % / +12 % max) so that spirals fill each zone without a wide gap in the centre.
- Circuits are split automatically until every loop respects the **max loop length** and the **design pressure drop**; cuts are balanced so loops have similar lengths (feeders included). The number of circuits can be forced per room.
- Feeder lengths are measured on the real routed pipes and added to each loop, plus a connection allowance at the manifold.
- Patterns are checked for self-crossing / pipes too close; the pattern whose connection faces the feeder corridor is preferred (a meander may replace a spiral when only a corner is reachable).
- In pipe concentration zones (in front of the manifold, corridors) insulate the feeders so they do not emit more than the tightest pitch of the design (manufacturer recommendation).

### Heat output — EN 1264-2 (type A)
`q = K_H · Δθ_H` with `K_H = B · a_B · a_T^mT · a_u^mu · a_D^mD`
(B₀ = 6.7 W/m²K for λR = 0.35 W/mK and 2 mm wall, with the EN correction for other pipes; tables A.1–A.3; s_u > 65 mm and T > 0.375 m handled per the standard),
`Δθ_H` = logarithmic mean excess temperature.

Limit curve: `q_G = 8.92 · (θF,max − θi)^1.1` — mean surface temperature `θF,m = θi + (q / 8.92)^(1/1.1)`.

| Profile | Occupied zone | Bathroom | Edge zone |
| --- | --- | --- | --- |
| France (default) | 28 °C | 28 °C | 28 °C — arrêté 23/06/1978 art. 35: ≤ 28 °C at any point |
| EN 1264 | 29 °C | 33 °C | 35 °C |

When a room needs more than `q_G`, the floor is capped and the **deficit** (supplementary heating, e.g. towel radiator) is reported.

### Design — EN 1264-3
- Supply temperature computed from the room with the highest required Δθ_H with σ = design drop (≤ 5 K recommended), rounded up to 0.5 °C, capped by the max supply temperature — or fixed manually (e.g. heat pump at 35 °C).
- Return temperature and drop σ of each room solved from its required Δθ_H.
- Design flow including downward losses: `m = A_F·q / (σ·c_w) · (1 + R_o/R_u + (θi − θu)/(q·R_u))`.
- Insulation check, EN 1264-4 table 1: R ≥ 0.75 (heated room below), 1.25 (unheated room / ground / outdoor ≥ 0 °C), 1.50 (0 to −5 °C), 2.00 (−5 to −15 °C) m²K/W.

### Hydraulics
Darcy–Weisbach with Swamee–Jain friction factor (laminar below Re 2300), water density and viscosity at the circuit mean temperature, plus a singular-loss percentage. Per circuit: flow (l/h and l/min for the flowmeters), velocity, pressure drop, and **balancing** value (extra Δp to set on each valve to match the index circuit). Hard limit 350 mbar (35 kPa) per circuit — EN 1264-3.

### Other checks
- Floor covering R ≤ 0.15 m²K/W (≤ 0.13 for laminate systems) — NF DTU 65.14.
- Spacing within 5–37.5 cm (EN 1264-2 range), warning above 20 cm.
- Minimum screed cover above the pipe (value of your system, 20–40 mm per NF DTU 65.14).
- Loop longer than the pipe roll (a loop is one single length, no fitting in the screed).
- Movement joints: field > 40 m² or > 8 m (EN 1264-4, cement screed; aspect ratio > 2 flagged as a note) — to be confirmed with NF DTU 65.14 P1-1-1 and the screed manufacturer.
- Meander bends below the minimum bending radius (5 × D by default) → omega bends.
- Manifold port count, water velocity, room overlaps, self-intersecting outlines.

### Bill of materials
Total pipe length, roll cutting plan (first-fit decreasing), peripheral strip, ports per manifold, actuators, rooms needing joints.

## Limits

This tool prepares a design; it does not replace the design office. The final design must be validated with the pipe system manufacturer's data and its technical approval (Avis Technique / DTA), the applicable NF DTU 65.14 part, the heat-loss calculation (EN 12831) and the thermal regulation in force (RE2020). Manifold, valve and generator pressure drops are not included in the index circuit value. Heat brought by feeders crossing other rooms is not counted. Doors are not drawn: wall crossings are grouped by a penalty, check that they fall at a door or threshold.

## Development

```bash
npm test                 # engine tests: EN 1264 values, hydraulics, single-layer layout of the example house
node server.js           # dev server on http://localhost:8080
```

CI runs the tests and a Docker build + smoke test on every push. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE). `clipper.js` is distributed under the Boost Software License 1.0 ([LICENSE-clipper.txt](LICENSE-clipper.txt)).

## Files

| File | Role |
| --- | --- |
| `index.html`, `styles.css`, `app.js` | User interface (SVG editor, panels, storage) |
| `engine.js` | Geometry, single-layer routing, layout, EN 1264 sizing, hydraulics, checks (usable in Node: `require('./engine.js')`) |
| `worker.js` | Runs the engine in a Web Worker so the editor stays responsive |
| `clipper.js` | Polygon offsetting / boolean operations (Clipper 6.4.2, Boost license — see `LICENSE-clipper.txt`) |
| `server.js` | Static server + project API (no dependency) |
| `Dockerfile`, `docker-compose.yml`, `.dockerignore` | Container build and run |
| `docs/screenshots/` | README screenshots |
| `test/engine.test.js`, `package.json` | Engine tests (`npm test`) |
| `.github/` | CI workflow, issue templates |

### API

| Method | Path | |
| --- | --- | --- |
| GET | `/api/health` | `{ ok: true }` |
| GET | `/api/projects` | list `[{id, name, updated}]` |
| GET / PUT / DELETE | `/api/projects/:id` | read / save (JSON, max 25 MB) / delete a project |

Environment: `PORT` (default 8080), `DATA_DIR` (default `/data` in the container).
