// background.js (MV3 service worker)
// 职责很单一：接收 content script 上报的进度，缓存最新状态，
// 供 popup 打开时立刻读取（即使 popup 在任务运行期间被关闭过）。

let latestState = {
  running: false,
  appliedCount: 0,
  skippedCount: 0,
  errorCount: 0,
  log: []
};

// 最近一次上报进度的标签页。任务实际跑在页面里，页面销毁（关闭标签页/
// 整页跳转/刷新）任务就无声死亡——这里记录 tabId 用于把中断显式化。
let lastProgressTabId = null;

// 常用语补发：已有消息页就唤醒它运行，没有就在后台开一个（不抢焦点），
// 等新页加载完成后再主动唤醒（v1.6 起消息页默认不再"加载后自动跑"）。
// 投递刚结束时会话列表可能还没渲染出新会话，先等几秒再触发。
function scheduleChatFollowup() {
  setTimeout(() => {
    chrome.tabs
      .query({ url: 'https://www.zhipin.com/web/geek/chat*' })
      .then(async (tabs) => {
        if (tabs.length > 0) {
          const res = await chrome.tabs.sendMessage(tabs[0].id, { type: 'BA_FOLLOWUP_RUN' }).catch(() => null);
          if (!res || !res.ok) {
            // 兜底刷新限频：同一标签 5 分钟内最多强制刷新一次。消息页脚本
            // 失联（扩展重载后旧标签未注入）时每次任务结束都会走到这里，
            // 不限频的话消息页会被反复 reload，用户看到页面"一直闪"；
            // 且 BOSS 风控本身也会刷消息页，刷新过密会互相放大
            const tabId = tabs[0].id;
            const now = Date.now();
            if (now - (followupReloadAt.get(tabId) || 0) >= 300000) {
              followupReloadAt.set(tabId, now);
              // 扩展刷新后，旧消息页标签里没有内容脚本（消息无人接收）：
              // 设强制标记并刷新该页，脚本注入后凭标记自动开始补发
              await chrome.scripting
                .executeScript({
                  target: { tabId },
                  func: () => sessionStorage.setItem('ba_followup_force', '1')
                })
                .catch(() => null);
              await chrome.tabs.reload(tabId).catch(() => null);
            }
          }
        } else {
          const tab = await chrome.tabs.create({ url: 'https://www.zhipin.com/web/geek/chat', active: false });
          // 新开页不依赖页面自动跑：等加载完成、content script 就绪后主动唤起。
          // complete 后再留 5 秒缓冲（document_idle 注入 + 会话列表渲染），
          // 失败补试一次（SPA 冷启动慢时脚本可能还没挂上监听）
          chrome.tabs.onUpdated.addListener(function followupReady(tabId, info) {
            if (tabId !== tab.id || info.status !== 'complete') return;
            chrome.tabs.onUpdated.removeListener(followupReady);
            const fire = (retried) =>
              chrome.tabs.sendMessage(tab.id, { type: 'BA_FOLLOWUP_RUN' }).catch(() => {
                if (!retried) setTimeout(() => fire(true), 8000);
              });
            setTimeout(() => fire(false), 5000);
          });
        }
      })
      .catch(() => {
        /* 定时器内的触发失败无需应答 */
      });
  }, 8000);
}

function markInterrupted(reason, { final = false } = {}) {
  if (!latestState.running) return;
  // final = 这次中断后不会再自动续跑（续跑达上限/标签页被关）：
  // 若中断前已有投出且开启了常用语补发，由这里兜底触发一次补发——
  // 正常路径的补发在职位页脚本的收尾块里，页面被打断销毁时走不到。
  const shouldFollowup =
    final &&
    !pendingResume &&
    (latestState.appliedCount || 0) > 0 &&
    latestState.config &&
    latestState.config.followUpPhrase !== false;
  const now = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  latestState = {
    ...latestState,
    running: false,
    log: [
      ...(latestState.log || []),
      { time: now, message: reason, level: 'error' },
      ...(shouldFollowup
        ? [{ time: now, message: '已触发常用语补发：后台消息页将自动发送常用语第一条（结果见「招呼语」卡片）', level: 'info' }]
        : [])
    ]
  };
  chrome.storage.local.set({ ba_latest_state: latestState }).catch(() => {});
  if (lastProgressTabId != null) {
    chrome.action.setBadgeText({ text: '', tabId: lastProgressTabId }).catch(() => {});
  }
  if (shouldFollowup) scheduleChatFollowup();
}

// 页面销毁 = 任务中断。没有这些监听的话，background 缓存的快照会永远
// 停留在"运行中"，用户打开面板看到的是死前的遗照。
// 注意：SPA 内部路由（自动搜索/翻页，pushState）不触发 loading，不会误报。
//
// 自动续跑：BOSS 风控偶发让页面自己的请求收到"环境异常"，页面脚本会
// location.reload()，任务随页面销毁。整页刷新后 content script 会重新
// 注入，这里在页面加载完成后把任务配置发回去接着跑（已投递记录在
// chrome.storage 里持久保存，不会重复投递）。上限 3 次，防硬风控下死循环。
let pendingResume = null; // { tabId, config, resumeCount }
const MAX_AUTO_RESUME = 3;

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId !== lastProgressTabId) return;
  pendingResume = null;
  markInterrupted('⚠️ 任务中断：Boss 页面标签被关闭（任务随页面销毁，需要重新启动）', { final: true });
  lastProgressTabId = null;
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (tabId !== lastProgressTabId) return;
  if (info.status === 'loading' && latestState.running) {
    const resumeCount = (pendingResume && pendingResume.tabId === tabId ? pendingResume.resumeCount : 0) + 1;
    if (latestState.config && resumeCount <= MAX_AUTO_RESUME) {
      pendingResume = {
        tabId,
        config: latestState.config,
        resumeCount,
        priorApplied: latestState.appliedCount || 0,
        priorSkipped: latestState.skippedCount || 0,
        priorError: latestState.errorCount || 0
      };
      markInterrupted(`⚠️ 任务中断：Boss 页面发生整页跳转或刷新（多为风控触发，页面加载完成后将自动续跑，第 ${resumeCount}/${MAX_AUTO_RESUME} 次）`);
    } else {
      pendingResume = null;
      markInterrupted('⚠️ 任务中断：Boss 页面发生整页跳转或刷新，自动续跑已达上限，需要手动重新启动（建议拉大投递间隔后再试）', { final: true });
    }
  }
  if (info.status === 'complete' && pendingResume && pendingResume.tabId === tabId) {
    const job = pendingResume;
    pendingResume = null;
    // 等页面脚本就绪并稍作冷却再续跑；content script 尚未就绪时补试一次
    const sendResume = () =>
      chrome.tabs
        .sendMessage(tabId, {
          type: 'BA_RESUME',
          config: job.config,
          resumeCount: job.resumeCount,
          priorApplied: job.priorApplied,
          priorSkipped: job.priorSkipped,
          priorError: job.priorError
        })
        .catch(() => {});
    setTimeout(() => {
      chrome.tabs.sendMessage(tabId, {
        type: 'BA_RESUME',
        config: job.config,
        resumeCount: job.resumeCount,
        priorApplied: job.priorApplied,
        priorSkipped: job.priorSkipped,
        priorError: job.priorError
      }).catch(() => {
        setTimeout(sendResume, 5000);
      });
    }, 8000);
  }
});

// 兜底：任何未捕获的 Promise 拒绝都只记日志，不让 service worker 崩掉
self.addEventListener('unhandledrejection', (event) => {
  console.warn('[background] 未捕获的异步错误（已忽略）:', event.reason);
  event.preventDefault();
});

// 常用语补发兜底刷新的限频记录（tabId -> 上次强制刷新时间戳）
const followupReloadAt = new Map();

// 合并为单个 listener：避免多条消息分发到多个监听器时的响应端口歧义
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  try {
    if (message.type === 'BA_PROGRESS') {
      latestState = message.payload;
      // 用 storage.local 兼容所有 Chrome 版本（session 需要 102+ 且有上下文限制）
      chrome.storage.local.set({ ba_latest_state: latestState }).catch(() => {});

      if (sender.tab && sender.tab.id) {
        lastProgressTabId = sender.tab.id;
        const badgeText = latestState.running ? String(latestState.appliedCount) : '';
        chrome.action.setBadgeText({ text: badgeText, tabId: sender.tab.id }).catch(() => {});
        chrome.action.setBadgeBackgroundColor({ color: '#2563eb', tabId: sender.tab.id }).catch(() => {});
      }
      return false;
    }

    // content script 的隔离世界读不到页面 JS 挂在 DOM 上的 Vue 实例（__vue__），
    // 这里用 chrome.scripting 切到页面主世界执行，把职位列表的关键字段取回来。
    // 新版 /web/geek/jobs 页的开聊走接口（见 content.js），依赖这些字段。
    if (message.type === 'BA_GET_JOBLIST') {
      chrome.scripting
        .executeScript({
          target: { tabId: sender.tab.id },
          world: 'MAIN',
          func: () => {
            const slim = (j) => ({
              securityId: j.securityId || j.securityID || '',
              encryptJobId: j.encryptJobId || j.jobId || '',
              lid: j.lid || '',
              jobName: j.jobName || '',
              brandName: j.brandName || '',
              // 代招/猎头标记：岗位性质过滤用（卡片 DOM 上没有这个信息）
              proxyJob: j.proxyJob || 0,
              proxyType: j.proxyType || 0
            });
            const isJob = (j) =>
              j && typeof j === 'object' && !!(j.securityId || j.securityID) && !!(j.encryptJobId || j.jobId);
            // 首选：已知列表容器（新版搜索页职位数组挂在 .page-jobs-main 的 Vue 实例上）
            const main = document.querySelector('.page-jobs-main');
            const vm = main && main.__vue__;
            const direct = vm && (vm.jobList || (vm.$data && vm.$data.jobList));
            if (Array.isArray(direct) && direct.length > 0) {
              const matched = direct.filter(isJob);
              if (matched.length > 0) return matched.map(slim);
            }
            // 兜底：扫描页面上所有 Vue 实例，找元素齐备 securityId+encryptJobId 的数组
            for (const el of document.querySelectorAll('*')) {
              const v = el.__vue__;
              if (!v || !v.$data) continue;
              const queue = [v.$data];
              const seen = new Set();
              let steps = 0;
              while (queue.length && steps < 300) {
                steps += 1;
                const cur = queue.shift();
                if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
                seen.add(cur);
                for (const val of Object.values(cur)) {
                  if (Array.isArray(val) && val.length > 0 && val.some(isJob)) {
                    return val.filter(isJob).map(slim);
                  }
                  if (val && typeof val === 'object' && !Array.isArray(val)) queue.push(val);
                }
              }
            }
            // 兜底2：Vue 实例读不到（页面改版/框架更换）时，从页面上所有
            // 聊天入口链接（href 指向 /web/geek/fchat?securityId=..&jobId=..）
            // 直接解析开聊接口参数——链接本身就携带接口所需的全部字段
            const fromAnchors = [];
            for (const a of document.querySelectorAll('a[href*="/web/geek/fchat"]')) {
              try {
                const u = new URL(a.getAttribute('href') || '', location.href);
                const securityId = u.searchParams.get('securityId') || '';
                const jobId = u.searchParams.get('jobId') || '';
                if (securityId && jobId) {
                  fromAnchors.push({
                    securityId,
                    encryptJobId: jobId,
                    lid: u.searchParams.get('lid') || '',
                    jobName: '',
                    brandName: ''
                  });
                }
              } catch (_e) {
                /* href 异常的链接跳过 */
              }
            }
            if (fromAnchors.length > 0) return fromAnchors;
            return null;
          }
        })
        .then((frames) => {
          try {
            const result = frames && frames[0] ? frames[0].result : null;
            sendResponse(Array.isArray(result) ? result : null);
          } catch (_e) {
            // 调用方（页面）可能已被关闭，端口断开属正常，忽略
          }
        })
        .catch(() => {
          try {
            sendResponse(null);
          } catch (_e) {
            /* 同上 */
          }
        });
      return true; // 异步响应
    }

    if (message.type === 'BA_GET_LATEST_STATE') {
      chrome.storage.local
        .get('ba_latest_state')
        .then((data) => {
          try {
            sendResponse(data.ba_latest_state || latestState);
          } catch (_e) {
            // popup 可能在响应前已被关闭，端口断开属于正常情况，忽略
          }
        })
        .catch(() => {
          try {
            sendResponse(latestState);
          } catch (_e) {
            /* 同上，忽略 */
          }
        });
      return true; // 异步响应
    }

    // 常用语补发：投递任务结束后由职位页脚本触发（中断兜底触发见 markInterrupted）
    if (message.type === 'BA_OPEN_CHAT_FOLLOWUP') {
      scheduleChatFollowup();
      sendResponse({ ok: true, scheduled: true }); // 立即应答，实际补发 8 秒后进行
      return true;
    }
  } catch (e) {
    console.warn('[background] 处理消息异常（已忽略）:', e);
  }
  return false;
});
