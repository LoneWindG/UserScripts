// ==UserScript==
// @name         Jenkins 配置页面参数折叠工具
// @namespace    http://tampermonkey.net/
// @version      2.0
// @description  Jenkins 配置页面折叠工具
// @author       Gemini
// @match        *://*/job/*/configure
// @match        *://*/*/job/*/configure
// @grant        none
// ==/UserScript==

(function() {
    'use strict';

    // ====== 配置项 ======
    const DEFAULT_COLLAPSED = true;             // 页面初始化时是否默认全部折叠单个条目？ true=是, false=否
    const DEFAULT_PARAM_GROUP_COLLAPSED = false;// 页面初始化时是否默认收起整个参数组？ false=默认展开
    const AUTO_COLLAPSE_NEW_ITEMS = false;      // 手动新增条目（参数/步骤/secret/task等）是否自动折叠？ false=保持展开
    const COMPACT_TYPE_LABEL = true;            // 类型标签格式：true=首字母大写去空格（如 SecretText），false=保留空格（如 Secret text）
    const INITIAL_GRACE_MS = 1200;              // 页面加载完成后判定为“初始加载阶段”的缓冲毫秒数
    let globalShowDesc = false;                 // 是否默认全局显示参数描述？ true=是, false=否
    // ====================

    // URL路径检查，确保只在任务配置页运行
    if (!/\/job\/.*\/configure(?:\?.*)?$/.test(window.location.href)) return;

    // 使用 WeakSet 记录已初始化节点与已绑定删除确认的按钮，避免 Jenkins 重写 className 导致重复初始化
    const processedChunks = new WeakSet();
    const boundDeleteBtns = new WeakSet();

    // 拖拽状态追踪（防止 MutationObserver 在拖拽中途误处理浮层副本，并兜底同步占位块/拖拽条样式）
    let isDraggingChunk = false;
    let activeDrag = null;
    let pendingMainLoop = false;

    // 批量初始折叠队列（读写分离，减少重排与闪烁）
    let autoCollapseQueue = [];
    let autoCollapseTimer = null;

    // 整个参数组（含添加参数按钮）的折叠状态与已隐藏元素记录
    let globalParamGroupCollapsed = DEFAULT_PARAM_GROUP_COLLAPSED;
    let paramGroupHiddenEls = [];

    // 标记是否仍处于页面初始加载阶段（用于区分“已有条目”与“用户手动新增条目”）
    let isInitialPhase = true;
    let initialPhaseTimer = null;

    function scheduleEndInitialPhase() {
        if (initialPhaseTimer || !isInitialPhase) return;
        initialPhaseTimer = setTimeout(() => {
            isInitialPhase = false;
        }, INITIAL_GRACE_MS);
    }

    // 若用户在初始缓冲期内就主动点击了各类“添加/Add”入口，立即结束初始阶段，确保刚新增的条目保持展开
    document.addEventListener('click', (e) => {
        if (!isInitialPhase) return;
        const target = e.target;
        if (!target || typeof target.closest !== 'function') return;

        const addTrigger = target.closest(
            '.repeatable-add, .hetero-list-add, .jenkins-dropdown__item, .yuimenuitem, .yuimenuitemlabel, [data-type]'
        );
        const btn = target.closest('button, a');
        const isAddText = btn && /\badd\b|添加|新增/i.test(btn.textContent || '');
        if (addTrigger || isAddText) {
            isInitialPhase = false;
        }
    }, true);

    // Credentials Binding（Use secret text(s) or file(s)）常见变量名字段
    const SECRET_VAR_SELECTOR = [
        'input[name="_.variable"]', 'input[name="variable"]',
        'input[name="_.usernameVariable"]', 'input[name="usernameVariable"]',
        'input[name="_.passwordVariable"]', 'input[name="passwordVariable"]',
        'input[name="_.keyFileVariable"]', 'input[name="keyFileVariable"]',
        'input[name="_.passphraseVariable"]', 'input[name="passphraseVariable"]',
        'input[name="_.keystoreVariable"]', 'input[name="keystoreVariable"]',
        'input[name="_.aliasVariable"]', 'input[name="aliasVariable"]',
        'input[name="bindings.variable"]'
    ].join(', ');

    // 向页面注入全局统一的样式表
    const styleBlock = document.createElement('style');
    styleBlock.innerHTML = `
        /* 【通用基础样式】适用于 “▲ 折叠” 按钮 —— 白底细边框 */
        .jk-btn-param {
            padding: 4px 12px;
            font-size: 12px;
            cursor: pointer;
            border: 1px solid #cbd5e1;
            background: #fff;
            border-radius: 4px;
            font-weight: bold;
            color: #475569;
            display: inline-block;
            vertical-align: middle;
            outline: none;
            transition: background 0.15s ease-in-out, border-color 0.15s ease-in-out, box-shadow 0.1s ease-in-out;
        }
        .jk-btn-param:hover {
            background: #f8fafc;
            border-color: #64748b;
            color: #1e293b;
        }
        .jk-btn-param:active {
            box-shadow: 0 0 0 3px rgba(71, 85, 105, 0.2);
        }

        /* “▼ 展开” 按钮 —— 悬停加重色与顶部 4 个按钮一致（#e2e8f0 / 边框 #94a3b8），不改变文字颜色 */
        .jk-btn-expand-only {
            background: #ffffff !important;
            border-color: #cbd5e1;
            color: #475569;
        }
        .jk-btn-expand-only:hover {
            background: #e2e8f0 !important;
            border-color: #94a3b8 !important;
            color: #475569 !important;
        }

        /* 顶部全局控制按钮样式 —— 底色与折叠卡片统一为 #f7f7f7，悬停采用原填充色 #e2e8f0 */
        .jk-btn-global {
            padding: 5px 12px;
            background: #f7f7f7;
            border: 1px solid #cbd5e1;
            cursor: pointer;
            border-radius: 4px;
            font-size: 12px;
            font-weight: bold;
            color: #334155;
            outline: none;
            transition: background 0.15s ease-in-out, border-color 0.15s ease-in-out, box-shadow 0.1s ease-in-out;
        }
        .jk-btn-global:hover {
            background: #e2e8f0;
            border-color: #94a3b8;
        }
        .jk-btn-global:active {
            box-shadow: 0 0 0 3px rgba(51, 65, 85, 0.25);
        }

        /* 凭据变量名标签芯片样式（透明无填充色，保留细边框以清晰分隔多变量） */
        .jk-var-chip {
            display: inline-block;
            padding: 1px 7px;
            background: transparent;
            border: 1px solid #94a3b8;
            border-radius: 3px;
            color: #0f172a;
            font-family: monospace;
            font-size: 13px;
            font-weight: bold;
            line-height: 1.4;
            white-space: nowrap;
        }

        /* 无原生标题的 Post build task 子条目顶部折叠栏 */
        .jk-task-header {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 4px 0 8px 0;
        }

        /* 折叠态卡片：以 data-jk-collapsed 为主（不受 Jenkins repeatable.js 重写 className 影响）
           与顶部 4 个按钮统一使用 #f7f7f7 灰白底，默认保留原生虚线边框 */
        .repeated-chunk.jk-collapsed,
        .repeated-chunk[data-jk-collapsed="1"] {
            padding: 8px 14px 8px var(--jk-collapsed-pad-left, 6px);
            background: #f7f7f7;
            box-shadow: none;
            box-sizing: border-box;
        }
        /* 仅当展开态本身没有虚线边框时才补齐虚线框兜底 */
        .repeated-chunk.jk-needs-dashed-border.jk-collapsed,
        .repeated-chunk[data-jk-needs-border="1"][data-jk-collapsed="1"] {
            border: 1px dashed var(--card-border-color, var(--input-border, #cbd5e1));
            border-radius: 6px;
        }

        /* 通过 CSS 规则统一隐藏折叠态非摘要子节点，避免行内 display:none 被遗留导致空虚线框 */
        .repeated-chunk[data-jk-collapsed="1"] > :not(.jk-param-summary) {
            display: none !important;
        }

        /* 摘要容器零 margin / 零边框 / 透明背景，尺寸完全贴合 .repeated-chunk */
        .jk-param-summary {
            display: none;
            flex-direction: column;
            gap: 6px;
            margin: 0;
            padding: 0;
            border: none;
            background: transparent;
            box-shadow: none;
        }
        .repeated-chunk[data-jk-collapsed="1"] > .jk-param-summary,
        .repeated-chunk.jk-collapsed > .jk-param-summary {
            display: flex !important;
        }

        /* 摘要顶行：gap 6px + 手柄右留白 6px + margin-right 2px = 图标到 [类型] 约 14px */
        .jk-param-top-row {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
            gap: 6px;
            min-height: 24px;
        }
        .jk-param-top-row > .jk-btn-expand-only {
            margin-left: 2px;
        }

        /* 拖拽过程中关闭过渡动画，保证与鼠标和槽位同步 */
        .repeated-chunk[data-jk-collapsed="1"].sortable-ghost,
        .repeated-chunk[data-jk-collapsed="1"].sortable-chosen,
        .repeated-chunk[data-jk-collapsed="1"].sortable-drag,
        .repeated-chunk[data-jk-collapsed="1"].sortable-fallback,
        .repeated-chunk[data-jk-collapsed="1"].jk-drag-ghost,
        .repeated-chunk[data-jk-collapsed="1"].jk-drag-active {
            transition: none !important;
        }

        /* 拖拽占位块（Ghost）：与展开态一致 —— 内部全空 + 蓝色边框，按原始边框宽度精确补偿避免跳动 */
        .repeated-chunk[data-jk-collapsed="1"].sortable-ghost,
        .repeated-chunk[data-jk-collapsed="1"].jk-drag-ghost {
            padding:
                calc(8px + var(--jk-orig-bw, 1px) - 2px)
                calc(14px + var(--jk-orig-bw, 1px) - 2px)
                calc(8px + var(--jk-orig-bw, 1px) - 2px)
                calc(var(--jk-collapsed-pad-left, 6px) + var(--jk-orig-bw, 1px) - 2px) !important;
            background: transparent !important;
            border: 2px solid var(--accent-color, var(--blue, #0b6aa2)) !important;
            box-shadow: none !important;
            opacity: 1 !important;
        }
        .repeated-chunk[data-jk-collapsed="1"].sortable-ghost > .jk-param-summary,
        .repeated-chunk[data-jk-collapsed="1"].jk-drag-ghost > .jk-param-summary {
            visibility: hidden !important;
        }

        /* 跟随鼠标移动的拖拽条（Drag / Fallback）：同尺寸蓝色高亮条目 */
        .repeated-chunk[data-jk-collapsed="1"].sortable-fallback,
        .repeated-chunk[data-jk-collapsed="1"].sortable-drag,
        .repeated-chunk[data-jk-collapsed="1"].jk-drag-active {
            padding:
                calc(8px + var(--jk-orig-bw, 1px) - 2px)
                calc(14px + var(--jk-orig-bw, 1px) - 2px)
                calc(8px + var(--jk-orig-bw, 1px) - 2px)
                calc(var(--jk-collapsed-pad-left, 6px) + var(--jk-orig-bw, 1px) - 2px) !important;
            background: rgba(11, 106, 162, 0.14) !important;
            background: color-mix(in srgb, var(--accent-color, var(--blue, #0b6aa2)) 14%, var(--background, #ffffff)) !important;
            border: 2px solid var(--accent-color, var(--blue, #0b6aa2)) !important;
            box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15) !important;
            opacity: 0.95 !important;
        }
        .repeated-chunk[data-jk-collapsed="1"].sortable-fallback > .jk-param-summary,
        .repeated-chunk[data-jk-collapsed="1"].sortable-drag > .jk-param-summary,
        .repeated-chunk[data-jk-collapsed="1"].jk-drag-active > .jk-param-summary {
            visibility: visible !important;
        }

        /* 折叠态统一拖拽手柄：24×24 正方形热区 + 整数像素居中 12×10 加粗三道杠（无奇偶差异）
           左边距恢复 v1.8 基准，保留 margin-right: 2px 与右侧 [类型] 保持舒适间距 */
        .jk-param-summary .dd-handle.jk-dd-handle-moved {
            position: relative !important;
            left: auto !important;
            top: auto !important;
            right: auto !important;
            bottom: auto !important;
            transform: none !important;
            flex-shrink: 0;
            width: 24px !important;
            height: 24px !important;
            min-width: 24px !important;
            min-height: 24px !important;
            padding: 0 !important;
            margin: 0 2px 0 0 !important;
            box-sizing: border-box !important;
            align-self: center;
            cursor: move !important;
            user-select: none;
            border-radius: 5px !important;
            background-image: none !important;
            background-color: transparent !important;
            transition: background-color 0.15s ease;
        }
        .jk-param-summary .dd-handle.jk-dd-handle-moved::before {
            content: "" !important;
            display: block !important;
            position: absolute !important;
            left: 6px !important;
            top: 11px !important;
            transform: none !important;
            width: 12px !important;
            height: 2px !important;
            margin: 0 !important;
            padding: 0 !important;
            border: none !important;
            border-radius: 1px !important;
            background: #64748b !important;
            box-shadow: 0 -4px 0 #64748b, 0 4px 0 #64748b !important;
            opacity: 1 !important;
        }
        .jk-param-summary .dd-handle.jk-dd-handle-moved::after {
            content: none !important;
            display: none !important;
        }
        .jk-param-summary .dd-handle.jk-dd-handle-moved:hover {
            cursor: move !important;
            background-color: rgba(15, 23, 42, 0.11) !important;
            background-color: color-mix(in srgb, var(--text-color, #0f172a) 11%, transparent) !important;
        }
        .jk-param-summary .dd-handle.jk-dd-handle-moved:hover::before {
            background: #475569 !important;
            box-shadow: 0 -4px 0 #475569, 0 4px 0 #475569 !important;
        }
        .jk-param-summary .dd-handle.jk-dd-handle-moved:active {
            cursor: move !important;
            background-color: rgba(15, 23, 42, 0.18) !important;
            background-color: color-mix(in srgb, var(--text-color, #0f172a) 18%, transparent) !important;
        }
    `;
    document.head.appendChild(styleBlock);

    // 仅查找属于当前 chunk 自身的元素，避免跨层级误匹配到嵌套子 .repeated-chunk 内的节点
    function getOwnElements(chunk, selector) {
        return Array.from(chunk.querySelectorAll(selector))
            .filter(el => el.closest('.repeated-chunk') === chunk);
    }

    function getOwnElement(chunk, selector) {
        return getOwnElements(chunk, selector)[0] || null;
    }

    function getOwnHeader(chunk) {
        return getOwnElement(chunk, '.repeated-chunk__header');
    }

    // 仅获取当前 chunk 自身原本就存在的 .dd-handle（不跨入嵌套子 chunk）
    function getOwnDragHandle(chunk, header) {
        if (header) {
            const inHeader = Array.from(header.querySelectorAll('.dd-handle'))
                .find(el => el.closest('.repeated-chunk') === chunk);
            if (inHeader) return inHeader;
        }
        return getOwnElements(chunk, '.dd-handle')
            .find(el => !el.closest('template, script, .repeatable-template, .jk-param-summary')) || null;
    }

    // 判断是否为拖拽库生成的浮层副本
    function isDragClone(el) {
        if (!el || !el.classList || !el.classList.contains('repeated-chunk')) return false;
        if (el.classList.contains('sortable-fallback') ||
            el.classList.contains('sortable-drag') ||
            el.classList.contains('gu-mirror') ||
            el.parentElement === document.body) {
            return true;
        }
        return getComputedStyle(el).position === 'fixed';
    }

    // 提取干净的标题文本（保留单词间空格，供后续格式化使用）
    function extractHeaderText(header) {
        if (!header) return '';
        const clone = header.cloneNode(true);
        clone.querySelectorAll(
            '.jk-btn-param, .jk-param-summary, .jk-task-fold-bar, .repeatable-delete, .jenkins-help-button, .dd-handle, .help, svg, script, style'
        ).forEach(el => el.remove());
        return (clone.textContent || '')
            .replace(/[➖?？]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    // 清理可能因 Jenkins cloneNode 遗留的无事件旧 DOM 痕迹（若旧摘要栏里暂存着原生 .dd-handle 先救回）
    function cleanupStaleArtifacts(chunk, header) {
        chunk.classList.remove('jk-collapsed', 'jk-needs-dashed-border', 'jk-drag-ghost', 'jk-drag-active');
        delete chunk.dataset.jkCollapsed;
        delete chunk.dataset.jkNeedsBorder;
        chunk.style.removeProperty('--jk-collapsed-pad-left');
        chunk.style.removeProperty('--jk-orig-bw');
        chunk.style.padding = '';
        chunk.style.border = '';

        Array.from(chunk.children).forEach(el => {
            if (el.classList.contains('jk-param-summary')) {
                el.querySelectorAll('.dd-handle').forEach(h => {
                    h.classList.remove('jk-dd-handle-moved');
                    const host = (header && header.isConnected) ? header : chunk;
                    host.insertBefore(h, host.firstChild);
                });
                el.remove();
            } else if (el.classList.contains('jk-task-fold-bar')) {
                el.remove();
            } else if (el.dataset && el.dataset.jkHidden) {
                if (el.dataset.jkOrigDisplay) {
                    el.style.display = el.dataset.jkOrigDisplay;
                } else {
                    el.style.removeProperty('display');
                }
                delete el.dataset.jkHidden;
                delete el.dataset.jkOrigDisplay;
            }
        });
        if (header) {
            getOwnElements(chunk, '.jk-btn-param').forEach(el => {
                if (header.contains(el)) el.remove();
            });
        }
    }

    // 格式化类型标签：参数移除尾部 Parameter，支持“首字母大写去空格”或“保留空格”
    function formatTypeText(rawText, isParam) {
        let text = (rawText || '').replace(/\s+/g, ' ').trim();
        if (!text) return '';
        if (isParam) {
            text = text.replace(/\s*Parameter$/, '').trim();
            if (!text) return 'Parameter';
        }
        if (!COMPACT_TYPE_LABEL) {
            return text;
        }
        // 首字母大写（保留原有大写缩写如 SSH/API），再剔除空格
        return text
            .replace(/(^|[\s(/_])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase())
            .replace(/\s+/g, '');
    }

    // 过滤模板/占位/拖拽副本/根布局容器/无实质内容的空 chunk
    function isInvalidOrEmptyChunk(chunk) {
        if (!chunk || !chunk.parentElement) return true;
        if (chunk.classList.contains('repeatable-insertion-point') ||
            chunk.classList.contains('repeated-chunk-prototype') ||
            chunk.classList.contains('sortable-fallback') ||
            chunk.classList.contains('sortable-drag') ||
            chunk.classList.contains('sortable-ghost') ||
            chunk.classList.contains('gu-mirror') ||
            chunk.classList.contains('gu-transit') ||
            chunk.classList.contains('proto') ||
            chunk.hasAttribute('proto') ||
            chunk.parentElement === document.body) {
            return true;
        }
        if (chunk.closest('template, script, .repeatable-template')) return true;
        if (chunk.querySelector('form[name="config"], #main-panel, #page-body')) return true;
        if (getComputedStyle(chunk).position === 'fixed') return true;

        const hasControls = !!chunk.querySelector('input:not([type="hidden"]), textarea, select');
        const hasVisibleText = (chunk.textContent || '').replace(/[\s\r\n?？➖]/g, '').length > 0;
        return !hasControls && !hasVisibleText;
    }

    // 识别区块类型：'builder' | 'task' | 'secret' | 'parameter' | 'other'
    function detectChunkRole(chunk) {
        const chunkName = (chunk.getAttribute('name') || '').trim();
        const lowerName = chunkName.toLowerCase();
        const descriptorId = (chunk.getAttribute('descriptorid') || '').toLowerCase();
        const directList = chunk.parentElement ? chunk.parentElement.closest('.hetero-list-container, .repeated-container') : null;
        const directListName = directList ? (directList.getAttribute('name') || '') : '';
        const directListNameLower = directListName.toLowerCase();

        // 1. 构建步骤（Build Steps）
        if (lowerName === 'builder' || lowerName.includes('builder')) {
            return 'builder';
        }

        // 2. Post build task 下的单个 task 条目（实际 DOM 为 name="t"，兼容 name="tasks"，排除 logTexts / lp）
        const isPostBuildTaskItem =
            lowerName === 'tasks' ||
            (directListNameLower === 'tasks' && lowerName !== 'logtexts' && lowerName !== 'lp') ||
            (lowerName === 't' && (
                !!getOwnElement(chunk, '[name^="postbuild-task.taskpropertes."]') ||
                !!getOwnElement(chunk, 'input[name="postbuild-task.logProperties.logText"][value="@$#endofblock"]')
            ));
        if (isPostBuildTaskItem) {
            return 'task';
        }

        // 3. Use secret text(s) or file(s) 下的具体凭据绑定条目
        if (
            chunkName === 'bindings' ||
            directListName === 'bindings' ||
            (descriptorId.includes('credentialsbinding') && !descriptorId.endsWith('secretbuildwrapper'))
        ) {
            return 'secret';
        }

        // 4. 参数定义区域（排除已知非参数区块与参数内部嵌套子块，含 Post build task 内的 t / lp）
        const isKnownNonParam = ['publisher', 'tasks', 'logtexts', 't', 'lp', 'triggers', 'buildwrappers', 'wrappers'].includes(lowerName);
        if (!isKnownNonParam) {
            const hasParamNameInput = !!getOwnElement(chunk, 'input[name="parameter.name"]');
            const isParamDescriptor = descriptorId.endsWith('parameterdefinition');
            const parentChunk = chunk.parentElement ? chunk.parentElement.closest('.repeated-chunk') : null;
            const hasSiblingParamInput = directList && Array.from(directList.querySelectorAll('input[name="parameter.name"]'))
                .some(inp => inp.closest('.hetero-list-container, .repeated-container') === directList);
            const inParamList = !parentChunk && (
                !!chunk.closest('[name="parameterDefinitions"], [data-field="parameterDefinitions"]') ||
                directListName === 'parameterDefinitions' ||
                hasSiblingParamInput
            );

            if (chunkName === 'parameterDefinitions' || hasParamNameInput || isParamDescriptor || inParamList) {
                return 'parameter';
            }
        }

        // 5. 其他区块（如 Post build task 外壳、Publishers 等）
        return 'other';
    }

    function getSecretVarInputs(chunk) {
        return getOwnElements(chunk, SECRET_VAR_SELECTOR).filter(
            el => el.type !== 'hidden' && el.type !== 'checkbox' && el.type !== 'radio'
        );
    }

    function getSecretVarValues(inputs) {
        const vals = [];
        inputs.forEach(el => {
            const v = (el.value || '').trim();
            if (v && !vals.includes(v)) vals.push(v);
        });
        return vals;
    }

    // 获取同级 .repeated-chunk 序号（过滤插入占位点与拖拽副本）
    function getChunkIndex(chunk) {
        if (!chunk.parentNode) return 0;
        const siblings = Array.from(chunk.parentNode.children)
            .filter(el => el.classList.contains('repeated-chunk') &&
                          !el.classList.contains('repeatable-insertion-point') &&
                          !el.classList.contains('sortable-fallback') &&
                          !el.classList.contains('sortable-drag'));
        const idx = siblings.indexOf(chunk);
        return idx >= 0 ? idx : 0;
    }

    // 在折叠前采样展开态的边框与手柄对齐偏移（避免折叠/展开时标题左右跳动）
    function sampleCollapsedMetrics(chunk, dragHandle) {
        const style = getComputedStyle(chunk);
        const hasDashedBorder = style.borderTopStyle === 'dashed' ||
                                style.borderBottomStyle === 'dashed' ||
                                style.borderLeftStyle === 'dashed';
        const origBorderW = hasDashedBorder ? (parseFloat(style.borderTopWidth) || 1) : 1;

        let padLeft = 12;
        if (dragHandle && dragHandle.isConnected) {
            const hStyle = getComputedStyle(dragHandle);
            const isHiddenHandle = hStyle.display === 'none' || hStyle.visibility === 'hidden';
            if (!isHiddenHandle) {
                padLeft = 6; // 默认：6px 左边距 + 6px 手柄左留白 = 12px 图标左侧间距
                if (chunk.offsetParent !== null) {
                    const cRect = chunk.getBoundingClientRect();
                    const hRect = dragHandle.getBoundingClientRect();
                    const borderLeftW = hasDashedBorder ? (parseFloat(style.borderLeftWidth) || 1) : 1;
                    if (hRect.width >= 4 && cRect.width >= 4) {
                        const innerOffset = (hRect.width >= 18 && hRect.width <= 36) ? (hRect.width - 12) / 2 : 0;
                        const expandedIconLeft = (hRect.left - cRect.left - borderLeftW) + innerOffset;
                        padLeft = Math.max(2, Math.min(Math.round(expandedIconLeft - 6), 16));
                    }
                }
            }
        }

        return { hasDashedBorder, origBorderW, padLeft };
    }

    // 自动折叠后若浏览器保留了过大的滚动偏移导致视口停在空白区域，拉回有效范围内
    function clampScrollAfterAutoCollapse() {
        const docEl = document.scrollingElement || document.documentElement;
        if (!docEl) return;
        const maxScroll = Math.max(0, docEl.scrollHeight - window.innerHeight);
        if (window.scrollY > maxScroll) {
            window.scrollTo(0, maxScroll);
        }
    }

    // 批量执行初始自动折叠（先统一 Read，再统一 Write）
    function flushAutoCollapseBatch() {
        autoCollapseTimer = null;
        const batch = autoCollapseQueue;
        autoCollapseQueue = [];
        if (batch.length === 0) return;

        const jobs = [];
        batch.forEach(item => {
            if (!item.chunk.isConnected || !item.canAuto()) return;
            try {
                jobs.push({ item, metrics: item.sample() });
            } catch (err) {
                console.warn('[jk-fold] sample failed:', err);
            }
        });

        jobs.forEach(({ item, metrics }) => {
            try {
                item.applyCollapse(metrics, true);
            } catch (err) {
                console.warn('[jk-fold] auto-collapse failed:', err);
            }
        });

        requestAnimationFrame(clampScrollAfterAutoCollapse);
    }

    function enqueueAutoCollapse(item) {
        autoCollapseQueue.push(item);
        if (!autoCollapseTimer) {
            autoCollapseTimer = setTimeout(flushAutoCollapseBatch, 120);
        }
    }

    // 初始化单个区块
    function initParamChunk(chunk) {
        if (processedChunks.has(chunk)) {
            // 若 Jenkins repeatable.js 重写了 className，同步补回标记类
            if (chunk.dataset.jkProcessed === '1' && !chunk.classList.contains('jk-processed')) {
                chunk.classList.add('jk-processed');
            }
            if (chunk.dataset.jkCollapsed === '1' && !chunk.classList.contains('jk-collapsed')) {
                chunk.classList.add('jk-collapsed');
            }
            if (chunk.dataset.jkNeedsBorder === '1' && !chunk.classList.contains('jk-needs-dashed-border')) {
                chunk.classList.add('jk-needs-dashed-border');
            }
            if (typeof chunk.jkRefreshIndex === 'function') chunk.jkRefreshIndex();
            if (typeof chunk.jkRefreshHandlePad === 'function') chunk.jkRefreshHandlePad();
            return;
        }
        if (isInvalidOrEmptyChunk(chunk)) return;

        let header = getOwnHeader(chunk);
        let rawHeaderText = extractHeaderText(header);
        let role = detectChunkRole(chunk);

        // 非参数/步骤/task/凭据区块若无自身有效标题文本（如 lp / logTexts 及空内容），跳过不生成折叠块
        if (role === 'other' && !rawHeaderText) return;

        processedChunks.add(chunk);
        chunk.classList.add('jk-processed');
        chunk.dataset.jkProcessed = '1';

        cleanupStaleArtifacts(chunk, header);

        // 在初始化这一刻锁定该条目是否需要自动折叠，避免新增条目被后续定时器误折
        const shouldAutoCollapse = DEFAULT_COLLAPSED && (isInitialPhase || AUTO_COLLAPSE_NEW_ITEMS);
        let hasManualToggle = false;

        let isParam = role === 'parameter';
        let isBuilder = role === 'builder';
        let isTask = role === 'task';
        let isSecret = role === 'secret';

        let nameInput = null;
        let descInput = null;
        let secretVarInputs = [];

        if (isParam) {
            nameInput = getOwnElement(chunk, 'input[name="parameter.name"]') ||
                        getOwnElement(chunk, 'input[name="_.name"]') ||
                        getOwnElement(chunk, 'input[name="name"]');

            descInput = getOwnElement(chunk, 'textarea[name="parameter.description"]') ||
                        getOwnElement(chunk, 'input[name="parameter.description"]') ||
                        getOwnElement(chunk, '[name="_.description"]') ||
                        getOwnElement(chunk, '[name="description"]');
        } else if (isSecret) {
            secretVarInputs = getSecretVarInputs(chunk);
        }

        // 记录原生拖拽手柄及其原始位置（仅在原本存在时才复用，不凭空新增）
        let dragHandle = getOwnDragHandle(chunk, header);
        let dragHandleOrigParent = null;
        let dragHandleOrigNext = null;
        let lastHandlePad = null;

        // 兜底类型名称（task 本身无标题时隐藏类型标签，折叠后直接用名称位显示 Task 0/1）
        const fallbackTypeMap = {
            parameter: 'Parameter',
            builder: 'BuildStep',
            secret: 'SecretBinding',
            other: 'Section',
            task: ''
        };
        let paramType = formatTypeText(rawHeaderText, isParam) || fallbackTypeMap[role];

        // 摘要外壳（样式统一由 CSS 的 .repeated-chunk[data-jk-collapsed="1"] 控制）
        let summaryRow = document.createElement('div');
        summaryRow.className = 'jk-param-summary';

        // 紧凑流式 Flex 布局（gap 6px，配合手柄右留白 6px + margin-right 2px）
        let topRow = document.createElement('div');
        topRow.className = 'jk-param-top-row';

        // 紧凑的类型标签
        let typeSpan = document.createElement('span');
        typeSpan.style.cssText = 'color:#64748b; font-family:monospace; white-space: nowrap;';
        if (paramType) {
            typeSpan.innerText = `[${paramType}]`;
        } else {
            typeSpan.style.display = 'none';
        }

        // 名称文本（secret 模式下内部挂载 .jk-var-chip 芯片）
        let titleTextSpan = document.createElement('span');
        titleTextSpan.className = 'jk-title-text';
        titleTextSpan.style.cssText = isSecret
            ? `display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-left: ${paramType ? '2px' : '0'};`
            : `color:#111; font-weight:bold; font-size:14px; white-space: nowrap; margin-left: ${paramType ? '2px' : '0'};`;

        // 展开按钮
        let expandBtn = document.createElement('button');
        expandBtn.type = 'button';
        expandBtn.innerText = '▼ 展开';
        expandBtn.className = 'jk-btn-param jk-btn-expand-only';

        // 紧凑流式挂载：[拖拽手柄(若有)] [类型] 名称 展开
        topRow.appendChild(typeSpan);
        topRow.appendChild(titleTextSpan);
        topRow.appendChild(expandBtn);
        summaryRow.appendChild(topRow);

        let descRow = null;
        let currentDisplayLabel = '';

        // 按类型更新摘要栏标题文本（仅在值变化时写 DOM）
        function updateTitleDisplay() {
            if (isSecret) {
                const vars = getSecretVarValues(secretVarInputs);
                titleTextSpan.innerHTML = '';
                if (vars.length > 0) {
                    vars.forEach(v => {
                        const chip = document.createElement('span');
                        chip.className = 'jk-var-chip';
                        chip.textContent = v;
                        titleTextSpan.appendChild(chip);
                    });
                    titleTextSpan.style.display = 'inline-flex';
                    currentDisplayLabel = vars.join(' | ');
                } else {
                    titleTextSpan.style.display = 'none';
                    currentDisplayLabel = '';
                }
                return;
            }

            let text = '';
            if (isParam) {
                text = (nameInput ? (nameInput.value || '').trim() : '') || '(未命名参数)';
            } else if (isBuilder) {
                text = `Step ${getChunkIndex(chunk)}`;
            } else if (isTask) {
                text = `Task ${getChunkIndex(chunk)}`;
            }

            currentDisplayLabel = text;
            if (text) {
                if (titleTextSpan.innerText !== text) titleTextSpan.innerText = text;
                if (titleTextSpan.style.display === 'none') titleTextSpan.style.display = '';
            } else {
                if (titleTextSpan.innerText !== '') titleTextSpan.innerText = '';
                if (titleTextSpan.style.display !== 'none') titleTextSpan.style.display = 'none';
            }
        }

        function refreshIndexOnly() {
            if (!isBuilder && !isTask) return;
            const text = isBuilder ? `Step ${getChunkIndex(chunk)}` : `Task ${getChunkIndex(chunk)}`;
            if (currentDisplayLabel !== text) {
                currentDisplayLabel = text;
                titleTextSpan.innerText = text;
            }
        }

        function refreshHandlePad() {
            if (chunk.dataset.jkCollapsed !== '1' || !dragHandle || !dragHandle.isConnected) return;
            const hStyle = getComputedStyle(dragHandle);
            const isHidden = hStyle.display === 'none' || hStyle.visibility === 'hidden';
            if (isHidden && lastHandlePad !== 12) {
                lastHandlePad = 12;
                chunk.style.setProperty('--jk-collapsed-pad-left', '12px');
            } else if (!isHidden && lastHandlePad === 12) {
                lastHandlePad = 6;
                chunk.style.setProperty('--jk-collapsed-pad-left', '6px');
            }
        }

        // 管理描述行生命周期的核心闭包函数（仅参数启用）
        function updateDescDisplay() {
            if (!isParam || !descInput) {
                if (descRow) { descRow.remove(); descRow = null; }
                return;
            }

            let fullDesc = (descInput.value || '').trim();
            if (fullDesc) {
                if (!descRow) {
                    descRow = document.createElement('div');
                    descRow.className = 'jk-desc-row';
                    descRow.style.cssText = 'color: #64748b; font-size: 12px; font-family: sans-serif; white-space: pre-wrap; word-break: break-word; padding-left: 2px; margin-top: 2px;';
                    summaryRow.appendChild(descRow);
                }
                descRow.innerText = fullDesc;
                descRow.style.display = globalShowDesc ? 'block' : 'none';
            } else {
                if (descRow) {
                    descRow.remove();
                    descRow = null;
                }
            }
        }

        // 展开时将真实 .dd-handle 还原回原位
        function restoreDragHandle() {
            if (!dragHandle || !dragHandle.isConnected || !topRow.contains(dragHandle)) return;
            dragHandle.classList.remove('jk-dd-handle-moved');

            const restoreParent = (dragHandleOrigParent && dragHandleOrigParent.isConnected)
                ? dragHandleOrigParent
                : (header && header.isConnected ? header : chunk);

            if (dragHandleOrigNext && dragHandleOrigNext.parentNode === restoreParent) {
                restoreParent.insertBefore(dragHandle, dragHandleOrigNext);
            } else {
                restoreParent.insertBefore(dragHandle, restoreParent.firstChild);
            }
            dragHandleOrigParent = null;
            dragHandleOrigNext = null;
        }

        if (nameInput) {
            nameInput.addEventListener('input', updateTitleDisplay);
        }
        if (descInput) {
            descInput.addEventListener('input', updateDescDisplay);
        }
        if (secretVarInputs.length > 0) {
            secretVarInputs.forEach(input => input.addEventListener('input', updateTitleDisplay));
        }

        chunk.insertBefore(summaryRow, chunk.firstChild);

        // 【二次确认逻辑】仅拦截当前 chunk 自身的原生删除按钮
        let deleteBtn = getOwnElement(chunk, '.repeatable-delete');
        if (deleteBtn && !boundDeleteBtns.has(deleteBtn)) {
            boundDeleteBtns.add(deleteBtn);
            deleteBtn.classList.add('jk-confirm-bound');
            deleteBtn.addEventListener('click', (e) => {
                updateTitleDisplay();
                const currentName = currentDisplayLabel || (typeSpan.style.display !== 'none' ? typeSpan.innerText : '该条目');
                if (!confirm(`⚠️ 确定要删除该项吗？\n\n当前目标: ${currentName}\n\n该操作无法撤销！`)) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                }
            }, true);
        }

        // 在当前 chunk 自身的 Header 里塞入单个【▲ 折叠】按钮；无 Header 的 task 条目仅放置按钮，不额外添加标题
        const hasOwnFoldBtn = header && getOwnElements(chunk, '.jk-btn-param').some(btn => header.contains(btn));
        if (header && !hasOwnFoldBtn) {
            let foldBtn = document.createElement('button');
            foldBtn.type = 'button';
            foldBtn.innerText = '▲ 折叠';
            foldBtn.className = 'jk-btn-param';
            foldBtn.style.cssText = 'margin-left: 15px;';

            if (isTask && !rawHeaderText) {
                header.classList.add('jk-task-header');
                foldBtn.style.cssText = 'margin-left: 0;';
            }

            header.appendChild(foldBtn);

            foldBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                toggle(true);
            });
        } else if (isTask && !header) {
            let foldBar = document.createElement('div');
            foldBar.className = 'jk-task-fold-bar';
            foldBar.style.cssText = 'display: flex; align-items: center; gap: 8px; margin-bottom: 6px; padding: 4px 0;';

            let foldBtn = document.createElement('button');
            foldBtn.type = 'button';
            foldBtn.innerText = '▲ 折叠';
            foldBtn.className = 'jk-btn-param';

            foldBar.appendChild(foldBtn);
            summaryRow.insertAdjacentElement('afterend', foldBar);

            foldBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                toggle(true);
            });
        }

        updateTitleDisplay();

        expandBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            toggle(false);
        });

        function applyCollapse(preMetrics, isAuto = false) {
            if (isAuto && hasManualToggle) return;
            if (!isAuto) hasManualToggle = true;

            updateTitleDisplay();
            updateDescDisplay();

            if (!dragHandle || !dragHandle.isConnected) {
                dragHandle = getOwnDragHandle(chunk, header);
            }

            const metrics = preMetrics || sampleCollapsedMetrics(chunk, dragHandle);
            if (!metrics.hasDashedBorder) {
                chunk.dataset.jkNeedsBorder = '1';
                chunk.classList.add('jk-needs-dashed-border');
            } else {
                delete chunk.dataset.jkNeedsBorder;
                chunk.classList.remove('jk-needs-dashed-border');
            }

            lastHandlePad = metrics.padLeft;
            chunk.style.setProperty('--jk-collapsed-pad-left', `${metrics.padLeft}px`);
            chunk.style.setProperty('--jk-orig-bw', `${metrics.origBorderW}px`);

            if (dragHandle && !topRow.contains(dragHandle)) {
                dragHandleOrigParent = dragHandle.parentNode;
                dragHandleOrigNext = dragHandle.nextSibling;
                topRow.insertBefore(dragHandle, typeSpan);
                dragHandle.classList.add('jk-dd-handle-moved');
            }

            chunk.dataset.jkCollapsed = '1';
            chunk.classList.add('jk-collapsed');
        }

        function toggle(collapse, isAuto = false) {
            if (collapse) {
                applyCollapse(null, isAuto);
                return;
            }
            if (isAuto && hasManualToggle) return;
            if (!isAuto) hasManualToggle = true;

            updateTitleDisplay();
            restoreDragHandle();
            delete chunk.dataset.jkCollapsed;
            delete chunk.dataset.jkNeedsBorder;
            lastHandlePad = null;
            chunk.classList.remove('jk-collapsed', 'jk-needs-dashed-border', 'jk-drag-ghost', 'jk-drag-active');
            chunk.style.removeProperty('--jk-collapsed-pad-left');
            chunk.style.removeProperty('--jk-orig-bw');
        }

        chunk.jkToggle = toggle;
        chunk.jkRefreshTitle = updateTitleDisplay;
        chunk.jkRefreshIndex = refreshIndexOnly;
        chunk.jkRefreshHandlePad = refreshHandlePad;

        if (shouldAutoCollapse) {
            enqueueAutoCollapse({
                chunk,
                canAuto: () => !hasManualToggle,
                sample: () => {
                    if (!dragHandle || !dragHandle.isConnected) {
                        dragHandle = getOwnDragHandle(chunk, header);
                    }
                    return sampleCollapsedMetrics(chunk, dragHandle);
                },
                applyCollapse
            });
        }
    }

    // 拖拽生命周期监听：暂停 MutationObserver 防止误处理浮层副本，并兜底同步占位块/拖拽条样式
    function onHandlePointerDown(e) {
        if (e.button !== undefined && e.button !== 0) return;
        const target = e.target;
        if (!target || typeof target.closest !== 'function') return;
        const handle = target.closest('.dd-handle');
        if (!handle) return;
        const chunk = handle.closest('.repeated-chunk');
        if (!chunk) return;

        isDraggingChunk = true;
        activeDrag = {
            chunk,
            isCollapsed: chunk.dataset.jkCollapsed === '1' || chunk.classList.contains('jk-collapsed'),
            initClassName: chunk.className,
            startX: e.clientX || 0,
            startY: e.clientY || 0,
            moved: false,
            dragStartFired: false,
            fallbackEl: null
        };
    }

    function onDragPointerMove(e) {
        if (!activeDrag || activeDrag.moved) return;
        if (Math.hypot((e.clientX || 0) - activeDrag.startX, (e.clientY || 0) - activeDrag.startY) >= 3) {
            activeDrag.moved = true;
            if (activeDrag.isCollapsed &&
                !activeDrag.dragStartFired &&
                activeDrag.chunk.className !== activeDrag.initClassName &&
                !activeDrag.chunk.classList.contains('jk-drag-ghost')) {
                activeDrag.chunk.classList.add('jk-drag-ghost');
            }
        }
    }

    function onNativeDragStart() {
        if (!activeDrag) return;
        activeDrag.dragStartFired = true;
        if (activeDrag.isCollapsed) {
            const c = activeDrag.chunk;
            requestAnimationFrame(() => {
                if (activeDrag && activeDrag.chunk === c) {
                    c.classList.add('jk-drag-ghost');
                }
            });
        }
    }

    function handleDragMutations(mutations) {
        if (!activeDrag || !activeDrag.isCollapsed) return;

        for (const m of mutations) {
            if (m.type === 'childList' && !activeDrag.fallbackEl && m.addedNodes.length > 0) {
                for (const node of m.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    const candidate = (node.matches && node.matches('.repeated-chunk'))
                        ? node
                        : (node.querySelector ? node.querySelector('.repeated-chunk') : null);
                    if (candidate && candidate !== activeDrag.chunk && isDragClone(candidate)) {
                        activeDrag.fallbackEl = candidate;
                        candidate.classList.add('jk-drag-active');
                        if (!activeDrag.chunk.classList.contains('jk-drag-ghost')) {
                            activeDrag.chunk.classList.add('jk-drag-ghost');
                        }
                        break;
                    }
                }
            } else if (m.type === 'attributes' &&
                       m.target === activeDrag.chunk &&
                       activeDrag.moved &&
                       !activeDrag.dragStartFired &&
                       !activeDrag.chunk.classList.contains('jk-drag-ghost')) {
                activeDrag.chunk.classList.add('jk-drag-ghost');
            }
        }
    }

    function endChunkDrag() {
        if (!isDraggingChunk && !activeDrag) return;

        const droppedChunk = activeDrag ? activeDrag.chunk : null;
        if (activeDrag) {
            if (activeDrag.chunk) activeDrag.chunk.classList.remove('jk-drag-ghost', 'jk-drag-active');
            if (activeDrag.fallbackEl) activeDrag.fallbackEl.classList.remove('jk-drag-active');
            activeDrag = null;
        }
        isDraggingChunk = false;

        // 等拖拽库完成 DOM 顺序调整后，刷新同级 Step N / Task N 索引
        if (droppedChunk) {
            setTimeout(() => {
                if (droppedChunk.parentNode) {
                    Array.from(droppedChunk.parentNode.children).forEach(el => {
                        if (el.classList && el.classList.contains('repeated-chunk') && typeof el.jkRefreshIndex === 'function') {
                            el.jkRefreshIndex();
                        }
                    });
                }
            }, 0);
        }

        if (pendingMainLoop) {
            pendingMainLoop = false;
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(mainLoop, 50);
        }
    }

    document.addEventListener('pointerdown', onHandlePointerDown, true);
    document.addEventListener('pointermove', onDragPointerMove, true);
    document.addEventListener('dragstart', onNativeDragStart, true);
    document.addEventListener('pointerup', endChunkDrag, true);
    document.addEventListener('mouseup', endChunkDrag, true);
    document.addEventListener('pointercancel', endChunkDrag, true);
    document.addEventListener('dragend', endChunkDrag, true);
    document.addEventListener('drop', endChunkDrag, true);
    window.addEventListener('blur', endChunkDrag);

    // 判断目标元素集合中是否包含参数列表或“添加参数”按钮
    function hasParamArea(els) {
        return els.some(el =>
            el.matches('.hetero-list-container, .repeated-container, [name="parameterDefinitions"]') ||
            !!el.querySelector('input[name="parameter.name"], [name="parameterDefinitions"], .hetero-list-container, .repeated-container') ||
            Array.from(el.querySelectorAll('button')).some(b => /Add Parameter|添加参数/i.test(b.textContent || ''))
        );
    }

    // 定位“This project is parameterized”下的参数组元素（包含所有参数与添加参数按钮，不含 checkbox 与控制按钮所在行）
    function getParamGroupTargets(wrapper) {
        const START_SEL = '.optional-block-start, .row-set-start, .row-group-start';
        const END_SEL = '.row-set-end, .row-group-end';
        const OTHER_SECTION_SEL = '[name="builder"], [name="publisher"], [name="scm"], .jenkins-section__title';
        const isSafeTarget = (el) =>
            el &&
            !el.contains(wrapper) &&
            !el.classList.contains('help-area') &&
            !el.matches(END_SEL) &&
            !el.querySelector(OTHER_SECTION_SEL);

        const startRow = wrapper.closest(START_SEL);
        if (startRow) {
            let siblings = [];
            let sib = startRow.nextElementSibling;
            let depth = 0;
            while (sib) {
                if (depth === 0 && sib.matches(END_SEL)) break;
                if (depth === 0 && sib.querySelector(OTHER_SECTION_SEL)) break;
                const starts = (sib.matches(START_SEL) ? 1 : 0) + sib.querySelectorAll(START_SEL).length;
                const ends = (sib.matches(END_SEL) ? 1 : 0) + sib.querySelectorAll(END_SEL).length;
                siblings.push(sib);
                depth += (starts - ends);
                if (depth < 0) break;
                sib = sib.nextElementSibling;
            }
            siblings = siblings.filter(isSafeTarget);
            if (hasParamArea(siblings)) return siblings;

            const innerContainers = Array.from(startRow.querySelectorAll('.form-container, .hetero-list-container, .repeated-container'))
                .filter(el => {
                    if (!isSafeTarget(el)) return false;
                    const outerHit = el.parentElement ? el.parentElement.closest('.form-container, .hetero-list-container, .repeated-container') : null;
                    return !outerHit || !startRow.contains(outerHit);
                });
            if (hasParamArea(innerContainers)) return innerContainers;
        }

        const anchorRow = wrapper.closest('.jenkins-form-item, .tr, tr');
        if (anchorRow) {
            let nextSibs = [];
            let sib = anchorRow.nextElementSibling;
            while (sib) {
                if (sib.matches(END_SEL) || sib.matches(START_SEL) || sib.querySelector(OTHER_SECTION_SEL)) break;
                if (isSafeTarget(sib)) nextSibs.push(sib);
                sib = sib.nextElementSibling;
            }
            if (hasParamArea(nextSibs)) return nextSibs;
        }

        const scope = wrapper.closest('.jenkins-section, section, form') || document;
        return Array.from(scope.querySelectorAll('.hetero-list-container, .repeated-container')).filter(el => {
            if (!isSafeTarget(el)) return false;
            const outerList = el.parentElement ? el.parentElement.closest('.hetero-list-container, .repeated-container') : null;
            if (outerList && scope.contains(outerList)) return false;
            const hasParam = el.getAttribute('name') === 'parameterDefinitions' ||
                !!el.querySelector('input[name="parameter.name"], [name="parameterDefinitions"]');
            const hasAddParamBtn = Array.from(el.querySelectorAll('button')).some(b => /Add Parameter|添加参数/i.test(b.textContent || ''));
            return hasParam || hasAddParamBtn;
        });
    }

    function countParamChunks(targets) {
        const seen = new Set();
        targets.forEach(el => {
            if (el.classList.contains('repeated-chunk') && detectChunkRole(el) === 'parameter' && !isInvalidOrEmptyChunk(el)) {
                seen.add(el);
            }
            el.querySelectorAll('.repeated-chunk').forEach(c => {
                if (detectChunkRole(c) === 'parameter' && !isInvalidOrEmptyChunk(c)) {
                    seen.add(c);
                }
            });
        });
        return seen.size;
    }

    // 切换整个参数组（所有参数 + 添加参数按钮）的显示/隐藏，不修改 Jenkins 原生勾选状态
    function applyParamGroupVisibility(wrapper, collapse) {
        if (collapse) {
            const targets = getParamGroupTargets(wrapper);
            if (targets.length === 0) return false;
            paramGroupHiddenEls = targets;
            targets.forEach(el => {
                if (!el.dataset.jkGroupHidden) {
                    el.dataset.jkGroupOrigDisplay = el.style.display;
                    el.dataset.jkGroupHidden = '1';
                }
                el.style.setProperty('display', 'none', 'important');
            });
            return true;
        }

        paramGroupHiddenEls.forEach(el => {
            if (el.isConnected && el.dataset.jkGroupHidden) {
                if (el.dataset.jkGroupOrigDisplay) {
                    el.style.display = el.dataset.jkGroupOrigDisplay;
                } else {
                    el.style.removeProperty('display');
                }
                delete el.dataset.jkGroupHidden;
                delete el.dataset.jkGroupOrigDisplay;
            }
        });
        paramGroupHiddenEls = [];
        return true;
    }

    function updateParamGroupBtnLabel(btn) {
        if (!btn) return;
        if (globalParamGroupCollapsed) {
            const count = countParamChunks(paramGroupHiddenEls);
            btn.innerText = count > 0 ? `📤 展开参数组 (${count})` : '📤 展开参数组';
        } else {
            btn.innerText = '📦 收起参数组';
        }
    }

    // 全局控制按钮注入逻辑
    function injectGlobalButtons() {
        if (document.getElementById('jk-global-fold-panel')) return;

        let label = Array.from(document.querySelectorAll('label')).find(el => el.textContent.includes('This project is parameterized'));
        if (!label) return;

        let wrapper = label.closest('.jenkins-checkbox-help-wrapper');
        if (!wrapper) return;

        let panel = document.createElement('div');
        panel.id = 'jk-global-fold-panel';
        panel.style.cssText = 'margin-left: 15px; display: inline-flex; gap: 8px; align-items: center; flex-wrap: wrap; vertical-align: middle;';
        panel.innerHTML = `
            <button type="button" id="jk-btn-fold-all" class="jk-btn-global">📁 全部折叠</button>
            <button type="button" id="jk-btn-unfold-all" class="jk-btn-global">📂 全部展开</button>
            <button type="button" id="jk-btn-toggle-param-group" class="jk-btn-global">📦 收起参数组</button>
            <button type="button" id="jk-btn-toggle-desc" class="jk-btn-global">${globalShowDesc ? '👁️‍🗨️ 隐藏描述' : '👁️ 显示描述'}</button>
        `;

        wrapper.appendChild(panel);

        const groupBtn = document.getElementById('jk-btn-toggle-param-group');

        if (globalParamGroupCollapsed && applyParamGroupVisibility(wrapper, true)) {
            updateParamGroupBtnLabel(groupBtn);
        }

        document.getElementById('jk-btn-fold-all').addEventListener('click', (e) => {
            e.preventDefault();
            document.querySelectorAll('.repeated-chunk').forEach(chunk => {
                if (chunk.jkToggle) chunk.jkToggle(true);
            });
        });

        document.getElementById('jk-btn-unfold-all').addEventListener('click', (e) => {
            e.preventDefault();
            document.querySelectorAll('.repeated-chunk').forEach(chunk => {
                if (chunk.jkToggle) chunk.jkToggle(false);
            });
        });

        document.getElementById('jk-btn-toggle-desc').addEventListener('click', (e) => {
            e.preventDefault();
            globalShowDesc = !globalShowDesc;
            e.target.innerText = globalShowDesc ? '👁️‍🗨️ 隐藏描述' : '👁️ 显示描述';

            document.querySelectorAll('.jk-desc-row').forEach(row => {
                row.style.display = globalShowDesc ? 'block' : 'none';
            });
        });

        groupBtn.addEventListener('click', (e) => {
            e.preventDefault();
            const nextCollapsed = !globalParamGroupCollapsed;
            if (applyParamGroupVisibility(wrapper, nextCollapsed)) {
                globalParamGroupCollapsed = nextCollapsed;
                updateParamGroupBtnLabel(groupBtn);
            }
        });
    }

    // 主执行逻辑（单个区块异常不阻断其他区块及 Jenkins 自身）
    function mainLoop() {
        if (isDraggingChunk) {
            pendingMainLoop = true;
            return;
        }
        try {
            injectGlobalButtons();
        } catch (err) {
            console.warn('[jk-fold] injectGlobalButtons failed:', err);
        }
        document.querySelectorAll('.repeated-chunk').forEach(chunk => {
            try {
                initParamChunk(chunk);
            } catch (err) {
                console.warn('[jk-fold] initParamChunk failed:', err);
            }
        });
    }

    // MutationObserver 监听（忽略无关 class 变化，仅捕获新增/删除与被重置的 chunk 标记）
    let debounceTimer = null;
    const domObserver = new MutationObserver((mutations) => {
        if (isDraggingChunk) {
            pendingMainLoop = true;
            handleDragMutations(mutations);
            return;
        }
        const hasMeaningfulMutation = mutations.some(m => {
            if (m.type === 'attributes') {
                const t = m.target;
                if (!t || !t.classList || !t.classList.contains('repeated-chunk')) return false;
                return (t.dataset.jkProcessed === '1' && !t.classList.contains('jk-processed')) ||
                       (t.dataset.jkCollapsed === '1' && !t.classList.contains('jk-collapsed')) ||
                       (t.dataset.jkNeedsBorder === '1' && !t.classList.contains('jk-needs-dashed-border'));
            }
            if (m.type === 'childList') {
                if (m.target && m.target.closest && m.target.closest('.jk-param-summary, #jk-global-fold-panel')) {
                    return false;
                }
                return m.addedNodes.length > 0 || m.removedNodes.length > 0;
            }
            return false;
        });
        if (!hasMeaningfulMutation) return;

        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(mainLoop, 50);
    });

    // 等待页面完成 load 且下一帧后再开始介入 DOM 与挂载监听，避开 Jenkins 加载期竞态
    let observerStarted = false;
    function startObserverAndRun() {
        if (observerStarted || !document.body) return;
        observerStarted = true;
        requestAnimationFrame(() => {
            mainLoop();
            domObserver.observe(document.body, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['class']
            });
        });
    }

    if (document.readyState === 'complete') {
        scheduleEndInitialPhase();
        startObserverAndRun();
    } else {
        window.addEventListener('load', () => {
            scheduleEndInitialPhase();
            startObserverAndRun();
        }, { once: true });
        setTimeout(() => {
            if (!observerStarted && document.body) {
                startObserverAndRun();
            }
        }, 2500);
    }

    window.addEventListener('pageshow', (e) => {
        endChunkDrag();
        if (observerStarted) {
            if (e.persisted) {
                document.querySelectorAll('.repeated-chunk').forEach(chunk => {
                    if (typeof chunk.jkRefreshIndex === 'function') chunk.jkRefreshIndex();
                });
            }
            mainLoop();
        }
    });
})();
