'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./p2_vm.cjs');

function routers() {
  const timers = [];
  const events = [];
  const router = { id: 'r', type: 'router' };
  const generator = { id: 'g', type: 'paint' };
  const ctx = load('router-node', {
    nodes: [router, generator, { id: 'src', type: 'image' }, { id: 'out', type: 'upscale' },
      { id: 'text', type: 'llm' }, { id: 'x', type: 'unknown' }],
    connections: [{ from: 'r', to: 'g' }],
    CANVAS_GENERATOR_TYPES: ['paint'], CANVAS_MEDIA_OUTPUT_TYPES: ['upscale'],
    renderNode() {}, render: () => events.push('render'),
    generatorSources: node => node.sources || [],
    canConnect: () => 'delegated', linkCreateOptions: () => [{ type: 'image' }],
    scheduleSave: () => events.push('save'),
    setTimeout(fn, delay) { timers.push({ fn, delay }); return timers.length; },
  });
  return { ctx, router, generator, events, timers };
}

test('router accepts media inputs and generator/LLM outputs, blocks cycles and delegates ordinary edges', () => {
  const { ctx } = routers();
  assert.equal(ctx.canConnect('src', 'r'), true);
  assert.equal(ctx.canConnect('out', 'r'), true);
  assert.equal(ctx.canConnect('x', 'r'), false);
  assert.equal(ctx.canConnect('r', 'g'), true);
  assert.equal(ctx.canConnect('r', 'text'), true);
  assert.equal(ctx.canConnect('r', 'src'), false);
  ctx.wouldCreateGeneratorCycle = (from, to) => from === 'r' && to === 'g';
  assert.equal(ctx.canConnect('r', 'g'), false);
  assert.equal(ctx.canConnect('src', 'g'), 'delegated');
});

test('link creation offers router only on compatible port directions', () => {
  const { ctx } = routers();
  const options = (originId, originKind) => ctx.linkCreateOptions({ originId, originKind }).map(o => o.type);
  assert.deepEqual(options('src', 'out'), ['image', 'router']);
  assert.deepEqual(options('g', 'in'), ['image', 'router']);
  assert.deepEqual(options('src', 'in'), ['image']);
  assert.deepEqual(options('x', 'out'), ['image']);
});

test('debounced sync deduplicates media and prompts, preserves first source and avoids recursive saves', () => {
  const { ctx, router, generator, events, timers } = routers();
  router.sources = [
    { id: 'a', prompt: '  ink  ', refs: [{ url: '/pic.png', name: 'first' }, null] },
    { id: 'b', prompt: 'ink', refs: [{ url: '/pic.png' }, { url: '/clip.mp4', kind: 'video' }] },
  ];
  ctx.scheduleSave();
  ctx.scheduleSave();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 240);
  timers.shift().fn();
  assert.deepEqual(events, ['save', 'save', 'render', 'save']);
  assert.equal(timers.length, 0);
  assert.equal(router.snapshot.refs.length, 2);
  assert.equal(router.snapshot.refs[0].sourceId, 'a');
  assert.equal(router.snapshot.refs[0].name, 'first');
  assert.equal(router.snapshot.refs[1].kind, 'video');
  assert.equal(router.snapshot.texts.length, 1);
  assert.equal(router.snapshot.texts[0].text, 'ink');
  generator.sources = [{ id: 'direct' }];
  const forwarded = ctx.generatorSources(generator);
  assert.deepEqual(forwarded.map(s => s.id), ['direct', 'r:0', 'r:1', 'r:t0']);
  assert.equal(forwarded[1].preview, '/pic.png');
  assert.equal(forwarded[3].prompt, 'ink');
  assert.equal(generator.sources.length, 1);
});

test('unchanged and disconnected inputs keep the last snapshot; new content replaces it', () => {
  const { ctx, router, events, timers } = routers();
  function sync(sources) {
    router.sources = sources;
    ctx.scheduleSave();
    timers.shift().fn();
  }
  sync([{ prompt: 'v1' }]);
  const first = router.snapshot;
  assert.equal(first.texts[0].text, 'v1');
  events.length = 0;
  sync([{ prompt: 'v1' }]);
  sync([]);
  assert.equal(router.snapshot, first);
  assert.deepEqual(events, ['save', 'save']);
  sync([{ prompt: 'v2' }]);
  assert.equal(router.snapshot.texts[0].text, 'v2');
  assert.equal(first.texts[0].text, 'v1');
});
