// chat.js
// 运行在 BOSS 直聘消息页 (https://www.zhipin.com/web/geek/chat*) 上，
// 负责"常用语补发"：对刚投递、还没补发过的新会话，点击 BOSS 自带的
// 「常用语」面板第一条，作为第二条消息发出去。
//
// ✅ 关键机制（2026-12 在真实登录页面上逐元素实测验证）：
// - 会话列表项：.user-list .friend-content（稳定标识：.name-box 文本）
// - 聊天记录区：.chat-record；消息方向：.item-myself（我）/ .item-friend（对方）
// - 常用语按钮：.btn-dict；面板：.sentence-panel（注意 .sentence-popover
//   是另一个隐藏的"交换电话"确认弹窗，绝不能用）
// - **点击面板里的 li = 直接触发发送**，不经过输入框和发送按钮
//
// 触发时机：投递任务结束后由 background 唤醒（含后台开页后主动唤起）、
// 面板「🔄 立即补发」；页面加载后默认不自动跑——v1.6 起需在面板显式勾选
// 「打开消息页时自动补发」才会跟页面加载触发。
//
// 安全设计：
// - 发送后 BOSS 会把会话顶置重排，因此每一轮都重新查询列表（不缓存元素引用）
// - 补发成功 / 对方已回复 → 持久化标记完成；结构未识别 → 只计尝试次数，
//   满 3 次才放弃（避免选择器失配时把会话"永久拉黑"错过补发）
// - 会话间 3~8 秒随机间隔，单轮最多 30 个；出现风控文案整轮停止
// - 运行结束把结构化诊断写进 ba_followup_state，插件面板直接可见卡点

(function () {
  // v2：换新键名，避免旧版本（有点击流程 bug 的 0.3.0）留下的"已处理"脏数据
  const STORAGE_KEY_DONE = 'ba_followup_done_v3'; // v3：v2 里残留了"旧视图误判已完成"的脏记录
  const STATE_KEY = 'ba_followup_state';

  const MAX_CONVERSATIONS_PER_RUN = 30;
  const MAX_TRIES_PER_CONVERSATION = 3;
  const RISK_TEXT_RE = /上限|已达|频繁|验证|验证码|登录|失效|安全|风控|异常|稍后|暂时无法|账号/;

  const state = {
    running: false,
    lastSummary: '',
    lastRunTs: 0
  };
  let stopRequested = false; // popup「停止」按钮可中断补发循环

  function log(message, level = 'info') {
    // eslint-disable-next-line no-console
    console.log(`[BOSS常用语补发] ${new Date().toLocaleTimeString('zh-CN', { hour12: false })} ${message}`);
    if (level !== 'info') state.lastSummary = message;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function randomDelay(minMs, maxMs) {
    return minMs + Math.random() * (maxMs - minMs);
  }

  // 跳过类分支的会话间隔：即使只是"点开看了看就关"，连续切换会话在视觉上
  // 就是页面一直闪，且短间隔高频点击更容易触发风控。比发送分支（3~8 秒）
  // 短，因为没发生实际交互，但保证每次切换之间有可见停顿。
  function skipPause() {
    return sleep(randomDelay(1500, 4000));
  }

  function isVisible(el) {
    return !!(el && el.getClientRects && el.getClientRects().length > 0);
  }

  function queryFirstVisible(root, selectors) {
    for (const sel of selectors) {
      for (const el of root.querySelectorAll(sel)) {
        if (isVisible(el)) return el;
      }
    }
    return null;
  }

  function queryAllVisible(root, selectors) {
    for (const sel of selectors) {
      const els = Array.from(root.querySelectorAll(sel)).filter(isVisible);
      if (els.length > 0) return els;
    }
    return [];
  }

  // ---- 真实页面结构实测（2026-12，登录态逐元素验证） ----
  const SEL = {
    conversationItem: ['.user-list .friend-content'],
    nameBox: ['.name-box', '.title-box'],
    messageList: ['.chat-record'],
    friendMessage: ['.message-item.item-friend'],
    myMessage: ['.message-item.item-myself'],
    phraseBtn: ['.btn-dict'],
    phrasePanel: ['.sentence-panel'] // 不要用 .sentence-popover（那是"交换电话"弹窗）
  };

  // 列表预筛：已读/送达状态（.message-status）只在"我发的消息是最后一条"时出现。
  // 对方回过话的会话，最后一条是对方的消息，没有这个标记——直接跳过不打开。
  function listItemLastMsgIsMine(item) {
    const lastMsg = item.querySelector('.last-msg');
    if (!lastMsg) return true; // 结构不认识：保守处理，打开后再判断
    return !!lastMsg.querySelector('.message-status');
  }

  // 会话稳定键：.name-box = "姓名+公司+职位"，不含时间与消息预览（这两者会变）
  function conversationKey(item) {
    const nameEl = item.querySelector('.name-box') || item.querySelector('.title-box');
    if (nameEl && (nameEl.textContent || '').trim()) {
      return `name:${nameEl.textContent.replace(/\s+/g, ' ').trim()}`;
    }
    return `txt:${(item.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)}`;
  }

  async function loadDoneMap() {
    const data = await chrome.storage.local.get(STORAGE_KEY_DONE);
    return data[STORAGE_KEY_DONE] || {};
  }

  async function saveDoneMap(done) {
    const keys = Object.keys(done);
    if (keys.length > 3000) {
      keys.sort((a, b) => (done[a].doneAt || 0) - (done[b].doneAt || 0));
      for (let i = 0; i < keys.length - 3000; i += 1) delete done[keys[i]];
    }
    await chrome.storage.local.set({ [STORAGE_KEY_DONE]: done });
  }

  async function saveStateSummary() {
    await chrome.storage.local
      .set({ [STATE_KEY]: { running: state.running, lastSummary: state.lastSummary, lastRunTs: state.lastRunTs } })
      .catch(() => {});
  }

  // 风控检测：只认"可见的弹窗/验证类元素"里的文案。之前扫全页文本，
  // 会话列表预览、页脚里的"账号/安全/稍后"等普通用词会误杀整轮补发
  // （实测：连登录页的"验证码登录"都能命中旧正则）。
  function pageShowsRisk() {
    const suspects = document.querySelectorAll(
      '[class*="dialog"], [class*="modal"], [class*="captcha"], [class*="verify"], [class*="security"]'
    );
    for (const el of suspects) {
      if (!isVisible(el)) continue;
      if (RISK_TEXT_RE.test((el.textContent || '').slice(0, 300))) return true;
    }
    return false;
  }

  // 当前打开的会话是否需要补发。返回 'need' | 'replied' | 'unknown'
  function inspectCurrentConversation() {
    const list = queryFirstVisible(document, SEL.messageList);
    if (!list) return 'unknown';
    if (list.querySelectorAll(SEL.friendMessage.join(',')).length > 0) return 'replied'; // 对方说过话
    const myCount = list.querySelectorAll(SEL.myMessage.join(',')).length;
    // 只有恰好 1 条我的消息（纯招呼语）才需要补发；2 条及以上 = 已补过/已深入沟通
    if (myCount === 1) return 'need';
    return myCount >= 2 ? 'replied' : 'unknown';
  }

  // 判重文本归一化：您/你 同义、忽略全部空白，避免"编辑过常用语"后比对失配
  function normalizePhraseText(t) {
    return String(t || '').replace(/您/g, '你').replace(/\s+/g, '');
  }

  // 防重发：当前会话里是否已经发过这条常用语（按归一化后的内容前缀匹配）
  function conversationAlreadyHasPhrase(phraseHead) {
    const head = normalizePhraseText(phraseHead);
    if (!head) return false;
    const list = queryFirstVisible(document, SEL.messageList);
    if (!list) return false;
    const mine = list.querySelectorAll(SEL.myMessage.join(','));
    for (const m of mine) {
      if (normalizePhraseText(m.textContent).includes(head)) return true;
    }
    return false;
  }

  // 会话切换检测：右侧聊天区的内容签名。点击会话后签名变化 = 面板已切到目标会话；
  // 不变化 = 面板还停留在旧会话（此时任何"已包含常用语"的判断都不可信）
  function chatRecordSignature() {
    const list = queryFirstVisible(document, SEL.messageList);
    if (!list) return '';
    const items = list.querySelectorAll('.message-item');
    return `${items.length}:${(list.textContent || '').replace(/\s+/g, '').slice(0, 60)}`;
  }

  function myMessageCount() {
    const list = queryFirstVisible(document, SEL.messageList);
    return list ? list.querySelectorAll(SEL.myMessage.join(',')).length : 0;
  }

  // 已打开且带选项的常用语面板：上一会话发送后若面板没收起，这里直接
  // 复用，绝不再点 toggle 按钮（.btn-dict 点第二次是"关闭"）
  function phrasePanelIfOpen() {
    const panel = queryFirstVisible(document, SEL.phrasePanel);
    return panel && panel.querySelector('li') ? panel : null;
  }

  // 收起常用语面板：面板仍可见时点一次 toggle 把它关掉，否则不动。
  // 此前发送后从不关面板，下一会话点 .btn-dict 会先把面板关掉再等它
  // "出现"——既造成面板反复开关的闪烁观感，又让那一轮必定超时失败一次
  function closePhrasePanel() {
    if (!queryFirstVisible(document, SEL.phrasePanel)) return;
    const phraseBtn = queryFirstVisible(document, SEL.phraseBtn);
    if (phraseBtn) phraseBtn.click();
  }

  // 核心动作：点开常用语面板 → 判重 → 点第一条 li（点击即发送，实测验证）
  async function sendFirstCommonPhrase() {
    // 面板已开着（上一会话遗留）就直接复用，不点按钮
    let panel = phrasePanelIfOpen();
    if (!panel) {
      const phraseBtn = queryFirstVisible(document, SEL.phraseBtn);
      if (!phraseBtn) return { ok: false, step: '常用语按钮' };
      phraseBtn.click();

      // 等可见的 .sentence-panel 出现（最多 4 秒）
      panel = await (async () => {
        const start = Date.now();
        while (Date.now() - start < 4000) {
          const found = phrasePanelIfOpen();
          if (found) return found;
          await sleep(300);
        }
        return null;
      })();
      if (!panel) return { ok: false, step: '常用语面板' };
    }

    const first = panel.querySelector('li');
    if (!first) return { ok: false, step: '常用语列表为空' };
    const phraseText = (first.textContent || '').trim();
    const head = phraseText.replace(/\s+/g, '').slice(0, 12);

    // 防重发：会话里已有这条常用语（此前某轮发过但当时没验证到）就不再发
    if (conversationAlreadyHasPhrase(head)) {
      log('该会话已有常用语，跳过（防重复）');
      closePhrasePanel(); // 判重跳过同样收尾关板，别把开着的面板留给下一会话
      return { ok: true, already: true };
    }

    const before = myMessageCount();
    first.click(); // 实测：点击 li 直接触发发送

    // 发送验证改为轮询（最多 5 秒）：消息数增加 / 最新消息是常用语 / 会话内出现该内容
    const verified = await (async () => {
      for (let i = 0; i < 10; i += 1) {
        await sleep(500);
        if (stopRequested) return true; // 停止时不重试不重发
        if (myMessageCount() > before) return true;
        if (conversationAlreadyHasPhrase(head)) return true;
      }
      return false;
    })();
    closePhrasePanel(); // 收尾关板，下一会话从"打开"开始而不是"关闭"开始
    if (!verified) {
      return { ok: false, step: '发送未生效（5 秒内未见新消息）' };
    }
    log(`已发送常用语：「${phraseText.slice(0, 30)}${phraseText.length > 30 ? '…' : ''}」`, 'success');
    return { ok: true };
  }

  async function runFollowUp(trigger) {
    if (state.running) {
      log('补发已在进行中，忽略本次触发', 'warn');
      return;
    }
    state.running = true;
    stopRequested = false;
    state.lastSummary = '';
    log(`开始常用语补发扫描（${trigger === 'manual' ? '手动' : '自动'}）...`);
    await saveStateSummary();

    // 补发进行中标记：页面若被刷新（BOSS 风控会让页面自己 reload），新加载
    // 的脚本据此知道"上一轮没跑完"，自动重新开始（最多自愈 5 次，防止
    // 刷新死循环）。跑完（含正常扑空）清除标记。
    try {
      const attempts = Number(sessionStorage.getItem('ba_followup_pending')) || 0;
      sessionStorage.setItem('ba_followup_pending', String(attempts + 1));
    } catch (_e) {
      /* sessionStorage 不可用时不影响主流程 */
    }

    // 结构化诊断：面板上直接看到每一步的通过情况
    const diag = { conversations: 0, sent: 0, replied: 0, gaveUp: 0, phraseBtn: !!queryFirstVisible(document, SEL.phraseBtn) };

    try {
      const done = await loadDoneMap();
      let processed = 0;

      while (processed < MAX_CONVERSATIONS_PER_RUN && !stopRequested) {
        if (pageShowsRisk()) {
          log('页面出现风控/验证类文案，整轮停止（请稍后手动检查页面）', 'error');
          break;
        }

        // 发送后 BOSS 会把会话顶置重排：每一轮都重新查询，不缓存元素引用
        const items = queryAllVisible(document, SEL.conversationItem);
        diag.conversations = Math.max(diag.conversations, items.length);
        const next = items.find((it) => {
          const entry = done[conversationKey(it)];
          if (entry && entry.doneAt) return false;
          return listItemLastMsgIsMine(it); // 对方已回的不打开，从列表直接跳过
        });
        if (!next) break; // 没有待处理的会话了

        const key = conversationKey(next);
        const entry = done[key] || { tries: 0 };
        const sigBefore = chatRecordSignature();
        next.click(); // 打开会话
        let switched = false;
        for (let i = 0; i < 10 && !switched; i += 1) {
          await sleep(500);
          switched = chatRecordSignature() !== sigBefore;
        }
        if (!switched) {
          next.click(); // 首次点击未生效：再试一次
          for (let i = 0; i < 6 && !switched; i += 1) {
            await sleep(500);
            switched = chatRecordSignature() !== sigBefore;
          }
        }
        processed += 1;
        if (stopRequested) break;

        const status = inspectCurrentConversation();
        if (status === 'replied') {
          entry.doneAt = Date.now(); // 对方回过话，无需补发，永久跳过
          diag.replied += 1;
          await skipPause();
          continue;
        }
        if (status === 'unknown') {
          // 结构未识别：只计尝试，不满 3 次不放弃（防止选择器失配时永久错过）
          entry.tries = (entry.tries || 0) + 1;
          if (entry.tries >= MAX_TRIES_PER_CONVERSATION) {
            entry.doneAt = Date.now();
            diag.gaveUp += 1;
            log(`会话连续 ${MAX_TRIES_PER_CONVERSATION} 次未识别出消息区，已跳过（选择器可能需要更新）`, 'warn');
          }
          done[key] = entry;
          await saveDoneMap(done);
          await skipPause();
          continue;
        }

        const result = await sendFirstCommonPhrase();
        if (result.ok && result.already) {
          if (switched) {
            entry.doneAt = Date.now(); // 确认在目标会话里看到已发过：补记账
            diag.replied += 1;
          } else {
            // 面板没切换，"已包含"可能来自旧会话的残留视图：不记账，只计尝试
            entry.tries = (entry.tries || 0) + 1;
            if (entry.tries >= MAX_TRIES_PER_CONVERSATION) {
              entry.doneAt = Date.now();
              diag.gaveUp += 1;
            }
            done[key] = entry;
            await saveDoneMap(done);
            await skipPause();
            continue;
          }
        } else if (result.ok) {
          entry.doneAt = Date.now();
          diag.sent += 1;
        } else {
          log(`补发失败：未通过「${result.step}」这一步`, 'warn');
          entry.tries = (entry.tries || 0) + 1;
          if (entry.tries >= MAX_TRIES_PER_CONVERSATION) {
            entry.doneAt = Date.now();
            diag.gaveUp += 1;
          }
        }
        done[key] = entry;
        await saveDoneMap(done);
        await sleep(randomDelay(3000, 8000)); // 会话间真人节奏
      }

      state.lastSummary = stopRequested
        ? `已手动停止（本轮发送 ${diag.sent} 条，跳过 ${diag.replied + diag.gaveUp} 个）`
        : `发送 ${diag.sent} 条 ｜ 对方已回跳过 ${diag.replied} ｜ 未识别跳过 ${diag.gaveUp} ｜ ` +
          `会话 ${diag.conversations} 个 ｜ 常用语按钮${diag.phraseBtn ? '✓' : '✗'}`;
      state.lastRunTs = Date.now();
      log(state.lastSummary, diag.sent > 0 ? 'success' : 'warn');
      // 投递刚结束时新会话可能还没渲染进列表：扑空就 20 秒后自动补查一次
      const foundNothing = diag.sent + diag.replied + diag.gaveUp === 0;
      if (foundNothing && trigger !== 'retry') {
        log('未发现待补发会话，20 秒后自动再查一次');
        setTimeout(() => {
          if (!state.running) runFollowUp('retry');
        }, 20000);
      }
    } catch (e) {
      state.lastSummary = `补发中断：${e.message}`;
      state.lastRunTs = Date.now();
      log(state.lastSummary, 'error');
    } finally {
      state.running = false;
      try {
        sessionStorage.removeItem('ba_followup_pending'); // 正常跑完，刷新后不再自愈重跑
      } catch (_e) {
        /* 忽略 */
      }
      await saveStateSummary();
    }
  }

  // ---- 消息入口（background 唤醒 / 将来 popup 手动触发） ----
  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type === 'BA_FOLLOWUP_RUN') {
        sendResponse({ ok: true, started: !state.running });
        if (!state.running) runFollowUp('manual');
        return true;
      }
      if (message.type === 'BA_FOLLOWUP_STOP') {
        stopRequested = true;
        log('收到停止指令，正在结束补发...', 'warn');
        sendResponse({ ok: true });
        return true;
      }
      if (message.type === 'BA_FOLLOWUP_GET_STATE') {
        sendResponse({ ...state });
        return true;
      }
      return false;
    });
  }

  // 自动启动决策（纯函数，便于测试）：页面加载后是否自动开始补发。
  // v1.6 起默认关闭——此前每个新标签页打开消息页都会无条件自动跑一轮，
  // 页面自己逐个点会话、弹收常用语面板，用户看到的就是"一打开就闪"。
  // 现在只认三种显式来源：
  // - forced：background 兜底刷新前注入的强制标记（扩展重载后旧标签失联）
  // - pending：上一轮补发被页面刷新打断的自愈重跑（次数上限由调用方控制）
  // - autoFollowup：用户在面板显式勾选「打开消息页时自动补发」（默认不勾），
  //   且本标签会话还没自动跑过（ba_followup_auto_ran 防刷新重触发）
  function decideAutoStart({ forced, pending, autoFollowup, autoRan }) {
    if (forced) return true;
    if (pending > 0) return true;
    return autoFollowup === true && !autoRan;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      listItemLastMsgIsMine,
      conversationKey,
      chatRecordSignature,
      normalizePhraseText,
      phrasePanelIfOpen,
      closePhrasePanel,
      decideAutoStart
    };
  }

  // 页面加载后是否自动跑由 decideAutoStart 决定（v1.6 起默认不自动跑）。
  // 任务结束后的正常补发不依赖这里：已有消息页由 background 直接 sendMessage
  // 唤醒，后台新开的消息页由 background 等加载完成后主动唤起。
  // 例外保留：上一轮补发进行中页面被刷新打死的（ba_followup_pending），必须
  // 自愈重跑——否则 BOSS 风控刷一次页面，常用语就永远补不上了。最多自愈
  // 5 次防刷新死循环。
  if (typeof document !== 'undefined') {
    (async () => {
      let forced = false;
      let pending = 0;
      let autoRan = false;
      try {
        forced = !!sessionStorage.getItem('ba_followup_force');
        if (forced) sessionStorage.removeItem('ba_followup_force');
        pending = Number(sessionStorage.getItem('ba_followup_pending')) || 0;
        autoRan = !!sessionStorage.getItem('ba_followup_auto_ran');
      } catch (_e) {
        /* sessionStorage 不可用：视为无标记，只剩配置开关这一条路 */
      }
      let autoFollowup = false;
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
          const data = await chrome.storage.local.get('ba_config');
          autoFollowup = !!(data.ba_config && data.ba_config.autoFollowup);
        }
      } catch (_e) {
        /* 配置读不到：保守视为关闭，绝不自动跑 */
      }
      if (!decideAutoStart({ forced, pending, autoFollowup, autoRan })) return;
      if (pending > 5) {
        try {
          sessionStorage.removeItem('ba_followup_pending');
        } catch (_e) {
          /* 忽略 */
        }
        state.lastSummary = '补发多次被页面刷新打断，已停止自愈（请检查消息页是否正常，再点「立即补发」）';
        saveStateSummary();
        return;
      }
      try {
        if (!forced && pending <= 0) sessionStorage.setItem('ba_followup_auto_ran', '1');
      } catch (_e) {
        /* 忽略 */
      }
      setTimeout(() => runFollowUp('load'), 4000);
    })();
  }
})();
