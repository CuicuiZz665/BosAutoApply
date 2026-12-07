const test = require('node:test');
const assert = require('node:assert/strict');
const {
  encryptJobIdFromCard,
  lookupJobData,
  findDialogWithButtons,
  chatParamsFromAnchor,
  resolvedHref,
  setJobDataMapForTest
} = require('../src/content/content.js');

// ---- 轻量 DOM 桩：仅覆盖 findDialogWithButtons 使用的节点方法 ----
global.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };

function makeText(text) {
  return { nodeType: 3, textContent: text };
}

function makeEl(tag, { classes = [], attrs = {}, visible = true, children = [], text = '' } = {}) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    classes: new Set(classes),
    attrs,
    visible,
    parentElement: null,
    childNodes: [],
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    },
    getClientRects() {
      let cur = this;
      while (cur) {
        if (cur.visible === false) return [];
        cur = cur.parentElement;
      }
      return [{ width: 100, height: 20 }];
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(selector) {
      return selector.split(',').some((part) => {
        const s = part.trim();
        if (!s) return false;
        if (s.startsWith('.')) return this.classes.has(s.slice(1));
        if (s.startsWith('[')) {
          const m = s.match(/^\[([^=]+)="([^"]+)"\]$/);
          return m ? this.getAttribute(m[1]) === m[2] : false;
        }
        return this.tagName === s.toUpperCase();
      });
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selector) {
      const result = [];
      const walk = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (child.matches(selector)) result.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return result;
    }
  };
  if (text) el.childNodes.push(makeText(text));
  for (const child of children) {
    if (child.nodeType === 1) child.parentElement = el;
    el.childNodes.push(child);
  }
  return el;
}

function makeCardWithHref(href) {
  return {
    querySelector: (sel) =>
      sel.includes('/job_detail/') && href
        ? { getAttribute: () => href }
        : null
  };
}

test('encryptJobIdFromCard extracts IDs with tilde (~) and URL encoding', () => {
  assert.equal(
    encryptJobIdFromCard(makeCardWithHref('/job_detail/1134ecedcb53179f0nF_3dS0FFtW.html')),
    '1134ecedcb53179f0nF_3dS0FFtW'
  );
  assert.equal(
    encryptJobIdFromCard(makeCardWithHref('/job_detail/74bedbee15722fa01nRz0tW9FFo~.html')),
    '74bedbee15722fa01nRz0tW9FFo~'
  );
  assert.equal(
    encryptJobIdFromCard(makeCardWithHref('/job_detail/74bedbee15722fa01nRz0tW9FF~~.html?lid=abc&securityId=xyz')),
    '74bedbee15722fa01nRz0tW9FF~~'
  );
  assert.equal(
    encryptJobIdFromCard(makeCardWithHref('/job_detail/74bedbee15722fa01nRz0tW9FFo%7E.html')),
    '74bedbee15722fa01nRz0tW9FFo~'
  );
  assert.equal(encryptJobIdFromCard(makeCardWithHref('')), '');
});

test('lookupJobData matches exact ID and falls back to unique title+company', () => {
  setJobDataMapForTest(
    new Map([
      ['id1~', { encryptJobId: 'id1~', securityId: 'sec1', jobName: '儿童 AI 产品经理', brandName: '灵机天赐' }],
      ['id2', { encryptJobId: 'id2', securityId: 'sec2', jobName: '产品经理', brandName: 'A公司' }],
      ['id3', { encryptJobId: 'id3', securityId: 'sec3', jobName: '产品经理', brandName: 'A公司' }]
    ])
  );

  // 含 ~ 的 ID 精确命中
  assert.equal(lookupJobData('id1~', { title: '儿童 AI 产品经理', company: '灵机天赐' }).securityId, 'sec1');
  // ID 缺失但 title+company 唯一 → 兜底命中
  assert.equal(lookupJobData('', { title: '儿童 AI 产品经理', company: '灵机天赐' }).securityId, 'sec1');
  // 同公司同名岗位不唯一 → 返回 null，避免误投
  assert.equal(lookupJobData('', { title: '产品经理', company: 'A公司' }), null);
});

test('findDialogWithButtons matches standard header+footer sibling modal (>60 chars)', () => {
  const stayBtn = makeEl('a', { classes: ['btn'], children: [makeEl('span', { text: '留在此页' })] });
  const continueBtn = makeEl('a', { classes: ['btn'], children: [makeEl('span', { text: '继续沟通' })] });
  const dialog = makeEl('div', {
    classes: ['dialog-wrap'],
    children: [
      makeEl('div', { classes: ['dialog-header'], children: [makeEl('h3', { text: '已向BOSS发送消息' })] }),
      makeEl('div', {
        classes: ['dialog-body'],
        children: [
          makeEl('p', {
            text: '系统已将您设置的默认招呼语发送给对方，您可以选择继续进入聊天窗口补充更多信息，或留在此页继续浏览其他职位。'
          })
        ]
      }),
      makeEl('div', { classes: ['dialog-footer'], children: [stayBtn, continueBtn] })
    ]
  });
  const body = makeEl('body', { children: [dialog] });
  global.document = {
    body,
    documentElement: makeEl('html', { children: [body] }),
    querySelectorAll: (sel) => body.querySelectorAll(sel)
  };

  const buttons = findDialogWithButtons(['已向BOSS发送消息'], [['留在此页'], ['继续沟通']]);
  assert.ok(buttons);
  // 必须返回具体按钮 <a>，不能误选外层 .dialog-footer
  assert.equal(buttons[0], stayBtn);
  assert.equal(buttons[1], continueBtn);
});

test('findDialogWithButtons ignores hidden dialogs and matches generic modal via LCA', () => {
  const hiddenBtn = makeEl('button', { text: '开聊' });
  const hiddenDialog = makeEl('div', {
    classes: ['dialog-wrap'],
    visible: false,
    children: [makeEl('div', { text: '开聊提醒' }), hiddenBtn]
  });
  const confirmBtn = makeEl('button', { text: '开聊' });
  const genericModal = makeEl('div', {
    classes: ['custom-modal'],
    children: [
      makeEl('div', { children: [makeEl('span', { text: '开聊提醒' })] }),
      makeEl('p', { text: '该职位要求较多，确认要与对方沟通吗？确认后将立即发送招呼语。' }),
      makeEl('div', { children: [confirmBtn] })
    ]
  });
  const body = makeEl('body', { children: [hiddenDialog, genericModal] });
  global.document = {
    body,
    documentElement: makeEl('html', { children: [body] }),
    querySelectorAll: (sel) => body.querySelectorAll(sel)
  };

  const buttons = findDialogWithButtons(['开聊提醒'], [['开聊', '继续沟通', '确定', '确认']]);
  assert.ok(buttons);
  assert.equal(buttons[0], confirmBtn);
});

// ---- 防跳转 / 沟通链接参数解析 ----
// resolvedHref / chatParamsFromAnchor 依赖 window.location 做相对 URL 解析
global.window = {
  location: { href: 'https://www.zhipin.com/web/geek/job?query=ai', origin: 'https://www.zhipin.com' }
};

function makeAnchor(href) {
  const a = {
    closest: (sel) => (sel === 'a[href]' ? a : null),
    getAttribute: (name) => (name === 'href' ? href : null)
  };
  return a;
}

test('resolvedHref resolves fchat anchors and ignores javascript:/# links', () => {
  const fchat = resolvedHref(makeAnchor('/web/geek/fchat?securityId=s1&jobId=j1'));
  assert.ok(fchat);
  assert.equal(fchat.pathname, '/web/geek/fchat');
  assert.equal(fchat.searchParams.get('securityId'), 's1');

  assert.equal(resolvedHref(makeAnchor('javascript:;')), null);
  assert.equal(resolvedHref(makeAnchor('#')), null);
  assert.equal(resolvedHref(makeAnchor('')), null);
  // 非链接元素（无锚点祖先）也返回 null
  assert.equal(resolvedHref({ closest: () => null }), null);
});

test('chatParamsFromAnchor extracts API params from fchat link href', () => {
  const p = chatParamsFromAnchor(
    makeAnchor('/web/geek/fchat?securityId=sec123&jobId=74bedbee15722fa01nRz0tW9FFo~&lid=x1.lite')
  );
  assert.equal(p.securityId, 'sec123');
  assert.equal(p.encryptJobId, '74bedbee15722fa01nRz0tW9FFo~');
  assert.equal(p.lid, 'x1.lite');

  // securityID 大小写变体 + lid 缺省
  const p2 = chatParamsFromAnchor(makeAnchor('https://www.zhipin.com/web/geek/fchat?securityID=s2&jobId=j2'));
  assert.equal(p2.securityId, 's2');
  assert.equal(p2.encryptJobId, 'j2');
  assert.equal(p2.lid, '');
});

test('chatParamsFromAnchor returns null for links without usable params', () => {
  // javascript:; 按钮（老版页内弹窗语义）没有参数可解析
  assert.equal(chatParamsFromAnchor(makeAnchor('javascript:;')), null);
  // fchat 链接但缺少 securityId/jobId
  assert.equal(chatParamsFromAnchor(makeAnchor('/web/geek/fchat?lid=only')), null);
});
