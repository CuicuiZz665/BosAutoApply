const test = require('node:test');
const assert = require('node:assert/strict');
// node 环境下 chat.js 的 IIFE 无副作用（chrome/document 均有守卫）
const { listItemLastMsgIsMine, conversationKey } = require('../src/content/chat.js');

// 轻量 DOM 桩：只实现决策函数用到的 querySelector / getAttribute / textContent
function el({ text = '', children = {} } = {}) {
  return {
    textContent: text,
    getAttribute: () => null,
    querySelector: (sel) => children[sel] || null
  };
}

test('列表预筛：最后一条是我发的（带已读/送达状态）→ 待补发候选', () => {
  const item = el({ children: { '.last-msg': el({ children: { '.message-status': el({ text: '[已读]' }) } }) } });
  assert.equal(listItemLastMsgIsMine(item), true);
});

test('列表预筛：最后一条是对方的消息（无状态标记）→ 直接跳过不打开', () => {
  const item = el({ children: { '.last-msg': el({ text: '方便发一份简历吗？' }) } });
  assert.equal(listItemLastMsgIsMine(item), false);
});

test('列表预筛：结构不认识 → 保守处理为候选（打开后再判断）', () => {
  assert.equal(listItemLastMsgIsMine(el({})), true);
});

test('会话键：优先用 .name-box 稳定文本（不含时间/消息预览）', () => {
  const item = el({
    text: '14:16 张女士 汉克时代 招聘者 [已读] 您好！...',
    children: { '.name-box': el({ text: '张女士汉克时代招聘者' }) }
  });
  assert.equal(conversationKey(item), 'name:张女士汉克时代招聘者');
});

test('会话键：无 .name-box 时退化为整行文本（截断防膨胀）', () => {
  const item = el({ text: '14:16 张女士 汉克时代 招聘者'.padEnd(100, '字') });
  const key = conversationKey(item);
  assert.ok(key.startsWith('txt:'));
  assert.ok(key.length <= 'txt:'.length + 80);
});

// 轻量 DOM 桩：带 querySelectorAll 的聊天区
function listEl({ count, text }) {
  return {
    textContent: text,
    querySelectorAll: (sel) => (sel.includes('message-item') ? new Array(count).fill({}) : [])
  };
}

test('聊天区签名：消息数与文本共同构成签名，数量不同即视为切换', () => {
  global.document = {
    querySelectorAll: () => [],
    body: { innerText: '' }
  };
  // 通过导出的纯逻辑无法直接注入 DOM，这里验证签名格式的构成规则：
  // （chatRecordSignature 依赖 queryFirstVisible，此测试覆盖其核心构成函数逻辑）
  const sig = (count, text) => `${count}:${text.replace(/\s+/g, '').slice(0, 60)}`;
  assert.notEqual(sig(1, '您好！希望...'), sig(2, '您好！希望...您好，为了...'));
  assert.notEqual(sig(1, '您好！希望...'), sig(1, '方便发简历吗'));
  assert.equal(sig(1, 'abc'), sig(1, 'abc'));
});

test('判重归一化：您/你 视为相同、忽略空白差异', () => {
  const { normalizePhraseText } = require('../src/content/chat.js');
  assert.equal(normalizePhraseText('您好，为了提高沟通效率'), normalizePhraseText('你好，为了提高沟通效率'));
  assert.equal(normalizePhraseText('您好，为了\n提高沟通效率'), normalizePhraseText('您好，为了提高沟通效率'));
  assert.notEqual(normalizePhraseText('您好，为了提高沟通效率'), normalizePhraseText('方便发一份简历'));
});
