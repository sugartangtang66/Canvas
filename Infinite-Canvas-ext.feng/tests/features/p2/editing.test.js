'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./p2_vm.cjs');

function editor(extra = {}) {
  const calls = [];
  const ctx = load('undo-redo', {
    nodes: [{ id: 'n', x: 0 }], connections: [], undoStack: [], selected: new Set(),
    performUndo() {
      const previous = ctx.undoStack.pop();
      ctx.nodes = previous.nodes;
      ctx.connections = previous.connections;
    },
    sanitizeConnections: () => calls.push('sanitize'),
    syncGeneratorInputs: () => calls.push('sync'),
    render: () => calls.push('render'), scheduleSave: () => calls.push('save'),
    calls, ...extra,
  });
  return ctx;
}

test('undo/redo restores graph snapshots, clears selection and schedules save', () => {
  const ctx = editor();
  ctx.pushUndo();
  ctx.nodes[0].x = 10;
  ctx.nodes.push({ id: 'm' });
  ctx.connections.push({ from: 'n', to: 'm' });
  ctx.performUndo();
  assert.equal(ctx.nodes[0].x, 0);
  assert.equal(ctx.connections.length, 0);
  assert.equal(ctx.FengUndoRedo.getRedoCount(), 1);
  ctx.selected.add('n');
  ctx.performRedo();
  assert.equal(ctx.nodes[0].x, 10);
  assert.deepEqual([...ctx.nodes].map(n => n.id), ['n', 'm']);
  assert.equal(ctx.connections[0].to, 'm');
  assert.equal(ctx.selected.size, 0);
  assert.equal(ctx.FengUndoRedo.getUndoCount(), 1);
  assert.equal(ctx.FengUndoRedo.getRedoCount(), 0);
  assert.deepEqual(ctx.calls, ['sanitize', 'sync', 'render', 'save']);
});

test('a new edit after undo discards the old redo branch', () => {
  const ctx = editor();
  ctx.pushUndo();
  ctx.nodes[0].x = 1;
  ctx.performUndo();
  assert.equal(ctx.FengUndoRedo.getRedoCount(), 1);
  ctx.pushUndo();
  ctx.nodes[0].x = 2;
  ctx.performRedo();
  assert.equal(ctx.nodes[0].x, 2);
  assert.equal(ctx.FengUndoRedo.getRedoCount(), 0);
  assert.deepEqual(ctx.calls, []);
});

test('history limit clamps to 10..300 and drops the oldest entries immediately', () => {
  const ctx = editor();
  const api = ctx.FengUndoRedo;
  assert.equal(api.getMaxSteps(), 50);
  assert.equal(api.setMaxSteps(999), 300);
  assert.equal(api.setMaxSteps('bad'), 50);
  for (let i = 0; i < 14; i++) {
    ctx.nodes[0].x = i;
    ctx.pushUndo();
  }
  assert.equal(api.setMaxSteps(0), 10);
  assert.equal(ctx.localStorage.getItem('feng_undo_max_steps'), '10');
  assert.equal(api.getUndoCount(), 10);
  assert.equal(ctx.undoStack[0].nodes[0].x, 4);
  assert.equal(ctx.undoStack[9].nodes[0].x, 13);
});

test('editor shortcuts handle Ctrl+Z, Ctrl+Y and Cmd+Shift+Z but ignore text and modals', () => {
  const ctx = editor();
  const events = [];
  ctx.performUndo = () => events.push('undo');
  ctx.performRedo = () => events.push('redo');
  const key = (value, options = {}) => ctx.listeners.keydown({
    key: value, ctrlKey: true, preventDefault: () => events.push('prevent'), ...options,
  });
  key('z');
  key('y');
  key('Z', { ctrlKey: false, metaKey: true, shiftKey: true });
  key('z', { target: { tagName: 'INPUT' } });
  key('y', { ctrlKey: false });
  ctx.document.activeElement = { isContentEditable: true };
  key('z');
  ctx.document.activeElement = null;
  ctx.document.getElementById = id => id === 'outputLightbox' && { classList: { contains: () => true } };
  key('y');
  assert.deepEqual(events, ['prevent', 'undo', 'prevent', 'redo', 'prevent', 'redo']);
});

function dragHost() {
  const calls = [];
  const nodes = [{ id: 'a' }, { id: 'b', type: 'group', items: ['a', 'outside'] }, { id: 'outside' }];
  const connections = [{ id: 'old', from: 'a', to: 'b', port: 4 }, { from: 'outside', to: 'b' }];
  return load('multicopy', {
    Set, nodes, connections, selected: new Set(['a', 'b']), calls,
    cloneNode: n => ({ ...n, id: n.id + '_copy' }), uid: prefix => prefix + '_new',
    MouseEvent: class { constructor(type, data) { Object.assign(this, data, { type }); } },
    startNodeDrag: (event, node) => calls.push(['drag', node.id, event.altKey, event.clientX]),
    pushUndo: () => calls.push(['undo', nodes.length, connections.length]),
    sanitizeConnections: () => calls.push('sanitize'), syncGeneratorInputs: () => calls.push('sync'),
    render: () => calls.push('render'), scheduleSave: () => calls.push('save'),
  });
}

test('Alt+drag duplicates only selected nodes/internal links, remaps group and grabs the copy', () => {
  const ctx = dragHost();
  const event = { button: 0, altKey: true, clientX: 15, stopPropagation: () => ctx.calls.push('stop') };
  ctx.startNodeDrag(event, ctx.nodes[1]);
  assert.equal(ctx.nodes.length, 5);
  assert.deepEqual([...ctx.selected], ['a_copy', 'b_copy']);
  assert.deepEqual(ctx.nodes[1].items, ['a', 'outside']);
  assert.deepEqual(ctx.nodes[4].items, ['a_copy', 'outside']);
  assert.equal(ctx.connections.length, 3);
  assert.deepEqual({ ...ctx.connections[2] }, { id: 'c_new', from: 'a_copy', to: 'b_copy', port: 4 });
  assert.deepEqual(ctx.calls, [['undo', 3, 2], 'sanitize', 'sync', 'render',
    ['drag', 'b_copy', false, 15], 'save', 'stop']);
});

test('ordinary, right-button, outside-selection and single-node drags delegate unchanged', () => {
  const ctx = dragHost();
  const drag = (index, altKey, button) => ctx.startNodeDrag({ altKey, button, clientX: 1 }, ctx.nodes[index]);
  drag(0, false, 0);
  drag(0, true, 2);
  drag(2, true, 0);
  ctx.selected.delete('b');
  drag(0, true, 0);
  assert.deepEqual(ctx.calls, [['drag', 'a', false, 1], ['drag', 'a', true, 1],
    ['drag', 'outside', true, 1], ['drag', 'a', true, 1]]);
  assert.equal(ctx.nodes.length, 3);
  assert.equal(ctx.connections.length, 2);
});
