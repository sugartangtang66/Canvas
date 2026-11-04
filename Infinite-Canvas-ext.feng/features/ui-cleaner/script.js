(function () {
    'use strict';

    // 1. 全局兼容垫片：防止同事插件未定义变量导致视频生成卡死
    window.happyHorseI2V = false;

    // 2. 右键菜单分类组织逻辑
    const CATEGORIES = [
        {
            title: '🚀 发布与调度',
            match: function (btn, text) {
                return btn.dataset.zcCreate || btn.dataset.zmpCreate || btn.dataset.tkPublishCreate || btn.dataset.batchRunnerV2Create ||
                    text.includes('TikTok') || text.includes('紫鸟') || text.includes('排期发布') || text.includes('批量运行');
            }
        },
        {
            title: '📁 基础与输入',
            match: function (btn, text) {
                const click = btn.getAttribute('onclick') || '';
                return click.includes("'image'") || click.includes("'prompt'") || click.includes("'loop'") || click.includes("'llm'") ||
                    text.includes('上传') || text.includes('提示词') || text.includes('循环') || text.includes('LLM');
            }
        },
        {
            title: '🎨 图像与视频生成',
            match: function (btn, text) {
                const click = btn.getAttribute('onclick') || '';
                return click.includes("'generator'") || click.includes("'video'") || click.includes("'msgen'") || click.includes("'rh'") || click.includes("'comfy'") || click.includes("'ltxDirector'") ||
                    text.includes('API生成') || text.includes('视频生成') || text.includes('Modelscope') || text.includes('RH') || text.includes('RunningHub') || text.includes('ComfyUI') || text.includes('LTX');
            }
        },
        {
            title: '🛠️ 工具与中转',
            match: function (btn, text) {
                const click = btn.getAttribute('onclick') || '';
                return click.includes("'router'") || click.includes("'output'") ||
                    text.includes('路由中转') || text.includes('Output');
            }
        }
    ];

    function categorizeCreateMenu() {
        const menu = document.getElementById('createMenu');
        if (!menu) return;

        // 获取菜单中所有的按钮
        const buttons = Array.from(menu.querySelectorAll('button.menu-btn'));
        if (!buttons.length) return;

        // 如果已经分类过，且按钮数量未增加，则无需重复组织
        if (menu.dataset.categorized && menu.querySelectorAll('.menu-category-header').length >= 3) {
            return;
        }

        // 清空原有的分类标题
        menu.querySelectorAll('.menu-category-header').forEach(el => el.remove());

        // 将按钮按分类放入对应组
        const groups = {};
        CATEGORIES.forEach(cat => { groups[cat.title] = []; });
        const others = [];

        buttons.forEach(btn => {
            const text = (btn.innerText || btn.textContent || '').trim();
            let matched = false;
            for (const cat of CATEGORIES) {
                if (cat.match(btn, text)) {
                    groups[cat.title].push(btn);
                    matched = true;
                    break;
                }
            }
            if (!matched) {
                others.push(btn);
            }
        });

        // 重新按分类顺序挂载
        menu.innerHTML = '';
        CATEGORIES.forEach(cat => {
            const list = groups[cat.title];
            if (list && list.length > 0) {
                const header = document.createElement('div');
                header.className = 'menu-category-header';
                header.textContent = cat.title;
                menu.appendChild(header);
                list.forEach(btn => menu.appendChild(btn));
            }
        });

        if (others.length > 0) {
            const header = document.createElement('div');
            header.className = 'menu-category-header';
            header.textContent = '📦 其他';
            menu.appendChild(header);
            others.forEach(btn => menu.appendChild(btn));
        }

        menu.dataset.categorized = '1';
        if (typeof window.refreshIcons === 'function') {
            try { window.refreshIcons(menu); } catch (_) {}
        }
    }

    // 监听右键菜单打开事件
    function initMenuObserver() {
        const menu = document.getElementById('createMenu');
        if (!menu) {
            setTimeout(initMenuObserver, 300);
            return;
        }

        // 首次尝试整理
        categorizeCreateMenu();

        // 当 class 变为 open 时重新分类检查
        const observer = new MutationObserver(mutations => {
            for (const m of mutations) {
                if (m.type === 'attributes' && m.attributeName === 'class') {
                    if (menu.classList.contains('open')) {
                        categorizeCreateMenu();
                    }
                } else if (m.type === 'childList') {
                    // 如果有新按钮被动态追加
                    if (!menu.dataset.categorized) {
                        categorizeCreateMenu();
                    }
                }
            }
        });

        observer.observe(menu, { attributes: true, childList: true });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initMenuObserver);
    } else {
        initMenuObserver();
    }
})();
