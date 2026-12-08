# Contributing

Thanks for helping improve FloorHeat Planner.

## Run locally

```bash
node server.js          # http://localhost:8080
npm test                # engine tests (Node 18+)
docker compose up -d --build
```

## Code layout

- `engine.js` — pure computation (geometry, routing, EN 1264 sizing, checks). Keep it free of DOM access so it runs in Node and in the Web Worker.
- `app.js` / `index.html` / `styles.css` — editor and panels.
- `server.js` — static files + JSON project storage, no dependency.

## Rules

- Every normative value must cite its source (standard, regulation or manufacturer document) in the check message or in `README.md`.
- A change to the layout or routing must keep `npm test` green, in particular the single-layer test of the example house (no crossing, every loop connected).
- English for code, comments, UI strings and documentation.
- Attach an exported project file (`.json`) to bug reports about layouts.
