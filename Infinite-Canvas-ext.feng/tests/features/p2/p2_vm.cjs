'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function scriptPath(feature) {
  return path.resolve(__dirname, '../../../features', feature, 'script.js');
}

// Load the same IIFE injected by feature_loader.py. No browser or fetch, only
// an isolated global object and explicitly supplied in-memory host callbacks.
function load(feature, host = {}) {
  const listeners = {};
  const storage = new Map();
  const ctx = vm.createContext({
    location: { pathname: '/canvas.html' },
    document: { readyState: 'loading', addEventListener() {}, getElementById: () => null },
    addEventListener(type, callback) { listeners[type] = callback; },
    listeners,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
    },
    ...host,
  });
  ctx.window = ctx;
  const filename = scriptPath(feature);
  vm.runInContext(fs.readFileSync(filename, 'utf8'), ctx, { filename, timeout: 2000 });
  return ctx;
}

module.exports = { load, scriptPath };
