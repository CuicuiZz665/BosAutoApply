// 临时调试工具：捕获页面上含"IP 属地 / 招聘者信息"的接口响应。
// 背景：BOSS 直聘检测到 DevTools 打开会强制退出登录，用户无法开控制台抓包，
// 所以把捕获逻辑做成随页面自动加载的主世界脚本（document_start 劫持
// fetch/XHR），结果只写进浏览器本地的 localStorage，不上传任何内容。
// 配合 popup 的「🧪 抓HR接口」按钮读取，用于定位 HR 主页的数据接口，
// 以便后续实现"按 HR IP 属地过滤岗位"的静默查询。
(function () {
  if (window.__baIpCapturePatched) return;
  window.__baIpCapturePatched = true;

  var KEY = 'ba_ip_capture';
  var MAX_ITEMS = 80;

  function read() {
    try {
      return JSON.parse(localStorage.getItem(KEY) || '[]');
    } catch (_e) {
      return [];
    }
  }

  function write(arr) {
    try {
      localStorage.setItem(KEY, JSON.stringify(arr.slice(-MAX_ITEMS)));
    } catch (_e) {
      /* 存储满/隐私模式下直接丢弃，绝不能影响页面本身 */
    }
  }

  function hit(url, body) {
    try {
      var u = String(url);
      var b = String(body);
      // 只收三类：响应体里带 IP 属地字样的、字段名形如 "ip":"xx" 的，
      // 或 URL 里带 boss/profile 的接口（宁可多收，事后人工分辨）
      if (
        !/属地|ipLocation|ipProvince|ipCity|"ip"\s*:/i.test(b) &&
        !/boss|profile|geek\/user/i.test(u)
      ) {
        return;
      }
      if (!b || b.length > 200000) return;
      var arr = read();
      var sig = u + '|' + b.slice(0, 120);
      for (var i = 0; i < arr.length; i += 1) {
        if (arr[i].sig === sig) return; // 同一接口重复请求只记一次
      }
      arr.push({
        sig: sig,
        from: location.href.slice(0, 140),
        url: u.slice(0, 300),
        body: b.slice(0, 900)
      });
      write(arr);
    } catch (_e) {
      /* 任何异常都不能影响页面本身 */
    }
  }

  // 劫持 fetch
  var of_ = window.fetch;
  if (typeof of_ === 'function') {
    window.fetch = async function () {
      var r = await of_.apply(this, arguments);
      try {
        var a0 = arguments[0];
        var u = typeof a0 === 'string' ? a0 : (a0 && a0.url) || '';
        if (/zhipin\.com|^\//.test(u)) {
          r.clone().text().then(function (t) {
            hit(u, t);
          }).catch(function () {});
        }
      } catch (_e) {
        /* 忽略 */
      }
      return r;
    };
  }

  // 劫持 XHR
  var oo = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u) {
    try {
      this.addEventListener('load', function () {
        hit(u, this.responseText || '');
      });
    } catch (_e) {
      /* 忽略 */
    }
    return oo.apply(this, arguments);
  };

  // 定时扫描页面上的"IP属地"文字：出现即自动记录所在结构。
  // 用户不需要"保持 HR 主页开着再点按钮"——打开过几秒就会被记下。
  // 同一页面 20 秒内最多记一条，避免连续扫描重复入库。
  setInterval(function () {
    try {
      var last = window.__baIpDomAt || 0;
      if (Date.now() - last < 20000) return;
      var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      var node;
      while ((node = walker.nextNode())) {
        var t = node.textContent || '';
        var m = t.match(/IP\s*属地[：:]\s*(\S{2,8})/);
        if (!m) continue;
        var el = node.parentElement;
        var arr = read();
        var sig = 'DOM|' + location.href.slice(0, 120) + '|' + m[1] + '|' + Math.floor(Date.now() / 60000);
        var dup = false;
        for (var i = 0; i < arr.length; i += 1) {
          if (arr[i].sig === sig) {
            dup = true;
            break;
          }
        }
        if (!dup) {
          arr.push({
            sig: sig,
            dom: {
              time: new Date().toTimeString().slice(0, 8),
              page: location.href.slice(0, 160),
              ip: m[1],
              text: t.trim().slice(0, 60),
              html: el ? el.outerHTML.slice(0, 600) : null,
              parentCls: el && el.parentElement ? String(el.parentElement.className).slice(0, 100) : null
            }
          });
          write(arr);
        }
        window.__baIpDomAt = Date.now();
        return;
      }
    } catch (_e) {
      /* 任何异常都不能影响页面本身 */
    }
  }, 3000);
})();
