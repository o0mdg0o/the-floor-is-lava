/*
 * app.js — FloorHeat Planner user interface (drawing editor, panels, storage).
 * Depends on clipper.js and engine.js (window.FloorEngine).
 */
(function () {
  'use strict';
  const E = window.FloorEngine;
  const G = E.geom;

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
  const $ = (sel, el) => (el || document).querySelector(sel);
  const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (v, d = 1) => (v == null || !isFinite(v)) ? '–' : Number(v).toFixed(d);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const PALETTE = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#0fa3b1', '#f032e6', '#8f6d00', '#008080', '#9a6324', '#800000', '#000075', '#5c8a00', '#b5179e'];
  const SUPPLY = '#d2492a', RETURN = '#2a6fd2', LINK = '#8a4fbf';

  function storageGet(key) { try { return window.localStorage.getItem(key); } catch (e) { return null; } }
  function storageSet(key, v) { try { window.localStorage.setItem(key, v); return true; } catch (e) { return false; } }

  // ---------------------------------------------------------------------------
  // Model
  // ---------------------------------------------------------------------------
  function newProject(name) {
    return {
      id: uid(), name: name || 'New project', version: 1,
      settings: E.defaultSettings(),
      rooms: [], obstacles: [], manifolds: [], background: null,
      created: new Date().toISOString(), updated: new Date().toISOString()
    };
  }
  function exampleProject() {
    const p = newProject('Example — single-storey house');
    const room = (name, type, thetaI, heatLoss, spacing, pattern, covering, points) =>
      ({ id: uid(), name, type, thetaI, heatLoss, spacing, pattern, covering, coveringR: 0.1, circuits: '', manifoldId: '', excludeFromDesign: false, heatLossEstimated: false, points });
    p.rooms = [
      room('Hallway', 'passage', 20, 0, '', 'spiral', 'tile', [[4000, 0], [5200, 0], [5200, 8000], [4000, 8000]]),
      room('Living room', 'living', 20, 1500, 150, 'spiral', 'tile', [[0, 0], [4000, 0], [4000, 5000], [0, 5000]]),
      room('Kitchen', 'other', 20, 750, 150, 'spiral', 'tile', [[0, 5000], [4000, 5000], [4000, 8000], [0, 8000]]),
      room('Bedroom 1', 'living', 18, 650, 200, 'spiral', 'wood10', [[5200, 0], [9000, 0], [9000, 4000], [5200, 4000]]),
      room('Bedroom 2', 'living', 18, 500, 200, 'spiral', 'wood10', [[5200, 4000], [9000, 4000], [9000, 6500], [5200, 6500]]),
      room('Bathroom', 'bathroom', 22, 280, 100, 'spiral', 'tile', [[5200, 6500], [9000, 6500], [9000, 8000], [5200, 8000]])
    ];
    p.obstacles = [
      { id: uid(), label: 'Kitchen units', points: [[0, 5000], [600, 5000], [600, 8000], [0, 8000]] },
      { id: uid(), label: 'Shower tray', points: [[8000, 6500], [9000, 6500], [9000, 7500], [8000, 7500]] }
    ];
    p.manifolds = [{ id: uid(), name: 'M1', x: 5200, y: 4500, outlet: 'auto' }];
    return p;
  }

  const state = {
    project: newProject(),
    view: { x: -1000, y: -1000, s: 0.06 },
    tool: 'select',
    sel: null,            // {kind, id}
    selVertex: null,
    drawing: null,        // {kind:'room', points:[]}
    rectDrag: null,       // {kind:'room'|'obstacle', a:[x,y], b:[x,y]}
    measure: null,        // {pts:[]}
    calib: null,          // {pts:[]}
    drag: null,
    cursor: [0, 0],
    snapInfo: null,
    typed: '',
    result: null,
    layers: { pipes: true, feeders: true, dims: true, cells: false, bg: true },
    colorMode: 'circuit',
    hlCircuit: null,
    undo: [], redo: [],
    serverMode: false,
    spaceDown: false,
    pointers: new Map(),
    checkFilter: { error: true, warn: true, ok: true, info: false }
  };

  function project() { return state.project; }
  function S() { return project().settings; }
  function findById(kind, id) {
    const list = kind === 'room' ? project().rooms : kind === 'obstacle' ? project().obstacles : kind === 'manifold' ? project().manifolds : [];
    return list.find(x => x.id === id) || null;
  }
  function selected() { return state.sel ? findById(state.sel.kind, state.sel.id) : null; }

  // ---------------------------------------------------------------------------
  // History
  // ---------------------------------------------------------------------------
  function snapshot() { return JSON.stringify(project()); }
  function pushHistory(snap) {
    state.undo.push(snap || snapshot());
    if (state.undo.length > 120) state.undo.shift();
    state.redo = [];
  }
  function undo() {
    if (!state.undo.length) return;
    state.redo.push(snapshot());
    state.project = JSON.parse(state.undo.pop());
    afterLoad(false);
  }
  function redo() {
    if (!state.redo.length) return;
    state.undo.push(snapshot());
    state.project = JSON.parse(state.redo.pop());
    afterLoad(false);
  }
  function changed() {
    project().updated = new Date().toISOString();
    scheduleCompute();
    scheduleSave();
  }

  // ---------------------------------------------------------------------------
  // Compute
  // ---------------------------------------------------------------------------
  let computeTimer = null;
  function scheduleCompute(delay) {
    clearTimeout(computeTimer);
    computeTimer = setTimeout(runCompute, delay == null ? 120 : delay);
  }
  let worker = null, reqId = 0, pending = false;
  try {
    if (window.Worker && location.protocol !== 'file:') {
      worker = new Worker('worker.js');
      worker.onmessage = (ev) => {
        const { id, result, error } = ev.data;
        if (id !== reqId) return; // a newer request is on its way
        pending = false;
        if (error) { state.result = null; state.computeError = error; }
        else { state.result = result; state.computeError = null; }
        $('#statusHint').classList.remove('busy');
        render(); renderPanels();
      };
      worker.onerror = () => { worker = null; };
    }
  } catch (e) { worker = null; }
  function runCompute() {
    if (worker) {
      reqId++;
      pending = true;
      $('#saveStatus').dataset.computing = '1';
      worker.postMessage({ id: reqId, project: JSON.parse(JSON.stringify(project())) });
      return;
    }
    try {
      state.result = E.compute(project());
      delete state.result._routing; delete state.result._grid;
      state.computeError = null;
    } catch (err) {
      console.error(err);
      state.result = null;
      state.computeError = String(err && err.message || err);
    }
    render();
    renderPanels();
  }
  function circuitColor(c, i) { return PALETTE[i % PALETTE.length]; }

  // ---------------------------------------------------------------------------
  // View transform
  // ---------------------------------------------------------------------------
  const svg = $('#canvas');
  function w2s(p) { return [(p[0] - state.view.x) * state.view.s, (p[1] - state.view.y) * state.view.s]; }
  function s2w(p) { return [p[0] / state.view.s + state.view.x, p[1] / state.view.s + state.view.y]; }
  function evPoint(e) { const r = svg.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  function zoomAt(sp, factor) {
    const before = s2w(sp);
    state.view.s = Math.min(2, Math.max(0.003, state.view.s * factor));
    const after = s2w(sp);
    state.view.x += before[0] - after[0];
    state.view.y += before[1] - after[1];
    render();
  }
  function fitView() {
    const polys = [];
    for (const r of project().rooms) polys.push(r.points);
    for (const o of project().obstacles) polys.push(o.points);
    for (const m of project().manifolds) polys.push([[m.x, m.y]]);
    const bg = project().background;
    if (bg && !polys.length) polys.push([[bg.x, bg.y], [bg.x + bg.w * bg.mmPerPx, bg.y + bg.h * bg.mmPerPx]]);
    const rect = svg.getBoundingClientRect();
    const W = rect.width || 800, H = rect.height || 600;
    if (!polys.length) { state.view = { x: -1000, y: -1000, s: Math.min(W / 14000, H / 10000) }; render(); return; }
    const b = G.bbox(polys);
    const pad = 1200;
    const s = Math.min(W / (b.w + 2 * pad), H / (b.h + 2 * pad));
    state.view.s = Math.max(0.003, Math.min(2, s));
    state.view.x = b.x0 - pad - (W / state.view.s - (b.w + 2 * pad)) / 2;
    state.view.y = b.y0 - pad - (H / state.view.s - (b.h + 2 * pad)) / 2;
    render();
  }

  // ---------------------------------------------------------------------------
  // Snapping
  // ---------------------------------------------------------------------------
  function allVertices(excludeId) {
    const v = [];
    for (const r of project().rooms) if (r.id !== excludeId) for (const p of r.points) v.push(p);
    for (const o of project().obstacles) if (o.id !== excludeId) for (const p of o.points) v.push(p);
    return v;
  }
  function snap(w, opts) {
    opts = opts || {};
    const tolW = 10 / state.view.s;
    const info = { guides: [] };
    if (!opts.noVertex) {
      let best = null, bd = tolW;
      for (const p of allVertices(opts.excludeId)) {
        const d = G.dist(p, w);
        if (d < bd) { bd = d; best = p; }
      }
      if (opts.extra) for (const p of opts.extra) { const d = G.dist(p, w); if (d < bd) { bd = d; best = p; } }
      if (best) { info.kind = 'vertex'; state.snapInfo = info; return best.slice(); }
    }
    let p = w.slice();
    if (!opts.free) {
      const g = S().snapSize || 50;
      p = [Math.round(p[0] / g) * g, Math.round(p[1] / g) * g];
    }
    let lockX = false, lockY = false;
    if (opts.from && !opts.noOrtho) {
      const dx = Math.abs(w[0] - opts.from[0]), dy = Math.abs(w[1] - opts.from[1]);
      if (dx >= dy) { p[1] = opts.from[1]; lockY = true; } else { p[0] = opts.from[0]; lockX = true; }
    }
    // alignment with existing vertices
    const verts = allVertices(opts.excludeId).concat(opts.extra || []);
    if (!lockX) {
      let bd = tolW * 0.8, bx = null;
      for (const q of verts) { const d = Math.abs(q[0] - w[0]); if (d < bd) { bd = d; bx = q; } }
      if (bx) { p[0] = bx[0]; info.guides.push([[bx[0], bx[1]], [bx[0], p[1]]]); }
    }
    if (!lockY) {
      let bd = tolW * 0.8, by = null;
      for (const q of verts) { const d = Math.abs(q[1] - w[1]); if (d < bd) { bd = d; by = q; } }
      if (by) { p[1] = by[1]; info.guides.push([[by[0], by[1]], [p[0], by[1]]]); }
    }
    info.kind = 'grid';
    state.snapInfo = info;
    return p;
  }

  // ---------------------------------------------------------------------------
  // Rendering — canvas
  // ---------------------------------------------------------------------------
  function ptsAttr(pts) { return pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' '); }
  function scrPts(pts) { return pts.map(p => { const s = w2s(p); return s[0].toFixed(1) + ',' + s[1].toFixed(1); }).join(' '); }
  function labelPoint(poly) {
    const c = G.centroid(poly);
    if (G.pointInPoly(c, poly)) return c;
    const cells = G.decompose([G.signedArea(poly) < 0 ? poly.slice().reverse() : poly]);
    let best = null, ba = 0;
    for (const cell of cells) { const a = G.absArea(cell); if (a > ba) { ba = a; best = cell; } }
    return best ? G.centroid(best) : c;
  }

  function render() {
    const rect = svg.getBoundingClientRect();
    const W = rect.width, H = rect.height, v = state.view;
    const P = project();
    const out = [];
    out.push(`<defs>
      <pattern id="hatch" patternUnits="userSpaceOnUse" width="120" height="120" patternTransform="rotate(45)">
        <rect width="120" height="120" fill="#eef0f3"/><line x1="0" y1="0" x2="0" y2="120" stroke="#b6bcc7" stroke-width="18"/>
      </pattern></defs>`);
    out.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#fbfbfc"/>`);
    out.push(`<g id="world" transform="translate(${(-v.x * v.s).toFixed(2)},${(-v.y * v.s).toFixed(2)}) scale(${v.s})">`);

    // background image
    const bg = P.background;
    if (bg && state.layers.bg) {
      out.push(`<image href="${bg.dataUrl}" x="${bg.x}" y="${bg.y}" width="${bg.w * bg.mmPerPx}" height="${bg.h * bg.mmPerPx}" opacity="${bg.opacity == null ? 0.5 : bg.opacity}" preserveAspectRatio="none" style="pointer-events:none"/>`);
    }
    // grid
    const w0 = s2w([0, 0]), w1 = s2w([W, H]);
    let gs = S().gridSize || 100;
    while (gs * v.s < 7) gs *= 10;
    const lines = [];
    const major = gs * 10;
    for (let x = Math.floor(w0[0] / gs) * gs; x <= w1[0]; x += gs) {
      const isMaj = Math.abs(x % major) < 1e-6 || Math.abs(Math.abs(x % major) - major) < 1e-6;
      lines.push(`<line x1="${x}" y1="${w0[1]}" x2="${x}" y2="${w1[1]}" stroke="${isMaj ? '#dfe3ea' : '#eef0f4'}" vector-effect="non-scaling-stroke"/>`);
    }
    for (let y = Math.floor(w0[1] / gs) * gs; y <= w1[1]; y += gs) {
      const isMaj = Math.abs(y % major) < 1e-6 || Math.abs(Math.abs(y % major) - major) < 1e-6;
      lines.push(`<line x1="${w0[0]}" y1="${y}" x2="${w1[0]}" y2="${y}" stroke="${isMaj ? '#dfe3ea' : '#eef0f4'}" vector-effect="non-scaling-stroke"/>`);
    }
    out.push(`<g style="pointer-events:none">${lines.join('')}</g>`);

    // rooms
    for (const r of P.rooms) {
      const sel = state.sel && state.sel.kind === 'room' && state.sel.id === r.id;
      out.push(`<polygon class="room-shape${sel ? ' selected' : ''}" data-kind="room" data-id="${r.id}" points="${ptsAttr(r.points)}" stroke-width="${sel ? 2.5 : 1.6}" vector-effect="non-scaling-stroke"/>`);
    }
    for (const o of P.obstacles) {
      const sel = state.sel && state.sel.kind === 'obstacle' && state.sel.id === o.id;
      out.push(`<polygon class="obstacle-shape${sel ? ' selected' : ''}" data-kind="obstacle" data-id="${o.id}" points="${ptsAttr(o.points)}" stroke-width="${sel ? 2.2 : 1}" vector-effect="non-scaling-stroke"/>`);
    }

    // computed layout
    const res = state.result;
    if (res) {
      if (state.layers.cells) {
        for (const r of res.rooms) for (const c of (r.cells || [])) out.push(`<polygon points="${ptsAttr(c)}" fill="none" stroke="#9aa3b1" stroke-dasharray="4 4" vector-effect="non-scaling-stroke" style="pointer-events:none"/>`);
      }
      if (state.layers.corridors && res.corridors) {
        for (const k of res.corridors) out.push(`<polygon points="${ptsAttr(k)}" fill="rgba(240,180,0,.16)" stroke="#e0a000" stroke-dasharray="5 4" vector-effect="non-scaling-stroke" style="pointer-events:none"/>`);
      }
      res.circuits.forEach((c, i) => {
        const col = circuitColor(c, i);
        const hl = state.hlCircuit === c.id;
        const sw = hl ? 3.2 : 1.5;
        const flow = state.colorMode === 'flow';
        if (state.layers.pipes) {
          for (const sg of c.segments) {
            if (flow && sg.kind === 'pattern') {
              const k = sg.supplyCount;
              out.push(`<polyline points="${ptsAttr(sg.pts.slice(0, k))}" fill="none" stroke="${SUPPLY}" stroke-width="${sw}" stroke-linejoin="round" vector-effect="non-scaling-stroke" style="pointer-events:none"/>`);
              out.push(`<polyline points="${ptsAttr(sg.pts.slice(k - 1))}" fill="none" stroke="${RETURN}" stroke-width="${sw}" stroke-linejoin="round" vector-effect="non-scaling-stroke" style="pointer-events:none"/>`);
            } else {
              out.push(`<polyline points="${ptsAttr(sg.pts)}" fill="none" stroke="${flow ? LINK : col}" stroke-width="${sw}" stroke-linejoin="round" vector-effect="non-scaling-stroke" style="pointer-events:none"/>`);
            }
          }
        }
        if (state.layers.feeders && c.feedSupplyPts && c.feedSupplyPts.length) {
          out.push(`<polyline points="${ptsAttr(c.feedSupplyPts)}" fill="none" stroke="${flow ? SUPPLY : col}" stroke-width="${sw}" stroke-linejoin="round" vector-effect="non-scaling-stroke" style="pointer-events:none"/>`);
          out.push(`<polyline points="${ptsAttr(c.feedReturnPts)}" fill="none" stroke="${flow ? RETURN : col}" stroke-width="${sw}" stroke-linejoin="round" stroke-opacity="${flow ? 1 : 0.55}" vector-effect="non-scaling-stroke" style="pointer-events:none"/>`);
        }
      });
    }

    // manifolds (drawn across their outlet direction)
    for (const m of P.manifolds) {
      const sel = state.sel && state.sel.kind === 'manifold' && state.sel.id === m.id;
      const mr = res && res.manifolds.find(x => x.manifold.id === m.id);
      const lines = mr ? Math.max(mr.lines || 0, 4) : 8;
      const pitch = mr ? mr.pitch : 75;
      const wmm = Math.max(300, lines * pitch + 100);
      const d = mr && mr.rootInfo ? mr.rootInfo.dir : [0, 1];
      const vertical = d[0] !== 0; // outlet left/right -> manifold bar along y
      const w = vertical ? 140 : wmm, h = vertical ? wmm : 140;
      out.push(`<g class="manifold-shape" data-kind="manifold" data-id="${m.id}">
        <rect x="${m.x - w / 2}" y="${m.y - h / 2}" width="${w}" height="${h}" rx="20" fill="${sel ? '#fde9e4' : '#fff'}" stroke="${sel ? '#d2492a' : '#263142'}" stroke-width="2" vector-effect="non-scaling-stroke" data-kind="manifold" data-id="${m.id}"/>
        ${vertical
          ? `<line x1="${m.x - 35}" y1="${m.y - h / 2 + 30}" x2="${m.x - 35}" y2="${m.y + h / 2 - 30}" stroke="${SUPPLY}" stroke-width="2.5" vector-effect="non-scaling-stroke" style="pointer-events:none"/><line x1="${m.x + 35}" y1="${m.y - h / 2 + 30}" x2="${m.x + 35}" y2="${m.y + h / 2 - 30}" stroke="${RETURN}" stroke-width="2.5" vector-effect="non-scaling-stroke" style="pointer-events:none"/>`
          : `<line x1="${m.x - w / 2 + 30}" y1="${m.y - 35}" x2="${m.x + w / 2 - 30}" y2="${m.y - 35}" stroke="${SUPPLY}" stroke-width="2.5" vector-effect="non-scaling-stroke" style="pointer-events:none"/><line x1="${m.x - w / 2 + 30}" y1="${m.y + 35}" x2="${m.x + w / 2 - 30}" y2="${m.y + 35}" stroke="${RETURN}" stroke-width="2.5" vector-effect="non-scaling-stroke" style="pointer-events:none"/>`}
      </g>`);
    }
    // single-layer conflicts
    if (res && res.violations) for (const v of res.violations) {
      out.push(`<circle cx="${v.pt[0]}" cy="${v.pt[1]}" r="${Math.max(60, 9 / state.view.s)}" fill="rgba(198,47,47,.15)" stroke="#c62f2f" stroke-width="2.5" vector-effect="non-scaling-stroke" style="pointer-events:none"/>`);
    }
    out.push('</g>');

    // ---------- screen-space labels
    const lbl = [];
    for (const r of P.rooms) {
      const lp = w2s(labelPoint(r.points));
      const area = G.absArea(r.points) / 1e6;
      lbl.push(`<text class="lbl title" x="${lp[0]}" y="${lp[1] - 6}" text-anchor="middle">${esc(r.name)}</text>`);
      const rr = res && res.rooms.find(x => x.room.id === r.id);
      const sub = r.type === 'passage' ? `${fmt(area, 1)} m² · feeder zone` : rr ? `${fmt(area, 1)} m² · ${fmt(rr.thermal.ti, 0)} °C · ${rr.T / 10} cm · ${rr.circuits.length} circ.` : `${fmt(area, 1)} m²`;
      lbl.push(`<text class="lbl small" x="${lp[0]}" y="${lp[1] + 9}" text-anchor="middle">${esc(sub)}</text>`);
    }
    for (const o of P.obstacles) {
      const lp = w2s(G.centroid(o.points));
      if (o.label) lbl.push(`<text class="lbl small" x="${lp[0]}" y="${lp[1] + 4}" text-anchor="middle">${esc(o.label)}</text>`);
    }
    if (res && state.layers.pipes) {
      res.circuits.forEach((c, i) => {
        const sp = w2s(c.inPt);
        lbl.push(`<text class="lbl circ" x="${sp[0] + 5}" y="${sp[1] - 5}" fill="${c.unconnected ? '#c62f2f' : state.colorMode === 'flow' ? '#263142' : circuitColor(c, i)}">${esc(c.id)}${c.unconnected ? ' ✕' : ''}</text>`);
      });
    }
    for (const m of P.manifolds) {
      const sp = w2s([m.x, m.y + 60]);
      const mr = res && res.manifolds.find(x => x.manifold.id === m.id);
      lbl.push(`<text class="lbl title" x="${sp[0]}" y="${sp[1] + 30}" text-anchor="middle">${esc(m.name)}${mr ? ` · ${mr.ports} circ.` : ''}</text>`);
    }
    // dimensions of the selected shape
    const selObj = selected();
    if (state.layers.dims && selObj && selObj.points) lbl.push(dimLabels(selObj.points));
    // vertex & edge handles
    if (selObj && selObj.points && state.tool === 'select') {
      const pts = selObj.points;
      pts.forEach((p, i) => {
        const q = pts[(i + 1) % pts.length];
        const m = w2s([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]);
        lbl.push(`<rect class="handle" data-kind="edge" data-vi="${i}" x="${m[0] - 4}" y="${m[1] - 4}" width="8" height="8" transform="rotate(45 ${m[0]} ${m[1]})" style="pointer-events:all;opacity:.8"/>`);
      });
      pts.forEach((p, i) => {
        const s = w2s(p);
        lbl.push(`<circle class="handle${state.selVertex === i ? ' active' : ''}" data-kind="vertex" data-vi="${i}" cx="${s[0]}" cy="${s[1]}" r="5.5" stroke-width="2" style="pointer-events:all"/>`);
      });
    }
    out.push(`<g>${lbl.join('')}</g>`);
    out.push('<g id="overlay" style="pointer-events:none"></g>');
    svg.innerHTML = out.join('');
    renderOverlay();
    $('#statusZoom').textContent = `1 m = ${(1000 * state.view.s).toFixed(0)} px`;
  }

  function dimLabels(pts) {
    const parts = [];
    const ccwSign = G.signedArea(pts) > 0 ? 1 : -1;
    pts.forEach((p, i) => {
      const q = pts[(i + 1) % pts.length];
      const L = G.dist(p, q);
      if (L < 1) return;
      const m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
      const e = [(q[0] - p[0]) / L, (q[1] - p[1]) / L];
      const nOut = [e[1] * ccwSign, -e[0] * ccwSign];
      const sp = w2s(m);
      const x = sp[0] + nOut[0] * 14, y = sp[1] + nOut[1] * 14 + 4;
      parts.push(`<text class="lbl dim" x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle">${fmt(L / 10, L % 10 ? 1 : 0)}</text>`);
    });
    return parts.join('');
  }

  function renderOverlay() {
    const ov = $('#overlay');
    if (!ov) return;
    const o = [];
    const cur = state.cursor;
    if (state.snapInfo && state.snapInfo.guides && (state.drawing || state.rectDrag || state.tool === 'room' || state.tool === 'rect' || state.tool === 'obstacle' || (state.drag && state.drag.type !== 'pan'))) {
      for (const g of state.snapInfo.guides) o.push(`<polyline points="${scrPts(g)}" stroke="#2a6fd2" stroke-dasharray="3 3" fill="none"/>`);
    }
    if (state.drawing) {
      const pts = state.drawing.points;
      if (pts.length) {
        o.push(`<polyline points="${scrPts(pts.concat([cur]))}" fill="none" stroke="#d2492a" stroke-width="2"/>`);
        if (pts.length >= 2) o.push(`<polyline points="${scrPts([cur, pts[0]])}" fill="none" stroke="#d2492a" stroke-dasharray="4 4"/>`);
        pts.forEach((p, i) => { const s = w2s(p); o.push(`<circle cx="${s[0]}" cy="${s[1]}" r="${i === 0 ? 6 : 3.5}" fill="${i === 0 ? '#fff' : '#d2492a'}" stroke="#d2492a" stroke-width="2"/>`); });
        const last = pts[pts.length - 1];
        const L = G.dist(last, cur);
        const sp = w2s([(last[0] + cur[0]) / 2, (last[1] + cur[1]) / 2]);
        o.push(`<text class="lbl dim" x="${sp[0]}" y="${sp[1] - 8}" text-anchor="middle">${fmt(L / 10, 0)} cm</text>`);
        if (pts.length >= 2) o.push(dimLabels(pts.concat([cur])).replace(/class="lbl dim"/g, 'class="lbl dim" opacity="0.7"'));
      }
    }
    if (state.rectDrag) {
      const a = state.rectDrag.a, b = state.rectDrag.b;
      const pts = [a, [b[0], a[1]], b, [a[0], b[1]]];
      o.push(`<polygon points="${scrPts(pts)}" fill="rgba(210,73,42,.08)" stroke="#d2492a" stroke-width="2"/>`);
      const w = Math.abs(b[0] - a[0]) / 10, h = Math.abs(b[1] - a[1]) / 10;
      const sp = w2s([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
      o.push(`<text class="lbl dim" x="${sp[0]}" y="${sp[1]}" text-anchor="middle">${fmt(w, 0)} × ${fmt(h, 0)} cm</text>`);
    }
    for (const st of [state.measure, state.calib]) {
      if (!st || !st.pts.length) continue;
      const pts = st.pts.length === 1 ? [st.pts[0], cur] : st.pts;
      o.push(`<polyline points="${scrPts(pts)}" fill="none" stroke="${st === state.calib ? '#8a4fbf' : '#2a6fd2'}" stroke-width="2"/>`);
      const L = G.dist(pts[0], pts[1]);
      const sp = w2s([(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2]);
      o.push(`<text class="lbl dim" x="${sp[0]}" y="${sp[1] - 8}" text-anchor="middle">${fmt(L / 10, 1)} cm</text>`);
    }
    if (['room', 'rect', 'obstacle', 'manifold', 'measure', 'calibrate'].includes(state.tool)) {
      const s = w2s(cur);
      const vk = state.snapInfo && state.snapInfo.kind === 'vertex';
      o.push(`<g style="pointer-events:none"><line x1="${s[0] - 9}" y1="${s[1]}" x2="${s[0] + 9}" y2="${s[1]}" stroke="${vk ? '#1f8a4c' : '#263142'}"/><line x1="${s[0]}" y1="${s[1] - 9}" x2="${s[0]}" y2="${s[1] + 9}" stroke="${vk ? '#1f8a4c' : '#263142'}"/>${vk ? `<rect x="${s[0] - 6}" y="${s[1] - 6}" width="12" height="12" fill="none" stroke="#1f8a4c" stroke-width="2"/>` : ''}</g>`);
    }
    ov.innerHTML = o.join('');
    const li = $('#lengthInput');
    if (state.drawing && state.drawing.points.length) {
      li.classList.remove('hidden');
      li.textContent = state.typed ? `Length: ${state.typed}${/m$/i.test(state.typed) ? '' : ' cm'}  ↵` : 'Type a length (cm, or 2.5m) + Enter · Enter on empty = close · Esc = cancel';
    } else li.classList.add('hidden');
  }

  // ---------------------------------------------------------------------------
  // Tool handling
  // ---------------------------------------------------------------------------
  const HINTS = {
    select: 'Click a room, unheated zone or manifold to edit it. Drag vertices (●) or edges (◆). Double-click an edge to add a vertex. Del removes the vertex/shape.',
    pan: 'Drag to pan. Mouse wheel to zoom.',
    room: 'Click the corners of the room (orthogonal: hold Shift for free angles, Alt to disable grid). Type a length + Enter. Click the first point or press Enter to close.',
    rect: 'Drag a rectangle to create a room.',
    obstacle: 'Drag a rectangle over an unheated zone (kitchen units, bathtub, shower tray, island, wardrobe…). Pipes keep the clearance around it.',
    manifold: 'Click to place a manifold.',
    measure: 'Click two points to measure.',
    calibrate: 'Click two points of a known distance on the plan image, then enter the real distance.'
  };
  function setTool(t) {
    if (t === 'calibrate' && !project().background) { toast('Load a plan image first (Plan image button).'); return; }
    state.tool = t;
    state.drawing = null; state.rectDrag = null; state.typed = '';
    if (t !== 'measure') state.measure = null;
    state.calib = t === 'calibrate' ? { pts: [] } : null;
    $$('.tool').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
    $('#statusHint').textContent = HINTS[t] || '';
    svg.style.cursor = t === 'pan' ? 'grab' : (t === 'select' ? 'default' : 'crosshair');
    render();
  }

  function finishRoomDrawing() {
    const pts = state.drawing.points;
    const kind = state.drawing.kind;
    if (pts.length < 3) { toast('A room needs at least 3 points.'); return; }
    const poly = pts.slice();
    if (G.isSelfIntersecting(poly)) { toast('The outline crosses itself: fix the last points (Backspace removes the last point).'); return; }
    const a = G.absArea(poly);
    if (a < 0.25e6) { toast('Area too small (< 0.25 m²).'); return; }
    pushHistory();
    if (kind === 'obstacle') addObstacle(poly); else addRoom(poly);
    state.drawing = null; state.typed = '';
    changed(); render(); renderPanels();
  }
  function addRoom(poly) {
    const n = project().rooms.length + 1;
    const areaM2 = G.absArea(poly) / 1e6;
    const r = {
      id: uid(), name: `Room ${n}`, type: 'living', thetaI: 20,
      heatLoss: Math.round(areaM2 * 50), heatLossEstimated: true,
      spacing: '', pattern: 'spiral', covering: 'tile', coveringR: 0.1,
      circuits: '', manifoldId: '', excludeFromDesign: false,
      points: poly.map(p => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10])
    };
    project().rooms.push(r);
    state.sel = { kind: 'room', id: r.id }; state.selVertex = null;
    showTab('selection');
    return r;
  }
  function addObstacle(poly) {
    const o = { id: uid(), label: 'Unheated zone', points: poly };
    project().obstacles.push(o);
    state.sel = { kind: 'obstacle', id: o.id }; state.selVertex = null;
    showTab('selection');
    return o;
  }
  function addManifold(p) {
    pushHistory();
    const n = project().manifolds.length + 1;
    const m = { id: uid(), name: `M${n}`, x: Math.round(p[0]), y: Math.round(p[1]) };
    project().manifolds.push(m);
    state.sel = { kind: 'manifold', id: m.id };
    changed(); render(); renderPanels(); showTab('selection');
  }
  function deleteSelection() {
    const obj = selected();
    if (!obj) return;
    pushHistory();
    if (obj.points && state.selVertex != null && obj.points.length > 3) {
      obj.points.splice(state.selVertex, 1);
      state.selVertex = null;
    } else {
      const k = state.sel.kind;
      const list = k === 'room' ? project().rooms : k === 'obstacle' ? project().obstacles : project().manifolds;
      list.splice(list.indexOf(obj), 1);
      if (k === 'manifold') for (const r of project().rooms) if (r.manifoldId === obj.id) r.manifoldId = '';
      state.sel = null; state.selVertex = null;
    }
    changed(); render(); renderPanels();
  }
  function parseTypedLength(str) {
    const s = str.trim().toLowerCase().replace(',', '.');
    if (!s) return null;
    if (s.endsWith('mm')) return parseFloat(s);
    if (s.endsWith('m')) return parseFloat(s) * 1000;
    return parseFloat(s) * 10; // cm
  }
  function applyTypedLength(shift) {
    const pts = state.drawing.points;
    const L = parseTypedLength(state.typed);
    state.typed = '';
    if (!(L > 0)) { renderOverlay(); return; }
    const last = pts[pts.length - 1];
    let d = [state.cursor[0] - last[0], state.cursor[1] - last[1]];
    if (!shift) d = Math.abs(d[0]) >= Math.abs(d[1]) ? [Math.sign(d[0]) || 1, 0] : [0, Math.sign(d[1]) || 1];
    const l = Math.hypot(d[0], d[1]) || 1;
    pts.push([last[0] + d[0] / l * L, last[1] + d[1] / l * L]);
    renderOverlay();
  }

  // ---------------------------------------------------------------------------
  // Pointer events
  // ---------------------------------------------------------------------------
  svg.addEventListener('pointerdown', (e) => {
    svg.setPointerCapture(e.pointerId);
    const sp = evPoint(e);
    state.pointers.set(e.pointerId, sp);
    if (state.pointers.size === 2) {
      const [a, b] = Array.from(state.pointers.values());
      state.drag = { type: 'pinch', d0: Math.hypot(a[0] - b[0], a[1] - b[1]), s0: state.view.s, mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
      return;
    }
    const w = s2w(sp);
    if (e.button === 1 || state.spaceDown || state.tool === 'pan' || (e.button === 0 && e.pointerType !== 'mouse' && state.tool === 'select' && !e.target.dataset.kind)) {
      state.drag = { type: 'pan', sp, vx: state.view.x, vy: state.view.y };
      svg.style.cursor = 'grabbing';
      return;
    }
    if (e.button !== 0) return;
    const t = e.target, kind = t.dataset.kind;
    switch (state.tool) {
      case 'select': {
        if ((kind === 'vertex' || kind === 'edge') && selected()) {
          const obj = selected();
          state.drag = { type: kind, vi: Number(t.dataset.vi), snap: snapshot(), orig: clone(obj.points), start: w, moved: false };
          if (kind === 'vertex') state.selVertex = Number(t.dataset.vi);
          render();
          return;
        }
        if (kind === 'room' || kind === 'obstacle' || kind === 'manifold') {
          const id = t.dataset.id || (t.closest('[data-id]') && t.closest('[data-id]').dataset.id);
          state.sel = { kind, id }; state.selVertex = null;
          const obj = selected();
          state.drag = { type: 'move', snap: snapshot(), orig: clone(obj.points || [obj.x, obj.y]), start: w, moved: false };
          render(); renderPanels(); showTab('selection');
          return;
        }
        state.sel = null; state.selVertex = null;
        state.drag = { type: 'pan', sp, vx: state.view.x, vy: state.view.y };
        render(); renderPanels();
        return;
      }
      case 'room': {
        if (!state.drawing) state.drawing = { kind: 'room', points: [] };
        const pts = state.drawing.points;
        const p = snap(w, { from: pts[pts.length - 1], noOrtho: e.shiftKey, free: e.altKey, extra: pts });
        if (pts.length >= 3 && G.dist(p, pts[0]) < 12 / state.view.s) { finishRoomDrawing(); return; }
        if (pts.length && G.dist(p, pts[pts.length - 1]) < 1) return;
        pts.push(p);
        renderOverlay();
        return;
      }
      case 'rect':
      case 'obstacle': {
        const p = snap(w, { free: e.altKey });
        state.rectDrag = { kind: state.tool === 'rect' ? 'room' : 'obstacle', a: p, b: p };
        renderOverlay();
        return;
      }
      case 'manifold': addManifold(snap(w, { free: e.altKey })); return;
      case 'measure': {
        const p = snap(w, { free: e.altKey });
        if (!state.measure || state.measure.pts.length >= 2) state.measure = { pts: [p] };
        else state.measure.pts.push(p);
        if (state.measure.pts.length === 2) $('#statusHint').textContent = `Distance: ${fmt(G.dist(state.measure.pts[0], state.measure.pts[1]) / 10, 1)} cm`;
        renderOverlay();
        return;
      }
      case 'calibrate': {
        const p = snap(w, { free: true, noVertex: true });
        state.calib.pts.push(p);
        if (state.calib.pts.length === 2) askCalibration();
        renderOverlay();
        return;
      }
    }
  });

  svg.addEventListener('pointermove', (e) => {
    const sp = evPoint(e);
    if (state.pointers.has(e.pointerId)) state.pointers.set(e.pointerId, sp);
    const w = s2w(sp);
    const d = state.drag;
    if (d && d.type === 'pinch' && state.pointers.size === 2) {
      const [a, b] = Array.from(state.pointers.values());
      const dd = Math.hypot(a[0] - b[0], a[1] - b[1]);
      const factor = (d.s0 * dd / d.d0) / state.view.s;
      zoomAt(d.mid, factor);
      return;
    }
    if (d && d.type === 'pan') {
      state.view.x = d.vx - (sp[0] - d.sp[0]) / state.view.s;
      state.view.y = d.vy - (sp[1] - d.sp[1]) / state.view.s;
      render();
      return;
    }
    let p;
    if (state.tool === 'room' && state.drawing) {
      const pts = state.drawing.points;
      p = snap(w, { from: pts[pts.length - 1], noOrtho: e.shiftKey, free: e.altKey, extra: pts });
    } else if (d && (d.type === 'vertex' || d.type === 'edge' || d.type === 'move')) {
      p = snap(w, { free: e.altKey, excludeId: state.sel && state.sel.id, noVertex: d.type !== 'vertex' });
    } else if (state.tool === 'calibrate') {
      p = w; state.snapInfo = null;
    } else {
      p = snap(w, { free: e.altKey });
    }
    state.cursor = p;
    $('#statusCoords').textContent = `x ${fmt(p[0] / 1000, 2)} m · y ${fmt(p[1] / 1000, 2)} m`;
    if (state.rectDrag) { state.rectDrag.b = p; renderOverlay(); return; }
    if (d && (d.type === 'vertex' || d.type === 'edge' || d.type === 'move')) {
      const obj = selected();
      if (!obj) return;
      if (d.type === 'vertex') {
        obj.points[d.vi] = p;
      } else if (d.type === 'edge') {
        const i = d.vi, j = (i + 1) % d.orig.length;
        const a = d.orig[i], b = d.orig[j];
        const L = G.dist(a, b) || 1;
        const nrm = [-(b[1] - a[1]) / L, (b[0] - a[0]) / L];
        const g = S().snapSize || 50;
        let off = (p[0] - d.start[0]) * nrm[0] + (p[1] - d.start[1]) * nrm[1];
        if (!e.altKey) off = Math.round(off / g) * g;
        obj.points = clone(d.orig);
        obj.points[i] = [a[0] + nrm[0] * off, a[1] + nrm[1] * off];
        obj.points[j] = [b[0] + nrm[0] * off, b[1] + nrm[1] * off];
      } else {
        const g = S().snapSize || 50;
        let dx = w[0] - d.start[0], dy = w[1] - d.start[1];
        if (!e.altKey) { dx = Math.round(dx / g) * g; dy = Math.round(dy / g) * g; }
        if (obj.points) obj.points = d.orig.map(q => [q[0] + dx, q[1] + dy]);
        else { obj.x = d.orig[0] + dx; obj.y = d.orig[1] + dy; }
      }
      d.moved = true;
      render();
      scheduleCompute(250);
      return;
    }
    renderOverlay();
  });

  function endPointer(e) {
    state.pointers.delete(e.pointerId);
    const d = state.drag;
    if (state.rectDrag) {
      const { a, b, kind } = state.rectDrag;
      state.rectDrag = null;
      if (Math.abs(b[0] - a[0]) >= 100 && Math.abs(b[1] - a[1]) >= 100) {
        const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
        const poly = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        pushHistory();
        if (kind === 'room') addRoom(poly); else addObstacle(poly);
        changed(); renderPanels();
      }
      render();
    }
    if (d) {
      if ((d.type === 'vertex' || d.type === 'edge' || d.type === 'move') && d.moved) {
        pushHistory(d.snap);
        changed(); renderPanels();
      }
      if (d.type === 'pinch' && state.pointers.size < 2) state.drag = null;
      if (d.type !== 'pinch') state.drag = null;
      svg.style.cursor = state.tool === 'pan' ? 'grab' : (state.tool === 'select' ? 'default' : 'crosshair');
    }
  }
  svg.addEventListener('pointerup', endPointer);
  svg.addEventListener('pointercancel', endPointer);

  svg.addEventListener('dblclick', (e) => {
    if (state.tool === 'room' && state.drawing) {
      // the second click of the double-click already added a duplicate point: remove it
      const pts = state.drawing.points;
      if (pts.length > 3 && G.dist(pts[pts.length - 1], pts[pts.length - 2]) < 1) pts.pop();
      finishRoomDrawing();
      return;
    }
    if (state.tool !== 'select') return;
    const obj = selected();
    if (!obj || !obj.points) return;
    const w = s2w(evPoint(e));
    let best = -1, bd = 12 / state.view.s, bp = null;
    obj.points.forEach((p, i) => {
      const q = obj.points[(i + 1) % obj.points.length];
      const ab = [q[0] - p[0], q[1] - p[1]], L2 = ab[0] * ab[0] + ab[1] * ab[1];
      let t = L2 ? ((w[0] - p[0]) * ab[0] + (w[1] - p[1]) * ab[1]) / L2 : 0;
      t = Math.max(0.05, Math.min(0.95, t));
      const pr = [p[0] + ab[0] * t, p[1] + ab[1] * t];
      const dd = G.dist(pr, w);
      if (dd < bd) { bd = dd; best = i; bp = pr; }
    });
    if (best >= 0) {
      pushHistory();
      const g = S().snapSize || 50;
      const p = obj.points[best], q = obj.points[(best + 1) % obj.points.length];
      if (Math.abs(p[0] - q[0]) < 1e-6) bp = [p[0], Math.round(bp[1] / g) * g];
      else if (Math.abs(p[1] - q[1]) < 1e-6) bp = [Math.round(bp[0] / g) * g, p[1]];
      obj.points.splice(best + 1, 0, bp);
      state.selVertex = best + 1;
      changed(); render();
    }
  });

  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomAt(evPoint(e), Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });

  window.addEventListener('resize', () => render());

  // ---------------------------------------------------------------------------
  // Keyboard
  // ---------------------------------------------------------------------------
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    const inField = ['INPUT', 'SELECT', 'TEXTAREA'].includes(tag);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveProject(true); return; }
    if (inField) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if (e.key === ' ') { state.spaceDown = true; svg.style.cursor = 'grab'; e.preventDefault(); return; }
    if (state.drawing) {
      if (/^[0-9.,]$/.test(e.key) || (e.key.toLowerCase() === 'm' && state.typed)) { state.typed += e.key; renderOverlay(); e.preventDefault(); return; }
      if (e.key === 'Backspace') {
        if (state.typed) state.typed = state.typed.slice(0, -1);
        else state.drawing.points.pop();
        if (!state.drawing.points.length) state.drawing = null;
        renderOverlay(); e.preventDefault(); return;
      }
      if (e.key === 'Enter') { if (state.typed) applyTypedLength(e.shiftKey); else finishRoomDrawing(); e.preventDefault(); return; }
      if (e.key === 'Escape') { if (state.typed) state.typed = ''; else state.drawing = null; renderOverlay(); return; }
    }
    if (e.key === 'Escape') {
      state.rectDrag = null; state.measure = null;
      if (state.tool !== 'select') setTool('select'); else { state.sel = null; state.selVertex = null; render(); renderPanels(); }
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') { deleteSelection(); e.preventDefault(); return; }
    const k = e.key.toLowerCase();
    if (k === 'v') setTool('select');
    else if (k === 'h') setTool('pan');
    else if (k === 'r') setTool(e.shiftKey ? 'rect' : 'room');
    else if (k === 'o') setTool('obstacle');
    else if (k === 'm') setTool('manifold');
    else if (k === 'd') setTool('measure');
    else if (k === 'c') setTool('calibrate');
    else if (k === 'f') fitView();
  });
  document.addEventListener('keyup', (e) => { if (e.key === ' ') { state.spaceDown = false; svg.style.cursor = state.tool === 'pan' ? 'grab' : (state.tool === 'select' ? 'default' : 'crosshair'); } });

  // ---------------------------------------------------------------------------
  // Panels
  // ---------------------------------------------------------------------------
  function showTab(name) {
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
    $$('.tab-body').forEach(b => b.classList.toggle('hidden', b.id !== 'tab-' + name));
  }
  $$('.tab').forEach(t => t.addEventListener('click', () => showTab(t.dataset.tab)));

  function field(label, ctl, unit, hint) {
    return `<div class="field"><label>${label}</label><div class="ctl">${ctl}${unit ? `<span class="unit">${unit}</span>` : ''}</div></div>${hint ? `<div class="hint">${hint}</div>` : ''}`;
  }
  function num(bind, value, step, min, max) {
    return `<input type="number" data-bind="${bind}" data-type="num" value="${value == null ? '' : value}" step="${step || 'any'}"${min != null ? ` min="${min}"` : ''}${max != null ? ` max="${max}"` : ''}>`;
  }
  function txt(bind, value) { return `<input type="text" data-bind="${bind}" data-type="text" value="${esc(value)}">`; }
  function sel(bind, value, options, type) {
    return `<select data-bind="${bind}" data-type="${type || 'text'}">${options.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(value) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  }
  function chk(bind, value) { return `<input type="checkbox" data-bind="${bind}" data-type="bool"${value ? ' checked' : ''}>`; }

  function renderPanels() {
    renderSelection();
    renderProjectTab();
    renderResults();
    renderChecks();
    renderMaterials();
    $('#projectName').value = project().name;
  }

  function renderSelection() {
    const el = $('#tab-selection');
    const obj = selected();
    const res = state.result;
    if (!obj) {
      el.innerHTML = `<h3>Nothing selected</h3>
        <p class="hint">Draw rooms with the <b>Room</b> or <b>Rect room</b> tools, mark unheated zones (kitchen units, bathtub, shower tray, wardrobe…) with <b>Unheated</b>, and place at least one <b>Manifold</b>. The layout and the EN 1264 sizing are recomputed live.</p>
        <div class="btn-row"><button class="btn" data-action="example">Load the example project</button></div>
        ${res ? `<h3>Rooms</h3><table class="grid"><tr><th>Room</th><th>m²</th><th>W</th><th>Circ.</th></tr>${res.rooms.map(r => `<tr data-select-room="${r.room.id}"><td>${esc(r.room.name)}</td><td>${fmt(G.absArea(r.room.points) / 1e6, 1)}</td><td>${fmt(r.thermal.phi, 0)}</td><td>${r.circuits.length}</td></tr>`).join('')}</table>` : ''}`;
      return;
    }
    const k = state.sel.kind;
    if (k === 'room') {
      const r = obj;
      const rr = res && res.rooms.find(x => x.room.id === r.id);
      const sp = r.spacing === '' || r.spacing == null ? '' : String(r.spacing);
      const spacingOpts = [['', `Project default (${S().defaultSpacing / 10} cm)`], ['auto', 'Auto (target supply temp.)'], ['100', '10 cm'], ['125', '12.5 cm'], ['150', '15 cm'], ['200', '20 cm'], ['250', '25 cm'], ['300', '30 cm']];
      if (sp && !spacingOpts.find(o => o[0] === sp)) spacingOpts.push([sp, `${Number(sp) / 10} cm`]);
      const manOpts = [['', 'Nearest manifold']].concat(project().manifolds.map(m => [m.id, m.name]));
      const area = G.absArea(r.points) / 1e6;
      el.innerHTML = `
        <h3>Room</h3>
        ${field('Name', txt('r:name', r.name))}
        ${field('Type', sel('r:type', r.type, Object.entries(E.ROOM_TYPES).map(([k2, v]) => [k2, v.label])))}
        ${field('Design indoor temp. θi', num('r:thetaI', r.thetaI, 0.5, 5, 30), '°C')}
        ${field('Heat loss Φ', num('r:heatLoss', r.heatLoss, 10, 0), 'W', r.heatLossEstimated ? '⚠ Placeholder (50 W/m²) — enter the value from your heat-loss calculation (EN 12831).' : 'From the heat-loss calculation (EN 12831).')}
        <h3>Laying</h3>
        ${field('Spacing', sel('r:spacing', sp, spacingOpts))}
        ${field('Custom spacing', num('r:spacingCustom', '', 5, 50, 375), 'mm', 'Enter a value to override (50–375 mm, EN 1264-2 range).')}
        ${field('Pattern', sel('r:pattern', r.pattern || 'spiral', [['spiral', 'Bifilar spiral (snail) — recommended'], ['meander', 'Meander (serpentine)']]))}
        ${field('Floor covering', sel('r:covering', r.covering || 'tile', Object.entries(E.COVERINGS).map(([k2, v]) => [k2, `${v.label}${k2 !== 'custom' ? ` — R ${v.R}` : ''}`])))}
        ${r.covering === 'custom' ? field('Covering R λ,B', num('r:coveringR', r.coveringR, 0.005, 0, 0.3), 'm²K/W') : ''}
        ${field('Number of circuits', num('r:circuits', r.circuits, 1, 1, 30), '', 'Empty = automatic (split to respect max loop length and design pressure drop).')}
        ${field('Manifold', sel('r:manifoldId', r.manifoldId || '', manOpts))}
        ${field('Exclude from supply temp. design', chk('r:excludeFromDesign', r.excludeFromDesign), '', 'EN 1264-3 allows excluding e.g. bathrooms when sizing the supply temperature.')}
        <div class="btn-row"><button class="btn" data-action="estimate-heat">Set Φ = 50 W/m² × area</button><button class="btn danger" data-action="delete">Delete room</button></div>
        <h3>Geometry</h3>
        <div class="kv">
          <span class="k">Gross area</span><span class="v">${fmt(area, 2)} m²</span>
          <span class="k">Perimeter</span><span class="v">${fmt(G.perimeter(r.points) / 1000, 2)} m</span>
          <span class="k">Vertices</span><span class="v">${r.points.length}</span>
          ${rr ? `<span class="k">Free floor (minus unheated zones)</span><span class="v">${fmt(rr.netFloor / 1e6, 2)} m²</span>
          <span class="k">Heated surface A<sub>F</sub></span><span class="v">${fmt(rr.A_F / 1e6, 2)} m²</span>
          <span class="k">Pipe coverage</span><span class="v">${fmt((rr.coverage || 0) * 100, 0)} %</span>` : ''}
        </div>
        ${rr ? roomResultHtml(rr) : ''}`;
    } else if (k === 'obstacle') {
      const o = obj;
      el.innerHTML = `<h3>Unheated zone</h3>
        ${field('Label', txt('o:label', o.label))}
        <div class="kv"><span class="k">Area</span><span class="v">${fmt(G.absArea(o.points) / 1e6, 2)} m²</span></div>
        <p class="hint">Pipes keep the obstacle clearance (NF DTU 65.14: ≥ 5 cm from covered surfaces) around this zone.</p>
        <div class="btn-row"><button class="btn danger" data-action="delete">Delete zone</button></div>`;
    } else if (k === 'manifold') {
      const m = obj;
      const mr = res && res.manifolds.find(x => x.manifold.id === m.id);
      el.innerHTML = `<h3>Manifold</h3>
        ${field('Name', txt('m:name', m.name))}
        ${field('X', num('m:x', m.x, 10), 'mm')}
        ${field('Y', num('m:y', m.y, 10), 'mm')}
        ${field('Outlet direction', sel('m:outlet', m.outlet || 'auto', [['auto', 'Automatic (best layout)'], ['up', 'Up'], ['down', 'Down'], ['left', 'Left'], ['right', 'Right']]), '', mr && mr.rootInfo ? `Pipes leave the manifold ${({ '1,0': 'to the right', '0,1': 'downwards', '-1,0': 'to the left', '0,-1': 'upwards' })[mr.rootInfo.dir.join(',')]}. Place the manifold against a wall; nothing passes behind it.` : 'Place the manifold against a wall, inside or at the edge of a room.')}
        <div class="btn-row"><button class="btn danger" data-action="delete">Delete manifold</button></div>
        ${mr ? `<h3>Circuits (${mr.ports})</h3>
        <div class="kv"><span class="k">Total flow</span><span class="v">${fmt(mr.flowLh, 0)} l/h</span>
        <span class="k">Index circuit Δp</span><span class="v">${fmt(mr.dpIndex, 1)} kPa</span></div>
        <table class="grid" style="margin-top:8px"><tr><th>Port</th><th>Circuit</th><th>m</th><th>l/min</th><th>Δp</th><th>Balance</th></tr>
        ${mr.circuits.map(c => `<tr><td>${c.port}</td><td class="l">${esc(c.label)}</td><td>${fmt(c.length, 1)}</td><td>${fmt(c.flowLmin, 2)}</td><td>${fmt(c.dp, 1)}</td><td>${fmt(c.balance, 1)}</td></tr>`).join('')}</table>
        <p class="hint">Balance = extra pressure drop to set on the circuit valve (kPa) so that all circuits match the index circuit. Set the flowmeters to the l/min values.</p>` : ''}`;
    }
  }

  function roomResultHtml(rr) {
    const t = rr.thermal;
    return `<h3>Sizing (EN 1264)</h3>
      <div class="kv">
        <span class="k">Spacing used</span><span class="v">${rr.T / 10} cm</span>
        <span class="k">K<sub>H</sub></span><span class="v">${fmt(t.KH, 2)} W/m²K</span>
        <span class="k">Required q</span><span class="v">${fmt(t.qDes, 1)} W/m²</span>
        <span class="k">Limit q<sub>G</sub> (θF,max ${t.tFmax} °C)</span><span class="v">${fmt(t.qG, 1)} W/m²</span>
        <span class="k">Floor output q</span><span class="v">${fmt(t.q, 1)} W/m² · ${fmt(t.floorOutput, 0)} W</span>
        <span class="k">Mean surface temp. θF,m</span><span class="v">${fmt(t.tFm, 1)} °C</span>
        <span class="k">Supply / return</span><span class="v">${fmt(t.tv, 1)} / ${fmt(t.tr, 1)} °C</span>
        <span class="k">Temperature drop σ</span><span class="v">${fmt(t.sigma, 1)} K</span>
        <span class="k">Downward loss q<sub>u</sub></span><span class="v">${fmt(t.qu, 1)} W/m²</span>
        <span class="k">Deficit (supplementary heating)</span><span class="v">${fmt(t.deficit, 0)} W</span>
      </div>
      <h3>Circuits</h3>
      <table class="grid"><tr><th>Circuit</th><th>m²</th><th>Length</th><th>l/h</th><th>Δp kPa</th></tr>
      ${rr.circuits.map(c => `<tr data-hl="${c.id}"><td class="l">${esc(c.id)}</td><td>${fmt(c.areaM2, 1)}</td><td>${fmt(c.length, 1)} m</td><td>${fmt(c.flowLh, 0)}</td><td>${fmt(c.dp, 1)}</td></tr>`).join('')}</table>`;
  }

  function renderProjectTab() {
    const s = S();
    const el = $('#tab-project');
    const bg = project().background;
    el.innerHTML = `
      <h3>Standards profile</h3>
      ${field('Profile', sel('s:normProfile', s.normProfile, Object.entries(E.NORM_PROFILES).map(([k, v]) => [k, v.label])), '', s.normProfile === 'FR' ? 'Surface ≤ 28 °C at any point in every room (arrêté du 23/06/1978, art. 35).' : 'EN 1264 limits: 29 °C occupied zone, 33 °C bathroom, 35 °C edge zone.')}
      <h3>Pipe</h3>
      ${field('Pipe', sel('s:pipePreset', s.pipePreset, Object.entries(E.PIPE_PRESETS).map(([k, v]) => [k, v.label])))}
      ${field('Outer diameter', num('s:pipeD', s.pipeD, 1, 8, 32), 'mm')}
      ${field('Wall thickness', num('s:pipeS', s.pipeS, 0.1, 1, 4), 'mm')}
      ${field('Pipe conductivity λR', num('s:pipeLambda', s.pipeLambda, 0.01, 0.1, 1), 'W/mK')}
      ${field('Max loop length', num('s:maxLoopLength', s.maxLoopLength, 5, 20, 200), 'm', 'Manufacturer value; the standard limits the pressure drop.')}
      ${field('Pipe roll length', num('s:rollLength', s.rollLength, 10, 50, 1000), 'm')}
      ${field('Min. bending radius', num('s:minBendFactor', s.minBendFactor, 0.5, 1, 10), '× D')}
      <h3>Layout</h3>
      ${field('Default spacing', num('s:defaultSpacing', s.defaultSpacing, 5, 50, 375), 'mm')}
      ${field('Pipe ↔ wall clearance', num('s:wallClearance', s.wallClearance, 5, 50, 300), 'mm', 'NF DTU 65.14: ≥ 50 mm from the finished wall (pipe outer edge). The first pipe is placed at max(clearance, spacing/2).')}
      ${field('Pipe ↔ unheated zone', num('s:obstacleClearance', s.obstacleClearance, 5, 50, 300), 'mm', 'NF DTU 65.14: ≥ 50 mm from covered surfaces (bathtub, kitchen units…).')}
      ${field('Manifold connection allowance', num('s:manifoldAllowance', s.manifoldAllowance, 0.1, 0, 5), 'm', 'Added to each loop for the vertical connections at the manifold.')}
      ${field('Max circuits per manifold', num('s:maxPortsPerManifold', s.maxPortsPerManifold, 1, 2, 20))}
      ${field('Min. area of a loop', num('s:minLoopArea', s.minLoopArea, 0.1, 0.3, 10), 'm²', 'Left-over zones smaller than this get no loop of their own (shown as uncovered).')}
      <h3>Feeders (single layer)</h3>
      <p class="hint">All pipes lie in one plane in the screed: feeders never cross or overlap another pipe. They are routed as ordered bundles from the manifold, in corridors reserved before the loops are laid; a final check verifies every pipe.</p>
      ${field('Feeder pitch', num('s:feederPitch', s.feederPitch, 5, 50, 200), 'mm', 'Spacing between parallel feeders (e.g. 50 mm on 50 mm stud panels). Insulate feeders in dense zones.')}
      ${field('Routing grid', num('s:routeGrid', s.routeGrid, 10, 50, 200), 'mm')}
      ${field('Max wall thickness crossed', num('s:wallCrossMax', s.wallCrossMax, 10, 0, 600), 'mm', 'Feeders may pass from one room to the next under a door threshold / through a sleeve.')}
      ${field('Wall crossing penalty', num('s:wallCrossPenalty', s.wallCrossPenalty, 100, 0, 20000), 'mm', 'Equivalent length added per wall crossing: groups the crossings (doors).')}
      ${field('Adjust spiral pitch locally', chk('s:fitPitch', s.fitPitch !== false), '', 'Fits the rings to each zone (pitch −15 % / +12 % max) so no wide unheated strip is left in the centre. Lengths and pressure drops use the real geometry.')}
      <h3>Screed & insulation</h3>
      ${field('Screed above pipe s<sub>u</sub>', num('s:screedCover', s.screedCover, 1, 10, 150), 'mm')}
      ${field('Min. screed cover (check)', num('s:minScreedCover', s.minScreedCover, 1, 10, 80), 'mm', 'NF DTU 65.14 requires 20 to 40 mm depending on the system: set the value of yours.')}
      ${field('Screed conductivity λE', num('s:screedLambda', s.screedLambda, 0.05, 0.3, 3), 'W/mK')}
      ${field('Below the floor', sel('s:belowType', s.belowType, Object.entries(E.BELOW_TYPES).map(([k, v]) => [k, `${v.label} (R ≥ ${v.Rmin})`])))}
      ${field('Temperature below θu', num('s:belowTemp', s.belowTemp, 1, -20, 30), '°C')}
      ${field('Insulation R', num('s:insulationR', s.insulationR, 0.05, 0, 10), 'm²K/W', 'EN 1264-4 minimum shown above; thermal regulations (RE2020) may require more.')}
      ${field('Extra R below insulation', num('s:belowExtraR', s.belowExtraR, 0.01, 0, 2), 'm²K/W')}
      <h3>Temperatures</h3>
      ${field('Supply temperature', sel('s:supplyMode', s.supplyMode, [['auto', 'Computed (EN 1264-3)'], ['manual', 'Fixed value']]))}
      ${field(s.supplyMode === 'manual' ? 'Supply θV' : 'Target supply (auto spacing)', num('s:supplyTemp', s.supplyTemp, 0.5, 20, 60), '°C')}
      ${field('Design drop σ', num('s:designDeltaT', s.designDeltaT, 0.5, 1, 15), 'K', 'EN 1264-3: σ ≤ 5 K for the design room.')}
      ${field('Max supply temperature', num('s:maxSupplyTemp', s.maxSupplyTemp, 1, 25, 60), '°C')}
      <h3>Hydraulics</h3>
      ${field('Design pressure drop', num('s:designPressureDrop', s.designPressureDrop, 1, 5, 35), 'kPa', 'Circuits are split automatically above this value.')}
      ${field('Max pressure drop', num('s:maxPressureDropHard', s.maxPressureDropHard, 1, 5, 60), 'kPa', 'EN 1264-3: 350 mbar (35 kPa) per circuit.')}
      ${field('Singular losses', num('s:singularLossPct', s.singularLossPct, 1, 0, 100), '%')}
      <h3>Movement joints (screed fields)</h3>
      ${field('Max field area', num('s:jointMaxArea', s.jointMaxArea, 1, 5, 200), 'm²')}
      ${field('Max field length', num('s:jointMaxLength', s.jointMaxLength, 0.5, 2, 30), 'm')}
      ${field('Max aspect ratio', num('s:jointMaxRatio', s.jointMaxRatio, 0.5, 1, 10))}
      <p class="hint">Defaults from EN 1264-4 for cement screed; check NF DTU 65.14 P1-1-1 and the screed manufacturer (anhydrite screeds allow larger fields).</p>
      <h3>Drawing</h3>
      ${field('Grid', num('s:gridSize', s.gridSize, 10, 10, 1000), 'mm')}
      ${field('Snap', num('s:snapSize', s.snapSize, 5, 1, 1000), 'mm')}
      <h3>Plan image</h3>
      ${bg ? `${field('Opacity', num('b:opacity', bg.opacity == null ? 0.5 : bg.opacity, 0.05, 0, 1))}
      ${field('Scale', num('b:mmPerPx', bg.mmPerPx, 0.01, 0.01, 1000), 'mm/px')}
      ${field('X', num('b:x', bg.x, 10), 'mm')}${field('Y', num('b:y', bg.y, 10), 'mm')}
      <div class="btn-row"><button class="btn" data-action="calibrate">Calibrate scale</button><button class="btn danger" data-action="remove-bg">Remove image</button></div>`
      : '<div class="btn-row"><button class="btn" data-action="background">Load a plan image…</button></div>'}`;
  }

  function renderResults() {
    const el = $('#tab-results');
    const res = state.result;
    if (state.computeError) { el.innerHTML = `<p class="hint">Computation error: ${esc(state.computeError)}</p>`; return; }
    if (!res) { el.innerHTML = '<p class="hint">No result yet.</p>'; return; }
    const sm = res.summary;
    el.innerHTML = `
      <div class="cards">
        <div class="card"><div class="n">${fmt(sm.tv, 1)} °C</div><div class="l">Supply temperature ${sm.tvAuto ? `(EN 1264-3${sm.designRoom ? ', design room: ' + esc(sm.designRoom) : ''})` : '(fixed)'}</div></div>
        <div class="card"><div class="n">${fmt(sm.totalPipe, 0)} m</div><div class="l">Total pipe, ${sm.circuits} circuits</div></div>
        <div class="card"><div class="n">${fmt(sm.totalFlowLh, 0)} l/h</div><div class="l">Total flow</div></div>
        <div class="card"><div class="n">${fmt(sm.dpMax, 1)} kPa</div><div class="l">Index circuit Δp (+ manifold, valves, generator)</div></div>
        <div class="card"><div class="n">${fmt(sm.floorPower, 0)} W</div><div class="l">Floor output (+ ${fmt(sm.downPower, 0)} W downward)</div></div>
        <div class="card"><div class="n">${fmt(sm.heatedArea, 1)} m²</div><div class="l">Heated surface</div></div>
      </div>
      <div class="btn-row"><button class="btn" data-action="export-csv">Export circuits CSV</button><button class="btn" data-action="print">Print report</button></div>
      <h3>Circuits</h3>
      <div class="scroll-x"><table class="grid"><tr><th>Circuit</th><th>Room</th><th>Pitch</th><th>m²</th><th>Length</th><th>l/h</th><th>l/min</th><th>v m/s</th><th>Δp kPa</th><th>Bal.</th></tr>
      ${res.circuits.map((c, i) => `<tr data-hl="${c.id}" data-select-room="${c.room.id}"${c.length > S().maxLoopLength || c.dp > S().maxPressureDropHard ? ' class="hl"' : ''}><td><span class="swatch" style="background:${circuitColor(c, i)}"></span>${esc(c.id)}${c.unconnected ? ' ✕' : ''}</td><td class="l">${esc(c.label)}</td><td>${c.T / 10}</td><td>${fmt(c.areaM2, 1)}</td><td>${fmt(c.length, 1)}</td><td>${fmt(c.flowLh, 0)}</td><td>${fmt(c.flowLmin, 2)}</td><td>${fmt(c.v, 2)}</td><td>${fmt(c.dp, 1)}</td><td>${fmt(c.balance, 1)}</td></tr>`).join('')}
      </table></div>
      <h3>Rooms</h3>
      <div class="scroll-x"><table class="grid"><tr><th>Room</th><th>θi</th><th>Φ W</th><th>q req.</th><th>q</th><th>qG</th><th>θF,m</th><th>θR</th><th>σ</th><th>Deficit</th></tr>
      ${res.rooms.map(r => { const t = r.thermal; return `<tr data-select-room="${r.room.id}"${t.qDes > t.qG + 1e-9 || !t.feasible ? ' class="hl"' : ''}><td>${esc(r.room.name)}</td><td>${fmt(t.ti, 1)}</td><td>${fmt(t.phi, 0)}</td><td>${fmt(t.qDes, 0)}</td><td>${fmt(t.q, 0)}</td><td>${fmt(t.qG, 0)}</td><td>${fmt(t.tFm, 1)}</td><td>${fmt(t.tr, 1)}</td><td>${fmt(t.sigma, 1)}</td><td>${fmt(t.deficit, 0)}</td></tr>`; }).join('')}
      </table></div>
      <p class="hint">q in W/m². The generator must supply ${fmt(sm.floorPower + sm.downPower, 0)} W to the floor (output + downward losses), at ${fmt(sm.tv, 1)} °C.</p>`;
  }

  function renderChecks() {
    const el = $('#tab-checks');
    const res = state.result;
    const badge = $('#checksBadge');
    if (!res) { el.innerHTML = '<p class="hint">No result yet.</p>'; badge.textContent = ''; badge.className = 'badge'; return; }
    const e = res.summary.errors, w = res.summary.warnings;
    badge.textContent = e ? e : (w ? w : '✓');
    badge.className = 'badge ' + (e ? 'err' : w ? 'warn' : 'ok');
    const f = state.checkFilter;
    const ico = { error: '✕', warn: '!', ok: '✓', info: 'i' };
    el.innerHTML = `<div class="filter-row">
        ${['error', 'warn', 'ok', 'info'].map(k => `<label><input type="checkbox" data-check-filter="${k}"${f[k] ? ' checked' : ''}> ${{ error: 'Errors', warn: 'Warnings', ok: 'Passed', info: 'Notes' }[k]} (${res.checks.filter(c => c.level === k).length})</label>`).join('')}
      </div>
      ${res.checks.filter(c => f[c.level]).map(c => `<div class="check ${c.level}"><span class="ico">${ico[c.level]}</span><div><span class="scope">${esc(c.scope)}</span> — ${esc(c.msg)}${c.ref ? `<div class="ref">${esc(c.ref)}</div>` : ''}</div></div>`).join('') || '<p class="hint">Nothing to show.</p>'}`;
  }

  function renderMaterials() {
    const el = $('#tab-materials');
    const res = state.result;
    if (!res) { el.innerHTML = '<p class="hint">No result yet.</p>'; return; }
    const s = S(), sm = res.summary;
    el.innerHTML = `
      <h3>Pipe</h3>
      <div class="kv">
        <span class="k">Pipe</span><span class="v">${esc((E.PIPE_PRESETS[s.pipePreset] || {}).label || '')} (${s.pipeD}×${s.pipeS})</span>
        <span class="k">Total length (loops incl. feeders)</span><span class="v">${fmt(sm.totalPipe, 1)} m</span>
        <span class="k">Rolls of ${s.rollLength} m</span><span class="v">${sm.rolls.count}</span>
        <span class="k">Offcuts</span><span class="v">${fmt(sm.rolls.waste, 1)} m</span>
      </div>
      <table class="grid" style="margin-top:8px"><tr><th>Roll</th><th>Loops (m)</th><th>Used</th></tr>
      ${sm.rolls.bins.map((b, i) => `<tr><td>#${i + 1}${b.oversize ? ' ⚠' : ''}</td><td class="l">${b.items.map(x => fmt(x, 1)).join(' + ')}</td><td>${fmt(b.used, 1)} m</td></tr>`).join('')}</table>
      <p class="hint">Each loop must be cut from one roll: one single length, no fitting in the screed (NF DTU 65.14).</p>
      <h3>Manifolds</h3>
      <table class="grid"><tr><th>Manifold</th><th>Circuits (ports)</th><th>Flow l/h</th><th>Index Δp kPa</th></tr>
      ${res.manifolds.map(m => `<tr><td>${esc(m.manifold.name)}</td><td>${m.ports}</td><td>${fmt(m.flowLh, 0)}</td><td>${fmt(m.dpIndex, 1)}</td></tr>`).join('')}</table>
      <h3>Other items</h3>
      <div class="kv">
        <span class="k">Peripheral insulation strip</span><span class="v">${fmt(sm.strip, 1)} m</span>
        <span class="k">Room thermostats / zones</span><span class="v">${res.rooms.length}</span>
        <span class="k">Actuators (one per circuit)</span><span class="v">${sm.circuits}</span>
        <span class="k">Heated surface (insulation panels)</span><span class="v">${fmt(sm.heatedArea, 1)} m²</span>
        <span class="k">Rooms needing movement joints</span><span class="v">${res.rooms.filter(r => r.needsJoints).length}</span>
      </div>
      <p class="hint">Quantities are estimates for ordering: add the manufacturer's margins (offcuts, clips, sleeves where feeders cross joints).</p>`;
  }

  // panel events (delegated)
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'projectName') { pushHistory(); project().name = t.value || 'Untitled'; changed(); return; }
    if (t.id === 'colorMode') { state.colorMode = t.value; render(); return; }
    if (t.dataset.layer) { state.layers[t.dataset.layer] = t.checked; render(); return; }
    if (t.dataset.checkFilter) { state.checkFilter[t.dataset.checkFilter] = t.checked; renderChecks(); return; }
    const bind = t.dataset.bind;
    if (!bind) return;
    const [scope, key] = bind.split(':');
    let val = t.dataset.type === 'num' ? (t.value === '' ? '' : Number(t.value)) : t.dataset.type === 'bool' ? t.checked : t.value;
    if (t.dataset.type === 'num' && val !== '' && !isFinite(val)) return;
    pushHistory();
    if (scope === 's') {
      const s = S();
      if (val === '' && t.dataset.type === 'num') { renderProjectTab(); return; }
      s[key] = val;
      if (key === 'pipePreset' && E.PIPE_PRESETS[val]) {
        const p = E.PIPE_PRESETS[val];
        s.pipeD = p.d; s.pipeS = p.s; s.pipeLambda = p.lambda; s.maxLoopLength = p.maxLoop;
      }
      if (key === 'belowType' && E.BELOW_TYPES[val]) {
        s.belowTemp = E.BELOW_TYPES[val].theta;
        if (s.insulationR < E.BELOW_TYPES[val].Rmin) toast(`EN 1264-4 requires R ≥ ${E.BELOW_TYPES[val].Rmin} m²K/W for this case.`);
      }
      if (['pipeD', 'pipeS', 'pipeLambda'].includes(key)) s.pipePreset = 'CUSTOM';
      renderProjectTab();
    } else if (scope === 'r') {
      const r = selected();
      if (!r) return;
      if (val === '' && !['circuits', 'heatLoss', 'spacingCustom', 'name', 'spacing', 'manifoldId'].includes(key)) { renderSelection(); return; }
      if (key === 'spacingCustom') { if (val !== '') r.spacing = val; }
      else if (key === 'circuits') r.circuits = val === '' ? '' : Math.max(1, Math.round(val));
      else if (key === 'heatLoss') { r.heatLoss = val === '' ? 0 : val; r.heatLossEstimated = false; }
      else if (key === 'type') {
        r.type = val;
        if (E.ROOM_TYPES[val]) r.thetaI = E.ROOM_TYPES[val].thetaI;
      } else r[key] = val;
    } else if (scope === 'o') { const o = selected(); if (o) o[key] = val; }
    else if (scope === 'm') { const m = selected(); if (m) m[key] = (key === 'name' || key === 'outlet') ? val : Number(val); }
    else if (scope === 'b') { const bg = project().background; if (bg && val !== '') bg[key] = Number(val); }
    changed(); render();
    if (scope !== 's') renderSelection();
  });

  document.addEventListener('mouseover', (e) => {
    const tr = e.target.closest && e.target.closest('[data-hl]');
    const id = tr ? tr.dataset.hl : null;
    if (id !== state.hlCircuit) { state.hlCircuit = id; if (state.result) render(); }
  });

  document.addEventListener('click', (e) => {
    const rowSel = e.target.closest && e.target.closest('[data-select-room]');
    if (rowSel && !e.target.closest('button')) {
      state.sel = { kind: 'room', id: rowSel.dataset.selectRoom }; state.selVertex = null;
      render(); renderSelection(); showTab('selection');
      return;
    }
    const btn = e.target.closest && e.target.closest('[data-action]');
    if (btn) { handleAction(btn.dataset.action, btn); return; }
    const tool = e.target.closest && e.target.closest('[data-tool]');
    if (tool) setTool(tool.dataset.tool);
    if (!e.target.closest('.dropdown')) $('#exportMenu').classList.remove('open');
  });

  function handleAction(a, btn) {
    switch (a) {
      case 'new': return confirmModal('New project', 'Start a new empty project? The current one is kept in the project list once saved.', () => { state.project = newProject(); state.undo = []; state.redo = []; afterLoad(true); });
      case 'example': return loadProject(exampleProject(), true);
      case 'open': return openDialog();
      case 'save': return saveProject(true);
      case 'undo': return undo();
      case 'redo': return redo();
      case 'fit': return fitView();
      case 'background': return $('#fileImage').click();
      case 'calibrate': return setTool('calibrate');
      case 'remove-bg': pushHistory(); project().background = null; changed(); render(); renderProjectTab(); return;
      case 'export-menu': $('#exportMenu').classList.toggle('open'); return;
      case 'export-json': $('#exportMenu').classList.remove('open'); return download(fileBase() + '.json', JSON.stringify(project(), null, 1), 'application/json');
      case 'export-svg': $('#exportMenu').classList.remove('open'); return download(fileBase() + '-plan.svg', planSvg(true), 'image/svg+xml');
      case 'export-csv': $('#exportMenu').classList.remove('open'); return download(fileBase() + '-circuits.csv', circuitsCsv(), 'text/csv');
      case 'import-json': $('#exportMenu').classList.remove('open'); return $('#fileJson').click();
      case 'print': return printReport();
      case 'help': return helpDialog();
      case 'close-modal': return closeModal();
      case 'delete': return deleteSelection();
      case 'estimate-heat': {
        const r = selected(); if (!r) return;
        pushHistory();
        r.heatLoss = Math.round(G.absArea(r.points) / 1e6 * 50); r.heatLossEstimated = true;
        changed(); renderSelection(); return;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Files: background image, import/export
  // ---------------------------------------------------------------------------
  $('#fileImage').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => {
      const img = new Image();
      img.onload = () => {
        pushHistory();
        const center = s2w([svg.getBoundingClientRect().width / 2, svg.getBoundingClientRect().height / 2]);
        const mmPerPx = 10;
        project().background = { dataUrl: rd.result, w: img.naturalWidth, h: img.naturalHeight, mmPerPx, x: Math.round(center[0] - img.naturalWidth * mmPerPx / 2), y: Math.round(center[1] - img.naturalHeight * mmPerPx / 2), opacity: 0.5 };
        changed(); fitView(); renderProjectTab();
        setTool('calibrate');
        toast('Plan loaded. Click two points of a known distance to set the scale.');
      };
      img.src = rd.result;
    };
    rd.readAsDataURL(f);
  });
  $('#fileJson').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => {
      try {
        const p = JSON.parse(rd.result);
        if (!p || !Array.isArray(p.rooms)) throw new Error('Not a FloorHeat project file');
        p.id = p.id || uid();
        loadProject(p, true);
        closeModal();
      } catch (err) { toast('Import failed: ' + err.message); }
    };
    rd.readAsText(f);
  });
  function askCalibration() {
    const pts = state.calib.pts;
    const dW = G.dist(pts[0], pts[1]);
    if (dW < 1) { state.calib.pts = []; return; }
    openModal('Calibrate plan scale', `<p>Measured on screen: <b>${fmt(dW / 10, 1)} cm</b> at the current scale.</p>
      ${field('Real distance', '<input type="number" id="calibValue" step="any" min="1" autofocus>', 'cm')}
      <div class="btn-row"><button class="btn primary" id="calibOk">Apply</button></div>`);
    setTimeout(() => $('#calibValue') && $('#calibValue').focus(), 30);
    const apply = () => {
      const real = Number($('#calibValue').value) * 10;
      if (!(real > 0)) return;
      const bg = project().background;
      pushHistory();
      const k = real / dW, p1 = pts[0];
      bg.mmPerPx *= k;
      bg.x = p1[0] + (bg.x - p1[0]) * k;
      bg.y = p1[1] + (bg.y - p1[1]) * k;
      closeModal(); setTool('select'); changed(); fitView(); renderProjectTab();
      toast('Scale applied. You can now draw the rooms over the plan.');
    };
    $('#calibOk').addEventListener('click', apply);
    $('#calibValue').addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
  }

  function fileBase() { return (project().name || 'project').replace(/[^A-Za-z0-9 _.-]+/g, '').trim().replace(/\s+/g, '-') || 'project'; }
  function download(name, content, type) {
    const blob = new Blob([content], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function circuitsCsv() {
    const res = state.result;
    if (!res) return '';
    const rows = [['Manifold', 'Port', 'Circuit', 'Room', 'Spacing_cm', 'Area_m2', 'Length_m', 'Supply_feed_m', 'Return_feed_m', 'Flow_l_h', 'Flow_l_min', 'Velocity_m_s', 'Pressure_drop_kPa', 'Balancing_kPa', 'Supply_C', 'Return_C']];
    for (const c of res.circuits) {
      const t = c.roomRes.thermal;
      rows.push([c.manifold.name, c.port, c.id, c.label, c.T / 10, fmt(c.areaM2, 2), fmt(c.length, 1), fmt(c.feedSupply, 1), fmt(c.feedReturn, 1), fmt(c.flowLh, 0), fmt(c.flowLmin, 2), fmt(c.v, 2), fmt(c.dp, 2), fmt(c.balance, 2), fmt(t.tv, 1), fmt(t.tr, 1)]);
    }
    return rows.map(r => r.map(x => /[",;\n]/.test(String(x)) ? `"${String(x).replace(/"/g, '""')}"` : x).join(',')).join('\n');
  }

  function planSvg(standalone) {
    const P = project(), res = state.result;
    const polys = P.rooms.map(r => r.points).concat(P.obstacles.map(o => o.points)).concat(P.manifolds.map(m => [[m.x - 300, m.y - 100], [m.x + 300, m.y + 400]]));
    if (!polys.length) return '<svg xmlns="http://www.w3.org/2000/svg"/>';
    const b = G.bbox(polys);
    const pad = 800;
    const vb = [b.x0 - pad, b.y0 - pad, b.w + 2 * pad, b.h + 2 * pad + 600];
    const fs = Math.max(90, Math.min(vb[2], vb[3]) / 70);
    const o = [];
    o.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.join(' ')}"${standalone ? ` width="${(vb[2] / 50).toFixed(0)}mm" height="${(vb[3] / 50).toFixed(0)}mm"` : ''} font-family="Arial, Helvetica, sans-serif">`);
    o.push(`<defs><pattern id="h" patternUnits="userSpaceOnUse" width="120" height="120" patternTransform="rotate(45)"><rect width="120" height="120" fill="#f1f2f4"/><line x1="0" y1="0" x2="0" y2="120" stroke="#c3c8d0" stroke-width="18"/></pattern></defs>`);
    o.push(`<rect x="${vb[0]}" y="${vb[1]}" width="${vb[2]}" height="${vb[3]}" fill="#fff"/>`);
    for (const r of P.rooms) o.push(`<polygon points="${ptsAttr(r.points)}" fill="#fafbfc" stroke="#222" stroke-width="${fs / 5}"/>`);
    for (const ob of P.obstacles) o.push(`<polygon points="${ptsAttr(ob.points)}" fill="url(#h)" stroke="#777" stroke-width="${fs / 9}"/>`);
    if (res) res.circuits.forEach((c, i) => {
      const col = circuitColor(c, i);
      for (const sg of c.segments) o.push(`<polyline points="${ptsAttr(sg.pts)}" fill="none" stroke="${col}" stroke-width="${S().pipeD}" stroke-linejoin="round"/>`);
      if (c.feedSupplyPts && c.feedSupplyPts.length) {
        o.push(`<polyline points="${ptsAttr(c.feedSupplyPts)}" fill="none" stroke="${col}" stroke-width="${S().pipeD}" stroke-linejoin="round"/>`);
        o.push(`<polyline points="${ptsAttr(c.feedReturnPts)}" fill="none" stroke="${col}" stroke-width="${S().pipeD}" stroke-linejoin="round" stroke-opacity="0.55"/>`);
      }
      o.push(`<text x="${c.inPt[0] + fs / 2}" y="${c.inPt[1] - fs / 2}" font-size="${fs}" font-weight="bold" fill="${col}" stroke="#fff" stroke-width="${fs / 6}" paint-order="stroke">${esc(c.id)}</text>`);
    });
    for (const r of P.rooms) {
      const lp = labelPoint(r.points);
      const rr = res && res.rooms.find(x => x.room.id === r.id);
      o.push(`<text x="${lp[0]}" y="${lp[1]}" font-size="${fs * 1.2}" font-weight="bold" text-anchor="middle" stroke="#fff" stroke-width="${fs / 5}" paint-order="stroke">${esc(r.name)}</text>`);
      o.push(`<text x="${lp[0]}" y="${lp[1] + fs * 1.3}" font-size="${fs * 0.85}" text-anchor="middle" fill="#444" stroke="#fff" stroke-width="${fs / 5}" paint-order="stroke">${fmt(G.absArea(r.points) / 1e6, 1)} m²${rr ? ` · ${rr.T / 10} cm · ${fmt(rr.thermal.ti, 0)} °C` : ''}</text>`);
      r.points.forEach((p, i) => {
        const q = r.points[(i + 1) % r.points.length], L = G.dist(p, q);
        if (L < 300) return;
        const sgn = G.signedArea(r.points) > 0 ? 1 : -1;
        const e = [(q[0] - p[0]) / L, (q[1] - p[1]) / L], n = [e[1] * sgn, -e[0] * sgn];
        const m = [(p[0] + q[0]) / 2 + n[0] * fs * 0.9, (p[1] + q[1]) / 2 + n[1] * fs * 0.9 + fs * 0.3];
        o.push(`<text x="${m[0]}" y="${m[1]}" font-size="${fs * 0.7}" text-anchor="middle" fill="#2a6fd2">${fmt(L / 10, 0)}</text>`);
      });
    }
    if (res && res.violations) for (const v of res.violations) o.push(`<circle cx="${v.pt[0]}" cy="${v.pt[1]}" r="${fs}" fill="none" stroke="#c62f2f" stroke-width="${fs / 5}"/>`);
    for (const m of P.manifolds) {
      o.push(`<rect x="${m.x - 250}" y="${m.y - 60}" width="500" height="120" fill="#fff" stroke="#222" stroke-width="${fs / 6}"/>`);
      o.push(`<text x="${m.x}" y="${m.y + 60 + fs * 1.2}" font-size="${fs}" font-weight="bold" text-anchor="middle">${esc(m.name)}</text>`);
    }
    const ty = vb[1] + vb[3] - fs * 1.2;
    o.push(`<text x="${vb[0] + fs}" y="${ty}" font-size="${fs}" fill="#222">${esc(P.name)} — ${res ? `supply ${fmt(res.summary.tv, 1)} °C · ${res.summary.circuits} circuits · ${fmt(res.summary.totalPipe, 0)} m of ${S().pipeD}×${S().pipeS} pipe · ` : ''}dimensions in cm · scale 1:50 at 100 % · FloorHeat Planner</text>`);
    o.push('</svg>');
    return o.join('');
  }

  function printReport() {
    const res = state.result;
    const P = project();
    const pa = $('#printArea');
    const now = new Date().toLocaleDateString('en-GB');
    const prof = E.NORM_PROFILES[S().normProfile];
    pa.innerHTML = `
      <div class="print-page"><h1>${esc(P.name)} — underfloor heating layout</h1>
      <div>${esc(prof ? prof.label : '')} · ${now}</div>
      ${planSvg(false)}</div>
      ${res ? `<div class="print-page"><h2>Summary</h2>
      <p>Supply ${fmt(res.summary.tv, 1)} °C · ${res.summary.circuits} circuits · ${fmt(res.summary.totalPipe, 1)} m of pipe ${S().pipeD}×${S().pipeS} · total flow ${fmt(res.summary.totalFlowLh, 0)} l/h · index Δp ${fmt(res.summary.dpMax, 1)} kPa · floor output ${fmt(res.summary.floorPower, 0)} W (+${fmt(res.summary.downPower, 0)} W downward)</p>
      <h2>Circuits</h2>
      <table><tr><th>Circuit</th><th>Room</th><th>Spacing cm</th><th>Area m²</th><th>Length m</th><th>Flow l/h</th><th>l/min</th><th>Δp kPa</th><th>Balancing kPa</th></tr>
      ${res.circuits.map(c => `<tr><td>${esc(c.id)}</td><td style="text-align:left">${esc(c.label)}</td><td>${c.T / 10}</td><td>${fmt(c.areaM2, 1)}</td><td>${fmt(c.length, 1)}</td><td>${fmt(c.flowLh, 0)}</td><td>${fmt(c.flowLmin, 2)}</td><td>${fmt(c.dp, 1)}</td><td>${fmt(c.balance, 1)}</td></tr>`).join('')}</table>
      <h2>Rooms</h2>
      <table><tr><th>Room</th><th>θi °C</th><th>Φ W</th><th>q req. W/m²</th><th>q W/m²</th><th>qG W/m²</th><th>θF,m °C</th><th>θR °C</th><th>Deficit W</th></tr>
      ${res.rooms.map(r => { const t = r.thermal; return `<tr><td>${esc(r.room.name)}</td><td>${fmt(t.ti, 1)}</td><td>${fmt(t.phi, 0)}</td><td>${fmt(t.qDes, 0)}</td><td>${fmt(t.q, 0)}</td><td>${fmt(t.qG, 0)}</td><td>${fmt(t.tFm, 1)}</td><td>${fmt(t.tr, 1)}</td><td>${fmt(t.deficit, 0)}</td></tr>`; }).join('')}</table>
      <h2>Checks</h2>
      ${res.checks.filter(c => c.level !== 'ok').map(c => `<div>[${c.level.toUpperCase()}] ${esc(c.scope)} — ${esc(c.msg)}${c.ref ? ` (${esc(c.ref)})` : ''}</div>`).join('')}
      </div>` : ''}`;
    setTimeout(() => window.print(), 50);
  }

  // ---------------------------------------------------------------------------
  // Modal & toast
  // ---------------------------------------------------------------------------
  function openModal(title, html) { $('#modalTitle').textContent = title; $('#modalBody').innerHTML = html; $('#modal').classList.remove('hidden'); }
  function closeModal() {
    $('#modal').classList.add('hidden');
    if (state.tool === 'calibrate' && state.calib && state.calib.pts.length >= 2) state.calib.pts = [];
  }
  function confirmModal(title, msg, onOk) {
    openModal(title, `<p>${esc(msg)}</p><div class="btn-row"><button class="btn primary" id="cfOk">OK</button><button class="btn" data-action="close-modal">Cancel</button></div>`);
    $('#cfOk').addEventListener('click', () => { closeModal(); onOk(); });
  }
  let toastTimer = null;
  function toast(msg) {
    $('#statusHint').textContent = msg;
    $('#statusHint').style.color = '#d2492a';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('#statusHint').style.color = ''; $('#statusHint').textContent = HINTS[state.tool] || ''; }, 6000);
  }
  function helpDialog() {
    openModal('Help', `
      <h3>Workflow</h3>
      <ol>
        <li>Optional: <b>Plan image</b> → load a scanned plan, then click two points of a known distance to set the scale.</li>
        <li>Draw each heated room with <b>Room</b> (point by point, orthogonal by default) or <b>Rect room</b>. Rooms must not overlap: draw them along the inner face of the walls.</li>
        <li>Mark every covered surface with <b>Unheated</b>: kitchen units, bathtub, shower tray, island, fixed wardrobes.</li>
        <li>Place the <b>Manifold(s)</b>.</li>
        <li>Fill each room: indoor temperature, heat loss Φ (from your EN 12831 calculation), floor covering, spacing, pattern.</li>
        <li>Read <b>Results</b>, fix every item in <b>Checks</b>, then <b>Print</b> or export.</li>
      </ol>
      <h3>Keyboard</h3>
      <ul>
        <li>V select · H pan · R room · Shift+R rect room · O unheated zone · M manifold · D measure · C scale · F fit</li>
        <li>While drawing: type a length (cm, or "2.5m") + Enter · Shift = free angle · Alt = no grid · Backspace = remove last point · Enter = close · Esc = cancel</li>
        <li>Ctrl+Z / Ctrl+Y undo/redo · Ctrl+S save · Del delete selected vertex / shape · Space+drag or middle mouse = pan · wheel = zoom</li>
      </ul>
      <h3>Method and limits</h3>
      <ul>
        <li>Heat output: EN 1264-2 type A (pipes in screed), K<sub>H</sub> = B·a<sub>B</sub>·a<sub>T</sub><sup>mT</sup>·a<sub>u</sub><sup>mu</sup>·a<sub>D</sub><sup>mD</sup>; limit q<sub>G</sub> = 8.92 (θF,max − θi)<sup>1.1</sup>.</li>
        <li>Supply temperature, temperature drops and flows: EN 1264-3 design method, downward losses included.</li>
        <li>Pressure drop: Darcy–Weisbach (Swamee–Jain), water properties at mean temperature, + singular losses %.</li>
        <li>Geometry: pipe axis at max(clearance + D/2, spacing/2) from walls; rooms are split into convex cells; bifilar spirals or meanders per cell; circuits split to respect max loop length and design pressure drop.</li>
        <li>Single layer: every pipe lies in one plane in the screed. Feeders are routed on a shortest-path tree from the manifold (tree branches never cross) and drawn as ordered bundles (planar ordering); their corridors are reserved before the loops are laid, and a final geometric check reports any crossing, any pipe of another circuit closer than allowed, and any feeder too close to a wall (red marks).</li>
        <li>Draw hallways and other areas without loops as rooms of type <b>Passage / feeder zone</b>: feeders run there preferably. Feeders cross from one room to another as few times as possible (doors / thresholds).</li>
        <li>Manifold, valves and generator pressure drops are not included in the index circuit value.</li>
        <li>This tool helps prepare the design: the final design must be validated with the pipe system manufacturer's data and technical approval (Avis Technique / DTA) and the applicable NF DTU 65.14 part.</li>
      </ul>`);
  }

  // ---------------------------------------------------------------------------
  // Storage (server API with local fallback)
  // ---------------------------------------------------------------------------
  const API = 'api';
  async function detectServer() {
    try {
      const r = await fetch(`${API}/health`, { cache: 'no-store' });
      state.serverMode = r.ok && (await r.json()).ok === true;
    } catch (e) { state.serverMode = false; }
  }
  function localIndex() { try { return JSON.parse(storageGet('floorheat.index') || '[]'); } catch (e) { return []; } }
  async function listProjects() {
    if (state.serverMode) { const r = await fetch(`${API}/projects`, { cache: 'no-store' }); return r.ok ? r.json() : []; }
    return localIndex();
  }
  async function fetchProject(id) {
    if (state.serverMode) { const r = await fetch(`${API}/projects/${encodeURIComponent(id)}`, { cache: 'no-store' }); if (!r.ok) throw new Error('Not found'); return r.json(); }
    const s = storageGet('floorheat.p.' + id); if (!s) throw new Error('Not found'); return JSON.parse(s);
  }
  async function deleteProject(id) {
    if (state.serverMode) { await fetch(`${API}/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }); return; }
    try { window.localStorage.removeItem('floorheat.p.' + id); } catch (e) { /* ignore */ }
    storageSet('floorheat.index', JSON.stringify(localIndex().filter(x => x.id !== id)));
  }
  let saveTimer = null;
  function scheduleSave() {
    clearTimeout(saveTimer);
    $('#saveStatus').textContent = 'Unsaved changes';
    saveTimer = setTimeout(() => saveProject(false), 1500);
  }
  async function saveProject(explicit) {
    clearTimeout(saveTimer);
    const p = project();
    p.updated = new Date().toISOString();
    const body = JSON.stringify(p);
    try {
      if (state.serverMode) {
        const r = await fetch(`${API}/projects/${encodeURIComponent(p.id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
        if (!r.ok) throw new Error('HTTP ' + r.status);
      } else {
        if (!storageSet('floorheat.p.' + p.id, body)) throw new Error('browser storage full or unavailable');
        const idx = localIndex().filter(x => x.id !== p.id);
        idx.unshift({ id: p.id, name: p.name, updated: p.updated });
        storageSet('floorheat.index', JSON.stringify(idx));
      }
      storageSet('floorheat.last', p.id);
      $('#saveStatus').textContent = `Saved ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}${state.serverMode ? ' (server)' : ' (browser)'}`;
    } catch (err) {
      $('#saveStatus').textContent = 'Save failed';
      if (explicit) toast('Save failed: ' + err.message + ' — use Export → Project file.');
    }
  }
  async function openDialog() {
    let list = [];
    try { list = await listProjects(); } catch (e) { list = []; }
    openModal('Open project', `
      <p class="hint">${state.serverMode ? 'Projects stored on the server (Docker volume).' : 'Projects stored in this browser.'}</p>
      ${list.length ? `<table class="proj-list">${list.map(x => `<tr><td><b>${esc(x.name)}</b><br><span class="hint">${esc(new Date(x.updated).toLocaleString('en-GB'))}</span></td><td><button class="btn" data-open="${esc(x.id)}">Open</button> <button class="btn danger" data-del="${esc(x.id)}">Delete</button></td></tr>`).join('')}</table>` : '<p>No saved project yet.</p>'}
      <div class="btn-row"><button class="btn" data-action="import-json">Import project file…</button><button class="btn" data-action="example">Load example</button></div>`);
    $$('[data-open]', $('#modalBody')).forEach(b => b.addEventListener('click', async () => {
      try { loadProject(await fetchProject(b.dataset.open), false); closeModal(); } catch (e) { toast('Cannot open: ' + e.message); }
    }));
    $$('[data-del]', $('#modalBody')).forEach(b => b.addEventListener('click', () => {
      const id = b.dataset.del;
      confirmModal('Delete project', 'Delete this project permanently?', async () => { await deleteProject(id); openDialog(); });
    }));
  }
  function loadProject(p, markDirty) {
    p.settings = Object.assign(E.defaultSettings(), p.settings || {});
    p.rooms = p.rooms || []; p.obstacles = p.obstacles || []; p.manifolds = p.manifolds || [];
    state.project = p;
    state.undo = []; state.redo = [];
    afterLoad(true);
    if (markDirty) scheduleSave();
    closeModal();
  }
  function afterLoad(fit) {
    state.sel = null; state.selVertex = null; state.drawing = null;
    if (fit) fitView();
    runCompute();
    if (!fit) scheduleSave();
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  window.FloorApp = { planSvg: () => planSvg(true), state };

  (async function boot() {
    await detectServer();
    const last = storageGet('floorheat.last');
    let loaded = false;
    if (last) {
      try { const p = await fetchProject(last); loadProject(p, false); loaded = true; } catch (e) { loaded = false; }
    }
    if (!loaded) {
      try {
        const list = await listProjects();
        if (list.length) { loadProject(await fetchProject(list[0].id), false); loaded = true; }
      } catch (e) { loaded = false; }
    }
    if (!loaded) { state.project = newProject(); afterLoad(true); }
    setTool('select');
    $('#saveStatus').textContent = state.serverMode ? 'Server storage' : 'Browser storage';
  })();
})();
