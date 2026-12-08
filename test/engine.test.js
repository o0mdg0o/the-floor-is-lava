'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine.js');

const room = (id, name, type, thetaI, heatLoss, spacing, covering, points) =>
  ({ id, name, type, thetaI, heatLoss, spacing, pattern: 'spiral', covering, coveringR: 0.1, circuits: '', manifoldId: '', points });

function exampleHouse() {
  return {
    settings: {},
    rooms: [
      room('h', 'Hallway', 'passage', 20, 0, '', 'tile', [[4000, 0], [5200, 0], [5200, 8000], [4000, 8000]]),
      room('l', 'Living room', 'living', 20, 1500, 150, 'tile', [[0, 0], [4000, 0], [4000, 5000], [0, 5000]]),
      room('k', 'Kitchen', 'other', 20, 750, 150, 'tile', [[0, 5000], [4000, 5000], [4000, 8000], [0, 8000]]),
      room('b1', 'Bedroom 1', 'living', 18, 650, 200, 'wood10', [[5200, 0], [9000, 0], [9000, 4000], [5200, 4000]]),
      room('b2', 'Bedroom 2', 'living', 18, 500, 200, 'wood10', [[5200, 4000], [9000, 4000], [9000, 6500], [5200, 6500]]),
      room('ba', 'Bathroom', 'bathroom', 22, 280, 100, 'tile', [[5200, 6500], [9000, 6500], [9000, 8000], [5200, 8000]])
    ],
    obstacles: [
      { id: 'o1', label: 'Kitchen units', points: [[0, 5000], [600, 5000], [600, 8000], [0, 8000]] },
      { id: 'o2', label: 'Shower tray', points: [[8000, 6500], [9000, 6500], [9000, 7500], [8000, 7500]] }
    ],
    manifolds: [{ id: 'm', name: 'M1', x: 5200, y: 4500, outlet: 'auto' }]
  };
}

test('EN 1264 limit heat flux', () => {
  assert.ok(Math.abs(E.limitHeatFlux(29, 20) - 100.4) < 0.5); // ≈ 100 W/m² at 29/20 °C
  assert.ok(Math.abs(E.limitHeatFlux(28, 20) - 87.9) < 0.5);
  assert.ok(Math.abs(E.meanSurfaceTemp(E.limitHeatFlux(28, 20), 20) - 28) < 1e-6);
});

test('EN 1264-2 K_H is plausible and decreases with spacing and covering', () => {
  const k15tile = E.kH(0.15, 0.01, 0.045, 1.2, 0.016, 0.002, 0.35);
  const k15wood = E.kH(0.15, 0.10, 0.045, 1.2, 0.016, 0.002, 0.35);
  const k30tile = E.kH(0.30, 0.01, 0.045, 1.2, 0.016, 0.002, 0.35);
  assert.ok(k15tile > 4.5 && k15tile < 6, `K_H tile 15 cm = ${k15tile}`);
  assert.ok(k15wood < k15tile);
  assert.ok(k30tile < k15tile);
});

test('return temperature solves the log-mean excess temperature', () => {
  const tr = E.returnFor(35, 20, 10);
  assert.ok(tr > 20 && tr < 35);
  assert.ok(Math.abs(E.logMeanExcess(35, tr, 20) - 10) < 1e-6);
});

test('pressure drop grows with flow', () => {
  const a = E.pipePressureDrop(0.02, 80, 0.012, 32, 10).dp;
  const b = E.pipePressureDrop(0.04, 80, 0.012, 32, 10).dp;
  assert.ok(a > 0 && b > 2 * a);
});

test('example house: single layer, every loop connected, within limits', () => {
  const res = E.compute(exampleHouse());
  assert.equal(res.violations.length, 0, 'no crossing / overlap / wall conflict');
  assert.ok(res.circuits.length >= 5);
  for (const c of res.circuits) {
    assert.ok(!c.unconnected, `${c.id} connected`);
    assert.ok(c.length <= res.settings.maxLoopLength, `${c.id} length ${c.length}`);
    assert.ok(c.dp <= res.settings.maxPressureDropHard, `${c.id} Δp ${c.dp}`);
  }
  assert.ok(res.summary.tv <= res.settings.maxSupplyTemp);
});

test('random rooms never crash the engine', () => {
  let seed = 7;
  const rnd = (a, b) => { seed = (seed * 16807) % 2147483647; return a + (seed / 2147483647) * (b - a); };
  for (let i = 0; i < 25; i++) {
    const W = Math.round(rnd(1500, 9000) / 50) * 50, H = Math.round(rnd(1500, 7000) / 50) * 50;
    const p = {
      settings: { defaultSpacing: [100, 150, 200][i % 3] },
      rooms: [room('r', 'R', 'living', 20, rnd(0, 4000), '', 'tile', [[0, 0], [W, 0], [W, H], [0, H]])],
      obstacles: [],
      manifolds: [{ id: 'm', name: 'M1', x: rnd(0, W), y: H, outlet: 'auto' }]
    };
    const res = E.compute(p);
    for (const c of res.circuits) assert.ok(Number.isFinite(c.length));
  }
});
