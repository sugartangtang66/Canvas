/**
 * selftest_cascade_fix.js — 验证 canvas-ext-cascade-fix.js 核心逻辑
 */
const assert = require('assert');

global.window = global;
global.window.location = { pathname: '/static/canvas.html' };
global.document = {
  readyState: 'complete',
  location: global.window.location,
  addEventListener: () => {}
};

// 模拟画布数据
global.nodes = [
  { id: 'prompt_1', type: 'prompt', text: 'cat' },
  { id: 'gen_1', type: 'generator', running: false, prompt: 'cat' },
  { id: 'api_1', type: 'api', running: false, prompt: 'cat2' },
  { id: 'wf_1', type: 'workflowRunner', running: false }
];
global.connections = [
  { from: 'prompt_1', to: 'gen_1' },
  { from: 'gen_1', to: 'api_1' }
];

let wfRunnerHandled = false;
global.handleCheckpointedCascadeButton = async function(targetId) {
  if (targetId === 'wf_1') {
    wfRunnerHandled = true;
    return true;
  }
  // 模拟同事插件对非 workflowRunner 节点返回 false
  return false;
};

global.computeCascadeOrder = function(targetId) {
  if (targetId === 'api_1') return ['gen_1', 'api_1'];
  if (targetId === 'gen_1') return ['gen_1'];
  return [];
};

let executedNodes = [];
global.runCascadeNodeByType = async function(node, opts) {
  executedNodes.push(node.id);
};

global.refreshNodes = () => {};
global.beginCascade = (targetId, order) => ({ message: 'running', targetId });
global.finalizeCascade = (targetId, status) => {
  executedNodes.push(`finalize:${status}`);
};

// 加载修复脚本
require('../static/canvas-ext-cascade-fix.js');

(async function runTests() {
  console.log('--- 测试 1: 验证 workflowRunner 节点继续走同事断点模块 ---');
  await window.handleCheckpointedCascadeButton('wf_1');
  assert.strictEqual(wfRunnerHandled, true, 'workflowRunner 应该由原 handleCheckpointedCascadeButton 处理');
  console.log('✓ workflowRunner 路由正确');

  console.log('--- 测试 2: 验证普通 API 节点触发拓扑级联运行 ---');
  executedNodes = [];
  const res = await window.handleCheckpointedCascadeButton('api_1');
  assert.strictEqual(res, true, '普通生成节点一键运行应该返回 true');
  assert.deepStrictEqual(executedNodes, ['gen_1', 'api_1', 'finalize:done'], '应该按拓扑顺序串行执行 gen_1 -> api_1 并最终完成');
  console.log('✓ 普通 API 节点级联拓扑执行正确');

  console.log('\n================ 级联修复自测试全部通过！ ================');
})();
