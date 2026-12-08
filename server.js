/*
 * server.js — FloorHeat Planner static server + project storage API.
 * No dependencies. Projects are stored as JSON files in DATA_DIR (Docker volume).
 *
 *   GET    /api/health
 *   GET    /api/projects            → [{id, name, updated}]
 *   GET    /api/projects/:id
 *   PUT    /api/projects/:id        (JSON body, max 25 MB)
 *   DELETE /api/projects/:id
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATIC_DIR = __dirname;
const MAX_BODY = 25 * 1024 * 1024;
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/engine.js': ['engine.js', 'application/javascript; charset=utf-8'],
  '/worker.js': ['worker.js', 'application/javascript; charset=utf-8'],
  '/clipper.js': ['clipper.js', 'application/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/README.md': ['README.md', 'text/markdown; charset=utf-8']
};
const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

fs.mkdirSync(DATA_DIR, { recursive: true });

function send(res, status, body, type) {
  res.writeHead(status, {
    'Content-Type': type || 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj));

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function projectFile(id) { return path.join(DATA_DIR, id + '.json'); }

function listProjects() {
  return fs.readdirSync(DATA_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
        return { id: p.id, name: p.name || 'Untitled', updated: p.updated || fs.statSync(path.join(DATA_DIR, f)).mtime.toISOString() };
      } catch (e) { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (p === '/api/health') return json(res, 200, { ok: true });

    if (p === '/api/projects' && req.method === 'GET') return json(res, 200, listProjects());

    const m = p.match(/^\/api\/projects\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (!ID_RE.test(id)) return json(res, 400, { error: 'Invalid project id' });
      const file = projectFile(id);
      if (req.method === 'GET') {
        if (!fs.existsSync(file)) return json(res, 404, { error: 'Not found' });
        return send(res, 200, fs.readFileSync(file, 'utf8'));
      }
      if (req.method === 'PUT') {
        const body = await readBody(req);
        let obj;
        try { obj = JSON.parse(body); } catch (e) { return json(res, 400, { error: 'Invalid JSON' }); }
        if (!obj || typeof obj !== 'object' || !Array.isArray(obj.rooms)) return json(res, 400, { error: 'Not a project' });
        obj.id = id;
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(obj));
        fs.renameSync(tmp, file);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') {
        if (fs.existsSync(file)) fs.unlinkSync(file);
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { error: 'Method not allowed' });
    }

    if (req.method === 'GET' && STATIC_FILES[p]) {
      const [name, type] = STATIC_FILES[p];
      return send(res, 200, fs.readFileSync(path.join(STATIC_DIR, name)), type);
    }
    return json(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    return json(res, 500, { error: 'Server error' });
  }
});

server.listen(PORT, () => console.log(`FloorHeat Planner listening on http://0.0.0.0:${PORT} (data: ${DATA_DIR})`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
