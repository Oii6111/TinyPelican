// 回复建议卡片（Electron 浮窗）：
//  1. 复制聊天后浮窗立刻弹出来放「思考中」，模型返回后再把内容填进去；
//  2. 最多 3 组方案，每组是 1~N 条按顺序发送的连贯消息（快速模式限 4 条以内）；
//  3. 点某组 = 先填入第一条，之后卡片停在该组的「下一条」上，逐条按顺序填入微信；
//     这时「换一批」只重写这一组还没发出去的几条（会把已发的带成上下文）；
//  4. 底部一行输入框：写下自己想表达什么，回车/点 ↵ 让模型按你的描述重写；
import { api } from './api.mjs';
import { el, empty } from './ui.mjs';
import { displayName } from './display-name.mjs';

const root = document.getElementById('card');
const CARD_WIDTH = 340;

let currentId = null;
let stateKey = '';
let activeContact = '';
let activeOperation = null;
let currentPending = null;
let refreshSequence = 0;
let lastAppliedRefresh = 0;
let hintDraft = '';
let statusText = '';
let statusKind = '';
let inputFocused = false;
let lastReportedHeight = 0;
let lastSuggestion = null;
let topicSelectorOpen = false;
let retryDirection = '';
const DIRECTIONS = { casual: '随便聊聊', fresh: '聊点新鲜的', discover: '更了解对方', history: '回顾历史' };

function bridge() {
  return window.suggestionsBridge || null;
}

function setStatus(text, kind = '') {
  statusText = text || '';
  statusKind = kind;
  const node = root.querySelector('.actions .status');
  if (!node) return;
  node.textContent = statusText;
  node.className = 'status' + (statusKind ? ' ' + statusKind : '');
}

function reportSize() {
  const height = Math.ceil(root.getBoundingClientRect().height);
  if (!height || Math.abs(height - lastReportedHeight) < 2) return;
  lastReportedHeight = height;
  const b = bridge();
  if (b && b.resize) b.resize(CARD_WIDTH, height + 4);
}

function snapshotKey(s, pending) {
  return JSON.stringify({
    id: s && s.id,
    token: s && s.showToken,
    plans: s && s.plans,
    active: s && s.activePlan,
    hint: s && s.hint,
    mode: s && s.mode,
    canPaste: s && s.canPaste,
    pending: pending ? [pending.startedAt, pending.mode, pending.topic, pending.contact, pending.direction, pending.stage] : null
  });
}

async function refresh(force = false) {
  const request = ++refreshSequence;
  let data;
  try {
    data = await api.replySuggestions.current();
  } catch {
    return;
  }
  if (request < lastAppliedRefresh) return;
  lastAppliedRefresh = request;

  const pending = data?.pending || null;
  const contact = pending?.contact || data?.suggestion?.contact || '';
  const suggestion = data?.suggestion?.contact === contact ? data.suggestion : null;
  if (contact !== activeContact) {
    activeContact = contact;
    activeOperation = null;
    currentId = null;
    hintDraft = '';
    statusText = '';
    statusKind = '';
    inputFocused = false;
    topicSelectorOpen = false;
    retryDirection = '';
    stateKey = '';
  }
  currentPending = pending;
  lastSuggestion = suggestion;
  if (!suggestion && !pending) {
    currentId = null;
    stateKey = '';
    updateBusy();
    empty(root);
    return;
  }

  const key = snapshotKey(suggestion, pending);
  if (!force && key === stateKey) return;
  stateKey = key;
  if (suggestion && suggestion.id !== currentId && suggestion.mode !== 'new_topic') topicSelectorOpen = false;
  currentId = suggestion?.id || null;
  render(suggestion, pending);
}

function messageRow(index, text, className = '') {
  return el('div', { class: 'msg' + (className ? ' ' + className : '') },
    el('span', { class: 'idx', text: String(index) }),
    el('span', { class: 'msg-text', text })
  );
}

function planCard(plan, index) {
  const card = el('div', { class: 'plan' + (plan.messages.length > 1 ? ' multi' : '') });
  card.append(el('div', { class: 'tone' },
    el('span', { class: 'tone-name', text: plan.tone }),
    el('span', { class: 'tone-count', text: plan.messages.length > 1 ? `连着发 ${plan.messages.length} 条` : '发 1 条' })
  ));
  plan.messages.forEach((m, i) => card.append(messageRow(i + 1, m)));
  appendPlanMetadata(card, plan);
  if (plan.messages.length > 1) {
    card.append(el('div', { class: 'plan-tip', text: '点一下先填第 1 条，剩下的按顺序跟着点' }));
  }
  card.addEventListener('click', () => choosePlan(index));
  return card;
}

function appendPlanMetadata(card, plan = {}) {
  if (plan.profileTarget) card.append(el('div', { class: 'plan-meta', text: '想了解：' + plan.profileTarget.label }));
  for (const source of plan.sources || []) {
    const link = el('a', { class: 'plan-meta', href: source.url, target: '_blank', rel: 'noopener noreferrer', text: '来源：' + source.title + (source.publishedAt ? ' · ' + source.publishedAt.slice(0, 10) : ' · 发布时间未知') });
    link.addEventListener('click', (event) => event.stopPropagation());
    card.append(link);
  }
}

function sequenceView(s) {
  const active = s.activePlan;
  const box = el('div', { class: 'sequence' });
  appendPlanMetadata(box, s.plans[active.planIndex]);
  const total = active.sent.length + active.remaining.length;
  box.append(el('div', { class: 'seq-head', text: `这一组共 ${total} 条 · 已填入 ${active.sent.length} 条` }));
  if (active.sent.length) {
    box.append(el('div', { class: 'seq-sent', text: '✓ ' + active.sent.join(' ／ ') }));
  }
  box.append(el('div', { class: 'seq-label', text: '接下来（点第一条填入）' }));

  active.remaining.forEach((m, i) => {
    const row = messageRow(active.sent.length + i + 1, m, i === 0 ? 'next' : 'preview');
    if (i === 0) row.addEventListener('click', sendNext);
    box.append(row);
  });
  if (active.remaining.length > 1) {
    box.append(el('div', { class: 'plan-tip', text: `后面还有 ${active.remaining.length - 1} 条，发完这条再点下一条` }));
  } else {
    box.append(el('div', { class: 'plan-tip', text: '先把上一条发出去（Enter），再点这一条' }));
  }
  box.append(el('div', {
    class: 'plan-tip',
    text: '对剩下的不满意？点下面的「🎲 换一批」只会重写这几条，已发的会带成上下文'
  }));
  const back = el('button', { class: 'link', text: '↺ 重新选一组', onclick: resetSequence });
  box.append(el('div', { class: 'row' }, back));
  return box;
}

function loadingView(pending, suggestion) {
  const box = el('div', { class: 'loading' });
  const loadingLabel = pending && pending.topic
    ? (pending.stage === 'searching' ? '正在联网寻找近期有趣内容…' : `正在生成${DIRECTIONS[pending.direction] || '新话题'}…`)
    : (pending && pending.mode === 'deep' ? '正在联系人的专属对话中思考…' : '正在想怎么回…');
  box.append(el('div', { class: 'loading-label', text: loadingLabel }));
  for (const w of [78, 92, 64]) {
    box.append(el('div', { class: 'shimmer' }, el('span', { style: `width:${w}%` })));
  }
  if (suggestion && suggestion.activePlan && suggestion.activePlan.sent.length) {
    box.append(el('div', {
      class: 'loading-tip',
      text: `已发出去的 ${suggestion.activePlan.sent.length} 条会带进上下文，接着往下写`
    }));
  }
  return box;
}

function render(s, pending) {
  const focusBack = inputFocused && document.activeElement === root.querySelector('.hint');
  empty(root);

  // contact 是身份键（回复建议按它生成、按它查总结），标题给人看要用备注优先。
  // 说明：/api/reply-suggestions/current 目前只透出 contact（store.sanitize 没带 remark），
  // 所以现在会回退到昵称；接口补上 remark 后这里自动变成备注。
  const contact = (pending && pending.contact) || (s && s.contact) || '';
  const remark = (pending && pending.remark) || (s && s.remark) || '';
  const sourceMessage = (pending && pending.sourceMessage) || (s && s.sourceMessage) || '';
  const sourceIsSelf = (pending || s)?.sourceIsSelf;
  const newTopic = pending && typeof pending.topic === 'boolean' ? pending.topic : s?.mode === 'new_topic';
  const hint = (s && s.hint) || '';
  const inSequence = !!(s && s.activePlan && !pending);

  root.append(
    el('div', { class: 'card-head' },
      el('span', { class: 'title', text: newTopic ? '💡 ' + (DIRECTIONS[pending?.direction || s?.direction] || '新话题建议') : '💬 回复建议' }),
      el('span', { class: 'contact', text: '· ' + displayName({ name: contact, remark }), title: contact }),
      el('button', {
        class: 'close',
        text: '✕',
        title: '收起（再复制一次这段聊天就会重新弹出）',
        onclick: collapse
      })
    ),
    el('div', {
      class: 'source',
      text: (newTopic || sourceIsSelf == null ? '参考最近聊天：' : (sourceIsSelf ? '你最后说：' : '对方最后说：')) + sourceMessage
    })
  );

  if (hint) {
    root.append(el('div', { class: 'hint-chip', text: '已按你的描述重写：' + hint }));
  }

  const body = el('div', { class: 'body' });
  if (pending) {
    body.append(loadingView(pending, s));
  } else if (inSequence) {
    body.append(sequenceView(s));
  } else if (s && s.plans) {
    s.plans.forEach((plan, i) => body.append(planCard(plan, i)));
  }
  root.append(body);
  if (!pending && s?.deep && (!s.summaryAvailable || ['pending', 'running', 'failed'].includes(s.summaryStatus))) {
    root.append(el('div', { class: 'plan-meta' },
      el('span', { text: `聊天总结${s.summaryStatus === 'running' || s.summaryStatus === 'pending' ? '更新中' : s.summaryStatus === 'failed' ? '生成失败' : '尚未生成'}，本次使用现有上下文。` }),
      el('button', { class: 'link', text: '立即总结', onclick: () => withBusy(async ({ suggestion }, isCurrent) => {
        try {
          await api.contacts.rebuildSummary(suggestion.contact);
          if (isCurrent()) setStatus('总结已排队，可继续生成建议');
        } catch (error) {
          if (isCurrent()) setStatus(error.message, 'err');
        }
      }) })
    ));
  }
  if (topicSelectorOpen && !pending) {
    root.append(el('div', { class: 'topic-directions' }, ...Object.entries(DIRECTIONS).map(([direction, label]) => el('button', { class: 'ghost', text: label, onclick: () => startNewTopic(direction) }))));
  }
  if (retryDirection && !pending) root.append(el('button', { class: 'link', text: '重试' + DIRECTIONS[retryDirection], onclick: () => startNewTopic(retryDirection) }));

  const input = el('input', {
    class: 'hint',
    type: 'text',
    value: hintDraft,
    placeholder: '想怎么回？说说你的想法…',
    maxlength: '200'
  });
  input.addEventListener('input', () => { hintDraft = input.value; });
  input.addEventListener('focus', () => { inputFocused = true; });
  input.addEventListener('blur', () => { inputFocused = false; });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      regenerate(input.value, !input.value.trim(), false);
    }
  });

  root.append(
    el('div', { class: 'compose' },
      input,
      el('button', {
        class: 'hint-btn',
        title: '按你的描述重新生成',
        text: '↵',
        onclick: () => regenerate(input.value, !input.value.trim(), false)
      })
    ),
    el('div', { class: 'actions' },
      el('button', {
        class: 'ghost topic',
        text: '💡 开始新话题',
        title: '先选择话题方向，再开始生成',
        onclick: () => {
          if (activeOperation || currentPending) return;
          topicSelectorOpen = !topicSelectorOpen;
          render(lastSuggestion, null);
        }
      }),
      el('button', {
        class: 'ghost',
        text: '🎲 换一批',
        title: inSequence ? '只重写这一组还没发出去的几条' : '同一段聊天换几种说法',
        onclick: () => regenerate('', true, false)
      }),
      el('button', {
        class: 'ghost deep',
        text: '🧠 深度思考',
        title: '在这位联系人的专属对话中，结合画像、社交目的和聊天记录起草回复，遇到梗时可查中文梗百科',
        onclick: () => regenerate(hintDraft, !hintDraft.trim(), true)
      }),
      el('span', { class: 'status' + (statusKind ? ' ' + statusKind : ''), text: statusText })
    )
  );

  // 生成中（服务端 pending 或本地刚点的操作）都禁用交互，避免重复触发
  updateBusy(pending);
  if (focusBack) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  reportSize();
}

function updateBusy(pending = currentPending) {
  root.classList.toggle('busy', !!activeOperation || !!pending);
}

function withBusy(fn) {
  if (!currentId || activeOperation || currentPending) return;
  const operation = { id: currentId, suggestion: lastSuggestion };
  activeOperation = operation;
  updateBusy();
  const isCurrent = () => activeOperation === operation;
  Promise.resolve()
    .then(() => { if (isCurrent()) return fn(operation, isCurrent); })
    .catch(() => {})
    .finally(() => {
      if (!isCurrent()) return;
      activeOperation = null;
      updateBusy();
    });
}

function choosePlan(index) {
  withBusy(async ({ id }, isCurrent) => {
    setStatus('正在填入微信…');
    try {
      const r = await api.replySuggestions.apply(id, index);
      if (!isCurrent()) return;
      if (r?.ok) {
        setStatus(r.done ? '已填入 ✓（这一组填完了）' : '已填入第 1 条 ✓ 接着点下一条');
      } else {
        setStatus(r?.error || '已复制，请手动粘贴', 'warn');
      }
      await refresh(true);
    } catch (e) {
      if (isCurrent()) setStatus(String(e?.message || e), 'err');
    }
  });
}

function sendNext() {
  withBusy(async ({ id }, isCurrent) => {
    setStatus('正在填入下一条…');
    try {
      const r = await api.replySuggestions.next(id);
      if (!isCurrent()) return;
      if (r?.ok) {
        setStatus(r.done ? '这一组填完了 ✓' : '已填入 ✓ 继续点下一条');
      } else {
        setStatus(r?.error || '已复制，请手动粘贴', 'warn');
      }
      await refresh(true);
    } catch (e) {
      if (isCurrent()) setStatus(String(e?.message || e), 'err');
    }
  });
}

function resetSequence() {
  withBusy(async ({ id }, isCurrent) => {
    try {
      await api.replySuggestions.reset(id);
      if (!isCurrent()) return;
      setStatus('');
      await refresh(true);
    } catch (e) {
      if (isCurrent()) setStatus(String(e?.message || e), 'err');
    }
  });
}

function startNewTopic(direction = 'history', deep = false) {
  withBusy(async ({ id, suggestion }, isCurrent) => {
    topicSelectorOpen = false;
    retryDirection = '';
    setStatus('正在想一个新话题…');
    stateKey = '';
    render(suggestion, {
      startedAt: 'local',
      mode: deep ? 'deep' : 'fast',
      topic: true,
      direction,
      stage: direction === 'fresh' ? 'searching' : 'generating',
      contact: suggestion.contact,
      sourceMessage: suggestion.sourceMessage,
      sourceIsSelf: suggestion.sourceIsSelf
    });
    try {
      const r = await api.replySuggestions.newTopic(direction, deep, id);
      if (!isCurrent()) return;
      if (r?.ok) {
        hintDraft = '';
        setStatus('新话题已生成 ✓');
      } else {
        retryDirection = direction;
        topicSelectorOpen = true;
        setStatus(r?.error || '生成新话题失败', 'err');
      }
    } catch (e) {
      if (!isCurrent()) return;
      retryDirection = direction;
      topicSelectorOpen = true;
      setStatus(String(e?.message || e), 'err');
    }
    await refresh(true);
  });
}

// 一组里已经点过前几条时，「换一批 / 深度思考」只重写这一组剩下的几条
function regenerate(hint, rotate = false, deep = false) {
  const text = String(hint || '').trim();
  withBusy(async ({ id, suggestion }, isCurrent) => {
    const inSequence = !!suggestion.activePlan;
    const modeLabel = deep ? '正在联系人专属对话中思考' : '正在想怎么回';
    const targetLabel = inSequence ? '剩下的几条' : '建议';
    setStatus(`${modeLabel}…`);
    stateKey = '';
    render(suggestion, { startedAt: 'local', mode: deep ? 'deep' : 'fast', contact: suggestion.contact });
    try {
      const r = inSequence
        ? await api.replySuggestions.continuePlan(id, deep, text)
        : await api.replySuggestions.regenerate(text, rotate, deep, id);
      if (!isCurrent()) return;
      if (r?.ok) {
        if (!inSequence) hintDraft = '';
        setStatus(deep ? `已深度思考，重写${targetLabel} ✓` : `${targetLabel}已更新 ✓`);
      } else {
        setStatus(r?.error || '重新生成失败', 'err');
      }
    } catch (e) {
      if (!isCurrent()) return;
      setStatus(String(e?.message || e), 'err');
    }
    await refresh(true);
  });
}

// ✕ / Esc = 收起浮窗（不是丢弃建议）：服务端那批建议仍然保留，
// 用户再复制一次同一段聊天就会重新弹出来（showToken 变化 -> Electron 重新显示）。
function collapse() {
  const b = bridge();
  if (b && b.hideCard) b.hideCard();
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') collapse();
});

const b = bridge();
if (b && b.onShown) b.onShown(() => refresh(true));

setInterval(refresh, 500);
refresh();
