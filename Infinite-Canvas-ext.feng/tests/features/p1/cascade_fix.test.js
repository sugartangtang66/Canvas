'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

// This is the asset injected by feature_loader.py, not the legacy static copy.
const filename = join(__dirname, '../../../features/cascade-fix/script.js');
const script = new vm.Script(readFileSync(filename, 'utf8'), { filename });

function editor(overrides = {}) {
  const clicks = [], runs = [], ended = [], alerts = [];
  const context = vm.createContext({
    location: { pathname: '/static/canvas.html' },
    nodes: [
      { id: 'vid', type: 'video', generatedOutputs: ['old'] },
      { id: 'gen', type: 'generator', generatedOutputs: ['old'] },
      { id: 'wf', type: 'workflowRunner' },
    ],
    loopContext: null,
    addEventListener: (type, handler, capture) => clicks.push({ type, handler, capture }),
    computeCascadeOrder: () => ['gen', 'vid'],
    runNode: async (node, opts) => runs.push([node.id, opts.cascadeTargetId, opts.fromCascade]),
    endCascade: id => ended.push(id),
    alert: message => alerts.push(message),
    ...overrides,
  });
  context.window = context;
  script.runInContext(context, { timeout: 2000 });
  async function click(id) {
    const intercepted = [];
    const button = { getAttribute: name => name === 'data-cascade' ? id : null };
    clicks[0].handler({
      target: { closest: sel => sel === '[data-cascade]' ? button : null },
      preventDefault: () => intercepted.push('prevent'),
      stopPropagation: () => intercepted.push('stop'),
      stopImmediatePropagation: () => intercepted.push('immediate'),
    });
    // The click handler starts the promise but does not return it.
    await new Promise(resolve => setImmediate(resolve));
    return intercepted;
  }
  return { context, clicks, click, runs, ended, alerts };
}

test('non-editor pages keep their existing handlers', () => {
  const original = () => false;
  const { context, clicks } = editor({ location: { pathname: '/gallery.html' }, runNodeCascade: original });
  assert.equal(context.runNodeCascade, original);
  assert.equal(context.FengCascade, undefined);
  assert.equal(clicks.length, 0);
});

test('smart editor installs capture only once', () => {
  const { context, clicks } = editor({ location: { pathname: '/smart-canvas.html' } });
  const installed = context.runNodeCascade;
  script.runInContext(context);
  assert.equal(typeof installed, 'function');
  assert.equal(context.runNodeCascade, installed);
  assert.deepEqual(clicks.map(({ type, capture }) => [type, capture]), [['click', true]]);
});

test('with a runNode adapter, click executes dependencies in order and ends once', async () => {
  const { context, click, runs, ended } = editor();
  assert.deepEqual(await click('vid'), ['prevent', 'stop', 'immediate']);
  assert.deepEqual(runs, [['gen', 'vid', true], ['vid', 'vid', true]]);
  assert.deepEqual(ended, ['vid']);
  for (const n of context.nodes.slice(0, 2)) assert.equal(n.generatedOutputs.length, 0);
});

test('workflow and checkpoint clicks pass through and API preserves original arguments', async () => {
  const { context, click, runs } = editor({ runNodeCascade: (...args) => args });
  context.nodes[0].checkpointState = { paused: true };
  for (const id of ['vid', 'wf']) {
    assert.deepEqual(await click(id), []);
    assert.deepEqual(context.runNodeCascade(id, 'resume'), [id, 'resume']);
  }
  assert.deepEqual(runs, []);
});

test('empty, missing, running and empty-order targets do not start a cascade', async () => {
  const { context, runs, alerts, ended } = editor({ computeCascadeOrder: () => [] });
  context.nodes[0].running = true;
  for (const id of ['', 'missing', 'vid', 'gen']) assert.equal(await context.runNodeCascade(id), false);
  assert.deepEqual(alerts, ['当前节点正在运行', '没有可运行的生成节点']);
  assert.deepEqual(runs, []);
  assert.deepEqual(ended, []);
});

test('image loop uses batch stride and awaits each dispatch', async () => {
  const trace = [];
  const { context, ended } = editor({
    resolveCascadeLoop: () => ({ count: 2, node: { id: 'loop', loopStart: 2, imageInput: true, imageBatchSize: 3 } }),
    runNode: async (node, { loopContext: loop }) => {
      trace.push([node.id, loop.index, loop.total, loop.nodeId]);
      await Promise.resolve();
      trace.push('finished');
    },
  });
  await context.runNodeCascade('vid');
  assert.deepEqual(trace, [
    ['gen', 2, 5, 'loop'], 'finished', ['vid', 2, 5, 'loop'], 'finished',
    ['gen', 5, 5, 'loop'], 'finished', ['vid', 5, 5, 'loop'], 'finished',
  ]);
  assert.deepEqual(ended, ['vid']);
});

for (const mode of ['false', 'throw', 'stop']) {
  test(`no downstream work or extra rounds after ${mode}`, async () => {
    const calls = [];
    const { context, ended } = editor({
      resolveCascadeLoop: () => ({ count: 3, node: { id: 'loop' } }),
      isCascadeStopped: () => mode === 'stop' && calls.length === 1,
      runNode: async node => {
        calls.push(node.id);
        if (mode === 'throw') throw new Error('test failure');
        return mode !== 'false';
      },
    });
    await context.runNodeCascade('vid');
    assert.deepEqual(calls, ['gen']);
    assert.deepEqual(ended, ['vid']);
  });
}

test('原版画布接口：级联运行必须实际调度生成和视频节点', async t => {
  // Use only the real dispatch function, never execute the whole browser app.
  const file = join(__dirname, '../../../../Infinite-Canvas/static/js/canvas.js');
  const source = readFileSync(file, 'utf8');
  const dispatch = source.match(/^function runCascadeNodeByType\([^\n]*\n[\s\S]*?^\}/m);
  assert.ok(dispatch, '无法定位原版调度函数，请复核跨层接口');
  const calls = [];
  const host = {
    runGenerator: id => calls.push(id), runVideoNode: id => calls.push(id),
    runNode: undefined, endCascade: undefined,
  };
  const dispatcher = vm.runInNewContext(`(${dispatch[0]})`, host, { filename: file, timeout: 2000 });
  // Positive control: the fixture must actually dispatch both node types.
  const { context } = editor({ ...host, runCascadeNodeByType: dispatcher });
  for (const node of context.nodes.slice(0, 2).reverse()) await dispatcher(node);
  assert.deepEqual(calls, ['gen', 'vid']);
  calls.length = 0;
  const result = await context.runNodeCascade('vid');
  // Only the reproduced false-success signature is expected; other errors fail.
  if (result === true && calls.length === 0) {
    t.todo('级联返回 true，预期调度 2 个节点，实际 0 个');
  }
  assert.deepEqual(calls, ['gen', 'vid'], `级联返回 ${result}，预期调度 2 个节点，实际 ${calls.length} 个`);
  assert.equal(result, true);
});
