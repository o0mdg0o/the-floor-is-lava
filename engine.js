/*
 * engine.js — Hydronic underfloor heating layout & sizing engine.
 *
 * Geometry unit: millimetres (mm). Thermal unit: SI (m, W, K, kg/s).
 *
 * Normative basis (see README.md for the full list and limits):
 *  - NF EN 1264-2: heat output of type A systems (pipes embedded in screed),
 *    K_H = B · a_B · a_T^mT · a_u^mu · a_D^mD, limit curves q_G = 8.92 (θF,max − θi)^1.1
 *  - NF EN 1264-3: design method (design supply temperature, temperature drop,
 *    design flow incl. downward losses, max 350 mbar per circuit)
 *  - NF EN 1264-4: minimum thermal resistance of insulation below the system
 *  - NF DTU 65.14: min 5 cm between pipe and finished wall / covered surface,
 *    each loop made of one single length without fitting, floor covering R ≤ 0.15
 *  - French "arrêté du 23 juin 1978", art. 35: floor surface ≤ 28 °C at any point
 */
(function (root) {
  'use strict';

  const CL = (typeof root.ClipperLib !== 'undefined')
    ? root.ClipperLib
    : (typeof require === 'function' ? require('./clipper.js') : null);

  const SC = 10; // Clipper integer scale: 1 unit = 0.1 mm

  // ---------------------------------------------------------------------------
  // Defaults
  // ---------------------------------------------------------------------------
  const PIPE_PRESETS = {
    PEX_16x2:   { label: 'PE-Xa 16×2.0', d: 16, s: 2.0, lambda: 0.35, maxLoop: 120 },
    PEX_17x2:   { label: 'PE-Xa 17×2.0', d: 17, s: 2.0, lambda: 0.35, maxLoop: 120 },
    PEX_20x2:   { label: 'PE-Xa 20×2.0', d: 20, s: 2.0, lambda: 0.35, maxLoop: 150 },
    PERT_16x2:  { label: 'PE-RT 16×2.0', d: 16, s: 2.0, lambda: 0.40, maxLoop: 120 },
    MLCP_16x2:  { label: 'Multilayer PE-RT/Al/PE-RT 16×2.0', d: 16, s: 2.0, lambda: 0.43, maxLoop: 120 },
    MLCP_20x2:  { label: 'Multilayer PE-RT/Al/PE-RT 20×2.0', d: 20, s: 2.0, lambda: 0.43, maxLoop: 150 },
    CUSTOM:     { label: 'Custom', d: 16, s: 2.0, lambda: 0.35, maxLoop: 120 }
  };

  const COVERINGS = {
    tile:      { label: 'Ceramic tile / stone', R: 0.01, laminate: false },
    vinyl:     { label: 'Vinyl / LVT (glued)', R: 0.03, laminate: false },
    laminate:  { label: 'Laminate on underlay', R: 0.08, laminate: true },
    wood10:    { label: 'Engineered wood 10–14 mm', R: 0.10, laminate: false },
    carpet:    { label: 'Thin carpet', R: 0.12, laminate: false },
    custom:    { label: 'Custom R value', R: 0.10, laminate: false }
  };

  const ROOM_TYPES = {
    living:   { label: 'Living / bedroom / office (occupied zone)', thetaI: 20 },
    bathroom: { label: 'Bathroom / shower room', thetaI: 22 },
    edge:     { label: 'Peripheral (edge) zone', thetaI: 20 },
    other:    { label: 'Corridor / kitchen / other', thetaI: 20 },
    passage:  { label: 'Passage / feeder zone (no loop laid)', thetaI: 20 }
  };

  // EN 1264-4, table 1 — minimum thermal resistance of the insulation layer
  const BELOW_TYPES = {
    heated:    { label: 'Heated room below', Rmin: 0.75, theta: 20 },
    unheated:  { label: 'Unheated / intermittently heated room below', Rmin: 1.25, theta: 10 },
    ground:    { label: 'Directly on ground', Rmin: 1.25, theta: 10 },
    outdoor0:  { label: 'Outdoor air below, θd ≥ 0 °C', Rmin: 1.25, theta: 0 },
    outdoor5:  { label: 'Outdoor air below, 0 > θd ≥ −5 °C', Rmin: 1.50, theta: -5 },
    outdoor15: { label: 'Outdoor air below, −5 > θd ≥ −15 °C', Rmin: 2.00, theta: -15 }
  };

  const NORM_PROFILES = {
    FR: {
      label: 'France — NF DTU 65.14 + NF EN 1264 + arrêté 23/06/1978',
      thetaFmax: { living: 28, bathroom: 28, edge: 28, other: 28 },
      ref: 'Arrêté du 23/06/1978 art. 35 (≤ 28 °C at any point)'
    },
    EN: {
      label: 'Europe — EN 1264 only',
      thetaFmax: { living: 29, bathroom: 33, edge: 35, other: 29 },
      ref: 'EN 1264-2/-3 limit surface temperatures'
    }
  };

  function defaultSettings() {
    return {
      normProfile: 'FR',
      pipePreset: 'PEX_16x2',
      pipeD: 16, pipeS: 2.0, pipeLambda: 0.35,
      defaultSpacing: 150,          // mm
      wallClearance: 50,            // mm, pipe outer edge → finished wall (NF DTU 65.14)
      obstacleClearance: 50,        // mm, pipe outer edge → covered surface (NF DTU 65.14)
      screedCover: 45,              // mm of screed above pipe top (s_u)
      screedLambda: 1.2,            // W/mK (cement screed per EN 1264-2)
      minScreedCover: 30,           // mm, check value — see NF DTU 65.14 for your system
      supplyMode: 'auto',           // 'auto' (EN 1264-3) | 'manual'
      supplyTemp: 35,               // °C (manual value / target for auto spacing)
      designDeltaT: 5,              // K, σ of the design room
      maxSupplyTemp: 50,            // °C
      belowType: 'unheated',
      belowTemp: 10,                // °C
      insulationR: 1.25,            // m²K/W
      belowExtraR: 0.17,            // m²K/W, slab + ceiling + surface resistance below insulation
      maxLoopLength: 120,           // m
      maxPressureDropHard: 35,      // kPa — EN 1264-3: 350 mbar per circuit
      designPressureDrop: 20,       // kPa — layout splits circuits above this
      singularLossPct: 10,          // % added to linear pressure drop
      manifoldAllowance: 1.0,       // m per circuit (both connections to the manifold)
      minBendFactor: 5,             // minimum bending radius = factor × outer diameter
      maxPortsPerManifold: 12,
      jointMaxArea: 40,             // m²
      jointMaxLength: 8,            // m
      jointMaxRatio: 2,
      rollLength: 240,              // m
      fitPitch: true,
      minLoopArea: 1.0,             // m², smaller left-over zones are not given a loop of their own
      feederPitch: 75,              // mm, spacing between parallel feeder pipes (single layer)
      routeGrid: 100,               // mm, routing grid step
      wallCrossMax: 300,
      wallCrossPenalty: 3000,       // mm of equivalent length added for each wall crossing            // mm, max wall thickness feeders may pass under (door threshold / sleeve)               // adjust the spiral pitch locally (≈ −15 %/+12 %) to avoid wide gaps
      gridSize: 100,                // mm (UI)
      snapSize: 50                  // mm (UI)
    };
  }

  // ---------------------------------------------------------------------------
  // Basic geometry
  // ---------------------------------------------------------------------------
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const mul = (a, k) => [a[0] * k, a[1] * k];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
  const len = (a) => Math.hypot(a[0], a[1]);
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const norm = (a) => { const l = len(a); return l > 1e-12 ? [a[0] / l, a[1] / l] : [0, 0]; };

  function signedArea(poly) {
    let a = 0;
    for (let i = 0, n = poly.length; i < n; i++) {
      const p = poly[i], q = poly[(i + 1) % n];
      a += p[0] * q[1] - q[0] * p[1];
    }
    return a / 2;
  }
  const absArea = (poly) => Math.abs(signedArea(poly));
  const ccw = (poly) => (signedArea(poly) < 0 ? poly.slice().reverse() : poly.slice());

  function perimeter(poly) {
    let s = 0;
    for (let i = 0; i < poly.length; i++) s += dist(poly[i], poly[(i + 1) % poly.length]);
    return s;
  }
  function polylineLength(pts) {
    let s = 0;
    for (let i = 1; i < pts.length; i++) s += dist(pts[i - 1], pts[i]);
    return s;
  }
  function centroid(poly) {
    const A = signedArea(poly);
    if (Math.abs(A) < 1e-9) {
      const s = poly.reduce((acc, p) => add(acc, p), [0, 0]);
      return mul(s, 1 / poly.length);
    }
    let cx = 0, cy = 0;
    for (let i = 0, n = poly.length; i < n; i++) {
      const p = poly[i], q = poly[(i + 1) % n];
      const f = p[0] * q[1] - q[0] * p[1];
      cx += (p[0] + q[0]) * f; cy += (p[1] + q[1]) * f;
    }
    return [cx / (6 * A), cy / (6 * A)];
  }
  function bbox(polys) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const poly of polys) for (const p of poly) {
      if (p[0] < x0) x0 = p[0]; if (p[1] < y0) y0 = p[1];
      if (p[0] > x1) x1 = p[0]; if (p[1] > y1) y1 = p[1];
    }
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
  }
  function pointInPoly(pt, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i], b = poly[j];
      if ((a[1] > pt[1]) !== (b[1] > pt[1]) &&
          pt[0] < (b[0] - a[0]) * (pt[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside;
  }
  function segIntersect(p1, p2, p3, p4) {
    const d1 = sub(p2, p1), d2 = sub(p4, p3);
    const den = cross(d1, d2);
    if (Math.abs(den) < 1e-12) return false;
    const t = cross(sub(p3, p1), d2) / den, u = cross(sub(p3, p1), d1) / den;
    return t > 1e-9 && t < 1 - 1e-9 && u > 1e-9 && u < 1 - 1e-9;
  }
  function isSelfIntersecting(poly) {
    const n = poly.length;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      if (Math.abs(i - j) <= 1 || (i === 0 && j === n - 1)) continue;
      if (segIntersect(poly[i], poly[(i + 1) % n], poly[j], poly[(j + 1) % n])) return true;
    }
    return false;
  }
  function removeDuplicates(poly, tol) {
    const out = [];
    for (const p of poly) if (!out.length || dist(out[out.length - 1], p) > tol) out.push(p);
    while (out.length > 1 && dist(out[0], out[out.length - 1]) <= tol) out.pop();
    return out;
  }
  function manhattan(a, b) { return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]); }

  // Keep the part of a convex (or any) polygon where n·x ≥ c (Sutherland–Hodgman)
  function clipHalfPlane(poly, n, c) {
    const out = [];
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      const dp = dot(n, p) - c, dq = dot(n, q) - c;
      if (dp >= 0) out.push(p);
      if ((dp >= 0) !== (dq >= 0)) {
        const t = dp / (dp - dq);
        out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
      }
    }
    return removeDuplicates(out, 1e-6);
  }

  // Inward offset of a convex polygon by d (half-plane intersection, robust)
  function insetConvex(poly, d) {
    const P = ccw(poly);
    let res = P.slice();
    for (let i = 0; i < P.length && res.length >= 3; i++) {
      const a = P[i], b = P[(i + 1) % P.length];
      const e = norm(sub(b, a));
      if (len(e) === 0) continue;
      const nIn = [-e[1], e[0]]; // left normal = interior for CCW (positive signed area)
      res = clipHalfPlane(res, nIn, dot(nIn, a) + d);
    }
    if (res.length < 3 || absArea(res) < 1) return null;
    return res;
  }

  function minWidthConvex(poly) {
    let w = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const e = norm(sub(b, a));
      if (len(e) === 0) continue;
      const n = [-e[1], e[0]];
      let m = 0;
      for (const p of poly) m = Math.max(m, Math.abs(dot(n, sub(p, a))));
      w = Math.min(w, m);
    }
    return w;
  }

  // Closest point on polygon boundary; returns {pt, s} with s = arc length from vertex 0
  function closestOnPoly(poly, q) {
    let best = { d: Infinity, pt: poly[0], s: 0 }, acc = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const ab = sub(b, a), L = len(ab);
      let t = L > 0 ? dot(sub(q, a), ab) / (L * L) : 0;
      t = Math.max(0, Math.min(1, t));
      const p = add(a, mul(ab, t));
      const d = dist(p, q);
      if (d < best.d) best = { d, pt: p, s: acc + t * L };
      acc += L;
    }
    return best;
  }
  function pointAtS(poly, s) {
    const P = perimeter(poly);
    s = ((s % P) + P) % P;
    let acc = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length], L = dist(a, b);
      if (acc + L >= s - 1e-9) return add(a, mul(sub(b, a), L > 0 ? (s - acc) / L : 0));
      acc += L;
    }
    return poly[0].slice();
  }
  // Points of the boundary from s0 to s1 (s1 > s0, may exceed perimeter) in CCW order
  function arcPoints(poly, s0, s1) {
    const P = perimeter(poly);
    const pts = [pointAtS(poly, s0)];
    const cum = [0];
    for (let i = 0; i < poly.length; i++) cum.push(cum[i] + dist(poly[i], poly[(i + 1) % poly.length]));
    for (let lap = 0; lap < 3; lap++) {
      for (let i = 0; i < poly.length; i++) {
        const sv = cum[i] + lap * P;
        if (sv > s0 + 1e-6 && sv < s1 - 1e-6) pts.push(poly[i].slice());
      }
    }
    pts.push(pointAtS(poly, s1));
    return pts;
  }
  // First intersection of ray (o + t·d, t > 0) with polygon boundary → {pt, s}
  function rayHit(poly, o, d) {
    let best = null, acc = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const e = sub(b, a), L = len(e);
      const den = cross(d, e);
      if (Math.abs(den) > 1e-12) {
        const t = cross(sub(a, o), e) / den;
        const u = cross(sub(a, o), d) / den;
        if (t > 1e-6 && u >= -1e-9 && u <= 1 + 1e-9 && (!best || t < best.t)) {
          best = { t, pt: add(o, mul(d, t)), s: acc + u * L };
        }
      }
      acc += L;
    }
    return best;
  }

  // ---------------------------------------------------------------------------
  // Clipper helpers
  // ---------------------------------------------------------------------------
  function toCl(poly) { return poly.map(p => ({ X: Math.round(p[0] * SC), Y: Math.round(p[1] * SC) })); }
  function fromCl(path) { return path.map(p => [p.X / SC, p.Y / SC]); }

  function offsetPolygons(polys, delta) {
    const co = new CL.ClipperOffset(2, 0.25 * SC);
    for (const p of polys) {
      let c = toCl(p);
      if (!CL.Clipper.Orientation(c)) c = c.reverse();
      co.AddPath(c, CL.JoinType.jtMiter, CL.EndType.etClosedPolygon);
    }
    const sol = new CL.Paths();
    co.Execute(sol, delta * SC);
    return sol;
  }
  function clipperOp(subj, clip, type) {
    const c = new CL.Clipper();
    c.AddPaths(subj, CL.PolyType.ptSubject, true);
    if (clip && clip.length) c.AddPaths(clip, CL.PolyType.ptClip, true);
    const sol = new CL.Paths();
    c.Execute(type, sol, CL.PolyFillType.pftNonZero, CL.PolyFillType.pftNonZero);
    return sol;
  }
  function netArea(paths) { // paths in our format, outer CCW(+) holes(−) as produced by Clipper
    return Math.abs(paths.reduce((s, p) => s + signedArea(p), 0));
  }
  function polygonsOverlapArea(a, b) {
    const r = clipperOp([toCl(ccw(a))], [toCl(ccw(b))], CL.ClipType.ctIntersection);
    return netArea(r.map(fromCl));
  }

  // ---------------------------------------------------------------------------
  // Convex decomposition (vertical slab / trapezoid decomposition with merging)
  // ---------------------------------------------------------------------------
  function slabDecompose(paths, swap) {
    const P = swap ? paths.map(p => p.map(q => [q[1], q[0]])) : paths;
    const edges = [];
    let xsRaw = [];
    for (const path of P) {
      for (let i = 0; i < path.length; i++) {
        const p = path[i], q = path[(i + 1) % path.length];
        xsRaw.push(p[0]);
        if (Math.abs(p[0] - q[0]) > 1e-9) edges.push(p[0] < q[0] ? [p, q] : [q, p]);
      }
    }
    xsRaw.sort((a, b) => a - b);
    const xs = [];
    for (const x of xsRaw) if (!xs.length || x - xs[xs.length - 1] > 0.05) xs.push(x);
    const yAt = (e, x) => e[0][1] + (e[1][1] - e[0][1]) * (x - e[0][0]) / (e[1][0] - e[0][0]);
    const cells = [];
    let open = [];
    const slope = (p, q) => (q[1] - p[1]) / (q[0] - p[0]);
    for (let s = 0; s + 1 < xs.length; s++) {
      const xa = xs[s], xb = xs[s + 1];
      const act = edges.filter(e => e[0][0] <= xa + 1e-6 && e[1][0] >= xb - 1e-6)
        .map(e => ({ ya: yAt(e, xa), yb: yAt(e, xb) }))
        .sort((u, v) => (u.ya + u.yb) - (v.ya + v.yb));
      const next = [];
      for (let k = 0; k + 1 < act.length; k += 2) {
        const bot = act[k], top = act[k + 1];
        const cand = open.find(c => !c.used &&
          Math.abs(c.rb - bot.ya) < 0.5 && Math.abs(c.rt - top.ya) < 0.5 &&
          (() => {
            const b = c.bottom, t = c.top;
            const s1b = slope(b[b.length - 2], b[b.length - 1]), s2b = (bot.yb - bot.ya) / (xb - xa);
            const s1t = slope(t[t.length - 2], t[t.length - 1]), s2t = (top.yb - top.ya) / (xb - xa);
            return s2b >= s1b - 1e-6 && s2t <= s1t + 1e-6;
          })());
        if (cand) {
          cand.used = true;
          const extend = (chain, y) => {
            const p = chain[chain.length - 2], q = chain[chain.length - 1], r = [xb, y];
            if (Math.abs(cross(sub(q, p), sub(r, q))) < 1e-3 * dist(p, q) * dist(q, r) + 1e-9) chain[chain.length - 1] = r;
            else chain.push(r);
          };
          extend(cand.bottom, bot.yb); extend(cand.top, top.yb);
          cand.rb = bot.yb; cand.rt = top.yb;
          next.push(cand);
        } else {
          const c = { bottom: [[xa, bot.ya], [xb, bot.yb]], top: [[xa, top.ya], [xb, top.yb]], rb: bot.yb, rt: top.yb };
          cells.push(c); next.push(c);
        }
      }
      open = next; for (const c of open) c.used = false;
    }
    return cells.map(c => {
      let poly = c.bottom.concat(c.top.slice().reverse());
      poly = removeDuplicates(poly, 0.05);
      if (swap) poly = poly.map(q => [q[1], q[0]]);
      return ccw(poly);
    }).filter(p => p.length >= 3 && absArea(p) > 1);
  }
  function decompose(paths) {
    if (!paths.length) return [];
    const a = slabDecompose(paths, false), b = slabDecompose(paths, true);
    return b.length < a.length ? b : a;
  }

  // ---------------------------------------------------------------------------
  // Laying patterns inside one convex cell
  // ---------------------------------------------------------------------------
  function semiArc(p, q, bulgeDir, segs) {
    const m = mul(add(p, q), 0.5), r = dist(p, q) / 2;
    if (r < 1e-6) return [p, q];
    const e = norm(sub(p, m));
    let n = [-e[1], e[0]];
    if (dot(n, bulgeDir) < 0) n = mul(n, -1);
    const pts = [];
    for (let i = 0; i <= segs; i++) {
      const th = Math.PI * i / segs;
      pts.push(add(m, add(mul(e, r * Math.cos(th)), mul(n, r * Math.sin(th)))));
    }
    return pts;
  }

  function convexRings(cell, T) {
    const rings = [];
    for (let j = 0; j < 400; j++) {
      const r = insetConvex(cell, T / 2 + j * T);
      if (!r) break;
      const w = minWidthConvex(r), P = perimeter(r);
      if (j === 0 ? w < 0.2 * T : (w < 0.5 * T || P < 3 * T)) break;
      rings.push(ccw(r));
    }
    return rings;
  }

  // Local spacing so that the rings fill the cell without a wide gap in the centre:
  // the cell width must be close to an even number of spacings.
  function fittedSpacing(cell, T) {
    const w = minWidthConvex(cell);
    const k = w / (2 * T);
    if (k < 1) return T;
    const kc = Math.ceil(k - 1e-9), kf = Math.max(1, Math.floor(k + 1e-9));
    const ac = w / (2 * kc * T), af = w / (2 * kf * T);
    if (ac >= 0.85) return ac * T;
    if (af <= 1.12) return af * T;
    return ac * T;
  }

  function segDist(a, b, c, d) {
    if (segIntersect(a, b, c, d)) return 0;
    const pd = (p, u, v) => {
      const uv = sub(v, u), L2 = dot(uv, uv);
      const t = L2 > 0 ? Math.max(0, Math.min(1, dot(sub(p, u), uv) / L2)) : 0;
      return dist(p, add(u, mul(uv, t)));
    };
    return Math.min(pd(a, c, d), pd(b, c, d), pd(c, a, b), pd(d, a, b));
  }
  // True when the polyline crosses itself or two non-consecutive parts come closer than minD
  function polylineBad(pts, minD) {
    const n = pts.length - 1;
    const bb = [], cum = [0];
    for (let i = 0; i < n; i++) {
      const a = pts[i], b = pts[i + 1];
      bb.push([Math.min(a[0], b[0]) - minD, Math.min(a[1], b[1]) - minD, Math.max(a[0], b[0]) + minD, Math.max(a[1], b[1]) + minD]);
      cum.push(cum[i] + dist(a, b));
    }
    for (let i = 0; i < n; i++) {
      for (let j = i + 2; j < n; j++) {
        const A = bb[i], B = bb[j];
        if (A[2] < B[0] || B[2] < A[0] || A[3] < B[1] || B[3] < A[1]) continue;
        if (segIntersect(pts[i], pts[i + 1], pts[j], pts[j + 1])) return true;
        if (cum[j] - cum[i + 1] < 3 * minD) continue;
        if (segDist(pts[i], pts[i + 1], pts[j], pts[j + 1]) < minD) return true;
      }
    }
    return false;
  }

  // Counter-flow bifilar spiral ("escargot"): supply on even rings, return on odd rings.
  function spiralPattern(cell, Tnom, target, cutMode, fit) {
    const T = fit ? fittedSpacing(cell, Tnom) : Tnom;
    return spiralFromRings(convexRings(cell, T), T, target, cutMode);
  }

  // Rings of a general (possibly non-convex) polygon without holes, by Clipper offsets.
  // Stops when a ring would split in several parts.
  function generalRings(poly, T) {
    const rings = [];
    for (let j = 0; j < 400; j++) {
      const sol = offsetPolygons([poly], -(T / 2 + j * T)).map(fromCl).filter(r => absArea(r) > 1);
      if (sol.length !== 1) break;
      const r = ccw(removeDuplicates(sol[0], 0.5));
      const P = perimeter(r), A = absArea(r);
      if (j === 0 ? 2 * A / P < 0.1 * T : (2 * A / P < 0.25 * T || P < 3 * T)) break;
      rings.push(r);
    }
    return rings;
  }
  function spiralGeneral(poly, T, target, cutMode) {
    const R = generalRings(poly, T);
    if (!R.length) return null;
    const pat = spiralFromRings(R, T, target, cutMode);
    if (!pat) return null;
    const inner = offsetPolygons([poly], -(pat.rings * T)).map(fromCl);
    const left = inner.reduce((a, r) => a + absArea(r), 0);
    pat.coverage = 1 - left / absArea(poly);
    return pat;
  }

  function spiralFromRings(R, T, target, cutMode) {
    if (!R.length) return null;
    const g = Math.min(T, perimeter(R[0]) / 4);
    const c = centroid(R[R.length - 1]);
    let X0 = closestOnPoly(R[0], target);
    let dir = norm(sub(c, X0.pt));
    // Prefer a cut perpendicular to the entry edge, slid so that it reaches the innermost ring:
    // the jogs between rings then stay short and straight.
    if (cutMode !== 'centroid') {
      const R0 = R[0], inner = R[R.length - 1];
      let acc = 0;
      for (let i = 0; i < R0.length; i++) {
        const a0 = R0[i], b0 = R0[(i + 1) % R0.length], L = dist(a0, b0);
        if (X0.s <= acc + L + 1e-6) {
          const e = norm(sub(b0, a0)), nIn = [-e[1], e[0]];
          const proj = inner.map(p => dot(sub(p, a0), e));
          let lo = Math.max(Math.min(...proj) + g, g), hi = Math.min(Math.max(...proj) - g, L - g);
          let t = dot(sub(X0.pt, a0), e);
          if (lo <= hi) t = Math.min(Math.max(t, lo), hi);
          else t = Math.min(Math.max((Math.min(...proj) + Math.max(...proj)) / 2, 0), L);
          X0 = { pt: add(a0, mul(e, t)), s: acc + t };
          dir = nIn;
          break;
        }
        acc += L;
      }
    }
    if (len(dir) === 0) dir = norm(sub(c, target));
    if (len(dir) === 0) dir = [1, 0];
    const out = mul(dir, -1);
    const S = [{ s: X0.s }];
    let K = 1;
    for (let j = 1; j < R.length; j++) {
      const h = rayHit(R[j], X0.pt, dir);
      if (!h) break;
      S.push({ s: h.s }); K++;
    }
    const per = R.map(perimeter);
    const a = (j) => pointAtS(R[j], S[j].s - g / 2);
    const b = (j) => pointAtS(R[j], S[j].s + g / 2);
    const ringRun = (j) => arcPoints(R[j], S[j].s + g / 2, S[j].s - g / 2 + per[j]);

    const supply = [add(b(0), mul(out, T / 2))];
    let lastE = 0;
    for (let j = 0; j < K; j += 2) { supply.push(...ringRun(j)); lastE = j; }
    let ret;
    if (K === 1) {
      ret = [a(0), add(a(0), mul(out, T / 2))];
    } else {
      const geo = [];
      let lastO = 1;
      for (let j = 1; j < K; j += 2) { geo.push(...ringRun(j)); lastO = j; }
      ret = geo.slice().reverse();
      const Q = pointAtS(R[0], S[0].s + g / 4);
      ret.push(Q, add(Q, mul(out, T / 2)));
      void lastO;
    }
    const pts = supply.concat(ret);
    return {
      pts, supplyCount: supply.length,
      inPt: pts[0], outPt: pts[pts.length - 1],
      minBendRadius: T / 2, // center reversal & jogs: to be made as S-bend ≥ R_min
      rings: K, localSpacing: T, outDir: out, kind: 'spiral'
    };
  }

  // Simple meander (serpentine) with return corridor along the entry side.
  function meanderPattern(cell, T, target) {
    const bb = bbox([cell]);
    // the lane ends (entry side) must face the feeder: lanes perpendicular to the side nearest the target
    let horiz = bb.w >= bb.h;
    {
      const C = ccw(cell), q = closestOnPoly(C, target);
      let acc = 0;
      for (let i = 0; i < C.length; i++) {
        const a = C[i], b = C[(i + 1) % C.length], L = dist(a, b);
        if (q.s <= acc + L + 1e-6) { const e = sub(b, a); horiz = Math.abs(e[1]) > Math.abs(e[0]); break; }
        acc += L;
      }
    }
    const cx = (bb.x0 + bb.x1) / 2, cy = (bb.y0 + bb.y1) / 2;
    const tu = horiz ? target[0] - cx : target[1] - cy;
    const tv = horiz ? target[1] - cy : target[0] - cx;
    const su = tu <= 0 ? 1 : -1, sv = tv <= 0 ? 1 : -1;
    const toL = (p) => horiz ? [p[0] * su, p[1] * sv] : [p[1] * su, p[0] * sv];
    const toW = (p) => horiz ? [p[0] * su, p[1] * sv] : [p[1] * sv, p[0] * su];
    const local = ccw(cell.map(toL));
    const P1 = insetConvex(local, T / 2);
    if (!P1) return null;
    const lb = bbox([P1]);
    let N = Math.floor((lb.h + 1e-6) / T) + 1;
    const off = (lb.h - (N - 1) * T) / 2;
    const lane = (v) => {
      const xsI = [];
      for (let i = 0; i < P1.length; i++) {
        const p = P1[i], q = P1[(i + 1) % P1.length];
        if ((p[1] - v) * (q[1] - v) <= 0 && Math.abs(q[1] - p[1]) > 1e-9) xsI.push(p[0] + (q[0] - p[0]) * (v - p[1]) / (q[1] - p[1]));
        else if (Math.abs(p[1] - v) < 1e-9) xsI.push(p[0]);
      }
      if (xsI.length < 2) return null;
      return [Math.min(...xsI), Math.max(...xsI)];
    };
    const lanes = [];
    for (let k = 0; k < N; k++) {
      const v = lb.y0 + off + k * T;
      const iv = lane(Math.min(Math.max(v, lb.y0 + 1e-6), lb.y1 - 1e-6));
      if (!iv) break;
      const aStart = k === 0 ? iv[0] : iv[0] + T;
      if (iv[1] - aStart < T) break;
      lanes.push({ v, a: iv[0], a2: aStart, b: iv[1] });
    }
    if (!lanes.length) return null;
    N = lanes.length;
    const pts = [[lanes[0].a - T / 2, lanes[0].v], [lanes[0].a, lanes[0].v], [lanes[0].b, lanes[0].v]];
    for (let k = 0; k + 1 < N; k++) {
      const L0 = lanes[k], L1 = lanes[k + 1];
      if (k % 2 === 0) {
        pts.push(...semiArc([L0.b, L0.v], [L1.b, L1.v], [1, 0], 8).slice(1));
        pts.push([L1.a2, L1.v]);
      } else {
        pts.push(...semiArc([L0.a2, L0.v], [L1.a2, L1.v], [-1, 0], 8).slice(1));
        pts.push([L1.b, L1.v]);
      }
    }
    const supplyCount = pts.length;
    const last = lanes[N - 1];
    const ret = [];
    if ((N - 1) % 2 === 0) { // ended on the far side: run back along the outer edge
      const vr = last.v + T / 2;
      const ivr = lane(Math.min(vr, lb.y1 - 1e-6)) || [last.a, last.b];
      ret.push([last.b, vr], [ivr[0], vr]);
    } else {
      ret.push([last.a, last.v]);
    }
    for (let k = N - 2; k >= 1; k--) ret.push([lanes[k].a, lanes[k].v]);
    const vx = lanes[0].v + T / 2;
    const ivx = lane(vx) || [lanes[0].a, lanes[0].b];
    ret.push([ivx[0], vx], [ivx[0] - T / 2, vx]);
    const all = pts.concat(ret).map(toW);
    return {
      pts: all, supplyCount,
      inPt: all[0], outPt: all[all.length - 1],
      minBendRadius: T / 2, lanes: N, localSpacing: T, outDir: toW([-1, 0]), kind: 'meander'
    };
  }

  // ---------------------------------------------------------------------------
  // EN 1264-2 — heat output of type A systems
  // ---------------------------------------------------------------------------
  const EN_T = [0.05, 0.075, 0.1, 0.15, 0.2, 0.225, 0.3, 0.375];
  const EN_R = [0, 0.05, 0.10, 0.15];
  const A_T = [1.23, 1.188, 1.156, 1.134];
  const A_U = [ // rows: T, cols: R
    [1.069, 1.056, 1.043, 1.037],
    [1.066, 1.053, 1.041, 1.035],
    [1.063, 1.050, 1.039, 1.0335],
    [1.057, 1.046, 1.035, 1.0305],
    [1.051, 1.041, 1.0315, 1.0275],
    [1.048, 1.038, 1.0295, 1.026],
    [1.0395, 1.031, 1.024, 1.021],
    [1.030, 1.0221, 1.0181, 1.015]
  ];
  const A_D = [
    [1.013, 1.013, 1.012, 1.011],
    [1.021, 1.019, 1.016, 1.014],
    [1.029, 1.025, 1.022, 1.018],
    [1.040, 1.034, 1.029, 1.024],
    [1.046, 1.040, 1.035, 1.030],
    [1.049, 1.043, 1.038, 1.033],
    [1.053, 1.049, 1.044, 1.039],
    [1.056, 1.051, 1.046, 1.042]
  ];
  function interp1(xs, ys, x) {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[xs.length - 1]) return ys[ys.length - 1];
    for (let i = 0; i + 1 < xs.length; i++) if (x <= xs[i + 1]) {
      const t = (x - xs[i]) / (xs[i + 1] - xs[i]);
      return ys[i] + t * (ys[i + 1] - ys[i]);
    }
    return ys[ys.length - 1];
  }
  function interp2(table, T, R) {
    const rowVals = table.map(row => interp1(EN_R, row, R));
    return interp1(EN_T, rowVals, T);
  }

  /**
   * Equivalent heat transmission coefficient K_H (W/m²K), EN 1264-2 §6 (type A).
   * T spacing (m), R floor covering resistance (m²K/W), su screed above pipe (m),
   * lambdaE screed conductivity, D outer pipe diameter (m), sR wall thickness (m), lambdaR pipe conductivity.
   */
  function kH(T, R, su, lambdaE, D, sR, lambdaR) {
    if (su > 0.065) {
      const k065 = kH(T, R, 0.065, lambdaE, D, sR, lambdaR);
      return 1 / (1 / k065 + (su - 0.065) / lambdaE);
    }
    const alpha = 10.8, su0 = 0.045, lambdaU0 = 1.0;
    const aB = (1 / alpha + su0 / lambdaU0) / (1 / alpha + su / lambdaE + R);
    const Tc = Math.min(Math.max(T, 0.05), 0.375);
    const aT = interp1(EN_R, A_T, R);
    const mT = 1 - Tc / 0.075;
    const aU = interp2(A_U, Tc, R);
    const mU = 100 * (0.045 - su);
    const aD = interp2(A_D, Tc, R);
    const mD = 250 * (D - 0.020);
    const prod = Math.pow(aT, mT) * Math.pow(aU, mU) * Math.pow(aD, mD);
    // Pipe correction (EN 1264-2): B0 = 6.7 W/m²K for λR = 0.35 W/mK and sR = 2 mm
    const B0 = 6.7, lR0 = 0.35, sR0 = 0.002;
    let B = B0;
    if (Math.abs(lambdaR - lR0) > 1e-6 || Math.abs(sR - sR0) > 1e-6) {
      const term = Math.log(D / (D - 2 * sR)) / (2 * lambdaR) - Math.log(D / (D - 2 * sR0)) / (2 * lR0);
      B = 1 / (1 / B0 + (1.1 / Math.PI) * prod * Tc * term);
    }
    let K = B * aB * prod;
    if (T > 0.375) K = K * 0.375 / T; // EN 1264-2: q = q(0.375)·0.375/T beyond the table
    return K;
  }
  const limitHeatFlux = (thetaFmax, thetaI) => 8.92 * Math.pow(Math.max(0, thetaFmax - thetaI), 1.1);
  const meanSurfaceTemp = (q, thetaI) => thetaI + Math.pow(Math.max(0, q) / 8.92, 1 / 1.1);
  const logMeanExcess = (tv, tr, ti) => {
    if (tv - ti <= 0 || tr - ti <= 0) return 0;
    if (Math.abs(tv - tr) < 1e-9) return tv - ti;
    return (tv - tr) / Math.log((tv - ti) / (tr - ti));
  };
  // Supply temperature giving ΔθH with drop σ: θV = θi + σ / (1 − e^(−σ/ΔθH))
  const supplyFor = (dTH, sigma, ti) => ti + sigma / (1 - Math.exp(-sigma / dTH));
  // Return temperature for a given supply and required ΔθH (bisection)
  function returnFor(tv, ti, dTH) {
    const span = tv - ti;
    if (dTH <= 0) return null;
    if (dTH >= span - 1e-6) return null;
    let lo = 1e-6, hi = span - 1e-9;
    for (let i = 0; i < 100; i++) {
      const m = (lo + hi) / 2;
      const d = logMeanExcess(tv, ti + m, ti);
      if (d < dTH) lo = m; else hi = m;
    }
    return ti + (lo + hi) / 2;
  }

  // ---------------------------------------------------------------------------
  // Hydraulics
  // ---------------------------------------------------------------------------
  function waterDensity(t) { // Thiesen
    return 1000 * (1 - (t + 288.9414) / (508929.2 * (t + 68.12963)) * Math.pow(t - 3.9863, 2));
  }
  function waterViscosity(t) { // dynamic, Pa·s (Vogel)
    return 2.414e-5 * Math.pow(10, 247.8 / (t + 273.15 - 140));
  }
  function frictionFactor(Re, rel) {
    if (Re <= 0) return 0;
    const lam = 64 / Re;
    const turb = (r) => 0.25 / Math.pow(Math.log10(rel / 3.7 + 5.74 / Math.pow(r, 0.9)), 2);
    if (Re < 2300) return lam;
    if (Re < 4000) { const t = (Re - 2300) / 1700; return (1 - t) * (64 / 2300) + t * turb(4000); }
    return turb(Re);
  }
  /** Pressure drop (Pa) for mass flow m (kg/s) through L (m) of pipe with inner diameter di (m). */
  function pipePressureDrop(m, L, di, tMean, singularPct) {
    const rho = waterDensity(tMean), mu = waterViscosity(tMean);
    const A = Math.PI * di * di / 4;
    const v = m / (rho * A);
    const Re = rho * v * di / mu;
    const f = frictionFactor(Re, 0.007e-3 / di);
    const dp = f * (L / di) * rho * v * v / 2 * (1 + singularPct / 100);
    return { dp, v, Re, rho };
  }

  // ---------------------------------------------------------------------------
  // Project-level computation
  // ---------------------------------------------------------------------------
  const CW = 4190; // J/kgK
  const fmt1 = (v) => (Math.round(v * 10) / 10).toString();

  function thetaFmaxFor(S, type) {
    const prof = NORM_PROFILES[S.normProfile] || NORM_PROFILES.FR;
    return prof.thetaFmax[type] != null ? prof.thetaFmax[type] : prof.thetaFmax.living;
  }
  function roomCoveringR(room) {
    if (room.covering === 'custom') return Number(room.coveringR) || 0;
    return (COVERINGS[room.covering] || COVERINGS.tile).R;
  }
  function geometryOffsets(S, T) {
    const axisClear = S.wallClearance + S.pipeD / 2;
    const obsClear = S.obstacleClearance + S.pipeD / 2;
    return {
      axisClear, obsClear,
      wallBox: Math.max(0, axisClear - T / 2),
      obsBox: Math.max(0, obsClear - T / 2)
    };
  }

  function heatedRegion(room, obstacles, S, T) {
    const o = geometryOffsets(S, T);
    const base = o.wallBox > 0 ? offsetPolygons([room.points], -o.wallBox) : [ (function () { let c = toCl(room.points); if (!CL.Clipper.Orientation(c)) c = c.reverse(); return c; })() ];
    const obsPolys = obstacles.filter(ob => ob.points && ob.points.length >= 3).map(ob => ob.points);
    const obs = obsPolys.length ? (o.obsBox > 0 ? offsetPolygons(obsPolys, o.obsBox) : obsPolys.map(p => { let c = toCl(p); if (!CL.Clipper.Orientation(c)) c = c.reverse(); return c; })) : [];
    const res = obs.length ? clipperOp(base, obs, CL.ClipType.ctDifference) : base;
    return res.map(fromCl).filter(p => p.length >= 3);
  }

  function roomSpacing(room, S, thermalCtx) {
    if (room.spacing === 'auto') return thermalCtx && thermalCtx.autoSpacing ? thermalCtx.autoSpacing : S.defaultSpacing;
    const v = Number(room.spacing);
    return v > 0 ? v : S.defaultSpacing;
  }

  // Thermal sizing of one room for a given spacing (supply temperature resolved later)
  function roomThermalBase(room, S, A_F, T_mm) {
    const T = T_mm / 1000;
    const R = roomCoveringR(room);
    const su = S.screedCover / 1000, D = S.pipeD / 1000, sR = S.pipeS / 1000;
    const KH = kH(T, R, su, S.screedLambda, D, sR, S.pipeLambda);
    const ti = Number(room.thetaI);
    const tFmax = thetaFmaxFor(S, room.type);
    const qG = limitHeatFlux(tFmax, ti);
    const phi = Math.max(0, Number(room.heatLoss) || 0);
    const qDes = A_F > 0 ? phi / A_F : 0;
    const qTarget = Math.min(qDes, qG);
    const dTHreq = KH > 0 ? qTarget / KH : 0;
    return { T, R, KH, ti, tFmax, qG, phi, qDes, qTarget, dTHreq };
  }

  function chooseAutoSpacing(room, S, A_F) {
    const options = [100, 150, 200, 250, 300];
    const tv = Number(S.supplyTemp);
    let best = options[0];
    for (const T of options) {
      const b = roomThermalBase(room, S, A_F, T);
      if (b.qTarget <= 0) { best = T; continue; }
      const tr = returnFor(tv, b.ti, b.dTHreq);
      if (tr != null && tv - tr >= Math.min(S.designDeltaT, 5) - 1e-6) best = T;
    }
    return best;
  }

  function assignManifold(room, manifolds) {
    if (!manifolds.length) return null;
    if (room.manifoldId) { const m = manifolds.find(x => x.id === room.manifoldId); if (m) return m; }
    const c = centroid(room.points);
    let best = manifolds[0], bd = Infinity;
    for (const m of manifolds) { const d = manhattan(c, [m.x, m.y]); if (d < bd) { bd = d; best = m; } }
    return best;
  }

  function splitCells(cells, n, axisX, M, T, Atot) {
    if (n <= 1) return [cells];
    const coord = (p) => axisX ? p[0] : p[1];
    const lo = Math.min(...cells.flatMap(c => c.map(coord)));
    const hi = Math.max(...cells.flatMap(c => c.map(coord)));
    const nrm = axisX ? [1, 0] : [0, 1];
    const clipRange = (c, a, b) => {
      let r = clipHalfPlane(c, nrm, a);
      if (r.length >= 3) r = clipHalfPlane(r, mul(nrm, -1), -b);
      return r.length >= 3 ? r : null;
    };
    const areaBelow = (x) => cells.reduce((s, c) => { const r = clipRange(c, -1e12, x); return s + (r ? absArea(r) : 0); }, 0);
    const cutAt = (A) => {
      let a = lo, b = hi;
      for (let i = 0; i < 60; i++) { const m = (a + b) / 2; if (areaBelow(m) < A) a = m; else b = m; }
      return (a + b) / 2;
    };
    let targets = new Array(n).fill(Atot / n);
    let cuts = [];
    for (let iter = 0; iter < 4; iter++) {
      cuts = [lo];
      let acc = 0;
      for (let k = 0; k < n - 1; k++) { acc += targets[k]; cuts.push(cutAt(acc)); }
      cuts.push(hi);
      const feeds = [];
      for (let k = 0; k < n; k++) {
        let best = Infinity;
        for (const c of cells) {
          const r = clipRange(c, cuts[k], cuts[k + 1]);
          if (r) best = Math.min(best, manhattan(M, closestOnPoly(r, M).pt));
        }
        feeds.push(isFinite(best) ? best : 0);
      }
      const Leq = (Atot / T + 2 * feeds.reduce((s, f) => s + f, 0)) / n;
      targets = feeds.map(f => Math.max(0.25 * Atot / n, T * (Leq - 2 * f)));
      const sum = targets.reduce((s, x) => s + x, 0);
      targets = targets.map(x => x * Atot / sum);
    }
    const groups = [];
    for (let k = 0; k < n; k++) {
      const g = [];
      for (const c of cells) { const r = clipRange(c, cuts[k], cuts[k + 1]); if (r && absArea(r) > 1e4) g.push(ccw(r)); }
      groups.push(g);
    }
    return groups.filter(g => g.length);
  }

  function orthoRoute(a, b, verticalFirst) {
    if (Math.abs(a[0] - b[0]) < 1e-6 || Math.abs(a[1] - b[1]) < 1e-6) return [a, b];
    return verticalFirst ? [a, [a[0], b[1]], b] : [a, [b[0], a[1]], b];
  }

  // Lay one convex piece; try the variants in order and keep the first without crossing.
  function layPiece(piece, T, target, pattern, fit) {
    const tries = pattern === 'meander'
      ? [() => meanderPattern(piece, T, target), () => spiralPattern(piece, T, target, 'perp', fit)]
      : [() => spiralPattern(piece, T, target, 'perp', fit), () => spiralPattern(piece, T, target, 'centroid', fit),
         () => spiralPattern(piece, T, target, 'perp', false), () => spiralPattern(piece, T, target, 'centroid', false),
         () => meanderPattern(piece, T, target)];
    // Prefer a clean pattern whose connection points face the feeder corridor (target).
    const tgt = closestOnPoly(ccw(piece), target).pt;
    const tol = Math.max(T, 300);
    let first = null, bestOk = null, bestD = Infinity;
    for (const f of tries) {
      const p = f();
      if (!p) continue;
      if (!first) first = p;
      if (polylineBad(p.pts, 0.2 * T)) continue;
      const mid = mul(add(p.pts[0], p.pts[p.pts.length - 1]), 0.5);
      const dT = dist(mid, tgt);
      if (dT <= tol) return p;
      if (dT < bestD) { bestD = dT; bestOk = p; }
    }
    if (bestOk) return bestOk;
    if (first) first.crossing = true;
    return first;
  }

  function buildCircuit(pieces, M, T, pattern, fit) {
    const remaining = pieces.slice();
    let cur = M;
    const segments = []; // {pts, supplyCount, kind:'pattern'|'link'}
    let coveredArea = 0, uncovered = 0;
    let first = null, lastOut = null, minBend = Infinity, crossing = false, spMin = Infinity, spMax = 0;
    while (remaining.length) {
      let bi = 0, bd = Infinity;
      remaining.forEach((p, i) => { const d = dist(cur, closestOnPoly(p, cur).pt); if (d < bd) { bd = d; bi = i; } });
      const piece = remaining.splice(bi, 1)[0];
      const pat = layPiece(piece, T, cur, pattern, fit);
      if (!pat) { uncovered += absArea(piece); continue; }
      coveredArea += absArea(piece);
      minBend = Math.min(minBend, pat.minBendRadius);
      if (pat.crossing) crossing = true;
      spMin = Math.min(spMin, pat.localSpacing); spMax = Math.max(spMax, pat.localSpacing);
      if (lastOut) segments.push({ kind: 'link', pts: orthoRoute(lastOut, pat.inPt, false) });
      segments.push({ kind: 'pattern', pts: pat.pts, supplyCount: pat.supplyCount });
      if (!first) first = pat.inPt;
      lastOut = pat.outPt;
      cur = pat.outPt;
    }
    if (!first) return null;
    const inRoomLength = segments.reduce((s, sg) => s + polylineLength(sg.pts), 0);
    return { segments, inPt: first, outPt: lastOut, inRoomLength, coveredArea, uncovered, minBend, crossing, spMin, spMax };
  }

  /**
   * Full computation. project = { settings, rooms[], obstacles[], manifolds[] }
   * Returns { rooms[], circuits[], manifolds[], checks[], summary }
   */
  // ---------------------------------------------------------------------------
  // Single-layer (planar) feeder routing
  //
  // All pipes lie in one plane inside the screed: no pipe may cross or overlap
  // another. Feeders are routed as ordered bundles on a shortest-path TREE rooted
  // at the manifold: tree edges never cross, and lines inside a bundle are sorted
  // by the Euler-tour order of their end points, which is a planar ordering.
  // The corridor of every bundle is reserved before the loops are laid, and a
  // final geometric check verifies that no two pipes cross or come too close.
  // ---------------------------------------------------------------------------
  const DIR4 = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  const latOf = (d) => [-d[1], d[0]];
  const dirIndex = (d) => DIR4.findIndex(q => q[0] === d[0] && q[1] === d[1]);

  function clPos(poly) { let c = toCl(poly); if (!CL.Clipper.Orientation(c)) c = c.reverse(); return c; }
  function clOffsetPaths(paths, delta) {
    const co = new CL.ClipperOffset(2, 0.25 * SC);
    co.AddPaths(paths, CL.JoinType.jtMiter, CL.EndType.etClosedPolygon);
    const sol = new CL.Paths();
    co.Execute(sol, delta * SC);
    return sol;
  }
  function exPolygons(subj, clip, type) {
    const c = new CL.Clipper();
    c.AddPaths(subj, CL.PolyType.ptSubject, true);
    if (clip && clip.length) c.AddPaths(clip, CL.PolyType.ptClip, true);
    const tree = new CL.PolyTree();
    c.Execute(type, tree, CL.PolyFillType.pftNonZero, CL.PolyFillType.pftNonZero);
    return CL.JS.PolyTreeToExPolygons(tree).map(ex => ({ outer: ccw(fromCl(ex.outer)), holes: (ex.holes || []).map(fromCl) }));
  }
  function pointSegDist(p, a, b) {
    const ab = sub(b, a), L2 = dot(ab, ab);
    const t = L2 > 0 ? Math.max(0, Math.min(1, dot(sub(p, a), ab) / L2)) : 0;
    return dist(p, add(a, mul(ab, t)));
  }
  function evenOddInside(polys, p) {
    let c = 0;
    for (const poly of polys) if (pointInPoly(p, poly)) c++;
    return (c % 2) === 1;
  }
  function polySegs(polys) {
    const segs = [];
    for (const poly of polys) for (let i = 0; i < poly.length; i++) segs.push([poly[i], poly[(i + 1) % poly.length]]);
    return segs;
  }
  function minDistToSegs(p, segs) {
    let m = Infinity;
    for (const sg of segs) {
      const a = sg[0], b = sg[1];
      // quick reject on bbox
      const dx = Math.max(Math.min(a[0], b[0]) - p[0], 0, p[0] - Math.max(a[0], b[0]));
      const dy = Math.max(Math.min(a[1], b[1]) - p[1], 0, p[1] - Math.max(a[1], b[1]));
      if (dx * dx + dy * dy >= m * m) continue;
      const d = pointSegDist(p, a, b);
      if (d < m) m = d;
    }
    return m;
  }

  // Routing domain: all rooms (heated and passage zones), wall gaps up to wallCrossMax
  // bridged (pipes pass under door thresholds / through wall sleeves), minus unheated zones.
  function buildDomain(allRooms, obstacles, S) {
    if (!allRooms.length) return [];
    const half = Math.max(10, (S.wallCrossMax || 300) / 2);
    const union = clipperOp(allRooms.map(r => clPos(r.points)), null, CL.ClipType.ctUnion);
    let closed = clOffsetPaths(clOffsetPaths(union, half), -half);
    closed = clipperOp(closed, union, CL.ClipType.ctUnion);
    const obs = obstacles.filter(o => o.points && o.points.length >= 3).map(o => clPos(o.points));
    if (obs.length) closed = clipperOp(closed, obs, CL.ClipType.ctDifference);
    return closed.map(fromCl).filter(p => p.length >= 3);
  }

  function buildGrid(domain, allRooms, S, extraPts) {
    const G = Math.max(50, S.routeGrid || 100);
    const pts = domain.flat().concat(extraPts);
    const bb = bbox([pts]);
    const x0 = Math.floor(bb.x0 / G) * G - 2 * G, y0 = Math.floor(bb.y0 / G) * G - 2 * G;
    const nx = Math.ceil((bb.x1 - x0) / G) + 3, ny = Math.ceil((bb.y1 - y0) / G) + 3;
    const N = nx * ny;
    const inside = new Uint8Array(N), dB = new Float32Array(N), roomIx = new Int16Array(N).fill(-1), dRW = new Float32Array(N);
    const segs = polySegs(domain);
    const roomSegs = allRooms.map(r => polySegs([r.points]));
    const roomBB = allRooms.map(r => bbox([r.points]));
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i, p = [x0 + i * G, y0 + j * G];
      if (!evenOddInside(domain, p)) continue;
      inside[k] = 1;
      dB[k] = minDistToSegs(p, segs);
      for (let r = 0; r < allRooms.length; r++) {
        const b = roomBB[r];
        if (p[0] < b.x0 || p[0] > b.x1 || p[1] < b.y0 || p[1] > b.y1) continue;
        if (pointInPoly(p, allRooms[r].points)) { roomIx[k] = r; dRW[k] = minDistToSegs(p, roomSegs[r]); break; }
      }
    }
    const pt = (k) => [x0 + (k % nx) * G, y0 + Math.floor(k / nx) * G];
    const nodeAt = (p) => {
      const i = Math.round((p[0] - x0) / G), j = Math.round((p[1] - y0) / G);
      if (i < 0 || j < 0 || i >= nx || j >= ny) return -1;
      return j * nx + i;
    };
    return { G, x0, y0, nx, ny, N, inside, dB, roomIx, dRW, segs, pt, nodeAt };
  }

  function dijkstra(grid, root, rootDir, nodeCost, turnPen, wallPen) {
    const rIx = grid.roomIx;
    const { nx, ny, N, G } = grid;
    const NS = N * 4;
    const dist = new Float64Array(NS).fill(Infinity);
    const pred = new Int32Array(NS).fill(-1);
    const hk = [], hv = [];
    const push = (d, s) => {
      hk.push(d); hv.push(s);
      let i = hk.length - 1;
      while (i > 0) {
        const pa = (i - 1) >> 1;
        if (hk[pa] <= hk[i]) break;
        [hk[pa], hk[i]] = [hk[i], hk[pa]]; [hv[pa], hv[i]] = [hv[i], hv[pa]];
        i = pa;
      }
    };
    const pop = () => {
      const d = hk[0], s = hv[0];
      const ld = hk.pop(), ls = hv.pop();
      if (hk.length) {
        hk[0] = ld; hv[0] = ls;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < hk.length && hk[l] < hk[m]) m = l;
          if (r < hk.length && hk[r] < hk[m]) m = r;
          if (m === i) break;
          [hk[m], hk[i]] = [hk[i], hk[m]]; [hv[m], hv[i]] = [hv[i], hv[m]];
          i = m;
        }
      }
      return [d, s];
    };
    const s0 = root * 4 + rootDir;
    dist[s0] = 0; push(0, s0);
    while (hk.length) {
      const [d, s] = pop();
      if (d > dist[s]) continue;
      const k = s >> 2, dir = s & 3;
      const i = k % nx, j = (k - i) / nx;
      for (let nd = 0; nd < 4; nd++) {
        if (nd === ((dir + 2) & 3)) continue;
        const ii = i + DIR4[nd][0], jj = j + DIR4[nd][1];
        if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
        const nb = jj * nx + ii;
        const c = nodeCost(nb);
        if (!(c < Infinity)) continue;
        const d2 = d + G * c + (nd !== dir ? turnPen : 0) + (wallPen && rIx[nb] !== rIx[k] ? wallPen : 0);
        const ns = nb * 4 + nd;
        if (d2 < dist[ns]) { dist[ns] = d2; pred[ns] = s; push(d2, ns); }
      }
    }
    const best = new Float64Array(N).fill(Infinity), bestS = new Int32Array(N).fill(-1);
    for (let st = 0; st < NS; st++) if (dist[st] < best[st >> 2]) { best[st >> 2] = dist[st]; bestS[st >> 2] = st; }
    const parent = new Int32Array(N).fill(-1);
    for (let k = 0; k < N; k++) if (bestS[k] >= 0 && pred[bestS[k]] >= 0) parent[k] = pred[bestS[k]] >> 2;
    return { best, parent, root };
  }

  // Tree spanned by the leaf paths. weights: number of circuits ending at each leaf.
  function buildTree(dj, leaves) {
    const nodes = new Map(); // k -> {children:Set, load}
    const get = (k) => { let n = nodes.get(k); if (!n) { n = { children: new Set(), load: 0, ends: 0 }; nodes.set(k, n); } return n; };
    for (const lf of leaves) {
      if (lf.node < 0 || !(dj.best[lf.node] < Infinity)) { lf.unreachable = true; continue; }
      get(lf.node).ends += lf.weight;
      let k = lf.node, guard = 0;
      for (;;) {
        get(k).load += lf.weight;
        if (k === dj.root) break;
        const p = dj.parent[k];
        if (p < 0 || guard++ > 100000) { lf.unreachable = true; break; }
        get(p).children.add(k);
        k = p;
      }
    }
    return nodes;
  }

  function manifoldRoot(grid, M, outlet, isValid, preferNode) {
    const G = grid.G;
    const Mg = [grid.x0 + Math.round((M[0] - grid.x0) / G) * G, grid.y0 + Math.round((M[1] - grid.y0) / G) * G];
    const named = { right: 0, down: 1, left: 2, up: 3 };
    const dirs = (outlet && named[outlet] != null) ? [named[outlet]] : [0, 1, 2, 3];
    let best = null;
    for (const di of dirs) {
      const d = DIR4[di];
      let cnt = 0, bonus = 0;
      for (let k = 1; k <= 40; k++) {
        const nd = grid.nodeAt([Mg[0] + d[0] * k * G, Mg[1] + d[1] * k * G]);
        if (nd < 0 || !isValid(nd)) break;
        cnt++;
        if (k <= 3 && preferNode && preferNode(nd)) bonus = 100;
      }
      if (!best || cnt + bonus > best.score) best = { di, cnt, score: cnt + bonus };
    }
    if (!best || best.cnt < 1) return null;
    const steps = Math.max(1, Math.min(3, best.cnt));
    const d = DIR4[best.di];
    const root = grid.nodeAt([Mg[0] + d[0] * steps * G, Mg[1] + d[1] * steps * G]);
    return { Mg, dir: d, di: best.di, root };
  }

  // Corridor polygon reserved for a tree of bundles (2 lines per circuit, pitch p).
  function corridorPolys(grid, dj, tree, rootInfo, p, extraSegs) {
    const top = rootInfo && rootInfo.dir ? runTopLoads(grid, dj, tree, rootInfo.dir) : (k) => tree.get(k).load;
    const byDelta = new Map();
    const addSeg = (a, b, load, butt) => {
      const half = load * p + p;
      const key = Math.round(half) + (butt ? 'b' : 's');
      if (!byDelta.has(key)) byDelta.set(key, { half, butt, segs: [] });
      byDelta.get(key).segs.push([a, b]);
    };
    for (const [k, n] of tree) {
      if (k === dj.root) continue;
      const pa = dj.parent[k];
      if (pa >= 0) addSeg(grid.pt(pa), grid.pt(k), top(k), n.children.size === 0);
    }
    for (const [a, b, load] of (extraSegs || [])) if (dist(a, b) > 1) addSeg(a, b, load, true);
    const rootLoad = tree.has(dj.root) ? tree.get(dj.root).load : 0;
    if (rootLoad) addSeg(rootInfo.Mg, grid.pt(dj.root), rootLoad);
    let out = [];
    for (const { half, butt, segs } of byDelta.values()) {
      const co = new CL.ClipperOffset(2, 0.25 * SC);
      for (const [a, b] of segs) co.AddPath(toCl([a, b]), CL.JoinType.jtSquare, butt ? CL.EndType.etOpenButt : CL.EndType.etOpenSquare);
      const sol = new CL.Paths();
      co.Execute(sol, half * SC);
      out = out.concat(sol);
    }
    return out.length ? clipperOp(out, null, CL.ClipType.ctUnion) : [];
  }

  // Nodes of different branches whose bundles would overlap (tree edges never cross, but two
  // parallel branches one grid step apart would put their pipes too close). Returns nodes to forbid.
  function branchConflicts(grid, dj, tree, p, top) {
    const depth = new Map();
    const getDepth = (k) => {
      if (depth.has(k)) return depth.get(k);
      let d = 0, x = k, guard = 0;
      while (x !== dj.root && x >= 0 && guard++ < 100000) { x = dj.parent[x]; d++; }
      depth.set(k, d); return d;
    };
    const lca = (a, b) => {
      let da = getDepth(a), db = getDepth(b);
      while (da > db) { a = dj.parent[a]; da--; }
      while (db > da) { b = dj.parent[b]; db--; }
      let guard = 0;
      while (a !== b && guard++ < 100000) { a = dj.parent[a]; b = dj.parent[b]; }
      return a;
    };
    const half = (n, k) => Math.max(0, (top ? top(k) : n.load) * p - p / 2);
    const H = 4 * grid.G;
    const cells = new Map();
    const nodes = [];
    for (const [k, n] of tree) {
      if (k === dj.root) continue;
      const q = grid.pt(k);
      nodes.push({ k, n, q });
      const key = Math.floor(q[0] / H) + ',' + Math.floor(q[1] / H);
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(nodes.length - 1);
    }
    const forbid = new Set();
    for (const A of nodes) {
      const cx = Math.floor(A.q[0] / H), cy = Math.floor(A.q[1] / H);
      const reach = Math.ceil((2 * half(A.n, A.k) + 2 * p) / H) + 1;
      for (let x = cx - reach; x <= cx + reach; x++) for (let y = cy - reach; y <= cy + reach; y++) {
        for (const bi of (cells.get(x + ',' + y) || [])) {
          const B = nodes[bi];
          if (B.k <= A.k) continue;
          const need = half(A.n, A.k) + half(B.n, B.k) + p;
          const d = dist(A.q, B.q);
          if (d >= need - 1e-6) continue;
          const c = lca(A.k, B.k);
          if (c === A.k || c === B.k) continue; // same chain
          const cq = grid.pt(c);
          const R = need + p;
          if (dist(cq, A.q) <= R + grid.G && dist(cq, B.q) <= R + grid.G) continue; // close to their fork
          const lo = A.n.load <= B.n.load ? A : B;
          if (lo.n.ends === 0 || lo.n.children.size > 0) forbid.add(lo.k);
        }
      }
    }
    return forbid;
  }

  function lineIntersect(p, d, q, e) {
    const den = cross(d, e);
    if (Math.abs(den) < 1e-12) return null;
    const t = cross(sub(q, p), e) / den;
    return add(p, mul(d, t));
  }

  // Lines keep their lateral position along a straight run (no recentering), so the width of
  // a straight run is set by the load where the run starts.
  function runTopLoads(grid, dj, tree, rootDir) {
    const memo = new Map();
    const dirTo = (a, b) => { const v = sub(grid.pt(b), grid.pt(a)); return [Math.sign(v[0]), Math.sign(v[1])]; };
    const top = (k) => {
      if (memo.has(k)) return memo.get(k);
      const n = tree.get(k);
      let L = n ? n.load : 0;
      const pa = dj.parent[k];
      if (k !== dj.root && pa >= 0) {
        const d = dirTo(pa, k);
        if (pa === dj.root) { if (d[0] === rootDir[0] && d[1] === rootDir[1]) L = Math.max(L, tree.get(pa) ? tree.get(pa).load : L); }
        else {
          const pp = dj.parent[pa];
          if (pp >= 0) { const d0 = dirTo(pp, pa); if (d0[0] === d[0] && d0[1] === d[1]) L = Math.max(L, top(pa)); }
        }
      }
      memo.set(k, L);
      return L;
    };
    return top;
  }

  // Keep the tree away from the manifold stem: no route may wrap around the slots.
  function blockStem(grid, req, rootInfo, half) {
    const d = rootInfo.dir, l = latOf(d), Mg = rootInfo.Mg, R = grid.pt(rootInfo.root);
    const Lr = dot(sub(R, Mg), d);
    for (let k = 0; k < grid.N; k++) {
      if (k === rootInfo.root || !grid.inside[k]) continue;
      const v = sub(grid.pt(k), Mg);
      const a = dot(v, d), b = Math.abs(dot(v, l));
      if (a <= Lr - 1 && b <= half + grid.G) req[k] = Infinity; // the manifold stands against a wall: nothing behind it
    }
  }

  /**
   * Draw the bundle lines of one manifold tree.
   * eps: end points [{circuit, kind:'in'|'out', pt, node}]
   * Returns per end point: pts from the manifold slot to the end point.
   */
  function bundleLines(grid, dj, rootInfo, eps, p) {
    const tree = buildTree(dj, eps.map(e => ({ node: e.node, weight: 1, ref: e })));
    const atNode = new Map();
    for (const e of eps) { if (!atNode.has(e.node)) atNode.set(e.node, []); atNode.get(e.node).push(e); }
    const pt = grid.pt;
    const dirTo = (a, b) => { const v = sub(pt(b), pt(a)); return [Math.sign(v[0]), Math.sign(v[1])]; };
    const keyOf = (vec, dIn) => {
      const L = dIn, lt = latOf(dIn);
      const along = dot(vec, L), lc = dot(vec, lt);
      let th = Math.atan2(along, lc);
      if (th < -Math.PI / 2) th += 2 * Math.PI;
      return th;
    };
    let tour = 0;
    const visit = (k, dIn) => {
      const items = [];
      for (const e of (atNode.get(k) || [])) {
        let v = sub(e.pt, pt(k));
        if (len(v) < 1e-6) v = dIn;
        items.push({ key: keyOf(v, dIn), ep: e });
      }
      const n = tree.get(k);
      if (n) for (const c of n.children) items.push({ key: keyOf(dirTo(k, c), dIn), child: c });
      items.sort((a, b) => a.key - b.key);
      for (const it of items) {
        if (it.ep) it.ep.t = tour++;
        else visit(it.child, dirTo(k, it.child));
      }
    };
    visit(dj.root, rootInfo.dir);
    // paths and per-edge line lists
    const edgeLines = new Map(); // child node (or 'stem') -> eps
    const push = (key, e) => { if (!edgeLines.has(key)) edgeLines.set(key, []); edgeLines.get(key).push(e); };
    for (const e of eps) {
      if (e.t == null) { e.unreachable = true; continue; }
      const path = [];
      let k = e.node;
      for (;;) { path.push(k); if (k === dj.root) break; k = dj.parent[k]; if (k < 0) break; }
      path.reverse();
      e.path = path;
      push('stem', e);
      for (let i = 1; i < path.length; i++) push(path[i], e);
    }
    const offset = new Map(); // key -> Map(ep -> offset)
    for (const list of edgeLines.values()) list.sort((a, b) => a.t - b.t);
    const centred = (list) => { const m = new Map(); list.forEach((e, i) => m.set(e, ((list.length - 1) / 2 - i) * p)); return m; };
    offset.set('stem', centred(edgeLines.get('stem') || []));
    const edgeDir = (k) => k === dj.root ? rootInfo.dir : dirTo(dj.parent[k], k);
    // top-down: a straight continuation keeps the offsets of its parent edge
    const order = [];
    const stack = [dj.root];
    while (stack.length) { const k = stack.pop(); order.push(k); const n = tree.get(k); if (n) for (const c of n.children) stack.push(c); }
    for (const k of order) {
      if (k === dj.root) continue;
      const list = edgeLines.get(k);
      if (!list) continue;
      const pa = dj.parent[k];
      const dk = edgeDir(k), dp = edgeDir(pa);
      const parentKey = pa === dj.root ? 'stem' : pa;
      const pm = offset.get(parentKey);
      if (pm && dk[0] === dp[0] && dk[1] === dp[1]) {
        const m = new Map();
        for (const e of list) m.set(e, pm.get(e));
        offset.set(k, m);
      } else offset.set(k, centred(list));
    }
    // root edge (stem -> first edge): same rule
    {
      const rn = tree.get(dj.root);
      if (rn) for (const c of rn.children) {
        const list = edgeLines.get(c);
        if (!list) continue;
        const dk = dirTo(dj.root, c);
        if (dk[0] === rootInfo.dir[0] && dk[1] === rootInfo.dir[1]) {
          const m = new Map(), pm = offset.get('stem');
          for (const e of list) m.set(e, pm.get(e));
          offset.set(c, m);
        }
      }
    }
    const lineCount = (key) => (edgeLines.get(key) || []).length;
    // lateral extent of branches leaving node v (for delayed jogs)
    const branchExt = (v, dStraight) => {
      let ext = 0;
      const n = tree.get(v);
      if (n) for (const c of n.children) {
        const d = dirTo(v, c);
        if (d[0] === dStraight[0] && d[1] === dStraight[1]) continue;
        ext = Math.max(ext, lineCount(c) * p / 2);
      }
      if (atNode.has(v)) ext = Math.max(ext, atNode.get(v).length * p / 2);
      return ext + p;
    };
    // length of the straight, branch-free run that starts with edge v->c
    const runMemo = new Map();
    const runLen = (c, d) => {
      const key = c + ':' + d[0] + ',' + d[1];
      if (runMemo.has(key)) return runMemo.get(key);
      let L = grid.G;
      const n = tree.get(c);
      if (n && n.children.size === 1 && !atNode.has(c)) {
        const nx = n.children.values().next().value;
        const d2 = dirTo(c, nx);
        if (d2[0] === d[0] && d2[1] === d[1]) L += runLen(nx, d);
      }
      runMemo.set(key, L);
      return L;
    };
    for (const e of eps) {
      if (!e.path) continue;
      const path = e.path;
      const dStem = rootInfo.dir;
      const oStem = offset.get('stem').get(e);
      const pts = [add(rootInfo.Mg, mul(latOf(dStem), oStem))];
      // edges: stem (Mg->root) then path[i-1]->path[i]
      const edges = [{ d: dStem, o: oStem, from: null, to: path[0] }];
      for (let i = 1; i < path.length; i++) edges.push({ d: dirTo(path[i - 1], path[i]), o: offset.get(path[i]).get(e), from: path[i - 1], to: path[i] });
      for (let i = 0; i + 1 < edges.length; i++) {
        const e1 = edges[i], e2 = edges[i + 1];
        const v = pt(e1.to);
        if (e1.d[0] === e2.d[0] && e1.d[1] === e2.d[1]) {
          if (Math.abs(e1.o - e2.o) > 1e-6 && false) {
            const ext0 = branchExt(e1.to, e1.d);
            const nextHalf = lineCount(e2.to) * p / 2 + p;
            if (runLen(e2.to, e1.d) < ext0 + Math.abs(e2.o - e1.o) + p + nextHalf) { e2.o = e1.o; continue; } // defer the shift
            // The continuing bundle shifts sideways by D after a branch: offset curve of a
            // virtual centre line with a 45° jog, so that the spacing stays equal to p.
            const ext = branchExt(e1.to, e1.d);
            const d = e1.d, l1 = latOf(d), D = e2.o - e1.o;
            const J1 = add(v, mul(d, ext)), J2 = add(add(v, mul(d, ext + Math.abs(D))), mul(l1, D));
            const u = norm(sub(J2, J1)), lu = latOf(u), o = e1.o;
            const A = add(J1, mul(l1, o)), B = add(J1, mul(lu, o)), C = add(J2, mul(l1, o));
            const c1 = lineIntersect(A, d, B, u), c2 = lineIntersect(B, u, C, d);
            if (c1 && c2) pts.push(c1, c2);
            else pts.push(add(J1, mul(l1, e1.o)), add(J2, mul(l1, e1.o)));
          }
        } else {
          pts.push(add(add(v, mul(latOf(e1.d), e1.o)), mul(latOf(e2.d), e2.o)));
        }
      }
      const last = edges[edges.length - 1];
      pts.push(add(pt(last.to), mul(latOf(last.d), last.o)));
      pts.push(e.pt);
      // remove consecutive duplicates
      e.line = pts.filter((q, i) => i === 0 || dist(q, pts[i - 1]) > 1e-6);
      e.slot = oStem;
    }
    return { tree, edgeLines };
  }

  // Verification: no crossing, no overlap, minimum spacing, feeders inside the floor.
  function verifyPlanar(lines, minSep, domainSegs, domainPolys, wallMin, fanZones) {
    const H = 300;
    const cells = new Map();
    const segs = [];
    lines.forEach((ln, li) => {
      for (let i = 0; i + 1 < ln.pts.length; i++) {
        const a = ln.pts[i], b = ln.pts[i + 1];
        if (dist(a, b) < 1e-6) continue;
        const si = segs.length;
        segs.push({ a, b, li, i, n: ln.pts.length - 1 });
        const x0 = Math.floor((Math.min(a[0], b[0]) - minSep) / H), x1 = Math.floor((Math.max(a[0], b[0]) + minSep) / H);
        const y0 = Math.floor((Math.min(a[1], b[1]) - minSep) / H), y1 = Math.floor((Math.max(a[1], b[1]) + minSep) / H);
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
          const key = x + ',' + y;
          if (!cells.has(key)) cells.set(key, []);
          cells.get(key).push(si);
        }
      }
    });
    const issues = [];
    const seen = new Set();
    for (const list of cells.values()) {
      for (let x = 0; x < list.length; x++) for (let y = x + 1; y < list.length; y++) {
        const A = segs[list[x]], B = segs[list[y]];
        if (A.li === B.li) continue;
        const la = lines[A.li], lb = lines[B.li];
        const pk = list[x] < list[y] ? list[x] + ':' + list[y] : list[y] + ':' + list[x];
        if (seen.has(pk)) continue;
        seen.add(pk);
        const d = segDist(A.a, A.b, B.a, B.b);
        if (la.owner === lb.owner) {
          // same circuit: only the junctions loop/feeder and the two feeder ends may touch
          const J = la.junctions || [];
          const near = (sg) => J.some(j => pointSegDist(j, sg.a, sg.b) < 3 * minSep);
          if (near(A) && near(B)) continue;
          if (la.kind === 'feeder' && lb.kind === 'feeder' && d > 0.6 * minSep) continue;
        }
        if (d < minSep) {
          const mid = mul(add(add(A.a, A.b), add(B.a, B.b)), 0.25);
          issues.push({ kind: d < 1e-6 ? 'cross' : 'close', pt: mid, d, a: la.owner, b: lb.owner });
        }
      }
    }
    // feeders must stay inside the floor with the wall clearance
    for (const ln of lines) {
      if (ln.kind !== 'feeder') continue;
      const P = ln.pts;
      for (let i = 0; i + 1 < P.length; i++) {
        const m = mul(add(P[i], P[i + 1]), 0.5);
        for (const q of [P[i], m]) {
          if ((fanZones || []).some(z => dist(z.c, q) < z.r)) continue;
          if (!evenOddInside(domainPolys, q)) { issues.push({ kind: 'outside', pt: q, a: ln.owner }); break; }
          const dw = minDistToSegs(q, domainSegs);
          if (dw < wallMin) { issues.push({ kind: 'wall', pt: q, d: dw, a: ln.owner }); break; }
        }
      }
    }
    return issues;
  }

  // Try the manifold outlet directions that are left on "auto" and keep the best layout.
  function compute(project) {
    const mans = project.manifolds || [];
    const autoIdx = mans.map((m, i) => (!m.outlet || m.outlet === 'auto') ? i : -1).filter(i => i >= 0);
    const score = (r) => r.violations.length * 10 + r.circuits.filter(c => c.unconnected).length * 20 + r.summary.errors * 2 + r.summary.warnings * 0.1
      + r.rooms.reduce((a, rr) => a + Math.max(0, 0.9 - (rr.coverage || 0)) * 10, 0) + r.summary.totalPipe / 1000;
    let best = computeOnce(project, {});
    if (!autoIdx.length || !(project.rooms || []).length) return best;
    let bestScore = score(best), chosen = {};
    for (const i of autoIdx) {
      for (const dir of ['right', 'down', 'left', 'up']) {
        if (bestScore === 0) break;
        const trial = Object.assign({}, chosen, { [mans[i].id]: dir });
        const r = computeOnce(project, trial);
        const sc = score(r);
        if (sc < bestScore - 1e-9) { best = r; bestScore = sc; chosen = trial; }
      }
    }
    return best;
  }

  function computeOnce(project, outletOverride) {
    const S = Object.assign(defaultSettings(), project.settings || {});
    const rooms = (project.rooms || []).filter(r => r.points && r.points.length >= 3);
    const obstacles = project.obstacles || [];
    const manifolds = project.manifolds || [];
    const checks = [];
    const chk = (level, scope, msg, ref) => checks.push({ level, scope, msg, ref: ref || '' });
    const prof = NORM_PROFILES[S.normProfile] || NORM_PROFILES.FR;

    // ---------- project-level checks
    if (!manifolds.length) chk('error', 'Project', 'No manifold placed: place at least one manifold to compute circuits.', '');
    const coverR = (S.screedCover);
    if (coverR < S.minScreedCover) chk('error', 'Project', `Screed cover above pipe ${coverR} mm < minimum ${S.minScreedCover} mm set for this system.`, 'NF DTU 65.14 (min. cover 20–40 mm depending on system) — set the value of your system');
    const below = BELOW_TYPES[S.belowType] || BELOW_TYPES.unheated;
    if (S.insulationR + 1e-9 < below.Rmin) chk('error', 'Project', `Insulation R = ${S.insulationR} m²K/W < ${below.Rmin} m²K/W required (${below.label}).`, 'EN 1264-4 table 1');
    else chk('ok', 'Project', `Insulation R = ${S.insulationR} m²K/W ≥ ${below.Rmin} m²K/W (${below.label}).`, 'EN 1264-4 table 1');
    if (S.designDeltaT > 5) chk('warn', 'Project', `Design temperature drop σ = ${S.designDeltaT} K > 5 K for the design room.`, 'EN 1264-3 design method (σ ≤ 5 K)');
    if (S.maxLoopLength > (S.pipeD >= 20 ? 150 : 120)) chk('warn', 'Project', `Max loop length ${S.maxLoopLength} m is above usual manufacturer limits for Ø${S.pipeD} pipe.`, 'Manufacturer data (EN 1264 limits pressure drop, not length)');
    if (S.maxPressureDropHard > 35) chk('warn', 'Project', 'Hard pressure-drop limit set above 350 mbar.', 'EN 1264-3 (350 mbar per circuit)');

    // ---------- room geometry & base thermal
    const roomRes = rooms.filter(rm => rm.type !== 'passage').map((room) => {
      const roomObs = obstacles.filter(ob => ob.points && ob.points.length >= 3 && polygonsOverlapArea(room.points, ob.points) > 1);
      const grossArea = absArea(room.points);
      const obsArea = roomObs.reduce((s, ob) => s + polygonsOverlapArea(room.points, ob.points), 0);
      const netFloor = Math.max(0, grossArea - obsArea);
      // spacing (auto needs a provisional area)
      let T = roomSpacing(room, S, null);
      let region = heatedRegion(room, roomObs, S, T);
      let A_F = netArea(region);
      if (room.spacing === 'auto') {
        T = chooseAutoSpacing(room, S, A_F / 1e6);
        region = heatedRegion(room, roomObs, S, T);
        A_F = netArea(region);
      }
      const base = roomThermalBase(room, S, A_F / 1e6, T);
      return { room, roomObs, grossArea, netFloor, T, region, A_F, base, manifold: assignManifold(room, manifolds) };
    });

    // ---------- overlap & shape checks
    for (let i = 0; i < roomRes.length; i++) {
      const r = roomRes[i];
      if (isSelfIntersecting(r.room.points)) chk('error', r.room.name, 'Room outline is self-intersecting.', '');
      for (let j = i + 1; j < roomRes.length; j++) {
        const ov = polygonsOverlapArea(r.room.points, roomRes[j].room.points);
        if (ov > 1e4) chk('error', r.room.name, `Overlaps room "${roomRes[j].room.name}" by ${(ov / 1e6).toFixed(2)} m².`, '');
      }
    }

    // ---------- supply temperature (EN 1264-3)
    let tv;
    let designRoom = null;
    if (S.supplyMode === 'manual') {
      tv = Number(S.supplyTemp);
    } else {
      tv = -Infinity;
      for (const r of roomRes) {
        if (r.room.excludeFromDesign || r.base.dTHreq <= 0) continue;
        const v = supplyFor(r.base.dTHreq, S.designDeltaT, r.base.ti);
        if (v > tv) { tv = v; designRoom = r; }
      }
      if (!isFinite(tv)) tv = Number(S.supplyTemp);
      tv = Math.ceil(tv * 2) / 2; // round up to 0.5 °C
    }
    const tvCapped = tv > S.maxSupplyTemp;
    if (tvCapped) {
      chk('error', 'Project', `Required supply temperature ${tv.toFixed(1)} °C exceeds the max ${S.maxSupplyTemp} °C. Supply limited to ${S.maxSupplyTemp} °C: some rooms will be under-heated.`, 'Max supply temperature setting');
      tv = S.maxSupplyTemp;
    }

    // ---------- per room thermal result
    const Ru = S.insulationR + S.belowExtraR;
    const tu = Number(S.belowTemp);
    for (const r of roomRes) {
      const b = r.base, Af = r.A_F / 1e6;
      const Ro = 1 / 10.8 + b.R + (S.screedCover / 1000) / S.screedLambda;
      let tr = null, sigma = null, dTH = b.dTHreq, q = b.qTarget, feasible = true;
      if (b.qTarget > 0) {
        tr = returnFor(tv, b.ti, b.dTHreq);
        if (tr == null) {
          feasible = false;
          sigma = 2;
          tr = tv - sigma;
          dTH = logMeanExcess(tv, tr, b.ti);
          q = Math.max(0, b.KH * dTH);
        } else sigma = tv - tr;
      } else { sigma = S.designDeltaT; tr = tv - sigma; dTH = 0; q = 0; }
      const qu = Ru > 0 ? (Ro * q + b.ti - tu) / Ru : 0;
      const m = (q > 0 && sigma > 0) ? Af * q / (sigma * CW) * (1 + Ro / Ru + (b.ti - tu) / (q * Ru)) : 0;
      const tFm = meanSurfaceTemp(q, b.ti);
      r.thermal = {
        KH: b.KH, R: b.R, ti: b.ti, tFmax: b.tFmax, qG: b.qG, qDes: b.qDes, q, qu, dTH, tv, tr, sigma,
        m, tFm, Ro, feasible,
        floorOutput: q * Af, deficit: Math.max(0, b.phi - q * Af), phi: b.phi
      };
    }

    // ---------- layout: circuit zones, planar feeder routing, loops
    const allCircuits = [];
    const di = (S.pipeD - 2 * S.pipeS) / 1000;
    const pF = Math.max(S.pipeD + 20, Number(S.feederPitch) || 75);
    const cw = S.wallClearance + S.pipeD / 2;
    const domain = buildDomain(rooms, obstacles, S);
    const grid = (domain.length && manifolds.length) ? buildGrid(domain, rooms, S, manifolds.map(m => [m.x, m.y])) : null;
    const roomIndex = new Map(rooms.map((r, i) => [r.id, i]));
    const TURN = 2 * (grid ? grid.G : 100);
    const HUG = 400;
    // Partitions stand before the screed is poured: feeders cross from one room to another only at a
    // door / threshold. Without doors on the plan, each wall crossing is penalised so that crossings
    // are grouped in as few places as possible.
    const WALLPEN = Math.max(0, Number(S.wallCrossPenalty != null ? S.wallCrossPenalty : 3000));
    const costFn = (req, extra, hug) => (k) => {
      if (!grid.inside[k] || grid.dB[k] < req[k]) return Infinity;
      let c;
      const ri = grid.roomIx[k];
      if (ri < 0) c = 4;
      else if (rooms[ri].type === 'passage') c = 1;
      else c = grid.dRW[k] < (hug || HUG) ? 1.3 : 3;
      return extra ? c * extra(k) : c;
    };
    for (const r of roomRes) {
      r.cells = decompose(r.region);
      const forced = Number(r.room.circuits) > 0 ? Math.round(Number(r.room.circuits)) : 0;
      r.forcedN = forced;
    }
    const nMap = new Map();
    let routing = null;

    const chooseFoot = (cells, dj) => {
      const bb = bbox(cells);
      let best = -1, bd = Infinity;
      const G = grid.G;
      const i0 = Math.max(0, Math.floor((bb.x0 - G - grid.x0) / G)), i1 = Math.min(grid.nx - 1, Math.ceil((bb.x1 + G - grid.x0) / G));
      const j0 = Math.max(0, Math.floor((bb.y0 - G - grid.y0) / G)), j1 = Math.min(grid.ny - 1, Math.ceil((bb.y1 + G - grid.y0) / G));
      let bestIn = -1, bdIn = Infinity;
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const k = j * grid.nx + i;
        if (!(dj.best[k] < Infinity)) continue;
        const q = grid.pt(k);
        let inside = false, near = Infinity;
        for (const c of cells) {
          if (pointInPoly(q, c)) { inside = true; break; }
          near = Math.min(near, minDistToSegs(q, polySegs([c])));
        }
        if (inside) { if (dj.best[k] < bdIn) { bdIn = dj.best[k]; bestIn = k; } }
        else if (near <= 1.5 * G && dj.best[k] < bd) { bd = dj.best[k]; best = k; }
      }
      return best >= 0 ? best : bestIn;
    };

    function setupRoom(r, dj) {
      const ri = roomIndex.get(r.room.id);
      let ent = -1, bd = Infinity;
      for (let k = 0; k < grid.N; k++) if (grid.roomIx[k] === ri && dj.best[k] < bd) { bd = dj.best[k]; ent = k; }
      r.entryNode = ent;
      const entryPt = ent >= 0 ? grid.pt(ent) : centroid(r.room.points);
      const cp = closestOnPoly(r.room.points, entryPt);
      let acc = 0, e = [1, 0];
      for (let i = 0; i < r.room.points.length; i++) {
        const a = r.room.points[i], b = r.room.points[(i + 1) % r.room.points.length], L = dist(a, b);
        if (cp.s <= acc + L + 1e-6) { e = sub(b, a); break; }
        acc += L;
      }
      r.axisX = Math.abs(e[0]) >= Math.abs(e[1]);
      if (!nMap.has(r.room.id)) {
        const est = (r.A_F / r.T) / 1000 + 2 * (isFinite(bd) ? bd : 0) / 1000 + S.manifoldAllowance;
        nMap.set(r.room.id, r.forcedN || Math.max(1, Math.ceil(est / (S.maxLoopLength * 0.97))));
      }
      const n = nMap.get(r.room.id);
      if (!r.cells.length) { r.groups = []; return; }
      // Choose the cut direction that the feeder corridors split the least:
      // try both, carve the corridors of this room only, count the extra zones.
      const options = [];
      for (const axisX of [r.axisX, !r.axisX]) {
        const groups = splitCells(r.cells, n, axisX, entryPt, r.T, r.A_F).map(cells => ({ cells, weight: 1 }));
        let score = 0;
        if (n > 1 && ent >= 0) {
          const leaves = groups.map(g => ({ node: chooseFoot(g.cells, dj), weight: 1 }));
          const tree = buildTree(dj, leaves);
          const inRoom = new Map();
          for (const [k, nd] of tree) if (grid.roomIx[k] === ri) inRoom.set(k, nd);
          const Kr = corridorPolys(grid, dj, inRoom, { Mg: grid.pt(ent), root: -1 }, pF, []);
          for (const g of groups) {
            const zone = clipperOp(g.cells.map(clPos), null, CL.ClipType.ctUnion);
            const comps = Kr.length ? exPolygons(zone, Kr, CL.ClipType.ctDifference) : exPolygons(zone, null, CL.ClipType.ctUnion);
            const big = comps.filter(c => absArea(c.outer) > 0.3e6).length;
            const pieces = comps.reduce((a, c) => a + decompose([c.outer].concat(c.holes)).length, 0);
            score += 10 * Math.max(0, big - 1) + Math.max(0, pieces - 1);
          }
        }
        options.push({ axisX, groups, score });
        if (score === 0) break;
      }
      options.sort((a, b) => a.score - b.score);
      r.axisX = options[0].axisX;
      r.groups = options[0].groups.map(g => ({ cells: g.cells }));
    }

    function layZone(comp, T, target, pattern, fit) {
      const area = absArea(comp.outer) - comp.holes.reduce((a, h) => a + absArea(h), 0);
      const pieces = decompose([comp.outer].concat(comp.holes)).filter(c => absArea(c) > 1e4);
      if (!pieces.length) return { pats: [], uncovered: area };
      if (pieces.length === 1) {
        const pat = layPiece(pieces[0], T, target, pattern, fit);
        return pat ? { pats: [{ pat, area: absArea(pieces[0]), poly: pieces[0] }], uncovered: 0 } : { pats: [], uncovered: area };
      }
      if (!comp.holes.length && pattern !== 'meander') {
        for (const mode of ['perp', 'centroid']) {
          const pat = spiralGeneral(comp.outer, T, target, mode);
          if (!pat || pat.coverage < 0.9 || polylineBad(pat.pts, 0.2 * T)) continue;
          const mid = mul(add(pat.pts[0], pat.pts[pat.pts.length - 1]), 0.5);
          if (dist(mid, closestOnPoly(comp.outer, target).pt) > Math.max(T, 300)) continue;
          return { pats: [{ pat, area, poly: comp.outer }], uncovered: 0 };
        }
      }
      const pats = [];
      let unc = 0;
      pieces.sort((x, y) => absArea(y) - absArea(x));
      pieces.forEach((pc, i) => {
        const A = absArea(pc);
        if (A < (i === 0 ? 0.5e6 : (S.minLoopArea || 1.0) * 1e6)) { unc += A; return; }
        const pat = layPiece(pc, T, target, pattern, fit);
        if (pat) pats.push({ pat, area: A, poly: pc }); else unc += A;
      });
      return { pats, uncovered: unc };
    }

    // Fan-out zone in front of a manifold: the bundle leaves perpendicular to the wall there.
    const fanR = (mc) => (mc.nC || 1) * pF + 3 * grid.G;

    function runLayout() {
      const out = { mans: [], K: [], circuits: [] };
      const req0 = new Float32Array(grid.N).fill(cw + pF / 2);
      const validBase = (k) => grid.inside[k] && grid.dB[k] >= cw + pF / 2;
      for (const mf of manifolds) {
        const mc = { mf, rooms: roomRes.filter(r => r.manifold && r.manifold.id === mf.id) };
        out.mans.push(mc);
        mc.rootInfo = manifoldRoot(grid, [mf.x, mf.y], (outletOverride && outletOverride[mf.id]) || mf.outlet, validBase, (k) => grid.roomIx[k] >= 0 && rooms[grid.roomIx[k]].type === 'passage');
        if (!mc.rootInfo || !mc.rooms.length) continue;
        const dj0 = dijkstra(grid, mc.rootInfo.root, mc.rootInfo.di, costFn(req0.slice()), TURN, WALLPEN);
        for (const r of mc.rooms) { setupRoom(r, dj0); for (const g of r.groups) g.weight = 1; }
      }
      let K = [], laid = [];
      for (let pass = 0; pass < 4; pass++) {
        // ----- pass 1: feet and reserved corridors (per manifold), sized for the real number of circuits
        out.K = [];
        for (const mc of out.mans) {
          if (!mc.rootInfo || !mc.rooms.length) continue;
          const req = req0.slice();
          mc.nC = mc.rooms.reduce((a, r) => a + r.groups.reduce((b, g) => b + g.weight, 0), 0);
          blockStem(grid, req, mc.rootInfo, mc.nC * pF + pF / 2);
          const hug = HUG + mc.nC * pF;
          let dj = dijkstra(grid, mc.rootInfo.root, mc.rootInfo.di, costFn(req, null, hug), TURN, WALLPEN);
          // a zone that cannot be reached (e.g. right behind the manifold) joins a reachable neighbour
          for (const r of mc.rooms) {
            for (let guard = 0; guard < 6; guard++) {
              const lost = r.groups.find(g => chooseFoot(g.cells, dj) < 0);
              if (!lost || r.groups.length < 2) break;
              let best = null, bd = Infinity;
              for (const g of r.groups) {
                if (g === lost || chooseFoot(g.cells, dj) < 0) continue;
                let d = Infinity;
                for (const a of lost.cells) for (const b of g.cells) for (const q of a) d = Math.min(d, closestOnPoly(b, q).d);
                if (d < bd) { bd = d; best = g; }
              }
              if (!best) break;
              best.cells = best.cells.concat(lost.cells);
              best.weight = Math.max(best.weight || 1, lost.weight || 1);
              r.groups.splice(r.groups.indexOf(lost), 1);
            }
          }
          let tree = null;
          for (let it = 0; it < 8; it++) {
            const leaves = [];
            for (const r of mc.rooms) for (const g of r.groups) {
              g.foot = chooseFoot(g.cells, dj);
              if (g.footHint != null && g.footHint >= 0 && dj.best[g.footHint] < Infinity) { g.foot = g.footHint; leaves.push({ node: g.foot, weight: g.weight }); continue; }
              // move the foot to where the loop pattern naturally wants its connection
              if (g.foot >= 0) {
                let big = g.cells[0];
                for (const c of g.cells) if (absArea(c) > absArea(big)) big = c;
                const pat = (r.room.pattern || 'spiral') === 'spiral'
                  ? (spiralPattern(big, r.T, grid.pt(g.foot), 'perp', S.fitPitch !== false) || layPiece(big, r.T, grid.pt(g.foot), 'spiral', S.fitPitch !== false))
                  : layPiece(big, r.T, grid.pt(g.foot), r.room.pattern, S.fitPitch !== false);
                if (pat && pat.outDir) {
                  const mid = mul(add(pat.pts[0], pat.pts[pat.pts.length - 1]), 0.5);
                  const want = add(mid, mul(norm(pat.outDir), grid.G));
                  let bn = -1, bdd = Infinity;
                  const G = grid.G, ci = Math.round((want[0] - grid.x0) / G), cj = Math.round((want[1] - grid.y0) / G);
                  for (let j = cj - 3; j <= cj + 3; j++) for (let i = ci - 3; i <= ci + 3; i++) {
                    if (i < 0 || j < 0 || i >= grid.nx || j >= grid.ny) continue;
                    const k = j * grid.nx + i;
                    if (!(dj.best[k] < Infinity) || g.cells.some(c => pointInPoly(grid.pt(k), c))) continue;
                    const dd = dist(grid.pt(k), want);
                    if (dd < bdd) { bdd = dd; bn = k; }
                  }
                  if (bn >= 0) g.foot = bn;
                }
              }
              leaves.push({ node: g.foot, weight: g.weight });
            }
            tree = buildTree(dj, leaves);
            const top = runTopLoads(grid, dj, tree, mc.rootInfo.dir);
            let changed = false;
            for (const [k, n] of tree) {
              const need = cw + top(k) * pF - pF / 2;
              if (k === dj.root || n.children.size === 0 || dist(grid.pt(k), mc.rootInfo.Mg) < fanR(mc)) continue;
              if (grid.dB[k] < need - 1e-6 && req[k] < need) { req[k] = need; changed = true; }
            }
            if (!changed || it === 7) break;
            dj = dijkstra(grid, mc.rootInfo.root, mc.rootInfo.di, costFn(req, null, hug), TURN, WALLPEN);
          }
          mc.dj1 = dj; mc.tree1 = tree;
          // bridge from each foot to its zone so the corridor reaches the zone boundary (no notch)
          const bridges = [];
          for (const r of mc.rooms) for (const g of r.groups) {
            if (g.foot < 0) continue;
            const fp = grid.pt(g.foot);
            let bp = null, bd = Infinity;
            for (const c of g.cells) { const q = closestOnPoly(c, fp); if (q.d < bd) { bd = q.d; bp = q.pt; } }
            if (bp && bd > 1 && !g.cells.some(c => pointInPoly(fp, c))) bridges.push([fp, bp, g.weight]);
          }
          mc.K = tree ? corridorPolys(grid, dj, tree, mc.rootInfo, pF, bridges) : [];
          out.K = out.K.concat(mc.K);
        }
        K = out.K.length ? clipperOp(out.K, null, CL.ClipType.ctUnion) : [];
        // ----- pass 2: loops in the zones minus the corridors
        laid = [];
        let changedW = false;
        for (const r of roomRes) {
          r.raw = []; r.uncovered = 0;
          if (!r.groups) continue;
          for (const g of r.groups) {
            const zone = clipperOp(g.cells.map(clPos), null, CL.ClipType.ctUnion);
            const comps = (K.length ? exPolygons(zone, K, CL.ClipType.ctDifference) : exPolygons(zone, null, CL.ClipType.ctUnion))
              .map(c => ({ c, area: absArea(c.outer) - c.holes.reduce((a, h) => a + absArea(h), 0) }))
              .sort((x, y) => y.area - x.area);
            const target = g.foot >= 0 ? grid.pt(g.foot) : centroid(g.cells[0]);
            let made = 0;
            comps.forEach(({ c: comp, area }, idx) => {
              const minA = idx === 0 ? 0.5e6 : (S.minLoopArea || 1.0) * 1e6;
              if (area < minA) { r.uncovered += area; return; }
              const z = layZone(comp, r.T, target, r.room.pattern || 'spiral', S.fitPitch !== false);
              r.uncovered += z.uncovered;
              for (const it of z.pats) { r.raw.push(it); laid.push({ poly: it.poly, T: r.T }); made++; }
            });
            const w = Math.max(1, made);
            if (w > g.weight) { g.weight = w; changedW = true; }
            const mine = r.raw.slice(r.raw.length - made);
            if (mine.length && g.foot >= 0) {
              const pat = mine[0].pat;
              const mid = mul(add(pat.pts[0], pat.pts[pat.pts.length - 1]), 0.5);
              const want = add(mid, mul(norm(pat.outDir || [0, 0]), grid.G));
              const hint = grid.nodeAt(want);
              if (hint >= 0 && hint !== g.foot && dist(grid.pt(hint), grid.pt(g.foot)) > 2 * grid.G && g.footHint !== hint) { g.footHint = hint; changedW = true; }
            }
          }
        }
        if (!changedW) break;
      }
      out.Kpolys = K.map(fromCl);
      // node fields for pass 2: inside a loop zone / distance to loop zones / inside corridor
      const inPiece = new Uint8Array(grid.N), dObs = new Float32Array(grid.N).fill(1e9), inK = new Uint8Array(grid.N);
      const laidSegs = laid.map(l => ({ bb: bbox([l.poly]), segs: polySegs([l.poly]), poly: l.poly }));
      for (let k = 0; k < grid.N; k++) {
        if (!grid.inside[k]) continue;
        const q = grid.pt(k);
        for (const l of laidSegs) {
          const b = l.bb;
          const dx = Math.max(b.x0 - q[0], 0, q[0] - b.x1), dy = Math.max(b.y0 - q[1], 0, q[1] - b.y1);
          if (Math.hypot(dx, dy) >= dObs[k]) continue;
          if (dx === 0 && dy === 0 && pointInPoly(q, l.poly)) { inPiece[k] = 1; dObs[k] = 0; break; }
          const d = minDistToSegs(q, l.segs);
          if (d < dObs[k]) dObs[k] = d;
        }
        if (out.Kpolys.length && evenOddInside(out.Kpolys, q)) inK[k] = 1;
      }
      const Tmin = laid.reduce((m, l) => Math.min(m, l.T), Infinity);
      const obsBase = Math.max(pF - (isFinite(Tmin) ? Tmin : pF) / 2, pF / 2);
      // ----- pass 3: final routing to the real loop end points (per manifold)
      for (const mc of out.mans) {
        if (!mc.rootInfo || !mc.rooms.length) continue;
        const req = new Float32Array(grid.N).fill(cw + pF / 2);
        const reqObs = new Float32Array(grid.N);
        for (let k = 0; k < grid.N; k++) reqObs[k] = inK[k] ? 0 : obsBase;
        const onT1 = new Uint8Array(grid.N);
        if (mc.tree1) for (const k of mc.tree1.keys()) onT1[k] = 1;
        const forbid = new Uint8Array(grid.N);
        const extra = (k) => (inPiece[k] || forbid[k] || dObs[k] < reqObs[k]) ? Infinity : (onT1[k] ? 0.5 : inK[k] ? 1.5 : 8);
        let nC = 0;
        for (const r of mc.rooms) nC += r.raw.length;
        blockStem(grid, req, mc.rootInfo, nC * pF + pF / 2);
        // circuits of this manifold
        mc.circuits = [];
        for (const r of mc.rooms) for (const it of r.raw) mc.circuits.push({ room: r.room, roomRes: r, manifold: mc.mf, pat: it.pat, coveredArea: it.area, poly: it.poly, T: r.T, uid: mc.mf.id + ':' + (mc.circuits.length) });
        let dj = null, eps = null;
        for (let it = 0; it < 10; it++) {
          dj = dijkstra(grid, mc.rootInfo.root, mc.rootInfo.di, costFn(req, extra), TURN, WALLPEN);
          eps = [];
          for (const c of mc.circuits) {
            const Ein = c.pat.pts[0], Eout = c.pat.pts[c.pat.pts.length - 1];
            const mid = mul(add(Ein, Eout), 0.5);
            const od = norm(c.pat.outDir || sub(mid, centroid(c.poly)));
            const want = add(mid, mul(od, Math.max(pF, grid.G)));
            let bn = -1, bdd = Infinity;
            const G = grid.G, ci = Math.round((want[0] - grid.x0) / G), cj = Math.round((want[1] - grid.y0) / G);
            for (let j = cj - 4; j <= cj + 4; j++) for (let i = ci - 4; i <= ci + 4; i++) {
              if (i < 0 || j < 0 || i >= grid.nx || j >= grid.ny) continue;
              const k = j * grid.nx + i;
              if (!(dj.best[k] < Infinity)) {
                // a leaf may sit in the clearance ring of its own loop: extend the tree by one step
                if (!grid.inside[k] || inPiece[k] || forbid[k] || grid.dB[k] < cw) continue;
                let nb = -1, nbB = Infinity;
                for (const [dx, dy] of DIR4) {
                  const ii = i + dx, jj = j + dy;
                  if (ii < 0 || jj < 0 || ii >= grid.nx || jj >= grid.ny) continue;
                  const q = jj * grid.nx + ii;
                  if (dj.best[q] < nbB) { nbB = dj.best[q]; nb = q; }
                }
                if (nb < 0 || !(nbB < Infinity)) continue;
                const dd0 = dist(grid.pt(k), want);
                if (dd0 + G < bdd) { dj.best[k] = nbB + G; dj.parent[k] = nb; } else continue;
              }
              const dd = dist(grid.pt(k), want);
              if (dd < bdd) { bdd = dd; bn = k; }
            }
            c.leaf = bn; c.leafPt = bn >= 0 ? grid.pt(bn) : null;
            eps.push({ circuit: c, kind: 'in', pt: Ein, node: bn }, { circuit: c, kind: 'out', pt: Eout, node: bn });
          }
          const tree = buildTree(dj, eps.filter(e => e.node >= 0).map(e => ({ node: e.node, weight: 0.5 })));
          const top = runTopLoads(grid, dj, tree, mc.rootInfo.dir);
          let changed = false;
          for (const [k, n] of tree) {
            if (k === dj.root || dist(grid.pt(k), mc.rootInfo.Mg) < fanR(mc)) continue;
            const half = top(k) * pF - pF / 2;
            const need = cw + half;
            if (n.children.size > 0 && grid.dB[k] < need - 1e-6 && req[k] < need) { req[k] = need; changed = true; }
            const needO = obsBase + half;
            if (n.children.size > 0 && dObs[k] < needO - 1e-6 && reqObs[k] < needO) { reqObs[k] = needO; changed = true; }
          }
          for (const k of branchConflicts(grid, dj, tree, pF, top)) if (!forbid[k]) { forbid[k] = 1; changed = true; }
          if (!changed || it === 9) break;
        }
        const reach = eps.filter(e => e.node >= 0);
        bundleLines(grid, dj, mc.rootInfo, reach, pF);
        mc.dj2 = dj; mc.dbg = { inPiece, dObs, inK, reqObs, req, forbid };
        let total = 0;
        for (const c of mc.circuits) {
          const ei = eps.find(e => e.circuit === c && e.kind === 'in'), eo = eps.find(e => e.circuit === c && e.kind === 'out');
          c.unconnected = !(ei && ei.line && eo && eo.line);
          c.feedSupplyPts = ei && ei.line ? ei.line : [];
          c.feedReturnPts = eo && eo.line ? eo.line.slice().reverse() : [];
          c.tour = Math.min(ei && ei.t != null ? ei.t : 1e9, eo && eo.t != null ? eo.t : 1e9);
          if (!c.unconnected) total += 2;
        }
        mc.lines = total;
        out.circuits.push(...mc.circuits);
      }
      return out;
    }

    if (grid) {
      for (let outer = 0; outer < 6; outer++) {
        routing = runLayout();
        // lengths & pressure drops; adapt the number of circuits per room
        let again = false;
        for (const r of roomRes) {
          const cs = routing.circuits.filter(c => c.roomRes === r);
          const tot = cs.reduce((s, c) => s + c.coveredArea, 0) || 1;
          const tMean = (tv + r.thermal.tr) / 2;
          let bad = false;
          for (const c of cs) {
            c.inRoomLength = polylineLength(c.pat.pts);
            c.feedSupply = polylineLength(c.feedSupplyPts) / 1000;
            c.feedReturn = polylineLength(c.feedReturnPts) / 1000;
            c.length = c.inRoomLength / 1000 + c.feedSupply + c.feedReturn + S.manifoldAllowance;
            c.m = r.thermal.m * c.coveredArea / tot;
            const h = pipePressureDrop(c.m, c.length, di, tMean, S.singularLossPct);
            c.dp = h.dp / 1000; c.v = h.v; c.Re = h.Re; c.rho = h.rho;
            if (c.length > S.maxLoopLength + 1e-9 || c.dp > S.designPressureDrop + 1e-9) bad = true;
          }
          if (bad && !r.forcedN && nMap.get(r.room.id) < 24) { nMap.set(r.room.id, nMap.get(r.room.id) + 1); again = true; }
        }
        if (!again) break;
      }
    }

    const manRes = [];
    if (routing) {
      for (const mc of routing.mans) {
        const cs = (mc.circuits || []).slice().sort((a, b) => a.tour - b.tour);
        cs.forEach((c, i) => {
          c.port = i + 1;
          c.id = `${mc.mf.name}-${c.port}`;
          c.flowLh = c.m / c.rho * 1000 * 3600;
          c.flowLmin = c.flowLh / 60;
          c.segments = [{ kind: 'pattern', pts: c.pat.pts, supplyCount: c.pat.supplyCount }];
          c.inPt = c.pat.pts[0]; c.outPt = c.pat.pts[c.pat.pts.length - 1];
          c.crossing = !!c.pat.crossing;
          c.spMin = c.pat.localSpacing; c.spMax = c.pat.localSpacing;
        });
        const live = cs.filter(c => !c.unconnected);
        const dpIndex = live.reduce((m, c) => Math.max(m, c.dp), 0);
        cs.forEach(c => { c.balance = dpIndex - c.dp; });
        const flowLh = cs.reduce((s, c) => s + c.flowLh, 0);
        manRes.push({ manifold: mc.mf, circuits: cs, dpIndex, flowLh, ports: cs.length, rootInfo: mc.rootInfo, lines: mc.lines || 0, pitch: pF });
      }
      for (const r of roomRes) {
        r.circuits = routing.circuits.filter(c => c.roomRes === r).sort((a, b) => a.port - b.port);
        r.circuits.forEach((c, i) => { c.label = r.circuits.length > 1 ? `${r.room.name} ${i + 1}/${r.circuits.length}` : r.room.name; c.areaM2 = c.coveredArea / 1e6; });
        allCircuits.push(...r.circuits);
      }
    } else for (const r of roomRes) { r.circuits = []; r.cells = r.cells || []; }

    // ---------- single-layer verification
    let violations = [];
    if (routing) {
      const lines = [];
      for (const c of allCircuits) {
        const J = [c.pat.pts[0], c.pat.pts[c.pat.pts.length - 1]];
        if (c.leafPt) J.push(c.leafPt);
        lines.push({ owner: c.uid, kind: 'loop', pts: c.pat.pts, junctions: J });
        if (c.feedSupplyPts.length) lines.push({ owner: c.uid, kind: 'feeder', pts: c.feedSupplyPts, junctions: J });
        if (c.feedReturnPts.length) lines.push({ owner: c.uid, kind: 'feeder', pts: c.feedReturnPts, junctions: J });
      }
      const Tmin = allCircuits.reduce((m, c) => Math.min(m, c.T), Infinity);
      const minSep = 0.75 * Math.min(pF, isFinite(Tmin) ? Tmin : pF);
      const fanZones = routing.mans.filter(mc => mc.rootInfo).map(mc => ({ c: mc.rootInfo.Mg, r: Math.max(2 * grid.G, (mc.lines || 0) * pF / 2 + 2 * grid.G) }));
      violations = verifyPlanar(lines, minSep, polySegs(domain), domain, 0.9 * cw, fanZones);
      const byUid = new Map(allCircuits.map(c => [c.uid, c]));
      for (const v of violations) { v.aLabel = byUid.get(v.a) ? byUid.get(v.a).id : ''; v.bLabel = v.b && byUid.get(v.b) ? byUid.get(v.b).id : ''; }
    }

    // ---------- room checks
    for (const r of roomRes) {
      const nm = r.room.name, th = r.thermal;
      const Tm = r.T;
      if (Tm < 50 || Tm > 375) chk('error', nm, `Spacing ${Tm / 10} cm outside the EN 1264-2 calculation range (5–37.5 cm).`, 'EN 1264-2');
      else if (Tm > 200) chk('warn', nm, `Spacing ${Tm / 10} cm > 20 cm: lower comfort homogeneity; manufacturers recommend ≤ 20 cm (and for cooling).`, 'Manufacturer recommendation');
      const cov = COVERINGS[r.room.covering] || COVERINGS.tile;
      if (th.R > 0.15 + 1e-9) chk('error', nm, `Floor covering R = ${th.R} m²K/W > 0.15 m²K/W.`, 'NF DTU 65.14 / EN 1264');
      else if (cov.laminate && th.R > 0.13 + 1e-9) chk('error', nm, `Laminate system R = ${th.R} m²K/W > 0.13 m²K/W (underlay included).`, 'NF DTU 65.14');
      if (th.phi <= 0) chk('warn', nm, 'Heat loss not set (0 W): enter the room heat loss from the EN 12831 calculation.', 'EN 12831 → EN 1264-3');
      else if (r.room.heatLossEstimated) chk('warn', nm, `Heat loss ${th.phi.toFixed(0)} W is a placeholder (50 W/m²): replace it with the value of the heat-loss calculation.`, 'EN 12831 → EN 1264-3');
      if (th.qDes > th.qG + 1e-9) {
        chk('error', nm, `Required ${th.qDes.toFixed(0)} W/m² > limit ${th.qG.toFixed(0)} W/m² (θF,max ${th.tFmax} °C, θi ${th.ti} °C). Floor delivers ${(th.qG * r.A_F / 1e6).toFixed(0)} W; ${(th.phi - th.qG * r.A_F / 1e6).toFixed(0)} W of supplementary heating needed.`, prof.ref + ' / EN 1264-2 limit curve');
      } else if (th.phi > 0) {
        chk('ok', nm, `Required ${th.qDes.toFixed(0)} W/m² ≤ limit ${th.qG.toFixed(0)} W/m² — mean surface ${th.tFm.toFixed(1)} °C (max ${th.tFmax} °C).`, prof.ref);
      }
      if (!th.feasible) chk('error', nm, `Supply ${tv.toFixed(1)} °C too low for this room at ${Tm / 10} cm spacing: output ${th.q.toFixed(0)} W/m² instead of ${Math.min(th.qDes, th.qG).toFixed(0)} W/m². Reduce spacing or raise supply temperature.`, 'EN 1264-3');
      if (th.deficit > 1 && th.feasible && th.qDes <= th.qG) chk('warn', nm, `Deficit ${th.deficit.toFixed(0)} W.`, '');
      const cover = r.netFloor > 0 ? r.circuits.reduce((s, c) => s + c.coveredArea, 0) / r.netFloor : 0;
      r.coverage = cover;
      if (r.manifold && r.cells && r.cells.length && cover < 0.8) chk('warn', nm, `Pipe covers only ${(cover * 100).toFixed(0)} % of the free floor area (the rest is taken by feeder corridors, clearances or narrow left-overs).`, '');
      // joints (cement screed)
      const bb = bbox([r.room.points]);
      const Lm = Math.max(bb.w, bb.h) / 1000, lm = Math.min(bb.w, bb.h) / 1000;
      const Am = r.grossArea / 1e6;
      const needJ = Am > S.jointMaxArea || Lm > S.jointMaxLength;
      const ratioOnly = !needJ && lm > 0 && Lm / lm > S.jointMaxRatio;
      r.needsJoints = needJ;
      if (ratioOnly) chk('info', nm, `Screed field aspect ratio ${(Lm / lm).toFixed(1)} > ${S.jointMaxRatio}: check whether a movement joint is required for your screed (long/narrow or L-shaped field).`, 'EN 1264-4 (cement screed) — NF DTU 65.14 P1-1-1 / screed manufacturer');
      if (needJ) chk('warn', nm, `Screed field ${Am.toFixed(1)} m², ${Lm.toFixed(2)} m × ${lm.toFixed(2)} m exceeds ${S.jointMaxArea} m² / ${S.jointMaxLength} m / ratio ${S.jointMaxRatio}: plan movement joints. Only supply/return pipes may cross a joint, in a protective sleeve.`, 'EN 1264-4 (cement screed) — check NF DTU 65.14 P1-1-1 and the screed manufacturer');
      if (r.room.pattern === 'meander') {
        const Rmin = S.minBendFactor * S.pipeD;
        if (Tm / 2 < Rmin) chk('warn', nm, `Meander U-turns: radius ${Tm / 20} cm < min bending radius ${Rmin / 10} cm (${S.minBendFactor}×D): use omega bends.`, 'Pipe manufacturer (min. bending radius)');
      } else {
        const Rmin = S.minBendFactor * S.pipeD;
        if (Tm < 2 * Rmin) chk('info', nm, `Spiral centre reversal: make an S-bend with radius ≥ ${Rmin / 10} cm (${S.minBendFactor}×D) — spacing alone gives ${Tm / 20} cm.`, 'Pipe manufacturer (min. bending radius)');
      }
      if (!r.manifold) chk('error', nm, 'No manifold available for this room.', '');
      if (r.manifold && !r.circuits.length) chk('error', nm, r.entryNode === -1 ? 'Room not reachable from the manifold: feeders cannot get there (check the manifold position, unheated zones, wall gaps).' : 'No pipe could be laid (room too small after clearances and feeder corridors).', 'NF DTU 65.14 (5 cm clearance)');
    }

    // ---------- circuit checks
    for (const c of allCircuits) {
      const nm = c.label;
      if (c.length > S.maxLoopLength + 1e-9) chk('error', nm, `Loop length ${c.length.toFixed(1)} m > ${S.maxLoopLength} m.`, 'Manufacturer limit for this pipe');
      if (c.dp > S.maxPressureDropHard + 1e-9) chk('error', nm, `Pressure drop ${c.dp.toFixed(1)} kPa > ${S.maxPressureDropHard} kPa.`, 'EN 1264-3 (350 mbar per circuit)');
      else if (c.dp > S.designPressureDrop + 1e-9) chk('warn', nm, `Pressure drop ${c.dp.toFixed(1)} kPa > design value ${S.designPressureDrop} kPa.`, 'Design setting');
      if (c.unconnected) chk('error', nm, 'This loop cannot be connected to the manifold without crossing other pipes: move the manifold, widen the passage, or force fewer circuits.', 'Single-layer laying (no pipe crossing)');
      if (c.crossing) chk('warn', nm, 'The automatic pattern crosses itself in one zone: adjust the room shape, split it, or force another number of circuits.', 'Layout');
      if (c.spMax > c.T * 1.005 || c.spMin < c.T * 0.995) chk('info', nm, `Pitch adjusted locally to ${fmt1(c.spMin / 10)}–${fmt1(c.spMax / 10)} cm (nominal ${c.T / 10} cm) to fill the zones evenly.`, 'Layout');
      if (c.v > 0.8) chk('warn', nm, `Water velocity ${c.v.toFixed(2)} m/s > 0.8 m/s (noise risk).`, 'Good practice');
      if (c.length > S.rollLength) chk('error', nm, `Loop ${c.length.toFixed(1)} m longer than the pipe roll (${S.rollLength} m): a loop must be one single length without fitting.`, 'NF DTU 65.14');
    }
    for (const mr of manRes) {
      if (mr.ports > S.maxPortsPerManifold) chk('error', mr.manifold.name, `${mr.ports} circuits > ${S.maxPortsPerManifold} ports allowed per manifold: add a manifold.`, 'Manufacturer data');
      else if (mr.ports) chk('ok', mr.manifold.name, `${mr.ports} circuits, total ${mr.flowLh.toFixed(0)} l/h, index circuit ${mr.dpIndex.toFixed(1)} kPa.`, '');
    }
    chk('info', 'Project', 'Each loop runs in one single length from manifold supply to manifold return, without fitting buried in the screed.', 'NF DTU 65.14');
    if (violations.length) {
      const nCross = violations.filter(v => v.kind === 'cross').length, nClose = violations.filter(v => v.kind === 'close').length, nWall = violations.filter(v => v.kind === 'wall' || v.kind === 'outside').length;
      chk('error', 'Project', `Single-layer check failed: ${nCross} crossing(s), ${nClose} place(s) where pipes of different circuits are closer than allowed, ${nWall} feeder segment(s) too close to a wall — see the red marks on the plan.`, 'All pipes are laid in one plane: no crossing, no overlap');
      for (const v of violations.slice(0, 6)) chk('error', v.aLabel || 'Pipe', `${v.kind === 'cross' ? 'Crosses' : v.kind === 'close' ? 'Too close to' : 'Feeder too close to a wall'}${v.bLabel ? ' ' + v.bLabel : ''} at x ${(v.pt[0] / 1000).toFixed(2)} m, y ${(v.pt[1] / 1000).toFixed(2)} m.`, 'Single-layer laying');
    } else if (allCircuits.length) chk('ok', 'Project', `Single-layer check passed: no pipe crossing or overlap, feeders ≥ ${Math.round(pF)} mm apart, ≥ ${Math.round(0.9 * cw)} mm from walls.`, 'All pipes in one plane');
    if (manRes.some(m => m.lines >= 4)) chk('info', 'Project', 'Pipe concentration zones (in front of the manifold, corridors): insulate the feeders so that the heat emitted there does not exceed that of the tightest pitch of the design.', 'Manufacturer recommendation (e.g. REHAU technical information)');
    chk('info', 'Project', 'Where feeders cross a movement joint or a door threshold, protect them with a compressible sleeve (≥ 0.3 m); loops themselves never cross joints.', 'Manufacturer CCTP / NF DTU 65.14');
    chk('info', 'Project', 'Room-by-room temperature control is required (one actuator per room circuit group).', 'French regulation on heating emitters');
    chk('info', 'Project', 'Peripheral insulation strip along all walls and around every element crossing the slab.', 'NF DTU 65.14');
    if (S.normProfile === 'FR') chk('info', 'Project', 'Fit a safety thermostat limiting the supply temperature to the floor (max supply setting).', 'NF DTU 65.14');

    // ---------- summary & bill of materials
    const totalPipe = allCircuits.reduce((s, c) => s + c.length, 0);
    const rolls = packRolls(allCircuits.map(c => c.length), S.rollLength);
    const strip = roomRes.reduce((s, r) => s + perimeter(r.room.points), 0) / 1000
      + roomRes.reduce((s, r) => s + r.roomObs.reduce((a, ob) => a + perimeter(ob.points), 0), 0) / 1000;
    const floorPower = roomRes.reduce((s, r) => s + r.thermal.floorOutput, 0);
    const downPower = roomRes.reduce((s, r) => s + r.thermal.qu * r.A_F / 1e6, 0);
    const summary = {
      tv, tvAuto: S.supplyMode !== 'manual', designRoom: designRoom ? designRoom.room.name : null,
      totalPipe, circuits: allCircuits.length, rolls, strip,
      heatedArea: roomRes.reduce((s, r) => s + r.A_F, 0) / 1e6,
      floorPower, downPower,
      totalFlowLh: manRes.reduce((s, m) => s + m.flowLh, 0),
      dpMax: manRes.reduce((s, m) => Math.max(s, m.dpIndex), 0),
      errors: checks.filter(c => c.level === 'error').length,
      warnings: checks.filter(c => c.level === 'warn').length
    };
    return { settings: S, rooms: roomRes, circuits: allCircuits, manifolds: manRes, checks, summary, violations, corridors: routing ? routing.Kpolys : [], domain, _routing: routing, _grid: grid };
  }

  function packRolls(lengths, roll) {
    const sorted = lengths.slice().sort((a, b) => b - a);
    const bins = [];
    for (const L of sorted) {
      if (L > roll) { bins.push({ used: L, items: [L], oversize: true }); continue; }
      const bin = bins.find(b => !b.oversize && roll - b.used >= L);
      if (bin) { bin.used += L; bin.items.push(L); } else bins.push({ used: L, items: [L] });
    }
    return { count: bins.length, bins, waste: bins.reduce((s, b) => s + (b.oversize ? 0 : roll - b.used), 0) };
  }

  const api = {
    defaultSettings, compute, PIPE_PRESETS, COVERINGS, ROOM_TYPES, BELOW_TYPES, NORM_PROFILES,
    _spiralPattern: (c, T, t, m, f) => spiralPattern(c, T, t, m, f), _polylineBad: (p, d) => polylineBad(p, d), _meander: (c,T,t)=>meanderPattern(c,T,t),
    kH, limitHeatFlux, meanSurfaceTemp, returnFor, supplyFor, logMeanExcess, pipePressureDrop,
    geom: { signedArea, absArea, centroid, bbox, perimeter, pointInPoly, dist, polylineLength, isSelfIntersecting, decompose, insetConvex }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FloorEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
