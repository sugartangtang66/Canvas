'use strict';

// 仅供测试进程预加载。拦住意外请求，包括本机画布和网关。
function blocked() {
  throw new Error('Feng 离线测试禁止网络请求，请使用测试替身');
}
globalThis.fetch = blocked;
require('node:net').Socket.prototype.connect = blocked;
require('node:dgram').Socket.prototype.send = blocked;
for (const dns of [require('node:dns'), require('node:dns/promises')]) {
  for (const key of Object.keys(dns)) {
    if (/^(lookup|resolve|reverse)/.test(key)) dns[key] = blocked;
  }
}
