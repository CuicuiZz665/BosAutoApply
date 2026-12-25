// content.js
// 运行在 BOSS 直聘职位搜索页 (https://www.zhipin.com/web/geek/job*) 上，
// 负责实际的"搜索匹配职位 -> 打招呼 -> 投递"自动化流程。
//
// 设计要点：
// - 完全基于当前已登录的页面 DOM 操作，不读取、不上传任何账号 / Cookie 信息。
// - 状态保存在本脚本内的一个模块级对象里，独立于 popup 是否打开，
//   进度通过 chrome.runtime.sendMessage 上报给 background，
//   popup 打开时向 background 拉取最新状态即可，即使中途关闭 popup 也不会丢进度。
// - 所有涉及"下一步"的地方都做了轮询等待（waitFor），并且每一步都会检查
//   是否被用户点了"停止"，保证可以及时中断。

(function () {
  const SEL =
    (typeof window !== 'undefined' && window.__BOSS_SELECTORS__) ||
    (typeof BOSS_SELECTORS !== 'undefined' ? BOSS_SELECTORS : null) ||
    (typeof require === 'function' ? require('../shared/selectors.js') : null);
  const MATCH = typeof matchJob !== 'undefined' ? matchJob : null;
  const PARSE_SALARY = typeof parseSalaryRange !== 'undefined' ? parseSalaryRange : null;

  const state = {
    running: false,
    appliedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    log: [],
    config: null,
    stopRequested: false,
    apiResponseLogged: false // 任务内只记一次开聊接口原始响应
  };

  const STORAGE_KEY_SEEN = 'ba_seen_job_ids';

  // 老版页面兜底路线的默认话术（面板已不再提供自定义入口，统一用这句）
  const DEFAULT_GREETING = '您好，我对这个岗位很感兴趣，我的经历和岗位要求比较契合，期待能和您聊聊，谢谢！';

  function log(message, level = 'info') {
    const entry = { time: new Date().toLocaleTimeString('zh-CN', { hour12: false }), message, level };
    state.log.push(entry);
    if (state.log.length > 300) state.log.shift();
    reportProgress();
    // eslint-disable-next-line no-console
    console.log(`[BOSS自动投递] ${entry.time} ${message}`);
  }

  function reportProgress() {
    chrome.runtime.sendMessage({
      type: 'BA_PROGRESS',
      payload: {
        running: state.running,
        appliedCount: state.appliedCount,
        skippedCount: state.skippedCount,
        errorCount: state.errorCount,
        config: state.config, // 页面被风控整页刷新时，background 靠它自动续跑
        log: state.log.slice(-50)
      }
    }).catch(() => {});
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function randomDelay(minMs, maxMs) {
    const lo = Math.max(300, minMs || 3000);
    const hi = Math.max(lo, maxMs || 8000);
    return lo + Math.random() * (hi - lo);
  }

  async function waitFor(conditionFn, { timeout = 8000, interval = 200 } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (state.stopRequested) return null;
      const result = conditionFn();
      if (result) return result;
      await sleep(interval);
    }
    return null;
  }

  function queryFirst(root, selectors) {
    for (const sel of selectors) {
      const el = root.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  // 同 queryFirst，但只返回当前真实可见的元素。
  // 隐藏元素（display:none，含祖先隐藏——比如关闭后仍挂载在 DOM 里的弹窗）
  // 没有 getClientRects，天然被过滤；position:fixed 的可见元素不受影响。
  function queryFirstVisible(root, selectors) {
    for (const sel of selectors) {
      for (const el of root.querySelectorAll(sel)) {
        if (isVisible(el)) return el;
      }
    }
    return null;
  }

  function isVisible(el) {
    if (!el) return false;
    if (!el.getClientRects || el.getClientRects().length === 0) return false;
    // 新版页面的下拉面板收起时是 visibility:hidden + opacity:0（并非
    // display:none），依然有 getClientRects——必须再看计算样式才算真可见，
    // 否则"找可见面板"会永远命中收起着的面板（读取区县曾因此读错）。
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.opacity !== '0';
  }

  // 元素"自身直接持有"的文本（只算直接子文本节点，不含子元素里的文字）。
  // 用于区分"弹窗标题这个元素本身就写着这句话"和"整个 body 恰好包含这句话"，
  // 后者会让关闭后仍挂载的隐藏弹窗永久误命中。
  function ownText(el) {
    let t = '';
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) t += node.textContent;
    }
    return t.trim();
  }

  function queryAllFirst(root, selectors) {
    for (const sel of selectors) {
      const els = root.querySelectorAll(sel);
      if (els && els.length > 0) return Array.from(els);
    }
    return [];
  }

  // 按文字查找元素。默认要求元素可见；exact=true 时只认元素自身直接持有的
  // 文本且须完全相等（避免全文档搜"发送"时误点"简历已发送"之类的长文案）。
  function findByText(root, tagSelector, textIncludesList, { exact = false } = {}) {
    const candidates = Array.from(root.querySelectorAll(tagSelector));
    return candidates.find((el) => {
      if (!isVisible(el)) return false;
      if (exact) {
        const own = ownText(el);
        return textIncludesList.some((needle) => own === needle);
      }
      const t = (el.textContent || '').trim();
      return textIncludesList.some((needle) => t.includes(needle));
    }) || null;
  }

  function getJobCards() {
    const container = queryFirst(document, SEL.jobListContainer) || document.body;
    return queryAllFirst(container, SEL.jobCard);
  }

  function buildJobId(href, title, company, salary) {
    // 职位详情链接通常带有 lid / securityId 等每次搜索都会变化的追踪参数，
    // 必须只取路径部分作为稳定 ID，否则同一个职位每次搜索都会被当成"新职位"，
    // 导致重复打招呼。
    if (href) {
      try {
        const url = new URL(href, window.location.href);
        if (url.pathname && url.pathname !== '/') return url.pathname;
      } catch (e) {
        // 不是合法 URL，走兜底方案
      }
    }
    return `${title}__${company}__${salary}`;
  }

  function extractJobInfo(card) {
    const titleEl = queryFirst(card, SEL.jobTitle);
    const companyEl = queryFirst(card, SEL.companyName);
    const salaryEl = queryFirst(card, SEL.jobSalary);
    const tagsEls = queryAllFirst(card, SEL.jobTags);
    const linkEl = card.querySelector('a[href]');

    const title = titleEl ? titleEl.textContent.trim() : '';
    const company = companyEl ? companyEl.textContent.trim() : '';
    const salary = salaryEl ? salaryEl.textContent.trim() : '';
    const areaEl = queryFirst(card, SEL.jobArea);
    const area = areaEl ? areaEl.textContent.trim() : '';
    const descEl = queryFirst(card, SEL.jobDesc);
    const jobDesc = descEl ? descEl.textContent.trim() : '';
    const tagsText = tagsEls.map((el) => el.textContent.trim()).join(' ');
    const href = linkEl ? linkEl.getAttribute('href') : '';

    const jobId = buildJobId(href, title, company, salary);

    return { jobId, title, company, salary, area, jobDesc, tagsText };
  }

  async function loadSeenIds() {
    const data = await chrome.storage.local.get(STORAGE_KEY_SEEN);
    return new Set(data[STORAGE_KEY_SEEN] || []);
  }

  async function markSeen(jobId) {
    const data = await chrome.storage.local.get(STORAGE_KEY_SEEN);
    const list = data[STORAGE_KEY_SEEN] || [];
    if (!list.includes(jobId)) {
      list.push(jobId);
      if (list.length > 5000) list.splice(0, list.length - 5000);
      await chrome.storage.local.set({ [STORAGE_KEY_SEEN]: list });
    }
  }

  function setNativeValue(element, value) {
    const proto = element.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(element, value);
    } else {
      element.value = value;
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // ---- 聊天编辑器统一抽象：同时兼容 <textarea> 和 contenteditable div ----
  // 新版职位页（/web/geek/jobs）的聊天抽屉用的是 contenteditable 富文本编辑器，
  // setNativeValue 对它完全无效（静默失败），导致"话术没打进去、发送没发生、
  // 但计数照样 +1"的假投递。这里按编辑器类型分别读写。

  function isContentEditable(el) {
    return !!(el && el.isContentEditable);
  }

  // 读取编辑器当前文本（contenteditable 里常混入零宽字符/换行占位，一并清掉）
  function editorText(el) {
    const raw = isContentEditable(el) ? (el.textContent || '') : (el.value || '');
    return raw.replace(/[\u200b\n\r]/g, '').trim();
  }

  function clearEditor(el) {
    if (isContentEditable(el)) {
      el.focus();
      const selection = window.getSelection();
      if (selection) {
        selection.removeAllRanges();
        const range = document.createRange();
        range.selectNodeContents(el);
        selection.addRange(range);
      }
      document.execCommand('delete');
      if (el.textContent) el.textContent = '';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    } else {
      setNativeValue(el, '');
    }
  }

  function insertCharIntoEditable(el, ch) {
    el.focus();
    // execCommand 虽被标记废弃，但仍是往 contenteditable 原生插入文本并触发
    // 框架（Vue/React）监听的 input 事件的最可靠方式，Chrome 下可用
    const ok = document.execCommand('insertText', false, ch);
    if (!ok) {
      el.textContent += ch;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ch, inputType: 'insertText' }));
    }
  }

  // 逐字符"打字"，而不是一次性把整段文字塞进输入框，这样在页面上能看到文字
  // 一个字一个字冒出来，也顺带让单次操作耗时更接近真人手速。
  // 返回 true 表示话术确实写进了编辑器（发送前先自检，写不进去就不发送）。
  async function typeLikeHuman(element, text) {
    await clearEditor(element);
    await sleep(randomDelay(200, 400));
    let current = '';
    for (const ch of text) {
      if (state.stopRequested) return false;
      current += ch;
      if (isContentEditable(element)) {
        insertCharIntoEditable(element, ch);
      } else {
        setNativeValue(element, current);
      }
      await sleep(30 + Math.random() * 70);
    }
    await sleep(randomDelay(300, 600));
    const landed = editorText(element).replace(/\s/g, '') === text.replace(/\s/g, '');
    return landed;
  }

  // 给即将点击的元素画一圈短暂的高亮框，方便肉眼看到插件正在点哪个按钮。
  function highlightElement(el, duration = 900) {
    if (!el || !el.style) return;
    const prevOutline = el.style.outline;
    const prevOffset = el.style.outlineOffset;
    el.style.outline = '2px solid #ff4757';
    el.style.outlineOffset = '2px';
    setTimeout(() => {
      el.style.outline = prevOutline;
      el.style.outlineOffset = prevOffset;
    }, duration);
  }

  // BOSS 页面里不少"按钮"其实是 <a href="javascript:;"> 链接。真人点击时页面
  // 自有 CSP 放行无影响；但 content script 触发的点击（无论 el.click() 还是
  // 派发合成 MouseEvent）都会让 Chrome 以扩展的 CSP 去执行该 javascript: 地址，
  // 被 MV3 默认策略拦截并在扩展页记一条 CSP 错误（点击监听器仍会执行，功能
  // 不受影响，但错误面板会被刷屏）。
  // 正确解法：派发"可取消"的合成 click，并挂一个临时监听器把它取消——
  // 页面框架的 click 监听器照常收到事件，而锚点执行 javascript: 的默认
  // 行为被抑制，不产生 CSP 违规。仅取消非可信事件，不干扰真实用户点击。
  function syntheticClick(el) {
    const rect = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      button: 0,
      clientX: Math.max(rect.left + rect.width / 2, 0),
      clientY: Math.max(rect.top + rect.height / 2, 0)
    };
    const cancelSynthetic = (e) => {
      if (!e.isTrusted) e.preventDefault();
    };
    el.addEventListener('click', cancelSynthetic);
    try {
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.dispatchEvent(new MouseEvent('click', opts));
    } finally {
      el.removeEventListener('click', cancelSynthetic);
    }
  }

  // 沿祖先链查找 <a href="javascript:...">：点击目标常是按钮内部的 span 等子元素，
  // el.click() 的默认动作会跟随最近的 javascript: 链接祖先，同样触发 CSP 报错，
  // 所以不能只看元素本身是不是 javascript: 链接。
  function hasJsUrlAnchorAncestor(el) {
    let node = el;
    while (node && node !== document.body && node.nodeType === 1) {
      if (node.tagName === 'A' && /^javascript:/i.test(node.getAttribute('href') || '')) {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  // 统一的"人类式点击"：平滑滚动到元素可见位置，停顿一下，高亮，再停顿一下，
  // 最后才点击——让每一步操作在页面上都清晰可辨，而不是瞬间完成看不出发生了什么。
  async function humanClick(el) {
    if (!el) return false;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    await sleep(randomDelay(400, 900));
    if (state.stopRequested) return false;
    highlightElement(el);
    await sleep(randomDelay(250, 600));
    if (state.stopRequested) return false;
    // BOSS 的部分交互（筛选下拉等）监听 pointerdown/mousedown 而非 click，
    // 纯 el.click() 打不开面板（实测薪资/行业/求职类型筛选都因此静默跳过）。
    // 这里补全真实鼠标事件序列，再走原有点击分支。
    const rect = el.getBoundingClientRect();
    const evtOpts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.x + rect.width / 2,
      clientY: rect.y + rect.height / 2
    };
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...evtOpts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    } catch (_e) {
      /* 环境不支持 PointerEvent 时退化为纯 mouse 序列 */
    }
    el.dispatchEvent(new MouseEvent('mousedown', evtOpts));
    try {
      el.dispatchEvent(new PointerEvent('pointerup', { ...evtOpts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    } catch (_e) {
      /* 同上 */
    }
    el.dispatchEvent(new MouseEvent('mouseup', evtOpts));
    if (hasJsUrlAnchorAncestor(el)) {
      // 元素自身或其祖先链上是 javascript: 链接 → 用合成鼠标事件，
      // 避免 el.click() 跟随 javascript: 地址触发 CSP 报错
      syntheticClick(el);
    } else {
      el.click();
    }
    await sleep(randomDelay(200, 500));
    return true;
  }

  // 点开筛选下拉，返回"真正弹出来的那个面板"。
  // 不能直接取全文档第一个 .filter-panel：职位搜索页有一排常驻可见的
  // 职位类别快捷栏同样命中这组选择器且 DOM 更靠前，谁先点开筛选都会
  // 读到它（popup 的「读取区县」曾因此把职位类别当成区县列出来）。
  // 策略：记录点击前就可见的面板，优先取点击后"新变可见"的那一个；
  // 一个都没等到（页面复用同一个面板元素换内容）时，退回位于触发
  // 按钮下方、水平距离最近的可见面板。
  async function openFilterPanel(trigger) {
    const visiblePanels = () => {
      const found = [];
      for (const sel of SEL.filterDropdownPanel) {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el)) found.push(el);
        }
      }
      return found;
    };

    const before = new Set(visiblePanels());
    await humanClick(trigger);

    const fresh = await waitFor(() => visiblePanels().find((el) => !before.has(el)) || null, { timeout: 3000 });
    if (fresh) return fresh;

    const tr = trigger.getBoundingClientRect();
    let best = null;
    let bestDist = Infinity;
    for (const el of visiblePanels()) {
      const r = el.getBoundingClientRect();
      if (r.top < tr.bottom - 20) continue; // 下拉面板应出现在触发按钮下方
      const dist = Math.hypot(r.left + r.width / 2 - (tr.left + tr.width / 2), r.top - tr.bottom);
      if (dist < bestDist) {
        bestDist = dist;
        best = el;
      }
    }
    return best;
  }

  // 找筛选触发按钮：优先"元素自身直接持有的文本"与标签精确相等（新版页面
  // 标签是 .placeholder-text span，自身文本恰为「薪资待遇」等）。精确命中
  // 不到再包含匹配，但限制候选文本长度——整页大容器（div.page-jobs）的
  // textContent 包含页面上一切文字，无长度限制的包含匹配永远先命中它，
  // 点了没反应、筛选被静默跳过（旧逻辑在新版页面上所有筛选实际都没生效过）。
  function findFilterTrigger(triggerTexts) {
    const exact = findByText(document, 'div, span, button, a', triggerTexts, { exact: true });
    if (exact) return exact;
    return (
      Array.from(document.querySelectorAll('div, span, button, a'))
        .filter(isVisible)
        .find((el) => {
          const t = (el.textContent || '').trim();
          return t.length > 0 && t.length <= 12 && triggerTexts.some((needle) => t.includes(needle));
        }) || null
    );
  }

  // 收集下拉面板里的候选项。行业面板的 li 是整个分类分组（textContent 拼接
  // 了组内全部选项），真正的选项是组里的 a；其余面板的选项就是 li 本身。
  // 统一收集 li/a 里文本很短的元素，两种结构都能命中，长文本的分组 li 被
  // 自然排除。
  function collectFilterOptions(panel) {
    return Array.from(panel.querySelectorAll('li, a'))
      .filter((el) => isVisible(el))
      .map((el) => ({ el, t: (el.textContent || '').trim() }))
      .filter(({ t }) => t.length > 0 && t.length <= 20);
  }

  // 新版页面的区域筛选：常驻展开的「工作区域」行内选择器，区县 chip 点击
  // 立即生效（可多选、无确定按钮，URL 记 multiBusinessDistrict=）。
  // 返回 false 表示页面上没有该结构（旧版页面），调用方回退旧的下拉流程。
  async function applyDistrictFilterInline(values) {
    if (!values || values.length === 0) return true; // 用户没填，保持不限
    const root = queryFirst(document, SEL.cityAreaPanel);
    if (!root) return false;

    // 选中过的 chip 文字会带"(全)"后缀，先剥掉再比对。
    // 注意：选中过一批区县后整个面板会收起成 visibility:hidden，但 chip
    // 仍挂在 DOM 里且点击处理器照常响应（已实测），因此不做可见性过滤。
    // 选中后页面还会多出「朝阳区：全朝阳区」这类商圈分组标题，用冒号排除。
    const normalize = (t) => (t || '').trim().replace(/\s*[（(]\s*(?:全|\d+)\s*[)）]\s*$/, '').trim();
    const chips = () =>
      Array.from(root.querySelectorAll('li'))
        .map((el) => ({ el, t: normalize(el.textContent) }))
        .filter(({ t }) => t && t !== '不限' && t !== '城市和区域' && t !== '地铁' && !/[：:]/.test(t));

    const applied = [];
    const missing = [];
    for (const name of values.map(String)) {
      // 每次点选后结果区会刷新、面板可能重渲染，逐个重新收集
      const all = chips();
      const found = all.find(({ t }) => t === name) || all.find(({ t }) => t.includes(name) || name.includes(t));
      if (!found) {
        missing.push(name);
        continue;
      }
      if ((found.el.className || '').includes('active')) {
        applied.push(found.t); // 已选中（上个关键词遗留），不再点以免反而取消
        continue;
      }
      await humanClick(found.el);
      applied.push(found.t);
      await waitFor(() => getJobCards().length > 0, { timeout: 6000 });
    }
    if (applied.length === 0) {
      log(`"区域"里没有找到「${values.join('、')}」中的任何一项，保持不限`, 'warn');
    } else {
      log(`已应用区域筛选：${applied.join('、')}${missing.length ? `（未找到：${missing.join('、')}）` : ''}`);
    }
    return true;
  }

  function isCardAlreadyChatted(card) {
    const text = card.textContent || '';
    return SEL.alreadyChattedTextHints.some((hint) => text.includes(hint));
  }

  async function performSearch(keyword) {
    const input = await waitFor(() => queryFirst(document, SEL.searchInput), { timeout: 5000 });
    if (!input) {
      log('未找到页面搜索框，将直接使用当前页面已有的职位列表（如需按关键词搜索，请先手动在 BOSS 搜索框中搜索）', 'warn');
      return false;
    }

    await humanClick(input);
    input.focus();
    await typeLikeHuman(input, keyword);

    const searchBtn = queryFirst(document, SEL.searchButton);
    if (searchBtn) {
      await humanClick(searchBtn);
    } else {
      await sleep(randomDelay(200, 500));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
    }

    const ok = await waitFor(() => getJobCards().length > 0, { timeout: 8000 });
    if (!ok) {
      log(`搜索「${keyword}」后未加载出职位列表，请确认关键词是否有结果`, 'warn');
      return false;
    }
    await sleep(800);
    return true;
  }

  async function applySalaryFilter(minK, maxK) {
    if (!minK && !maxK) return; // 用户没设置薪资范围，保持"不限"
    if (!PARSE_SALARY) return;

    const trigger = findFilterTrigger(SEL.salaryFilterTriggerTexts);
    if (!trigger) {
      log('未找到"薪资待遇"筛选按钮，跳过原生筛选设置（仍会按薪资对已加载的结果做二次过滤）', 'warn');
      return;
    }

    // 面板没出现（改版/加载慢）就跳过该筛选。openFilterPanel 只认
    // 点开后新弹出的面板，不会误读页面上常驻的职位类别栏。
    const panel = await openFilterPanel(trigger);
    if (!panel) {
      log('薪资筛选面板未出现（页面结构可能已改版），跳过原生筛选设置', 'warn');
      return;
    }
    const optionEls = collectFilterOptions(panel);

    const lo = minK || 0;
    const hi = maxK || Infinity;
    let bestEl = null;
    let bestOverlap = -Infinity;
    for (const { el, t } of optionEls) {
      const range = PARSE_SALARY(t);
      if (!range) continue;
      const overlap = Math.min(range.max, hi) - Math.max(range.min, lo);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestEl = el;
      }
    }

    if (!bestEl) {
      log('未能在薪资筛选选项里找到可解析的档位，跳过原生筛选设置', 'warn');
      await humanClick(trigger); // 尝试收起面板
      return;
    }

    const chosenText = bestEl.textContent.trim();
    await humanClick(bestEl);

    const confirmBtn = findByText(document, 'button, span, a', SEL.filterConfirmButtonTexts);
    if (confirmBtn) await humanClick(confirmBtn);

    await waitFor(() => getJobCards().length > 0, { timeout: 6000 });
    log(`已应用薪资筛选：${chosenText}`);
  }

  // 把用户设置的一组值勾选到 BOSS 原生多选筛选上（区域/行业共用），再点确定。
  // 输入"海淀"这类简称也能命中"海淀区"选项（包含匹配）；
  // 个别值没找到只记 warn 不中断，全部没找到则保持"不限"。
  async function applyMultiSelectFilter(triggerTexts, values, filterLabel) {
    if (!values || values.length === 0) return; // 用户没填，保持"不限"

    const trigger = findFilterTrigger(triggerTexts);
    if (!trigger) {
      log(`未找到"${filterLabel}"筛选按钮，跳过原生筛选${filterLabel === '区域' ? '（仍会对卡片上的区域文字做二次过滤）' : ''}`, 'warn');
      return;
    }

    // 同 applySalaryFilter：面板未出现直接跳过，绝不回退成整个 document
    const panel = await openFilterPanel(trigger);
    if (!panel) {
      log(`"${filterLabel}"筛选面板未出现（页面结构可能已改版），跳过该筛选`, 'warn');
      return;
    }

    const applied = [];
    const missing = [];
    for (const name of values) {
      // 每次勾选后面板可能重新渲染，逐个重新收集选项更稳
      const optionEls = collectFilterOptions(panel);
      const target =
        optionEls.find(({ t }) => t === name) ||
        optionEls.find(({ t }) => t.includes(name) || name.includes(t));
      if (!target) {
        missing.push(name);
        continue;
      }
      await humanClick(target.el);
      applied.push(target.t);
      await sleep(randomDelay(200, 450));
    }

    if (applied.length === 0) {
      log(`"${filterLabel}"筛选里没有找到「${values.join('、')}」中的任何一项，保持不限`, 'warn');
      await humanClick(trigger); // 尝试收起面板
      return;
    }

    const confirmBtn = findByText(document, 'button, span, a', SEL.filterConfirmButtonTexts);
    if (confirmBtn) await humanClick(confirmBtn);

    await waitFor(() => getJobCards().length > 0, { timeout: 6000 });
    log(`已应用"${filterLabel}"筛选：${applied.join('、')}${missing.length ? `（未找到：${missing.join('、')}）` : ''}`);
  }

  async function selectDropdownFilterByText(triggerTexts, desiredText, filterLabel) {
    if (!desiredText) return; // "不限"，不调整

    const trigger = findFilterTrigger(triggerTexts);
    if (!trigger) {
      log(`未找到"${filterLabel}"筛选按钮，跳过`, 'warn');
      return;
    }

    // 页面上该筛选已经是目标值（比如你手动设置过）时，无需重复设置
    if ((trigger.textContent || '').includes(desiredText)) {
      log(`"${filterLabel}"已是「${desiredText}」，无需设置`);
      return;
    }

    // 同上：面板未出现直接跳过，绝不回退成整个 document
    const panel = await openFilterPanel(trigger);
    if (!panel) {
      log(`"${filterLabel}"筛选面板未出现（页面结构可能已改版），跳过该筛选`, 'warn');
      return;
    }
    const optionEls = collectFilterOptions(panel);

    const target =
      optionEls.find(({ t }) => t === desiredText) ||
      optionEls.find(({ t }) => t.includes(desiredText) || desiredText.includes(t));

    if (!target) {
      log(`"${filterLabel}"筛选选项里没有找到「${desiredText}」，跳过（可能选项文案与页面实际不一致，可在 selectors.js 里核对）`, 'warn');
      await humanClick(trigger);
      return;
    }

    await humanClick(target.el);

    const confirmBtn = findByText(document, 'button, span, a', SEL.filterConfirmButtonTexts);
    if (confirmBtn) await humanClick(confirmBtn);

    await waitFor(() => getJobCards().length > 0, { timeout: 6000 });
    log(`已应用"${filterLabel}"筛选：${target.t}`);
  }

  // 在弹窗容器内按文案找关闭按钮。"关闭/取消/知道了"这类词太常见，此前
  // 全文档包含式匹配（候选还含 div）会命中顶部导航、筛选栏等处的同名元素，
  // 且每个职位处理前都会跑一次；一旦误点的元素处理器用 location.href 跳转
  // （不受 click 守卫拦截，同 v0.2.4 事故根因），整页跳走任务即毁。
  // 现在只认弹窗容器内的 button/span/a/i——真实弹窗按钮没有渲染成 div 的。
  function findGenericDialogCloseByText() {
    const candidates = Array.from(document.querySelectorAll('button, span, a, i'));
    return (
      candidates.find((el) => {
        if (!isVisible(el)) return false;
        if (!el.closest(DIALOG_CONTAINER_SEL)) return false;
        return SEL.genericDialogCloseTexts.some((needle) => (el.textContent || '').trim().includes(needle));
      }) || null
    );
  }

  // 清掉可能挡在流程中间的通用弹窗（完善简历提示、活动广告等）。
  // 专门处理"已向BOSS发送消息"确认框的逻辑在 sendGreeting 里，这里只处理其余的。
  // 只点"当前可见"的关闭按钮——弹窗关闭后仍挂载在 DOM 里的隐藏按钮不碰。
  async function dismissGenericDialog() {
    const closeBtn = findGenericDialogCloseByText();
    if (closeBtn) {
      await humanClick(closeBtn);
      return true;
    }
    const closeIcon = queryFirstVisible(document, SEL.genericDialogCloseIconSelectors);
    if (closeIcon) {
      await humanClick(closeIcon);
      return true;
    }
    return false;
  }

  // ---- 防整页跳转：任务运行期间锁定在职位搜索页 ----
  // 新版页面把"立即沟通/继续沟通"做成了指向消息页 /web/geek/fchat 的真实链接，
  // 一旦点下去整页跳转，content script 随页面销毁，任务无声中断（表现为
  // "打完招呼就跳到消息页了"）。这里在捕获阶段拦截一切会离开 /web/geek/job*
  // 的锚点默认导航：只取消默认行为，不阻断事件传播——页面自身的点击监听器
  // （比如弹出页内聊天抽屉）照常执行，投递流程不受影响。
  // 任务结束/停止后立即卸载，不影响用户正常浏览。
  let navGuardHandler = null;

  // 解析元素（或其最近锚点祖先）的跳转目标；非跳转链接（javascript:/# 等）返回 null
  function resolvedHref(el) {
    const anchor = el && el.closest ? el.closest('a[href]') : null;
    if (!anchor) return null;
    const raw = (anchor.getAttribute('href') || '').trim();
    if (!raw || raw.startsWith('#') || /^(javascript|mailto|tel|data|blob):/i.test(raw)) return null;
    try {
      return new URL(raw, window.location.href);
    } catch (_e) {
      return null;
    }
  }

  // 目标是否会让整页离开职位搜索页（跨站一律拦；站内只放行搜索页本身：
  // 旧版 /web/geek/job 与新版 /web/geek/jobs，含其子路径）。此前用
  // startsWith('/web/geek/job') 前缀匹配，/web/geek/job_detail/、
  // /web/geek/job-xxx 等同前缀路径会被放行，守卫存在盲区。
  const JOB_PAGE_PATH_RE = /^\/web\/geek\/jobs?(?:\/|$)/;

  function wouldLeaveJobPage(url) {
    if (url.origin !== window.location.origin) return true;
    return !JOB_PAGE_PATH_RE.test(url.pathname);
  }

  // "已向BOSS发送消息"弹窗里，"继续沟通"能否安全点击以补发自定义话术：
  // 只有当它不是会整页跳转的真实链接（javascript:; / # 等页内按钮）时才可以。
  function canAppendViaContinueBtn(continueBtn) {
    return !!continueBtn && !resolvedHref(continueBtn);
  }

  function installNavGuard() {
    if (navGuardHandler) return;
    let blockedCount = 0;
    navGuardHandler = (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const dest = resolvedHref(e.target);
      if (!dest || !wouldLeaveJobPage(dest)) return;
      e.preventDefault();
      blockedCount += 1;
      if (blockedCount <= 3) {
        log(`已拦截离开职位页的跳转（${dest.pathname}），保持在职位搜索页继续投递`, 'warn');
      }
    };
    document.addEventListener('click', navGuardHandler, true);
  }

  function removeNavGuard() {
    if (!navGuardHandler) return;
    document.removeEventListener('click', navGuardHandler, true);
    navGuardHandler = null;
  }

  // 只找不点：定位当前卡片的"立即沟通"入口（先卡片本身，必要时点开右侧
  // 详情抽屉再找）。把"查找"与"点击"拆开，是因为调用方常要先从链接 href
  // 解析开聊接口参数直接走接口（不产生任何点击/跳转），实在不行才回退点击。
  // 返回按钮元素 / 'already-chatted' / null（未找到）。
  async function findChatButtonForCard(card) {
    const checkAlreadyChatted = (btn) => {
      const btnText = (btn.textContent || '').trim();
      return SEL.alreadyChattedTextHints.some((hint) => btnText.includes(hint)) ? 'already-chatted' : btn;
    };

    // 优先尝试卡片上直接可见的"打招呼/立即沟通"按钮
    const cardBtn = queryFirstVisible(card, SEL.cardChatButton) || findByText(card, 'button, a, span', ['打招呼', '立即沟通', '沟通']);
    if (cardBtn) return checkAlreadyChatted(cardBtn);

    // 退而求其次：点击卡片本身，唤出详情面板，再在详情面板里找按钮。
    // 新版 /web/geek/jobs 页："立即沟通"在右侧详情抽屉里（a.op-btn-chat），
    // 优先在抽屉范围内找，避免全文档搜索点到无关元素（比如列表里已沟通
    // 卡片上的"继续沟通"文案）。
    await humanClick(card);
    await sleep(randomDelay(400, 800));
    const drawerBtn = await waitFor(() => {
      const drawer = queryFirst(document, SEL.jobDetailDrawer);
      if (drawer) {
        const btn =
          queryFirstVisible(drawer, SEL.drawerChatButton) ||
          findByText(drawer, 'button, a, span', ['打招呼', '立即沟通']);
        if (btn) return btn;
      }
      return findByText(document, 'button, a, span', ['打招呼', '立即沟通']);
    }, { timeout: 3000 });
    if (!drawerBtn) return null;
    return checkAlreadyChatted(drawerBtn);
  }

  // 找出"自身持有指定文字且当前可见"的元素（用于弹窗标题/按钮的精确判定）。
  // 优先看元素直接持有的文本；若文字被拆进多个子 span（框架常见写法），
  // 退而求其次接受"小体量"可见容器的完整文本——弹窗标题/按钮很小，
  // 整页容器的 textContent 巨大，天然被排除，不会重蹈全文档误匹配的覆辙。
  function findVisibleWithOwnText(tagSelector, needles) {
    return Array.from(document.querySelectorAll(tagSelector)).filter((el) => {
      if (!isVisible(el)) return false;
      if (needles.some((needle) => ownText(el).includes(needle))) return true;
      const full = (el.textContent || '').trim();
      return full.length > 0 && full.length <= 60 && needles.some((needle) => full.includes(needle));
    });
  }

  const DIALOG_CONTAINER_SEL =
    '.dialog-container, .dialog-wrap, .dialog-box, .boss-popup__wrapper, .boss-layer__wrapper, .greet-boss-dialog, [role="dialog"]';

  function lowestCommonAncestor(a, b) {
    const ancestors = new Set();
    let cur = a;
    while (cur && cur.nodeType === 1) {
      ancestors.add(cur);
      cur = cur.parentElement;
    }
    cur = b;
    while (cur && cur.nodeType === 1) {
      if (ancestors.has(cur)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  // 通用"标题 + 按钮组"弹窗查找：标题文字必须是某个可见元素自身持有的文本，
  // 按钮必须与标题位于同一个弹窗容器（或体量不超过 500 字的公共祖先）内，
  // 且都不在职位卡片里。兼容标准 header+footer 兄弟结构的弹窗。
  // buttonTextGroups 是多组候选文案，返回与各组对应的按钮数组（可含 null）。
  function findDialogWithButtons(titleHints, buttonTextGroups) {
    const cardSel = (SEL.jobCard || []).join(',');
    const listSel = (SEL.jobListContainer || []).join(',');
    const hintEls = findVisibleWithOwnText('div, span, p, h1, h2, h3, h4, h5', titleHints).filter(
      (h) => !(cardSel && h.closest(cardSel))
    );
    if (hintEls.length === 0) return null;

    const inSameDialog = (btn) =>
      hintEls.some((h) => {
        if (h === btn || h.contains(btn) || btn.contains(h)) return true;
        const container = h.closest(DIALOG_CONTAINER_SEL);
        if (container && container.contains(btn)) return true;
        const lca = lowestCommonAncestor(h, btn);
        if (!lca || lca === document.body || lca === document.documentElement) return false;
        if (listSel && lca.matches(listSel)) return false;
        const textLen = (lca.textContent || '').trim().length;
        return textLen > 0 && textLen <= 500;
      });
    const pick = (texts) => {
      const candidates = findVisibleWithOwnText('button, a, span, div', texts).filter(
        (btn) => inSameDialog(btn) && !(cardSel && btn.closest(cardSel))
      );
      if (candidates.length === 0) return null;
      // 过滤掉包住按钮的外层 footer 容器，只留最内层匹配项
      const leaves = candidates.filter((el) => !candidates.some((other) => other !== el && el.contains(other)));
      const pool = leaves.length > 0 ? leaves : candidates;
      const chosen = pool.find((el) => texts.some((t) => (el.textContent || '').trim() === t)) || pool[0];
      const clickable = chosen.closest('button, a');
      return clickable && inSameDialog(clickable) ? clickable : chosen;
    };

    const buttons = buttonTextGroups.map(pick);
    if (buttons.every((b) => !b)) return null;
    return buttons;
  }

  function findAutoSentDialogButtons() {
    // 只认"当前真实可见"的确认框（"已向BOSS发送消息"）。
    // 旧实现扫整个 body.textContent——弹窗关闭后若仍挂载在 DOM 里（Vue 隐藏不
    // 销毁），之后每个职位都会被误判成"BOSS 已自动发出默认招呼语"，点击的是
    // 隐藏的无效按钮，计数虚增而实际一条消息都没发出去。
    const buttons = findDialogWithButtons(SEL.autoSentDialogHints, [
      SEL.autoSentDialogStayButtonTexts,
      SEL.autoSentDialogContinueButtonTexts
    ]);
    if (!buttons) return null;
    return { stayBtn: buttons[0], continueBtn: buttons[1] };
  }

  // 新版页面点"立即沟通"后先弹的二级确认框（"开聊提醒"）：确认后 BOSS 才
  // 真正建立会话。返回其确认按钮。
  function findChatRemindDialogButton() {
    const buttons = findDialogWithButtons(SEL.chatRemindDialogTitleHints, [SEL.chatRemindDialogConfirmTexts]);
    return buttons ? buttons[0] : null;
  }

  function pressEnter(el) {
    const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
  }

  // 在聊天输入框里逐字输入话术并发送。
  // 返回 true 的唯一标准：发送后编辑器被清空（BOSS 发送成功会清空输入框），
  // 或聊天面板已关闭（视为已发出）。只"点了发送按钮"不算数——
  // 这正是此前"面板显示已投递 65、实际只发出 4 条"的假成功来源。
  async function typeAndSendGreeting(input, text) {
    await humanClick(input);

    const typedOk = await typeLikeHuman(input, text);
    if (!typedOk) {
      log('话术未能写入聊天输入框（新版页面的编辑器结构可能未被覆盖，请把输入框元素结构补充到 selectors.js 的 chatInput）', 'error');
      return false;
    }

    const sendBtn = queryFirstVisible(document, SEL.chatSendButton) ||
      findByText(document, 'button, span, div', ['发送'], { exact: true });

    if (sendBtn) {
      await humanClick(sendBtn);
    } else {
      await sleep(randomDelay(200, 500));
      pressEnter(input);
    }

    const confirmSent = async () => {
      if (state.stopRequested) return false;
      // 面板在发送后整体关闭 → 编辑器脱离文档，按已发出计
      if (!input.isConnected) return true;
      return !!(await waitFor(() => !input.isConnected || editorText(input) === '', { timeout: 4000 }));
    };

    let sent = await confirmSent();
    if (!sent && !state.stopRequested) {
      log('点击发送后输入框未被清空，改用回车补发一次', 'warn');
      pressEnter(input);
      sent = await confirmSent();
    }
    if (!sent) {
      if (state.stopRequested) return false;
      if (!input.isConnected) return true;
      log(`未能确认消息真实发出（输入框内容仍在：${editorText(input).slice(0, 30)}…）`, 'error');
    }
    return sent;
  }

  // 尝试关闭聊天弹层/面板，回到职位列表继续
  async function closeChatPanel() {
    const panel = queryFirst(document, SEL.chatDialog);
    const closeBtn = panel ? queryFirst(panel, SEL.genericDialogCloseIconSelectors) : queryFirst(document, SEL.genericDialogCloseIconSelectors);
    if (closeBtn) {
      await humanClick(closeBtn);
      await sleep(400);
      return;
    }
    // 没找到关闭按钮时用 ESC 兜底
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    await sleep(400);
  }

  // ---- 新版页面开聊接口路线（/wapi/zpgeek/friend/add.json）----
  // 新版 /web/geek/jobs 页把"立即沟通"收进右侧详情抽屉（a.op-btn-chat），
  // 聊天面板 DOM 又频繁改版，纯 DOM 点击一改版就整体失效（表现为连续
  // "未找到聊天输入框"异常）。这里改走页面按钮背后的同一个接口：
  // 从列表组件的 Vue 实例取 securityId/encryptJobId/lid（隔离世界读不到
  // __vue__，经 background 在主世界执行后回传），直接 POST 发起开聊。
  // 接口开聊使用 BOSS「消息通知-设置招呼语」里配置的默认话术；
  // 自定义话术仍只在下方 DOM 兜底路线的聊天输入框里生效。
  // DOM 老路线完整保留：接口数据不可用（老页面/改版）时自动回退。

  let jobDataMap = new Map(); // encryptJobId -> {securityId, encryptJobId, lid, ...}
  let jobDataMapLoading = null;

  function readCookie(name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = document.cookie.match(new RegExp('(?:^|; )' + escaped + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  // 卡片上职位详情链接形如 /job_detail/<encryptJobId>.html，用它对齐 Vue jobList。
  // 注意：BOSS 的 encryptJobId 常包含波浪号 ~（如 ...FFo~），正则不能只写 [a-zA-Z0-9_-]，
  // 否则含 ~ 的职位会匹配失败并退回到不稳定的 DOM 点击路线。
  function encryptJobIdFromCard(card) {
    const link = card.querySelector('a[href*="/job_detail/"]');
    if (!link) return '';
    const href = link.getAttribute('href') || '';
    const m = href.match(/job_detail\/([^/.?#]+)\.html/);
    if (!m) return '';
    try {
      return decodeURIComponent(m[1]);
    } catch (_e) {
      return m[1];
    }
  }

  // 先按 encryptJobId 精确匹配；若 href 结构异常导致未命中，
  // 兜底按（职位名 + 公司名）在当前接口列表里做唯一匹配，避免误投同名岗位。
  function lookupJobData(encryptId, info) {
    if (encryptId && jobDataMap.has(encryptId)) {
      return jobDataMap.get(encryptId);
    }
    if (info && info.title && info.company) {
      const matches = [];
      for (const item of jobDataMap.values()) {
        if (item.jobName === info.title && item.brandName === info.company) {
          matches.push(item);
        }
      }
      if (matches.length === 1) return matches[0];
    }
    return null;
  }

  // 岗位性质过滤（在关键词匹配之前执行，省得多走一步投递流程）：
  // 1) 外包/驻场公司名单——卡片公司名包含匹配（名单见 shared/outsourcing-list.js）
  // 2) 代招/猎头标记（proxyJob）——接口数据里有、卡片 DOM 上没有，
  //    复用开聊接口的 jobDataMap；数据不可用时放行（宁漏勿误跳）
  // 返回跳过原因字符串，空 = 放行。
  function jobNatureSkipReason(card, info, cfg) {
    if (cfg.skipOutsourcing && info.company) {
      const lower = info.company.toLowerCase();
      const hit = OUTSOURCING_COMPANIES.find((name) => info.company.includes(name) || lower.includes(name.toLowerCase()));
      if (hit) return `外包/驻场公司名单命中「${hit}」`;
    }
    if (cfg.skipProxyJobs) {
      const data = lookupJobData(encryptJobIdFromCard(card), info);
      if (data && data.proxyJob) {
        return '代招/猎头发布的岗位（非公司直招）';
      }
    }
    return '';
  }

  // ---- 搜索接口路线（/wapi/zpgeek/search/joblist.json）----
  // 第三数据源：Vue jobList 与沟通链接参数都拿不到时，直接请求页面自己用的
  // 搜索列表接口。页面 URL 上带着当前搜索的全部条件（关键词/城市/筛选），
  // 同名转发即可拿到与页面一致的 jobList（含 securityId/encryptJobId/lid）。
  // 从页面上下文发起（credentials: include），Cookie/风控票据与页面自身请求
  // 完全一致，不存在外置爬虫那种校验问题。
  const SEARCH_JOBLIST_IGNORED_PARAMS = new Set(['securityId', 'lid', 'ka', 'source', 'enterMethod']);

  // 把页面 URL 的查询串转成搜索接口的查询串：过滤追踪参数，补上场景值
  function buildJobListQuery(search) {
    const qs = new URLSearchParams();
    for (const [k, v] of new URLSearchParams(search)) {
      if (!k || SEARCH_JOBLIST_IGNORED_PARAMS.has(k)) continue;
      qs.set(k, v);
    }
    qs.set('scene', '1');
    return qs;
  }

  // 从接口响应里筛出元素齐备（securityId+encryptJobId）的职位数组
  function jobListFromSearchResponse(data) {
    const zpData = (data && data.zpData) || {};
    const list = zpData.jobList || [];
    if (!Array.isArray(list)) return [];
    return list.filter((j) => j && (j.securityId || j.securityID) && (j.encryptJobId || j.jobId));
  }

  const slimJob = (j) => ({
    securityId: j.securityId || j.securityID || '',
    encryptJobId: j.encryptJobId || j.jobId || '',
    lid: j.lid || '',
    jobName: j.jobName || '',
    brandName: j.brandName || '',
    // 代招/猎头标记：岗位性质过滤用（卡片 DOM 上没有这个信息）
    proxyJob: j.proxyJob || 0,
    proxyType: j.proxyType || 0
  });

  // 拉取当前搜索条件下的职位列表（最多 maxPages 页，页间留出节奏防风控）
  async function fetchJobListViaSearchApi(maxPages = 2) {
    const collected = [];
    const qs = buildJobListQuery(window.location.search);
    const pageSize = 30;
    for (let page = 1; page <= maxPages; page += 1) {
      if (state.stopRequested) break;
      qs.set('page', String(page));
      qs.set('pageSize', String(pageSize));
      let data = null;
      try {
        const headers = { 'X-Requested-With': 'XMLHttpRequest' };
        const token = readCookie('bst');
        if (token) headers.Zp_token = token;
        const res = await fetch(`/wapi/zpgeek/search/joblist.json?${qs.toString()}`, {
          credentials: 'include',
          headers
        });
        data = await res.json().catch(() => null);
        if (!res.ok) break; // HTTP 异常（风控/未登录等）：停止翻页，用已拿到的
      } catch (_e) {
        break;
      }
      const list = jobListFromSearchResponse(data);
      if (list.length === 0) break;
      collected.push(...list);
      if (list.length < pageSize) break; // 不足一页 = 已到最后一页
      await sleep(randomDelay(800, 1500));
    }
    return collected;
  }

  // 拉单个职位的职位描述（详情接口，页面点开卡片时自己就会调它，
  // 频率与正常浏览一致）。新版卡片上没有描述，描述级过滤都靠这里。
  // 失败返回空串（调用方按"宁漏勿误跳"放行）。
  async function fetchJobDescription(jobData) {
    try {
      // 轻微节流：与前后其他接口请求拉开间隔，降低整页请求密度
      // （请求过密会触发 BOSS 风控让页面自己整页刷新）
      await sleep(randomDelay(500, 1200));
      const qs = new URLSearchParams({ securityId: jobData.securityId || '' });
      if (jobData.lid) qs.set('lid', jobData.lid);
      const headers = { 'X-Requested-With': 'XMLHttpRequest' };
      const token = readCookie('bst');
      if (token) headers.Zp_token = token;
      const res = await fetch(`/wapi/zpgeek/job/detail.json?${qs.toString()}`, {
        credentials: 'include',
        headers
      });
      if (!res.ok) return '';
      const data = await res.json().catch(() => null);
      const ji = (data && data.zpData && data.zpData.jobInfo) || {};
      return ji.postDescription || ji.jobDescription || ji.describe || '';
    } catch (_e) {
      return '';
    }
  }

  // 投递前的内容过滤：先查职位名/标签（不拉接口），再拉职位描述查
  // "外派/驻场/外包"特征词表与用户的排除关键词（后者此前只匹配卡片上的
  // 名称/标签，新版卡片没有描述，描述级排除实际一直没生效——这里补上）。
  // 返回跳过原因，空 = 放行。
  async function checkJobContentFilters(jobData, info, cfg) {
    const wantKeywords = cfg.skipOutsourceKeywords;
    const wantExclude = Array.isArray(cfg.excludeKeywords) && cfg.excludeKeywords.length > 0;
    if (!wantKeywords && !wantExclude) return '';
    const hitOf = (text, words) => {
      const lower = text.toLowerCase();
      return words.find((w) => text.includes(w) || lower.includes(String(w).toLowerCase()));
    };
    // 快路径：特征词先查职位名+标签（"招聘专员（外包）"这类岗位名直接标）
    if (wantKeywords) {
      const hit = hitOf(`${info.title} ${info.tagsText}`, OUTSOURCING_KEYWORDS);
      if (hit) return `职位名含特征词「${hit}」（外派/驻场/外包类岗位）`;
    }
    const desc = await fetchJobDescription(jobData);
    if (!desc) return '';
    if (wantKeywords) {
      const hit = hitOf(desc, OUTSOURCING_KEYWORDS);
      if (hit) return `职位描述含特征词「${hit}」（外派/驻场/外包类岗位）`;
    }
    if (wantExclude) {
      const hit = hitOf(desc, cfg.excludeKeywords);
      if (hit) return `职位描述含排除词「${hit}」`;
    }
    return '';
  }

  async function refreshJobDataMap() {
    if (jobDataMapLoading) return jobDataMapLoading;
    jobDataMapLoading = (async () => {
      try {
        const list = await chrome.runtime.sendMessage({ type: 'BA_GET_JOBLIST' });
        const next = new Map();
        for (const j of list || []) {
          if (j && j.encryptJobId && j.securityId) next.set(j.encryptJobId, j);
        }
        // Vue 数据拿不到时（页面改版后常见），改用搜索接口直接取数——
        // 这正是"接口池 0 条 → 回退点击路线 → 整页跳转"事故链的源头
        if (next.size === 0) {
          const fromApi = await fetchJobListViaSearchApi();
          for (const j of fromApi) {
            const slim = slimJob(j);
            if (slim.encryptJobId && slim.securityId) next.set(slim.encryptJobId, slim);
          }
          if (next.size > 0) {
            log(`Vue 数据不可用，开聊接口数据改由搜索接口获取（${next.size} 个职位）`);
          }
        }
        jobDataMap = next;
      } catch (_e) {
        // background 不可达或主世界读取失败：保持旧缓存，走 DOM 兜底
      } finally {
        jobDataMapLoading = null;
      }
      return jobDataMap;
    })();
    return jobDataMapLoading;
  }

  // 平台限制/风控类文案：命中则停止整个任务，避免连续请求加重风控
  const LIMIT_HINT_RE = /上限|已达|频繁|验证|验证码|登录|失效|安全|风控|异常|稍后|暂时无法|账号/;

  // 开聊接口：触发 BOSS 发送「消息通知-设置招呼语」里配置的默认话术。
  // 自定义内容无法通过该接口携带（greeting 的 query/body 两种形式均已被
  // 实测忽略），常用语补发改由消息页脚本在页面内完成（见 chat.js）。
  async function startChatViaApi(jobData) {
    const params = new URLSearchParams({
      securityId: jobData.securityId,
      jobId: jobData.encryptJobId,
      lid: jobData.lid || ''
    });
    const headers = { 'X-Requested-With': 'XMLHttpRequest' };
    const token = readCookie('bst');
    if (token) headers.Zp_token = token;

    let data = null;
    try {
      const res = await fetch(`/wapi/zpgeek/friend/add.json?${params.toString()}`, {
        method: 'POST',
        credentials: 'include',
        headers
      });
      data = await res.json().catch(() => null);
      if (!res.ok) {
        return { ok: false, limited: res.status === 403 || res.status === 429, reason: `开聊接口 HTTP ${res.status}` };
      }
    } catch (e) {
      return { ok: false, reason: `开聊接口请求失败：${e.message}` };
    }

    const message = String((data && (data.message || data.msg)) || '');
    const zpData = (data && data.zpData) || {};
    const bizMessage = String((zpData.bizMessage || zpData.bizMsg) || '');
    const chatRemind =
      (zpData.bizData && zpData.bizData.chatRemindDialog) || zpData.chatRemindDialog || (data && data.chatRemindDialog);

    // 任务内首次开聊：记录接口原始响应摘要（含 bizMessage 与提醒弹窗文案，
    // 这是"报成功但没建会话"类问题的定位关键）
    if (!state.apiResponseLogged) {
      state.apiResponseLogged = true;
      try {
        const dialog = chatRemind || {};
        const brief = JSON.stringify({
          code: data && data.code,
          message: (message || '').slice(0, 40),
          bizCode: zpData.bizCode,
          bizMessage: bizMessage.slice(0, 80),
          remindDialog: `${dialog.title || ''} ${dialog.content || dialog.desc || ''}`.trim().slice(0, 100),
          zpDataKeys: Object.keys(zpData || {}).slice(0, 10)
        });
        log(`开聊接口首次返回：${brief}`);
      } catch (_e) {
        /* 序列化失败不影响主流程 */
      }
    }

    if (data && (data.code === 0 || message === 'Success')) {
      return { ok: true, usedDefaultGreeting: true };
    }
    // 配额/风控文案常藏在 bizMessage 里（顶层 message 只是"开聊提醒"）：
    // 命中则如实按"平台限制"上报并停止任务，不再计成已投递
    if (LIMIT_HINT_RE.test(bizMessage)) {
      return { ok: false, limited: true, reason: bizMessage };
    }
    if (chatRemind) {
      // 开聊提醒 = 额度临界提醒弹窗（"已沟通 N 次，还剩 M 次"），需要一次确认
      // 才真正建立会话。确认若已在页面上手动点过（会话级生效），直接重发一次即可通过；
      // 重试仍提醒则如实报错，绝不再假成功计数
      await sleep(randomDelay(800, 1500));
      const retryParams = new URLSearchParams({
        securityId: jobData.securityId,
        jobId: jobData.encryptJobId,
        lid: jobData.lid || ''
      });
      try {
        const retryHeaders = { 'X-Requested-With': 'XMLHttpRequest' };
        const retryToken = readCookie('bst');
        if (retryToken) retryHeaders.Zp_token = retryToken;
        const retryRes = await fetch(`/wapi/zpgeek/friend/add.json?${retryParams.toString()}`, {
          method: 'POST',
          credentials: 'include',
          headers: retryHeaders
        });
        const retryData = await retryRes.json().catch(() => null);
        const retryMsg = String((retryData && (retryData.message || retryData.msg)) || '');
        if (retryData && (retryData.code === 0 || retryMsg === 'Success')) {
          return { ok: true, usedDefaultGreeting: true, viaRemindRetry: true };
        }
        const retryBizMsg = String((retryData && retryData.zpData && (retryData.zpData.bizMessage || retryData.zpData.bizMsg)) || '');
        if (LIMIT_HINT_RE.test(retryBizMsg)) {
          return { ok: false, limited: true, reason: retryBizMsg };
        }
        return {
          ok: false,
          reason: `开聊提醒未通过（重试仍返回：${(retryBizMsg || retryMsg || '开聊提醒').slice(0, 50)}）——请在职位页手动点一次「立即沟通」并确认弹窗，再重跑任务`
        };
      } catch (e) {
        return { ok: false, reason: `开聊提醒重试请求失败：${e.message}` };
      }
    }
    if (LIMIT_HINT_RE.test(message)) {
      return { ok: false, limited: true, reason: message || `开聊接口返回 code=${data && data.code}` };
    }
    if (/已经|已是|好友/.test(message)) {
      return { ok: false, alreadyChatted: true, reason: message || '接口显示已沟通过' };
    }
    return { ok: false, reason: message || `开聊接口返回 code=${data && data.code}` };
  }

  // "立即沟通/继续沟通"链接的 href 形如 /web/geek/fchat?securityId=..&jobId=..&lid=..，
  // 恰好就是开聊接口所需的全部参数——Vue jobList 读不到时，这是第二个接口数据源：
  // 直接解析链接调接口完成开聊，全程零点击，天然不会触发整页跳转。
  function chatParamsFromAnchor(el) {
    const url = resolvedHref(el);
    if (!url) return null;
    const securityId = url.searchParams.get('securityId') || url.searchParams.get('securityID') || '';
    const jobId = url.searchParams.get('jobId') || url.searchParams.get('encryptJobId') || '';
    if (!securityId || !jobId) return null;
    return { securityId, encryptJobId: jobId, lid: url.searchParams.get('lid') || '', jobName: '', brandName: '' };
  }

  // 统一投递入口：优先开聊接口（Vue 数据 → 沟通链接参数），都不可用才回退
  // DOM 点击路线；点击路线全程有防跳转守卫兜底
  async function deliverJob(card, info, cfg) {
    const encryptId = encryptJobIdFromCard(card);
    let jobData = lookupJobData(encryptId, info);
    if (!jobData) {
      await refreshJobDataMap();
      jobData = lookupJobData(encryptId, info);
    }
    if (jobData) {
      // 投递前内容过滤：读职位描述查特征词/排除词（新版卡片上没有描述）
      const contentReason = await checkJobContentFilters(jobData, info, cfg);
      if (contentReason) {
        return { ok: false, contentSkipped: true, reason: contentReason };
      }
      return startChatViaApi(jobData);
    }

    log(
      `《${info.title}》@${info.company} 未匹配到开聊接口数据（id=${encryptId || '空'}，接口池 ${jobDataMap.size} 条），改从沟通按钮提取接口参数`,
      'warn'
    );
    const chatBtn = await findChatButtonForCard(card);
    if (!chatBtn) {
      return { ok: false, reason: '未找到打招呼按钮，且开聊接口数据不可用（请确认在职位搜索结果页运行）' };
    }
    if (chatBtn === 'already-chatted') {
      return { ok: false, alreadyChatted: true, reason: '右侧详情页显示已沟通过' };
    }

    // 沟通按钮本身是 fchat 链接时，链接里就带着开聊接口参数：直接调接口，
    // 不点击链接（新版页面点它会整页跳到消息页，任务随页面销毁中断）
    const anchorParams = chatParamsFromAnchor(chatBtn);
    if (anchorParams) {
      const viaAnchor = await startChatViaApi(anchorParams);
      if (viaAnchor.ok || viaAnchor.alreadyChatted || viaAnchor.limited) {
        return viaAnchor;
      }
      log(`从沟通链接发起开聊未成功（${viaAnchor.reason}），尝试页面按钮路线`, 'warn');
    }

    // 点击硬闸门：沟通按钮是会整页跳转的真实链接（href 指向消息页等）且
    // 接口路线也没走通时，宁可跳过这个职位，也绝不点它——新版页面的按钮
    // 处理器里会用 location.href 直接跳转，那不受点击守卫拦截，一旦跳走
    // 整个任务就随页面销毁中断。
    if (resolvedHref(chatBtn)) {
      return {
        ok: false,
        reason: '沟通按钮会整页跳转消息页且接口路线不可用，已跳过该职位保住任务（请把日志反馈给开发者）'
      };
    }

    await humanClick(chatBtn);
    return sendGreeting(cfg.greeting || DEFAULT_GREETING);
  }

  async function sendGreeting(greetingText) {
    // 点击"打招呼"后，BOSS 可能出现三种情况，谁先出现处理谁：
    // 1) 一个可编辑的聊天输入框 —— 我们填入自定义话术并发送；
    // 2) 一个"开聊提醒"二级确认框（新版页面）—— 先点确认，再回到 1/3 等待；
    // 3) 一个"已向BOSS发送消息"确认框 —— BOSS 已经用你在官方设置里配置的
    //    默认招呼语直接发出去了。此时若配置了自定义话术，会尝试点"继续沟通"
    //    打开聊天面板，把自定义话术作为第二条消息补发（默认招呼语无法阻止或
    //    替换，这是平台机制）；补发失败则仅确认弹窗、继续下一个职位。
    let outcome = await waitFor(() => {
      const input = queryFirstVisible(document, SEL.chatInput);
      if (input) return { type: 'input', input };
      const remindBtn = findChatRemindDialogButton();
      if (remindBtn) return { type: 'chat-remind', remindBtn };
      const dialog = findAutoSentDialogButtons();
      if (dialog) return { type: 'auto-sent', dialog };
      return null;
    }, { timeout: 6000 });

    if (outcome && outcome.type === 'chat-remind') {
      // 确认按钮同样过闸门：会整页跳转的链接不点，保住任务不中断
      if (resolvedHref(outcome.remindBtn)) {
        return { ok: false, reason: '「开聊提醒」确认按钮会整页跳转消息页，已跳过该职位保住任务' };
      }
      await humanClick(outcome.remindBtn);
      outcome = await waitFor(() => {
        const input = queryFirstVisible(document, SEL.chatInput);
        if (input) return { type: 'input', input };
        const dialog = findAutoSentDialogButtons();
        if (dialog) return { type: 'auto-sent', dialog };
        return null;
      }, { timeout: 6000 });
      if (!outcome) {
        return {
          ok: false,
          reason: state.stopRequested
            ? '任务已停止'
            : '已确认"开聊提醒"，但之后未出现聊天输入框或发送确认弹窗（页面结构可能已变化）'
        };
      }
    }

    if (!outcome) {
      return {
        ok: false,
        reason: state.stopRequested
          ? '任务已停止'
          : '未找到聊天输入框，也没有检测到发送确认弹窗（可能页面结构已变化，或该职位需要先完善简历）'
      };
    }

    if (outcome.type === 'auto-sent') {
      // 默认招呼语已由 BOSS 真实发出（弹窗确认过）。此前配置了自定义话术时
      // 会点"继续沟通"打开聊天面板补发第二条，但新版页面的"继续沟通"是指向
      // 消息页 /web/geek/fchat 的真实链接，点下去整页跳转、任务随页面销毁中断。
      // 现在只在"继续沟通"不是跳转链接（javascript:; 等页内按钮）时才补发；
      // 否则一律留在本页，继续处理下一个职位。
      let appended = false;
      const continueBtn = outcome.dialog.continueBtn;
      const canAppend = canAppendViaContinueBtn(continueBtn);
      if (greetingText && canAppend) {
        await humanClick(continueBtn);
        const input = await waitFor(() => queryFirstVisible(document, SEL.chatInput), { timeout: 5000 });
        if (input) {
          try {
            appended = await typeAndSendGreeting(input, greetingText);
            await sleep(randomDelay(500, 1000));
            await closeChatPanel();
          } catch (_e) {
            appended = false;
          }
        }
      } else {
        if (greetingText && continueBtn && !canAppend) {
          log('「继续沟通」会跳转消息页，已跳过补发自定义话术（BOSS 默认招呼语已发出，可在 BOSS「消息通知-设置招呼语」里修改默认文案）', 'warn');
        }
        if (outcome.dialog.stayBtn) {
          await humanClick(outcome.dialog.stayBtn);
        } else {
          await closeChatPanel(); // 没有留在此页按钮：ESC/关闭图标兜底，绝不点会跳转的"继续沟通"
        }
      }
      if (!appended && greetingText && canAppend) {
        // 补发失败：确认框可能还开着（点了"继续沟通"没打开面板），关掉它继续。
        // 注意：默认招呼语本身已由 BOSS 真实发出（可见弹窗确认过），所以这不
        // 算失败，仍计为已投递；只是自定义话术没能补上。
        const dialogAgain = findAutoSentDialogButtons();
        if (dialogAgain) {
          if (dialogAgain.stayBtn) await humanClick(dialogAgain.stayBtn);
          else await closeChatPanel();
        }
      }
      return { ok: true, usedDefaultGreeting: !appended, appendedGreeting: appended };
    }

    // 输入框路径：只有 typeAndSendGreeting 确认"消息真实发出"（发送后输入框
    // 被清空/面板关闭）才算成功，杜绝"打不进字也计数"的假投递。
    const sent = await typeAndSendGreeting(outcome.input, greetingText);
    if (!sent) {
      return { ok: false, reason: '话术已输入，但未能确认消息真实发出（发送按钮与回车均未生效）' };
    }
    return { ok: true };
  }

  // 加载更多职位，兼容两种页面形态：
  // 1) 传统分页：存在"下一页"按钮时点击翻页（老版页面）；
  // 2) 无限滚动（新版页面）：平滑滚动到列表底部触发加载，等待新卡片出现。
  //    两次尝试后卡片数量仍无增长，则认为已经到底、没有更多职位。
  async function loadMoreJobs() {
    // 模式1：传统分页按钮
    const nextBtn = queryFirst(document, SEL.nextPageButton);
    if (nextBtn) {
      const isDisabled = nextBtn.classList.contains('disabled') || nextBtn.getAttribute('aria-disabled') === 'true';
      if (isDisabled) return false;
      await humanClick(nextBtn);
      await sleep(1500);
      return true;
    }

    // 模式2：无限滚动加载
    const before = getJobCards().length;

    const scrollToBottom = async () => {
      // 同时滚动列表容器和窗口：不同布局下触发加载的滚动源不一样
      const containers = [
        queryFirst(document, SEL.jobListContainer),
        document.scrollingElement
      ].filter(Boolean);
      for (const el of containers) {
        try {
          el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
        } catch (_e) {
          el.scrollTop = el.scrollHeight; // 平滑滚动不生效时的兜底
        }
      }
    };

    for (let attempt = 1; attempt <= 2; attempt++) {
      await scrollToBottom();
      const grew = await waitFor(() => getJobCards().length > before, { timeout: 4000 });
      if (grew) {
        await sleep(600); // 等新卡片渲染稳定
        return true;
      }
    }
    return false; // 滚了两次都没有新卡片，认为已全部加载
  }

  // 应用全部固定筛选（薪资/区域/行业/类型/经验/学历/公司规模/融资阶段）。
  // 每换一个关键词搜索后都会调用一次；已是目标值的项会快速跳过，开销很小。
  async function applyAllFilters(config) {
    if (config.salaryMin || config.salaryMax) {
      await applySalaryFilter(config.salaryMin, config.salaryMax);
      if (state.stopRequested) return;
    }
    // 新版页面的「工作区域」是常驻行内选择器，优先直接点选区县 chip；
    // 旧版页面（无该结构）回退成"点开「区域」下拉勾选"的老流程
    if (!(await applyDistrictFilterInline(config.districts))) {
      await applyMultiSelectFilter(SEL.districtFilterTriggerTexts, config.districts, '区域');
    }
    if (state.stopRequested) return;
    await applyMultiSelectFilter(SEL.industryFilterTriggerTexts, config.industries, '行业');
    if (state.stopRequested) return;
    await selectDropdownFilterByText(SEL.jobTypeFilterTriggerTexts, config.jobType, '求职类型');
    await selectDropdownFilterByText(SEL.experienceFilterTriggerTexts, config.experience, '工作经验');
    await selectDropdownFilterByText(SEL.degreeFilterTriggerTexts, config.degree, '学历要求');
    await selectDropdownFilterByText(SEL.companyScaleFilterTriggerTexts, config.companyScale, '公司规模');
    await selectDropdownFilterByText(SEL.financeStageFilterTriggerTexts, config.financeStage, '融资阶段');
  }

  // 处理"当前列表"：遍历已加载的卡片投递，滚动加载更多，直到列表到底
  // 或达到全局投递上限。processedThisRun 跨关键词共享，天然实现换词去重。
  async function processCurrentListing(seen, processedThisRun) {
    // 设置热更新：每个职位的匹配/话术/节奏都实时读取 state.config——
    // 在 popup 里修改排除词/薪资/区域/话术/上限/间隔后，storage 变更事件会
    // 更新 state.config，下一个职位立即按新规则执行，无需停止重启任务
    const maxApps = () => state.config.maxApplications || 20;
    let batch = 1;

    while (state.running && !state.stopRequested && state.appliedCount < maxApps()) {
      const cards = getJobCards();
      if (cards.length === 0) {
        const found = await waitFor(() => getJobCards().length > 0, { timeout: 5000 });
        if (!found) {
          log('当前页面未找到职位卡片', 'warn');
          return;
        }
      }

      const freshCards = getJobCards();
      const newOnes = freshCards.filter((c) => {
        try {
          const info = extractJobInfo(c);
          return info.jobId && !processedThisRun.has(info.jobId);
        } catch (_e) {
          return true; // 解析失败的卡片保留，交给主循环走异常计数
        }
      });
      log(`第 ${batch} 批：已加载 ${freshCards.length} 个职位，其中待处理 ${newOnes.length} 个`);
      // 每批刷新一次接口数据（搜索/翻页/滚动加载后 Vue jobList 会变化）
      await refreshJobDataMap();
      if (batch === 1) {
        log(
          jobDataMap.size > 0
            ? `开聊接口数据可用（${jobDataMap.size} 个职位），优先走接口投递`
            : '未能获取职位接口数据，将使用页面按钮路线（老版页面属正常；新版页面请刷新后重试）',
          jobDataMap.size > 0 ? 'info' : 'warn'
        );
      }
      let chattedCount = 0;
      let noTitleCount = 0;
      let seenCount = 0;

      for (const card of freshCards) {
        if (state.stopRequested || state.appliedCount >= maxApps()) break;

        await dismissGenericDialog();

        let info;
        try {
          info = extractJobInfo(card);
        } catch (e) {
          state.errorCount += 1;
          log(`解析职位卡片失败：${e.message}`, 'error');
          continue;
        }

        if (!info.title) {
          noTitleCount += 1;
          continue;
        }
        if (processedThisRun.has(info.jobId)) continue;
        if (seen.has(info.jobId)) {
          // 之前运行中已投递/已跳过/已沟通过的职位：静默跳过但计数，
          // 批末汇总打日志（避免整批无日志、看起来像卡住的困惑）
          seenCount += 1;
          processedThisRun.add(info.jobId);
          continue;
        }
        if (isCardAlreadyChatted(card)) {
          seen.add(info.jobId);
          await markSeen(info.jobId);
          processedThisRun.add(info.jobId);
          chattedCount += 1;
          continue;
        }

        // 从这里开始无论结果如何（跳过/成功/异常），本轮任务都不再重复处理该职位
        processedThisRun.add(info.jobId);

        // 岗位性质过滤：外包公司名单 / 代招标记（在关键词匹配前执行）
        const natureReason = jobNatureSkipReason(card, info, state.config);
        if (natureReason) {
          state.skippedCount += 1;
          seen.add(info.jobId);
          await markSeen(info.jobId);
          log(`跳过《${info.title}》@${info.company}：${natureReason}`);
          continue;
        }

        // 实时取最新配置（popup 修改后立即生效）
        const cfg = state.config;
        const { matched, reason } = MATCH(info, cfg);
        if (!matched) {
          state.skippedCount += 1;
          seen.add(info.jobId);
          await markSeen(info.jobId);
          log(`跳过《${info.title}》@${info.company}：${reason}`);
          continue;
        }

        // 注意：只有"成功投递"或"确定要跳过"（不匹配 / 已打过招呼，见上方两处
        // seen.add）才会把 jobId 写入已处理列表。像"没找到按钮""发送失败""
        // 抛异常"这类偶发性技术故障不会标记为已处理，这样下次运行时会重试，
        // 而不是因为一次页面加载慢就把这个岗位永久拉黑。
        try {
          const result = await deliverJob(card, info, cfg);
          if (result.ok) {
            state.appliedCount += 1;
            const note = result.appendedGreeting
              ? '（BOSS 已发默认招呼语，自定义话术已作为第二条消息补发）'
              : result.usedDefaultGreeting
                ? result.chatRemind
                  ? '（开聊接口成功，BOSS 已发默认招呼语）'
                  : '（该职位使用了 BOSS 自带的默认招呼语，未能填入自定义话术，可在 BOSS「消息通知-设置招呼语」里修改默认文案）'
                : '';
            log(`已投递《${info.title}》@${info.company}（${info.salary}）${note}`, 'success');
            seen.add(info.jobId);
            await markSeen(info.jobId);
          } else if (result.alreadyChatted) {
            // 接口显示已沟通过：按已沟通处理，不再计入异常，也不重复投递
            seen.add(info.jobId);
            await markSeen(info.jobId);
            log(`《${info.title}》@${info.company}：${result.reason}，按已沟通跳过`);
          } else if (result.contentSkipped) {
            // 内容过滤命中（描述含特征词/排除词）：按确定跳过处理
            state.skippedCount += 1;
            seen.add(info.jobId);
            await markSeen(info.jobId);
            log(`跳过《${info.title}》@${info.company}：${result.reason}`);
          } else if (result.limited) {
            // 平台限制/风控：停止整个任务，避免继续请求加重风控
            state.errorCount += 1;
            log(`《${info.title}》@${info.company}：${result.reason}（疑似平台限制，任务自动停止）`, 'error');
            state.stopRequested = true;
            return;
          } else {
            if (!state.stopRequested) state.errorCount += 1;
            log(`《${info.title}》@${info.company}：${result.reason}（下次会重试）`, 'error');
          }
        } catch (e) {
          state.errorCount += 1;
          log(`处理《${info.title}》@${info.company} 时出错：${e.message}（下次会重试）`, 'error');
        }

        if (state.appliedCount >= maxApps()) break;

        const delay = randomDelay(cfg.minDelayMs, cfg.maxDelayMs);
        await sleep(delay);
      }

      if (state.stopRequested || state.appliedCount >= maxApps()) return;

      if (chattedCount > 0) {
        log(`本批另有 ${chattedCount} 个职位此前已沟通过，静默跳过`);
      }
      if (seenCount > 0) {
        log(`本批另有 ${seenCount} 个职位在此前运行中已处理过，静默跳过（换新关键词或清空记录可投新职位）`);
      }
      if (noTitleCount > 0) {
        log(`本批有 ${noTitleCount} 个职位未解析出职位名称（页面结构可能已改版，请更新 selectors.js 的 jobTitle 选择器）`, 'warn');
      }
      log('本批处理完毕，加载更多职位...');
      await dismissGenericDialog();
      const moved = await loadMoreJobs();
      if (!moved) {
        log('当前关键词下没有更多职位了');
        return;
      }
      batch += 1;
      await sleep(randomDelay(800, 1500));
    }
  }

  // resume 参数（自动续跑时传入）：计数从上次中断处继续，而不是从 0 重新计
  async function runAutomation(config, resume) {
    if (!SEL || !MATCH) {
      log('脚本依赖未正确加载（selectors.js / matcher.js），请检查扩展是否完整安装', 'error');
      state.running = false;
      reportProgress();
      return;
    }

    state.running = true;
    state.stopRequested = false;
    state.config = config;
    state.appliedCount = (resume && resume.priorApplied) || 0;
    state.skippedCount = (resume && resume.priorSkipped) || 0;
    state.errorCount = (resume && resume.priorError) || 0;
    state.log = [];
    state.apiResponseLogged = false;

    // 任务期间开启防跳转守卫：拦截一切会离开职位搜索页的整页跳转
    // （点"立即沟通/继续沟通"后跳消息页会直接弄死任务），结束后卸载
    installNavGuard();
    if (resume) {
      log(
        `页面重载后自动续跑（第 ${resume.count || 1} 次），计数接着上次中断继续（已投 ${state.appliedCount} · 已跳过 ${state.skippedCount}，已投过的不会重复投）`,
        'warn'
      );
    } else {
      log('开始自动投递任务（已开启防跳转保护，任务期间页面将锁定在职位搜索页）');
    }

    try {
      const seen = await loadSeenIds();
      // 本次任务内已处理过的职位（含异常）。跨关键词共享：同一个职位在不同
      // 关键词的搜索结果里重复出现时，靠它避免重复打开聊天框
      const processedThisRun = new Set();

      // 关键词轮换：依次用每个关键词搜索并投递，直到达到全局上限或全部搜完。
      // 留空关键词 = 不搜索，直接用当前页面已有的职位列表。
      // 注意：搜索队列在任务启动时确定，运行中修改关键词只影响匹配过滤，
      // 不会中途换搜（避免进度错乱），新队列下次任务生效。
      const keywordList = (config.keywords || []).filter(Boolean);
      if (keywordList.length > 0) {
        // 打印解析后的关键词列表：若分割异常（如整串未拆开），在这里一眼可见
        log(`共解析出 ${keywordList.length} 个关键词：${keywordList.join(' ｜ ')}`);
      }

      if (keywordList.length === 0) {
        await applyAllFilters(state.config);
        if (!state.stopRequested) {
          await processCurrentListing(seen, processedThisRun);
        }
      } else {
        for (let i = 0; i < keywordList.length; i++) {
          if (!state.running || state.stopRequested || state.appliedCount >= (state.config.maxApplications || 20)) break;

          log(`【关键词 ${i + 1}/${keywordList.length}】搜索「${keywordList[i]}」...`);
          await performSearch(keywordList[i]);
          if (state.stopRequested) break;

          // 每个关键词都用实时配置设置筛选：运行中改的区域/行业/薪资等，
          // 从下一个关键词开始即按新值应用
          await applyAllFilters(state.config);
          if (state.stopRequested) break;

          await processCurrentListing(seen, processedThisRun);
        }
      }
    } finally {
      state.running = false;
      removeNavGuard();
      log(`任务结束，共投递 ${state.appliedCount} 个职位，跳过 ${state.skippedCount} 个，${state.errorCount} 个异常`);
      // 常用语补发：投递有产出且开关开启时，通知 background 在后台打开/唤醒
      // 消息页，由 chat.js 在页面内给新会话补发常用语第一条（职位页全程不动）
      if (state.appliedCount > 0 && state.config && state.config.followUpPhrase !== false) {
        log('已触发常用语补发：后台消息页将自动发送常用语第一条（结果见「招呼语」卡片）');
        chrome.runtime.sendMessage({ type: 'BA_OPEN_CHAT_FOLLOWUP' }).catch(() => {});
      }
      reportProgress();
    }
  }

  // 设置热更新：任务运行中在 popup 里修改设置，storage 变更事件实时推到这里
  // （事件驱动，无轮询）。更新 state.config 后，下一个职位立即按新规则匹配；
  // 区域/行业/薪资等原生筛选从下一个关键词起按新值应用。
  // 关键词搜索队列属任务级计划，仍以启动时为准，避免中途换队导致进度错乱。
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.ba_config || !state.running) return;
      const next = changes.ba_config.newValue;
      if (!next) return;
      state.config = next;
      log('检测到设置变更，已实时应用（排除/筛选/话术/节奏）；关键词搜索队列下次任务生效');
    });
  }

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type === 'BA_START') {
        if (state.running) {
          sendResponse({ ok: false, reason: '任务已在运行中' });
          return true;
        }
        runAutomation(message.config);
        sendResponse({ ok: true });
        return true;
      }
      if (message.type === 'BA_RESUME') {
        // 页面被风控整页刷新后由 background 发起：接着跑同一个配置。
        // 已投递记录持久在 chrome.storage，续跑不会重复投递；
        // 计数也从上次中断处继续（由 runAutomation 内部处理）。
        if (state.running) {
          sendResponse({ ok: false, reason: '任务已在运行中' });
          return true;
        }
        runAutomation(message.config, {
          count: message.resumeCount,
          priorApplied: message.priorApplied,
          priorSkipped: message.priorSkipped,
          priorError: message.priorError
        });
        sendResponse({ ok: true });
        return true;
      }
      if (message.type === 'BA_STOP') {
        state.stopRequested = true;
        state.running = false;
        removeNavGuard(); // 立即解除防跳转锁定，把页面还给用户
        log('收到停止指令，正在结束当前任务...', 'warn');
        sendResponse({ ok: true });
        return true;
      }
      if (message.type === 'BA_GET_STATE') {
        sendResponse({
          running: state.running,
          appliedCount: state.appliedCount,
          skippedCount: state.skippedCount,
          errorCount: state.errorCount,
          log: state.log.slice(-50)
        });
        return true;
      }
      return false;
    });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      encryptJobIdFromCard,
      lookupJobData,
      findDialogWithButtons,
      findGenericDialogCloseByText,
      chatParamsFromAnchor,
      resolvedHref,
      wouldLeaveJobPage,
      canAppendViaContinueBtn,
      installNavGuard,
      removeNavGuard,
      buildJobListQuery,
      jobListFromSearchResponse,
      setJobDataMapForTest: (map) => {
        jobDataMap = map;
      }
    };
  }
})();
