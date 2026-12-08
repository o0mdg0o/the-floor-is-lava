# Changelog

## 1.1.0 — 2026-12-08
### Added
- Single-layer laying: feeders routed from the manifold on a shortest-path tree, drawn as ordered (planar) bundles, in corridors reserved before the loops are laid.
- Final verification of every pipe (crossing, spacing between circuits, wall clearance) with red marks on the plan.
- Room type *Passage / feeder zone*, manifold outlet direction (automatic search of the best one), feeder pitch and routing settings, corridor layer.
- Layout computed in a Web Worker.
- Automated tests and CI (engine tests + Docker smoke test).

### Changed
- Example project: single-storey house with a hallway.

## 1.0.0 — 2026-12-08
### Added
- Drawing editor (rooms, unheated zones, manifolds, plan image with scale calibration, undo/redo).
- Automatic bifilar spiral / meander layout with circuit splitting by max loop length and pressure drop.
- EN 1264-2/-3 sizing, hydraulics and balancing, NF DTU 65.14 and arrêté du 23/06/1978 checks.
- Bill of materials, print/PDF report, SVG / CSV / JSON export, server-side project storage, Docker packaging.
