/* worker.js — runs the layout engine off the UI thread. */
/* global importScripts, FloorEngine */
importScripts('clipper.js', 'engine.js');
self.onmessage = (ev) => {
  const { id, project } = ev.data;
  try {
    const res = FloorEngine.compute(project);
    delete res._routing; delete res._grid;
    self.postMessage({ id, result: res });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
