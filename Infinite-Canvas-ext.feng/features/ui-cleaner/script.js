/*!
 * script.js — ComfyUI 风格多级级联收纳菜单与 UI 净化
 * (Infinite-Canvas-ext.feng with Anti-jitter Safe Hover Logic)
 */
(function () {
    'use strict';

    // 1. 全局兼容垫片：防止同事插件未定义变量导致视频生成卡死
    window.happyHorseI2V = false;

    // 2. 5 大核心精简分类规则定义
    const CATEGORIES = [
        {
            key: 'input',
            title: '📁 基础与输入',
            match: function (btn, text) {
                const click = btn.getAttribute('onclick') || '';
                return click.includes("'image'") || click.includes("'prompt'") || click.includes("'loop'") || click.includes("'llm'") ||
                    text.includes('上传') || text.includes('提示词') || text.includes('循环') || text.includes('LLM');
            }
        },
        {
            key: 'generation',
            title: '🎨 图像与视频生成',
            match: function (btn, text) {
                const click = btn.getAttribute('onclick') || '';
                return click.includes("'generator'") || click.includes("'video'") || click.includes("'msgen'") || click.includes("'rh'") || click.includes("'comfy'") || click.includes("'ltxDirector'") ||
                    text.includes('API生成') || text.includes('视频生成') || text.includes('Modelscope') || text.includes('RunningHub') || text.includes('ComfyUI') || text.includes('LTX');
            }
        },
        {
            key: 'enhancement',
            title: '✨ 图像精修与增强',
            match: function (btn, text) {
                return btn.dataset.fengMattingMenu || btn.dataset.fengUpscaleMenu || btn.dataset.fengOutpaintMenu ||
                    text.includes('抠图') || text.includes('扩图') || text.includes('放大') || text.includes('超分') || text.includes('Outpaint') || text.includes('Matting') || text.includes('Upscale');
            }
        },
        {
            key: 'tools',
            title: '🛠️ 工具与中转',
            match: function (btn, text) {
                const click = btn.getAttribute('onclick') || '';
                return click.includes("'router'") || click.includes("'output'") ||
                    text.includes('路由中转') || text.includes('Output');
            }
        },
        {
            key: 'publish',
            title: '🚀 发布与调度',
            match: function (btn, text) {
                return btn.dataset.zcCreate || btn.dataset.zmpCreate || btn.dataset.tkPublishCreate || btn.dataset.batchRunnerV2Create ||
                    text.includes('TikTok') || text.includes('紫鸟') || text.includes('排期发布') || text.includes('批量运行');
            }
        }
    ];

    let cachedButtonsMap = new Map();

    /* 构建并组织 ComfyUI 风格的多级级联菜单 */
    function buildComfyMenu() {
        const menu = document.getElementById('createMenu');
        if (!menu) return;

        // 收集所有挂载在菜单上的真实按钮
        const buttons = Array.from(menu.querySelectorAll('button.menu-btn'));
        if (!buttons.length && cachedButtonsMap.size === 0) return;

        // 记录或更新按钮缓存
        buttons.forEach(btn => {
            const text = (btn.innerText || btn.textContent || '').trim();
            if (text && !cachedButtonsMap.has(text)) {
                cachedButtonsMap.set(text, btn.cloneNode(true));
            }
        });

        // 按分类对按钮归组
        const groups = {};
        CATEGORIES.forEach(cat => { groups[cat.key] = []; });
        const others = [];

        const sourceButtons = buttons.length > 0 ? buttons : Array.from(cachedButtonsMap.values()).map(b => b.cloneNode(true));

        sourceButtons.forEach(btn => {
            const text = (btn.innerText || btn.textContent || '').trim();
            let matched = false;
            for (const cat of CATEGORIES) {
                if (cat.match(btn, text)) {
                    groups[cat.key].push(btn);
                    matched = true;
                    break;
                }
            }
            if (!matched) {
                if (text.includes('抠图') || text.includes('扩图') || text.includes('放大')) {
                    groups['enhancement'].push(btn);
                } else {
                    others.push(btn);
                }
            }
        });

        // 清空原菜单内容并构建 ComfyUI 级联 DOM 结构
        menu.innerHTML = '';
        menu.classList.add('comfy-cascading-menu');

        // 1. 顶部搜索框
        const searchWrap = document.createElement('div');
        searchWrap.className = 'comfy-menu-search-wrap';

        const searchIcon = document.createElement('span');
        searchIcon.className = 'comfy-menu-search-icon';
        searchIcon.textContent = '🔍';

        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.className = 'comfy-menu-search-input';
        searchInput.placeholder = '搜索节点 (按名称/功能)...';
        searchInput.autocomplete = 'off';

        searchWrap.appendChild(searchIcon);
        searchWrap.appendChild(searchInput);
        menu.appendChild(searchWrap);

        // 2. 分类折叠列表容器
        const categoriesContainer = document.createElement('div');
        categoriesContainer.className = 'comfy-categories-container';
        categoriesContainer.style.display = 'flex';
        categoriesContainer.style.flexDirection = 'column';
        categoriesContainer.style.gap = '2px';

        // 3. 搜索结果面板容器
        const searchResultsContainer = document.createElement('div');
        searchResultsContainer.className = 'comfy-search-results';
        searchResultsContainer.style.display = 'none';

        // 辅助：给分类项挂载防手抖悬停控制
        function attachSafeHover(catItem, subPanel) {
            let hideTimer = null;

            function show() {
                if (hideTimer) {
                    clearTimeout(hideTimer);
                    hideTimer = null;
                }
                // 关闭其他已激活的分类项
                categoriesContainer.querySelectorAll('.comfy-cat-item').forEach(el => {
                    if (el !== catItem) el.classList.remove('active');
                });
                catItem.classList.add('active');

                // 检测边界
                const rect = catItem.getBoundingClientRect();
                const subWidth = 215;
                if (rect.right + subWidth > window.innerWidth) {
                    subPanel.classList.add('flip-left');
                } else {
                    subPanel.classList.remove('flip-left');
                }
            }

            function scheduleHide() {
                if (hideTimer) clearTimeout(hideTimer);
                hideTimer = setTimeout(function () {
                    catItem.classList.remove('active');
                    hideTimer = null;
                }, 220); // 220ms 丝滑防滑脱缓冲
            }

            catItem.addEventListener('mouseenter', show);
            catItem.addEventListener('mouseleave', scheduleHide);
            subPanel.addEventListener('mouseenter', show);
            subPanel.addEventListener('mouseleave', scheduleHide);

            catItem.addEventListener('click', function (e) {
                if (e.target.closest('button.menu-btn')) return;
                show();
            });
        }

        // 挂载各分类及二级子菜单
        CATEGORIES.forEach(cat => {
            const btnList = groups[cat.key];
            if (!btnList || btnList.length === 0) return;

            const catItem = document.createElement('div');
            catItem.className = 'comfy-cat-item';
            catItem.setAttribute('data-cat-key', cat.key);

            const titleSpan = document.createElement('span');
            titleSpan.className = 'comfy-cat-title';
            titleSpan.textContent = cat.title;

            const arrowSpan = document.createElement('span');
            arrowSpan.className = 'comfy-cat-arrow';
            arrowSpan.textContent = '›';

            const subPanel = document.createElement('div');
            subPanel.className = 'comfy-submenu-panel';

            btnList.forEach(origBtn => {
                const subBtn = origBtn.cloneNode(true);
                subBtn.onclick = function (e) {
                    e.stopPropagation();
                    closeComfyMenu();
                    if (typeof origBtn.onclick === 'function') {
                        origBtn.onclick.call(origBtn, e);
                    } else if (origBtn.getAttribute('onclick')) {
                        try { eval(origBtn.getAttribute('onclick')); } catch (_) {}
                    } else {
                        origBtn.click();
                    }
                };
                subPanel.appendChild(subBtn);
            });

            catItem.appendChild(titleSpan);
            catItem.appendChild(arrowSpan);
            catItem.appendChild(subPanel);

            attachSafeHover(catItem, subPanel);
            categoriesContainer.appendChild(catItem);
        });

        // 挂载其他未分类项
        if (others.length > 0) {
            const catItem = document.createElement('div');
            catItem.className = 'comfy-cat-item';

            const titleSpan = document.createElement('span');
            titleSpan.className = 'comfy-cat-title';
            titleSpan.textContent = '📦 其他扩展';

            const arrowSpan = document.createElement('span');
            arrowSpan.className = 'comfy-cat-arrow';
            arrowSpan.textContent = '›';

            const subPanel = document.createElement('div');
            subPanel.className = 'comfy-submenu-panel';
            others.forEach(origBtn => {
                const subBtn = origBtn.cloneNode(true);
                subBtn.onclick = function (e) {
                    e.stopPropagation();
                    closeComfyMenu();
                    origBtn.click();
                };
                subPanel.appendChild(subBtn);
            });

            catItem.appendChild(titleSpan);
            catItem.appendChild(arrowSpan);
            catItem.appendChild(subPanel);
            attachSafeHover(catItem, subPanel);
            categoriesContainer.appendChild(catItem);
        }

        menu.appendChild(categoriesContainer);
        menu.appendChild(searchResultsContainer);

        // 4. 实时搜索过滤逻辑
        searchInput.addEventListener('input', function () {
            const query = (searchInput.value || '').trim().toLowerCase();
            if (!query) {
                categoriesContainer.style.display = 'flex';
                searchResultsContainer.style.display = 'none';
                searchResultsContainer.innerHTML = '';
                return;
            }

            categoriesContainer.style.display = 'none';
            searchResultsContainer.style.display = 'flex';
            searchResultsContainer.innerHTML = '';

            const allBtns = Array.from(categoriesContainer.querySelectorAll('button.menu-btn'));
            const matched = allBtns.filter(btn => {
                const text = (btn.innerText || btn.textContent || '').toLowerCase();
                return text.includes(query);
            });

            if (matched.length === 0) {
                searchResultsContainer.innerHTML = '<div class="comfy-empty-hint">未找到匹配节点</div>';
            } else {
                matched.forEach(origBtn => {
                    const item = origBtn.cloneNode(true);
                    item.onclick = function (e) {
                        e.stopPropagation();
                        closeComfyMenu();
                        origBtn.click();
                    };
                    searchResultsContainer.appendChild(item);
                });
            }
        });

        searchInput.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') {
                const firstBtn = searchResultsContainer.querySelector('button.menu-btn');
                if (firstBtn) {
                    e.preventDefault();
                    firstBtn.click();
                }
            }
        });

        // 图标刷新
        if (typeof window.refreshIconsSoon === 'function') {
            try { window.refreshIconsSoon(); } catch (_) {}
        } else if (typeof lucide !== 'undefined' && lucide.createIcons) {
            try { lucide.createIcons(); } catch (_) {}
        }
    }

    function closeComfyMenu() {
        const menu = document.getElementById('createMenu');
        if (menu) {
            menu.classList.remove('open');
            menu.style.display = 'none';
            menu.querySelectorAll('.comfy-cat-item').forEach(el => el.classList.remove('active'));
        }
        if (typeof window.closeCreateMenu === 'function') {
            try { window.closeCreateMenu(); } catch (_) {}
        }
    }

    function hookCreateMenu() {
        const origOpenCreateMenu = window.openCreateMenu;
        if (typeof origOpenCreateMenu === 'function') {
            window.openCreateMenu = function () {
                var res = origOpenCreateMenu.apply(this, arguments);
                setTimeout(function () {
                    buildComfyMenu();
                    const menu = document.getElementById('createMenu');
                    if (menu) {
                        const rect = menu.getBoundingClientRect();
                        if (rect.bottom > window.innerHeight - 20) {
                            menu.style.top = Math.max(10, window.innerHeight - rect.height - 20) + 'px';
                        }
                        if (rect.right > window.innerWidth - 225) {
                            menu.style.left = Math.max(10, window.innerWidth - 235) + 'px';
                        }
                        const searchInp = menu.querySelector('.comfy-menu-search-input');
                        if (searchInp) {
                            searchInp.value = '';
                            const cats = menu.querySelector('.comfy-categories-container');
                            const resPan = menu.querySelector('.comfy-search-results');
                            if (cats) cats.style.display = 'flex';
                            if (resPan) resPan.style.display = 'none';
                        }
                    }
                }, 10);
                return res;
            };
        }

        const menu = document.getElementById('createMenu');
        if (menu) {
            const observer = new MutationObserver(mutations => {
                for (const m of mutations) {
                    if (m.type === 'attributes' && m.attributeName === 'class') {
                        if (menu.classList.contains('open') && !menu.querySelector('.comfy-menu-search-wrap')) {
                            buildComfyMenu();
                        }
                    }
                }
            });
            observer.observe(menu, { attributes: true });
        }
    }

    function hookSidebarClickExpand() {
        const sidebar = document.getElementById('studioSidebar');
        const logo = document.getElementById('sidebarLogoToggle');
        if (!sidebar || !logo || sidebar.dataset.fengSidebarExpandReady === '1') return;
        sidebar.dataset.fengSidebarExpandReady = '1';

        logo.addEventListener('click', function () {
            const expanded = sidebar.classList.toggle('feng-sidebar-click-expanded');
            sidebar.classList.toggle('feng-sidebar-click-collapsed', !expanded);
            logo.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () {
            hookCreateMenu();
            hookSidebarClickExpand();
        });
    } else {
        hookCreateMenu();
        hookSidebarClickExpand();
    }

    console.log('[FengFeatures] ComfyUI 风格多级收纳菜单与侧栏收纳交互挂载就绪');
})();
