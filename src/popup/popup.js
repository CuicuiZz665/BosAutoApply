// popup.js
// 负责：读写用户配置（chrome.storage.local）、控制 content script 的启停、
// 展示实时进度日志。

const JOB_PAGE_PREFIX = 'https://www.zhipin.com/web/geek/job';
const STORAGE_KEY_CONFIG = 'ba_config';

const els = {
  hint: document.getElementById('not-on-page-hint'),
  form: document.getElementById('config-form'),
  keywords: document.getElementById('keywords'),
  matchMode: document.getElementById('matchMode'),
  excludeKeywords: document.getElementById('excludeKeywords'),
  excludeCompanies: document.getElementById('excludeCompanies'),
  salaryMin: document.getElementById('salaryMin'),
  salaryMax: document.getElementById('salaryMax'),
  districts: document.getElementById('districts'),
  loadDistrictsBtn: document.getElementById('load-districts-btn'),
  districtChips: document.getElementById('district-chips'),
  industries: document.getElementById('industries'),
  companyScale: document.getElementById('companyScale'),
  financeStage: document.getElementById('financeStage'),
  jobType: document.getElementById('jobType'),
  experience: document.getElementById('experience'),
  degree: document.getElementById('degree'),
  followupPhrase: document.getElementById('followup-phrase'),
  autoFollowup: document.getElementById('auto-followup'),
  skipProxyJobs: document.getElementById('skip-proxy-jobs'),
  skipOutsourcing: document.getElementById('skip-outsourcing'),
  skipOutsourceKeywords: document.getElementById('skip-outsource-keywords'),
  followupStatus: document.getElementById('followup-status'),
  maxApplications: document.getElementById('maxApplications'),
  minDelay: document.getElementById('minDelay'),
  maxDelay: document.getElementById('maxDelay'),
  startBtn: document.getElementById('start-btn'),
  stopBtn: document.getElementById('stop-btn'),
  statusBadge: document.getElementById('status-badge'),
  appliedCount: document.getElementById('applied-count'),
  skippedCount: document.getElementById('skipped-count'),
  errorCount: document.getElementById('error-count'),
  logPanel: document.getElementById('log-panel'),
  filterBadge: document.getElementById('filter-badge'),
  rhythmBadge: document.getElementById('rhythm-badge'),
  logBadge: document.getElementById('log-badge'),
  logSection: document.getElementById('log-section')
};

// 折叠分组徽章：配置默认收起后，让用户仍能一眼看到"里面设了东西"。
// 筛选与排除（同一分组）显示已设置项数；投递节奏只在偏离默认值时提示"已自定义"。
// （薪资上下限任一填写算 1 项，与用户心智模型中的"期望薪资"是一件事对齐）
function refreshGroupBadges() {
  const filterCount =
    (Number(els.salaryMin.value) > 0 || Number(els.salaryMax.value) > 0 ? 1 : 0) +
    [els.districts, els.industries, els.companyScale, els.financeStage, els.jobType, els.experience, els.degree].filter(
      (el) => el.value.trim()
    ).length +
    [els.excludeKeywords, els.excludeCompanies].filter((el) => el.value.trim()).length +
    (els.skipProxyJobs.checked ? 1 : 0) +
    (els.skipOutsourcing.checked ? 1 : 0) +
    (els.skipOutsourceKeywords.checked ? 1 : 0);
  els.filterBadge.textContent = filterCount > 0 ? `${filterCount} 项已设` : '';

  const rhythmCustomized =
    Number(els.maxApplications.value) !== 20 ||
    Number(els.minDelay.value) !== 3 ||
    Number(els.maxDelay.value) !== 8;
  els.rhythmBadge.textContent = rhythmCustomized ? '已自定义' : '';
}

function splitList(value) {
  // 支持混用的分隔符：半角/全角逗号、顿号、半角/全角分号
  // （中文输入法下逗号 , 和顿号 、 极易混按，之前只认逗号会导致整串无法分割）
  return (value || '')
    .split(/[,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function readConfigFromForm() {
  return {
    keywords: splitList(els.keywords.value),
    matchMode: els.matchMode.value === 'all' ? 'all' : 'any',
    excludeKeywords: splitList(els.excludeKeywords.value),
    excludeCompanies: splitList(els.excludeCompanies.value),
    salaryMin: Number(els.salaryMin.value) || 0,
    salaryMax: Number(els.salaryMax.value) || 0,
    districts: splitList(els.districts.value),
    industries: splitList(els.industries.value),
    companyScale: els.companyScale.value.trim(),
    financeStage: els.financeStage.value.trim(),
    jobType: els.jobType.value,
    experience: els.experience.value,
    degree: els.degree.value,
    followUpPhrase: els.followupPhrase.checked,
    autoFollowup: els.autoFollowup.checked,
    skipProxyJobs: els.skipProxyJobs.checked,
    skipOutsourcing: els.skipOutsourcing.checked,
    skipOutsourceKeywords: els.skipOutsourceKeywords.checked,
    maxApplications: Math.min(200, Math.max(1, Number(els.maxApplications.value) || 20)),
    minDelayMs: Math.max(1000, (Number(els.minDelay.value) || 3) * 1000),
    maxDelayMs: Math.max(1000, (Number(els.maxDelay.value) || 8) * 1000)
  };
}

function writeConfigToForm(config) {
  if (!config) return;
  els.keywords.value = (config.keywords || []).join(', ');
  els.matchMode.value = config.matchMode === 'all' ? 'all' : 'any';
  els.excludeKeywords.value = (config.excludeKeywords || []).join(', ');
  els.excludeCompanies.value = (config.excludeCompanies || []).join(', ');
  els.salaryMin.value = config.salaryMin || '';
  els.salaryMax.value = config.salaryMax || '';
  els.districts.value = (config.districts || []).join(', ');
  els.industries.value = (config.industries || []).join(', ');
  els.companyScale.value = config.companyScale || '';
  els.financeStage.value = config.financeStage || '';
  els.jobType.value = config.jobType || '';
  els.experience.value = config.experience || '';
  els.degree.value = config.degree || '';
  els.followupPhrase.checked = config.followUpPhrase !== false; // 默认开启
  // v1.6：默认关闭。此前打开消息页就无条件自动补发，页面自己点会话/弹面板，
  // 用户观感是"一打开就一直闪"；现在只有显式勾选才跟页面加载触发
  els.autoFollowup.checked = config.autoFollowup === true;
  // 岗位性质三个过滤默认开启（未设置视为开启；v1.4 起由迁移逻辑保证老配置也开启一次）
  els.skipProxyJobs.checked = config.skipProxyJobs !== false;
  els.skipOutsourcing.checked = config.skipOutsourcing !== false;
  els.skipOutsourceKeywords.checked = config.skipOutsourceKeywords !== false;
  els.maxApplications.value = config.maxApplications || 20;
  els.minDelay.value = (config.minDelayMs || 3000) / 1000;
  els.maxDelay.value = (config.maxDelayMs || 8000) / 1000;

  refreshGroupBadges();
}

async function loadSavedConfig() {
  const data = await chrome.storage.local.get(STORAGE_KEY_CONFIG);
  const config = data[STORAGE_KEY_CONFIG] || {};
  // v1.4 迁移：岗位性质三个过滤（代招/外包公司/特征词）改为默认开启。
  // 只强制开启这一次；之后用户在面板里取消勾选会照常保存。
  if (!config.natureFiltersDefaulted) {
    config.skipProxyJobs = true;
    config.skipOutsourcing = true;
    config.skipOutsourceKeywords = true;
    config.natureFiltersDefaulted = true;
    await saveConfig(config);
  }
  writeConfigToForm(config);
}

async function saveConfig(config) {
  await chrome.storage.local.set({ [STORAGE_KEY_CONFIG]: config });
}

async function getActiveJobTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.url && tab.url.startsWith(JOB_PAGE_PREFIX)) return tab;
  return null;
}

let wasRunning = false;

function renderState(state) {
  if (!state) return;
  els.appliedCount.textContent = state.appliedCount || 0;
  els.skippedCount.textContent = state.skippedCount || 0;
  els.errorCount.textContent = state.errorCount || 0;

  els.startBtn.disabled = !!state.running;
  els.stopBtn.disabled = !state.running;

  els.statusBadge.textContent = state.running ? '运行中' : '未运行';
  els.statusBadge.className = 'badge ' + (state.running ? 'running' : 'idle');

  // 刚进入运行态时收起全部分组（含运行日志），聚焦统计数字；
  // 日志条数由徽章显示，需要时手动展开；storage.onChanged 热更新不受影响
  if (state.running && !wasRunning) {
    document.querySelectorAll('details.card').forEach((d) => d.removeAttribute('open'));
  }
  wasRunning = !!state.running;

  const logCount = (state.log || []).length;
  els.logBadge.textContent = logCount > 0 ? `${logCount} 条` : '';

  els.logPanel.innerHTML = '';
  (state.log || []).forEach((entry) => {
    const line = document.createElement('div');
    line.className = `log-line ${entry.level || 'info'}`;
    line.textContent = `[${entry.time}] ${entry.message}`;
    els.logPanel.appendChild(line);
  });
  els.logPanel.scrollTop = els.logPanel.scrollHeight;
}

async function refreshStateFromBackground() {
  const state = await chrome.runtime.sendMessage({ type: 'BA_GET_LATEST_STATE' }).catch(() => null);
  renderState(state);
}

// ---------- 区域区县：从职位页原生筛选器读取选项，渲染为可点选标签 ----------

// 在职位页里点开 BOSS 原生「区域」筛选器，读出当前城市的区县选项后原样收起。
// 选择器候选与 selectors.js / content.js 保持同源，页面改版时同步更新。
async function loadDistrictOptions() {
  const btn = els.loadDistrictsBtn;
  btn.disabled = true;
  btn.textContent = '⏳ 读取中...';
  try {
    let tab = await getActiveJobTab();
    if (!tab) {
      const tabs = await chrome.tabs.query({ url: 'https://www.zhipin.com/*' });
      tab = tabs.find((t) => /\/web\/geek\/(job|jobs)/.test(t.url || ''));
    }
    if (!tab) throw new Error('请先打开 BOSS 职位搜索页（先手动选好城市）再读取');

    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        const PANEL_SELS = ['.filter-panel', '.condition-panel', '.dropdown-panel', '.popover-inner', '.filter-select-dropdown'];
        const OPTION_SELS = ['li', 'a', 'span.option', '.option-item'];
        // 新版页面的下拉面板收起时是 visibility:hidden + opacity:0（不是
        // display:none），仍有 getClientRects——必须再看计算样式才算真可见
        const isVisible = (el) => {
          if (!el || !el.getClientRects || el.getClientRects().length === 0) return false;
          const cs = getComputedStyle(el);
          return cs.visibility !== 'hidden' && cs.opacity !== '0';
        };
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const queryAllFirst = (root, sels) => {
          for (const s of sels) {
            const els = Array.from(root.querySelectorAll(s));
            if (els.length > 0) return els;
          }
          return [];
        };

        // 新版页面：区域筛选改成了「工作区域」行内选择器（div.filter-city-area），
        // 区县 chip 平铺在里面，直接读文本即可，不需要点击任何元素（点击反而
        // 会改变页面上现有的筛选）。注意选中过一批区县后整个面板会收起成
        // visibility:hidden——chip 仍挂在 DOM 里、文字照常可读，所以不做
        // 可见性过滤。选中过的 chip 文字带"(全)"后缀要剥掉；「城市和区域」
        // 「地铁」是切换 tab，「不限」是重置项，都不是区县；选中区县后页面
        // 会多出「朝阳区：全朝阳区」这类商圈分组（selected-area-section），
        // 用主行 .area-dropdown-item 限定范围 + 冒号排除兜底，商圈/地铁站
        // 等子项不以区/县结尾，自然排除。
        const cityRoot = document.querySelector('.filter-city-area') || document.querySelector('.city-area-select');
        if (cityRoot) {
          const scoped = cityRoot.querySelectorAll('.area-dropdown-item li');
          const source = scoped.length > 0 ? Array.from(scoped) : Array.from(cityRoot.querySelectorAll('li'));
          const seen = new Set();
          const opts = [];
          for (const el of source) {
            const t = (el.textContent || '')
              .trim()
              .replace(/\s*[（(]\s*(?:全|\d+)\s*[)）]\s*$/, '')
              .trim();
            if (!t || t === '不限' || t === '城市和区域' || t === '地铁') continue;
            if (/[：:]/.test(t)) continue;
            if (!/[区县旗]$/.test(t)) continue;
            if (!seen.has(t)) {
              seen.add(t);
              opts.push(t);
            }
          }
          if (opts.length > 0) return { options: opts };
          // 行内结构读不到（又改版？）则继续走下面的旧版下拉流程兜底
        }

        const visiblePanels = () => {
          const found = [];
          for (const s of PANEL_SELS) {
            for (const el of document.querySelectorAll(s)) {
              if (isVisible(el)) found.push(el);
            }
          }
          return found;
        };
        const candidates = Array.from(document.querySelectorAll('div, span, button, a')).filter(isVisible);
        const trigger =
          candidates.find((el) => (el.textContent || '').trim() === '区域') ||
          candidates.find((el) => {
            const t = (el.textContent || '').trim();
            return t.includes('区域') && t.length <= 6;
          });
        if (!trigger) return { error: '页面上没找到「区域」筛选按钮' };
        // 记下点开前就可见的面板：真正的区县面板应当是"新弹出来"的那一个。
        // 此前直接取全文档第一个可见 .filter-panel，会命中页面上常驻可见、
        // DOM 更靠前的职位类别/行业栏，把职位类别当区县读出来。
        const before = new Set(visiblePanels());
        trigger.click();
        let panel = null;
        for (let i = 0; i < 12 && !panel; i += 1) {
          await sleep(250);
          panel = visiblePanels().find((el) => !before.has(el)) || null;
        }
        if (!panel) {
          // 页面复用同一个面板元素换内容时不会出现"新"面板：
          // 退回位于触发按钮下方、水平距离最近的可见面板。
          const tr = trigger.getBoundingClientRect();
          let bestDist = Infinity;
          for (const el of visiblePanels()) {
            const r = el.getBoundingClientRect();
            if (r.top < tr.bottom - 20) continue; // 下拉面板应出现在触发按钮下方
            const dist = Math.hypot(r.left + r.width / 2 - (tr.left + tr.width / 2), r.top - tr.bottom);
            if (dist < bestDist) {
              bestDist = dist;
              panel = el;
            }
          }
        }
        if (!panel) {
          trigger.click();
          return { error: '区域面板没弹出来（页面结构可能已变化）' };
        }
        await sleep(400);
        const options = queryAllFirst(panel, OPTION_SELS)
          .map((el) => (el.textContent || '').trim())
          .filter(Boolean);
        trigger.click(); // 原样收起：不点任何选项，不改变页面上现有筛选
        await sleep(300);
        const uniq = Array.from(new Set(options)).filter((t) => t !== '不限' && t.length <= 12);
        // 面板认错的兜底校验：区县列表里理应至少有一项带"区/县"字样，
        // 否则宁可报错也不把别的筛选选项当成区县渲染出来。
        if (!uniq.some((t) => /区|县|旗/.test(t))) {
          return { error: `读到的面板内容不像区县列表（第一项是「${uniq[0] || '空'}」），页面可能已改版` };
        }
        return { options: uniq };
      }
    });
    const result = res && res.result;
    if (!result || result.error) throw new Error((result && result.error) || '读取失败');
    if (!result.options || result.options.length === 0) throw new Error('没读到区县选项');
    renderDistrictChips(result.options);
  } catch (e) {
    alert('读取区县失败：' + e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄 读取区县';
  }
}

function renderDistrictChips(options) {
  const selected = new Set(splitList(els.districts.value));
  els.districtChips.innerHTML = '';
  for (const name of options) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (selected.has(name) ? ' selected' : '');
    chip.textContent = name;
    chip.addEventListener('click', () => {
      if (selected.has(name)) selected.delete(name);
      else selected.add(name);
      chip.classList.toggle('selected', selected.has(name));
      els.districts.value = Array.from(selected).join(', ');
      // 冒泡 change 触发表单保存（与手输完全同一条配置链路）
      els.districts.dispatchEvent(new Event('change', { bubbles: true }));
      refreshGroupBadges();
    });
    els.districtChips.appendChild(chip);
  }
  els.districtChips.classList.remove('hidden');
}

// 常用语补发的最近结果（消息页脚本写入 ba_followup_state）
async function refreshFollowupStatus() {
  try {
    const data = await chrome.storage.local.get('ba_followup_state');
    const st = data.ba_followup_state;
    if (st && st.running) {
      els.followupStatus.textContent = '补发进行中...';
    } else if (st && st.lastRunTs) {
      const time = new Date(st.lastRunTs).toLocaleString('zh-CN', { hour12: false });
      els.followupStatus.textContent = `${time}${st.lastSummary ? ' · ' + st.lastSummary : ''}`;
    }
  } catch (_e) {
    /* 状态读取失败不影响面板 */
  }
}

// 立即补发：与任务结束触发走同一条链路，可单独测试全流程
async function triggerFollowupNow() {
  const btn = document.getElementById('followup-run-btn');
  const res = await chrome.runtime.sendMessage({ type: 'BA_OPEN_CHAT_FOLLOWUP' }).catch(() => null);
  btn.textContent = res && res.ok ? '⏳ 已触发' : '❌ 触发失败';
  setTimeout(() => (btn.textContent = '🔄 立即补发'), 2500);
  if (res && res.ok) els.followupStatus.textContent = '已打开/唤醒后台消息页，补发约 4 秒后开始...';
  refreshFollowupStatus();
}

async function init() {
  await loadSavedConfig();
  refreshFollowupStatus();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.ba_followup_state) refreshFollowupStatus();
  });

  const tab = await getActiveJobTab();
  els.hint.classList.toggle('hidden', !!tab);
  els.startBtn.disabled = !tab;

  await refreshStateFromBackground();

  if (tab) {
    const liveState = await chrome.tabs.sendMessage(tab.id, { type: 'BA_GET_STATE' }).catch(() => null);
    if (liveState) renderState(liveState);
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'BA_PROGRESS') {
      renderState(message.payload);
    }
  });

  els.startBtn.addEventListener('click', async () => {
    const activeTab = await getActiveJobTab();
    if (!activeTab) {
      els.hint.classList.remove('hidden');
      return;
    }
    const config = readConfigFromForm();
    await saveConfig(config);

    const response = await chrome.tabs.sendMessage(activeTab.id, { type: 'BA_START', config }).catch((e) => ({
      ok: false,
      reason: e.message
    }));

    if (!response || !response.ok) {
      const reason = response ? response.reason : '无法连接到页面';
      // "Receiving end does not exist" = 页面里没有插件脚本。
      // 最常见原因：刷新扩展后没有刷新 Boss 页面（扩展重载后旧标签页不会自动重新注入）
      const hint = /Receiving end does not exist/i.test(reason)
        ? '页面尚未加载插件脚本。\n请到 Boss 职位页面按 Cmd+R 刷新后重试。\n（每次刷新扩展后，Boss 页面也必须刷新一次）'
        : '请刷新 Boss 职位页面后重试';
      alert('启动失败：' + reason + '\n\n' + hint);
      return;
    }
    els.startBtn.disabled = true;
    els.stopBtn.disabled = false;
    els.statusBadge.textContent = '运行中';
    els.statusBadge.className = 'badge running';
  });

  els.stopBtn.addEventListener('click', async () => {
    const activeTab = await getActiveJobTab();
    if (activeTab) {
      await chrome.tabs.sendMessage(activeTab.id, { type: 'BA_STOP' }).catch(() => {});
    }
    // 停止是全局语义：同时中断消息页的常用语补发（如果有在跑）
    const chatTabs = await chrome.tabs.query({ url: 'https://www.zhipin.com/web/geek/chat*' });
    for (const t of chatTabs) {
      await chrome.tabs.sendMessage(t.id, { type: 'BA_FOLLOWUP_STOP' }).catch(() => {});
    }
    els.stopBtn.disabled = true;
  });

  // 清空已处理记录：测试或换批次时用，清空后之前跳过/投递过的职位会被重新处理
  // （注意：任务运行中不清，避免与 content script 的内存状态冲突）
  document.getElementById('clear-seen-btn').addEventListener('click', async () => {
    const state = await chrome.runtime.sendMessage({ type: 'BA_GET_LATEST_STATE' }).catch(() => null);
    if (state && state.running) {
      alert('任务正在运行中，请先停止再清空记录。');
      return;
    }
    if (!confirm('确定清空已投递/已跳过的职位记录？\n\n清空后，之前处理过的职位会在下次任务中被重新匹配和投递（已沟通过的职位仍会被自动跳过）。')) {
      return;
    }
    await chrome.storage.local.remove('ba_seen_job_ids');
    const btn = document.getElementById('clear-seen-btn');
    btn.textContent = '✅ 已清空';
    setTimeout(() => (btn.textContent = '🗑 清空记录'), 2000);
  });

  // 一键页面诊断：检测 Boss 页面结构与插件选择器的匹配情况，
  // 结果自动复制到剪贴板（用于页面改版后更新 selectors.js）
  els.diagnoseBtn = document.getElementById('diagnose-btn');
  els.diagnoseResult = document.getElementById('diagnose-result');
  els.diagnoseBtn.addEventListener('click', async () => {
    els.diagnoseResult.classList.remove('hidden');
    els.diagnoseResult.textContent = '⏳ 正在检测页面结构...';
    let tab = await getActiveJobTab();
    if (!tab) {
      const tabs = await chrome.tabs.query({ url: 'https://www.zhipin.com/*' });
      // 优先选职位搜索结果页（/web/geek/job...），避免误检测首页等其他页面
      tab = tabs.find((t) => /\/web\/geek\/(job|jobs)/.test(t.url || '')) || tabs[0];
    }
    if (!tab || !/\/web\/geek\/(job|jobs)/.test(tab.url || '')) {
      els.diagnoseResult.textContent =
        '❌ 请先在 Boss 上搜索一个岗位（如"产品经理"），打开带职位列表卡片的搜索结果页，再点诊断。\n' +
        '（当前找到的页面不是职位搜索结果页：' + (tab ? tab.url : '未找到任何 Boss 标签页') + '）';
      return;
    }
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const out = { url: location.href, cards: {}, fields: {}, html: '' };
          ['.job-card-wrapper', '.job-card-box', '.job-primary'].forEach((s) => {
            out.cards[s] = document.querySelectorAll(s).length;
          });
          const card =
            document.querySelector('.job-card-wrapper') ||
            document.querySelector('.job-card-box') ||
            document.querySelector('.job-primary');
          if (!card) {
            out.html = 'NO_CARD_FOUND: 三种卡片选择器都没命中，页面可能已改版';
            return JSON.stringify(out, null, 2);
          }
          [
            ['title', ['.job-name', '.job-title']],
            // 与 selectors.js 的候选保持一致：新版卡片公司名在 .boss-info .boss-name，
            // 薪资在 .job-salary（否则新版页面诊断永远显示 company/salary 为 null）
            ['company', ['.boss-info .boss-name', '.boss-name', '.company-name', '.company-text .name']],
            ['salary', ['.job-salary', '.salary']],
            ['area', ['.job-area', '.company-location']],
            ['desc', ['.info-desc', '.job-desc']]
          ].forEach(([k, sels]) => {
            out.fields[k] = {};
            sels.forEach((s) => {
              out.fields[k][s] = card.querySelector(s)?.textContent?.trim()?.slice(0, 30) ?? null;
            });
          });
          out.html = card.outerHTML.slice(0, 2000);
          return JSON.stringify(out, null, 2);
        }
      });
      let text = res.result || '（无返回结果）';
      // 附带主世界 jobList 探测：开聊接口路线依赖页面 Vue 实例里的职位数组，
      // 隔离世界读不到 __vue__，需 world:'MAIN' 单独执行一次，同时校验卡片实际匹配率
      try {
        const [jl] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: () => {
            const isJob = (j) =>
              j && typeof j === 'object' && !!(j.securityId || j.securityID) && !!(j.encryptJobId || j.jobId);
            const main = document.querySelector('.page-jobs-main');
            const vm = main && main.__vue__;
            const list = vm && (vm.jobList || (vm.$data && vm.$data.jobList));
            if (!Array.isArray(list)) return null;
            const valid = list.filter(isJob);
            const idSet = new Set(valid.map((j) => j.encryptJobId || j.jobId));
            const cards = Array.from(
              document.querySelectorAll('.job-card-wrapper, .job-card-box, .job-primary')
            );
            let matchedCards = 0;
            let tildeIds = 0;
            let unmatchedSample = null;
            for (const card of cards) {
              const link = card.querySelector('a[href*="/job_detail/"]');
              const href = link ? link.getAttribute('href') || '' : '';
              const m = href.match(/job_detail\/([^/.?#]+)\.html/);
              let id = m ? m[1] : '';
              try {
                id = decodeURIComponent(id);
              } catch (_e) {
                /* 保留原始值 */
              }
              if (id.includes('~')) tildeIds += 1;
              if (id && idSet.has(id)) {
                matchedCards += 1;
              } else if (!unmatchedSample) {
                unmatchedSample = href || '(no job_detail link)';
              }
            }
            return { total: list.length, valid: valid.length, cards: cards.length, matchedCards, tildeIds, unmatchedSample };
          }
        });
        const info = jl && jl.result;
        if (text.startsWith('{')) {
          const obj = JSON.parse(text);
          if (info) {
            obj.vueJobList = `${info.total} 条（有效 ${info.valid} 条，卡片匹配 ${info.matchedCards}/${info.cards}，含 ~ ID ${info.tildeIds} 条）`;
            if (info.unmatchedSample) obj.unmatchedCardHref = info.unmatchedSample;
          } else {
            obj.vueJobList = '未找到（页面可能已改版，接口路线不可用，只能走页面按钮）';
          }
          text = JSON.stringify(obj, null, 2);
        }
      } catch (_e) {
        /* 主世界探测失败不影响主诊断结果 */
      }
      els.diagnoseResult.textContent = text;
      let copied = false;
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch (_e) {
        /* 剪贴板不可用时降级为手动复制 */
      }
      els.diagnoseBtn.textContent = copied
        ? '✅ 已复制，去粘贴给助手'
        : '📋 请手动选中方框内文字复制';
      setTimeout(() => (els.diagnoseBtn.textContent = '📋 一键诊断'), 4000);
    } catch (e) {
      els.diagnoseResult.textContent = '❌ 诊断失败：' + e.message + '\n请确认已刷新 Boss 页面后重试';
    }
  });

  document.getElementById('followup-run-btn').addEventListener('click', triggerFollowupNow);
  els.loadDistrictsBtn.addEventListener('click', loadDistrictOptions);

  // 调试（临时）：抓取 HR 主页的数据接口。BOSS 打开 DevTools 会被踢下线，
  // 无法用控制台抓包，所以由 ip-capture.js（主世界、随页面加载）静默记录
  // 含 IP 属地/招聘者信息的接口响应到 localStorage，这里读取汇总并复制。
  // 用法：先在页面上正常点开一个 HR 的主页（显示"IP属地"那个页面），再点本按钮。
  document.getElementById('capture-ip-btn').addEventListener('click', async () => {
    const btn = document.getElementById('capture-ip-btn');
    const resultBox = els.diagnoseResult;
    resultBox.classList.remove('hidden');
    resultBox.textContent = '⏳ 正在汇总捕获结果...';
    const tabs = await chrome.tabs.query({ url: 'https://www.zhipin.com/*' });
    if (tabs.length === 0) {
      resultBox.textContent = '❌ 没找到 BOSS 直聘的标签页。请先打开 BOSS 页面，刷新一次，点开一个 HR 的主页后再点此按钮。';
      return;
    }
    const dumps = [];
    for (const t of tabs.slice(0, 6)) {
      try {
        const [res] = await chrome.scripting.executeScript({
          target: { tabId: t.id },
          func: () => {
            const out = { page: location.href.slice(0, 160), domIp: null, apiUrls: [], capture: [] };
            // localStorage 与页面同源共享：任何 BOSS 标签页都能读到捕获记录
            try {
              out.capture = JSON.parse(localStorage.getItem('ba_ip_capture') || '[]');
            } catch (_e) {
              out.capture = [];
            }
            // 当前页面 DOM 上的"IP属地"文字及其所在结构（HR 主页上才有）
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
              if (/IP\s*属地/.test(node.textContent || '')) {
                const el = node.parentElement;
                out.domIp = {
                  text: (node.textContent || '').trim().slice(0, 40),
                  html: el ? el.outerHTML.slice(0, 400) : null,
                  parentCls: el && el.parentElement ? el.parentElement.className : null
                };
                break;
              }
            }
            // 本页加载过的接口 URL（不含响应体，用于兜底定位）
            const seen = new Set();
            for (const e of performance.getEntriesByType('resource')) {
              if (/zhipin\.com\/.*(wapi|api).*\.json/.test(e.name) && !seen.has(e.name)) {
                seen.add(e.name);
                out.apiUrls.push(e.name.slice(0, 220));
              }
              if (out.apiUrls.length >= 60) break;
            }
            return out;
          }
        });
        if (res && res.result) dumps.push(res.result);
      } catch (_e) {
        /* 单个标签页失败不影响其他 */
      }
    }
    const merged = { pages: dumps.map((d) => d.page) };
    merged.captured = [];
    const sigSeen = new Set();
    for (const d of dumps) {
      for (const c of d.capture || []) {
        if (!sigSeen.has(c.sig)) {
          sigSeen.add(c.sig);
          merged.captured.push(c);
        }
      }
    }
    merged.domIp = dumps.map((d) => d.domIp).filter(Boolean);
    merged.apiUrls = dumps.flatMap((d) => d.apiUrls || []).slice(0, 80);
    const text = JSON.stringify(merged, null, 2);
    resultBox.textContent = text;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (_e) {
      /* 剪贴板不可用时降级为手动复制 */
    }
    btn.textContent = copied ? '✅ 已复制，去粘贴给助手' : '🧪 请手动复制框内文字';
    setTimeout(() => (btn.textContent = '🧪 抓HR接口'), 4000);
  });

  // 复制最近一次任务的运行日志（与一键诊断同款的反馈入口）
  document.getElementById('copy-log-btn').addEventListener('click', async () => {
    const btn = document.getElementById('copy-log-btn');
    const state = await chrome.runtime.sendMessage({ type: 'BA_GET_LATEST_STATE' }).catch(() => null);
    const lines = (state && state.log) || [];
    const text =
      `[BOSS自动投递 日志]\n` +
      lines.map((l) => `[${l.time}] ${l.message}`).join('\n') || '（暂无日志，先跑一次任务）';
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (_e) {
      /* 剪贴板不可用时提示手动展开日志面板复制 */
    }
    btn.textContent = copied ? '✅ 已复制，去粘贴' : '❌ 请展开运行日志手动复制';
    setTimeout(() => (btn.textContent = '📋 复制日志'), 2500);
  });

  els.form.addEventListener('change', async () => {
    refreshGroupBadges();
    await saveConfig(readConfigFromForm());
  });
}

init();
