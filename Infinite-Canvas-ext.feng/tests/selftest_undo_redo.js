/**
 * selftest_undo_redo.js — 验证 canvas-ext-undo-redo.js 核心状态机与逻辑
 */
const assert = require('assert');

// 模拟浏览器与 DOM 环境
global.window = global;
global.window.location = { pathname: '/static/canvas.html' };
global.document = {
  readyState: 'complete',
  location: global.window.location,
  head: { appendChild: () => {} },
  documentElement: { appendChild: () => {} },
  getElementById: (id) => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: (tag) => ({
    style: {},
    classList: { add: () => {}, remove: () => {}, contains: () => false },
    addEventListener: () => {},
    appendChild: () => {},
    setAttribute: () => {},
    querySelector: () => null
  }),
  body: { appendChild: () => {} }
};

let store = {};
global.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: (k) => { delete store[k]; },
  clear: () => { store = {}; }
};

// 模拟画布官方全局变量与函数
global.canvas = { id: 'test_canvas' };
global.nodes = [{ id: 'n1', type: 'image', x: 0, y: 0 }];
global.connections = [];
global.selected = new Set();
global.undoStack = [];
global.render = () => {};
global.scheduleSave = () => {};
global.serializableCanvasNodes = () => global.nodes;

// 官方原版 pushUndo / performUndo
global.pushUndo = function () {
  if (!global.canvas) return;
  global.undoStack.push({
    nodes: JSON.parse(JSON.stringify(global.nodes)),
    connections: JSON.parse(JSON.stringify(global.connections))
  });
};

global.performUndo = function () {
  if (!global.canvas || !global.undoStack.length) return;
  const state = global.undoStack.pop();
  global.nodes = state.nodes;
  global.connections = state.connections;
};

// 加载插件脚本
require('../static/canvas-ext-undo-redo.js');

console.log('--- 测试 1: 检查 API 注入与初始状态 ---');
assert(typeof window.performUndo === 'function', 'performUndo 应该挂载到全局');
assert(typeof window.performRedo === 'function', 'performRedo 应该挂载到全局');
assert(typeof window.FengUndoRedo === 'object', 'FengUndoRedo 命名空间应该存在');
assert.strictEqual(window.FengUndoRedo.getUndoCount(), 0, '初始撤销栈应该为空');
assert.strictEqual(window.FengUndoRedo.getRedoCount(), 0, '初始重做栈应该为空');
console.log('✓ API 注入与初始状态正确');

console.log('--- 测试 2: 撤销（Undo）与重做（Redo）双向状态流转 ---');
// 状态 0: 初始一个节点 n1
// 用户操作 1: 添加节点 n2
window.pushUndo();
nodes.push({ id: 'n2', type: 'prompt', x: 100, y: 100 });
assert.strictEqual(window.FengUndoRedo.getUndoCount(), 1, '产生 1 个撤销记录');

// 用户操作 2: 添加连线
window.pushUndo();
connections.push({ from: 'n1', to: 'n2' });
assert.strictEqual(window.FengUndoRedo.getUndoCount(), 2, '产生 2 个撤销记录');
assert.strictEqual(nodes.length, 2);
assert.strictEqual(connections.length, 1);

// 执行撤销 1: 应该撤销连线
window.performUndo();
assert.strictEqual(connections.length, 0, '撤销后连线应该恢复为 0');
assert.strictEqual(nodes.length, 2, '节点应保留 2 个');
assert.strictEqual(window.FengUndoRedo.getUndoCount(), 1, '剩余 1 个撤销记录');
assert.strictEqual(window.FengUndoRedo.getRedoCount(), 1, '产生 1 个重做记录');

// 执行撤销 2: 应该撤销节点 n2
window.performUndo();
assert.strictEqual(nodes.length, 1, '撤销后节点应该恢复为 1 个 (n1)');
assert.strictEqual(window.FengUndoRedo.getUndoCount(), 0, '撤销记录清空');
assert.strictEqual(window.FengUndoRedo.getRedoCount(), 2, '重做记录为 2 个');

// 执行重做 1: 应该重做节点 n2
window.performRedo();
assert.strictEqual(nodes.length, 2, '重做后节点应该恢复为 2 个 (n1, n2)');
assert.strictEqual(connections.length, 0, '连线尚未重做');
assert.strictEqual(window.FengUndoRedo.getUndoCount(), 1, '撤销记录变为 1');
assert.strictEqual(window.FengUndoRedo.getRedoCount(), 1, '重做记录变为 1');

// 执行重做 2: 应该重做连线
window.performRedo();
assert.strictEqual(nodes.length, 2, '重做后节点为 2 个');
assert.strictEqual(connections.length, 1, '重做后连线恢复为 1');
assert.strictEqual(window.FengUndoRedo.getUndoCount(), 2, '撤销记录恢复为 2');
assert.strictEqual(window.FengUndoRedo.getRedoCount(), 0, '重做记录清空');
console.log('✓ 撤销与重做流转正确');

console.log('--- 测试 3: 分支编辑清空 Redo 栈 ---');
window.performUndo(); // 撤销连线
assert.strictEqual(window.FengUndoRedo.getRedoCount(), 1);

// 用户没有重做，而是进行了新操作
window.pushUndo();
nodes.push({ id: 'n3', type: 'image', x: 200, y: 200 });
assert.strictEqual(window.FengUndoRedo.getRedoCount(), 0, '新操作产生后，重做栈必须自动清空');
console.log('✓ 分支编辑清空 Redo 栈测试通过');

console.log('--- 测试 4: 动态步数上限与持久化 ---');
window.FengUndoRedo.setMaxSteps(15);
assert.strictEqual(window.FengUndoRedo.getMaxSteps(), 15, '步数配置已保存为 15');
assert.strictEqual(localStorage.getItem('feng_undo_max_steps'), '15', '持久化到 localStorage 成功');

for (let i = 0; i < 30; i++) {
  window.pushUndo();
  nodes.push({ id: 'test_' + i, type: 'dummy' });
}
assert.strictEqual(window.FengUndoRedo.getUndoCount(), 15, '撤销栈深度严格被截断在最大 15 步');

// 范围边界校验
window.FengUndoRedo.setMaxSteps(5); // 小于 10，应自动 clamp 为 10
assert.strictEqual(window.FengUndoRedo.getMaxSteps(), 10);
window.FengUndoRedo.setMaxSteps(500); // 大于 300，应自动 clamp 为 300
assert.strictEqual(window.FengUndoRedo.getMaxSteps(), 300);
console.log('✓ 动态步数上限与持久化校验通过');

console.log('\n================ 所有自测试用例全部通过！ ================');
