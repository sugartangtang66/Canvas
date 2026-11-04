/**
 * UI 界面净化与兼容垫片
 */
(function() {
    'use strict';

    // 1. 全局变量兼容垫片：修复同事插件 canvas.js 中遗留的 happyHorseI2V 未定义异常
    if (typeof window.happyHorseI2V === 'undefined') {
        window.happyHorseI2V = false;
    }

    // 2. 首页自动激活有效 Tab：如果当前处于首页且被隐藏的本地功能处于 active，自动切换至无限画布
    document.addEventListener('DOMContentLoaded', function() {
        try {
            var activeNav = document.querySelector('.nav-item.active');
            if (activeNav) {
                var clickAttr = activeNav.getAttribute('onclick') || '';
                // 如果当前选中的是已经隐藏的本地生图/编辑等功能
                if (clickAttr.includes('zimage') || clickAttr.includes('enhance') || clickAttr.includes('klein') || clickAttr.includes('angle') || clickAttr.includes('online') || clickAttr.includes('gpt-chat')) {
                    var canvasNav = document.querySelector('.nav-item[onclick*="\'canvas\'"]');
                    if (canvasNav && typeof window.switchUI === 'function') {
                        window.switchUI(canvasNav, 'canvas');
                    }
                }
            }
        } catch (e) {
            console.warn('[UICleaner] 首页导航切换检查异常:', e);
        }
    });
})();
