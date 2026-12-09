import { api } from '../api.mjs';
import { el } from '../ui.mjs';
import { displayName } from '../display-name.mjs';
import { captureEntry } from '../components/capture-entry.mjs';
import { mountDailyActions } from '../components/daily-actions.mjs';

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const WEEKDAYS_SHORT = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
// 复制聊天后能得到的核心功能，按处理顺序排：归档 → 画像 → 关系 → 待办 → 日程 → 提醒 → 今日行动 → 回复
const CAPABILITIES = ['归档聊天', '生成画像', '关系概览', '识别待办', '安排日程', '主动提醒', '今日行动', '起草回复'];
const SHORTCUTS = [
  ['reply', '帮我想想怎么回复', '给几个自然的说法'],
  ['analysis', '理解彼此的感受', '区分事实与推测'],
  ['review', '复盘最近的聊天', '哪里做得不错、哪里可以调整']
];
const RECENT_LIMIT = 5;
const AGENDA_LIMIT = 4;
const POLL_MS = 2400;

const clockLabel = date => date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const startOfDay = date => { const copy = new Date(date); copy.setHours(0, 0, 0, 0); return copy; };
const dayDiff = (left, right) => Math.round((startOfDay(left) - startOfDay(right)) / 86400000);

// 库里存的时间戳可能是「2026-12-6 8:05:00」（单位数的月/日/时），Date 解析不了，先补零。
export function parseTime(value) {
  if (!value) return null;
  const text = String(value).trim()
    .replace(/^(\d{4})-(\d)-(\d) /, (_, year, month, day) => `${year}-0${month}-0${day} `)
    .replace(/ (\d):/, ' 0$1:');
  const date = new Date(text);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function greetingFor(date = new Date()) {
  const hour = date.getHours();
  if (hour < 5) return '夜深了';
  if (hour < 9) return '早上好';
  if (hour < 11) return '上午好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

// 日程用的相对日期：今天 / 明天 / 后天 / 本周几 / M月D日
export function dayText(date, now = new Date()) {
  const diff = dayDiff(date, now);
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  if (diff === 2) return '后天';
  if (diff > 2 && diff < 7) return WEEKDAYS_SHORT[date.getDay()];
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

// 联系人最近一次聊天：今天 09:12 / 昨天 21:40 / 3 天前 / 12月1日
export function lastSeenText(value, now = new Date()) {
  const date = parseTime(value);
  if (!date) return '';
  const diff = dayDiff(now, date);
  if (diff <= 0) return `今天 ${clockLabel(date)}`;
  if (diff === 1) return `昨天 ${clockLabel(date)}`;
  if (diff < 7) return `${diff} 天前`;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

export function mount(container, ctx) {
  let revision = 0;
  let pollTimer;
  let captureLoaded = false;
  let captureOpen = true;
  let settings = null;
  let active = false;

  const reach = (id, params) => () => ctx.navigate(id, params);
  const linkButton = (title, id, params, className = 'btn btn-ghost btn-sm') =>
    el('button', { type: 'button', class: className, text: title, onclick: reach(id, params) });
  const heading = (title, control) => el('div', { class: 'home-section-heading' }, el('h2', { text: title }), control);

  // —— 顶部：问候、日期、概览 ——
  const hello = el('h1', { class: 'home-hello' });
  const today = el('time', { class: 'home-date' });
  const pills = el('div', { class: 'home-pills', 'aria-label': '今日概览', hidden: true });
  const header = el('header', { class: 'home-header' }, el('div', { class: 'home-header-copy' }, hello, today), pills);

  // —— 引导区：老用户是一条紧凑提示条，新用户展开成完整引导卡 ——
  // 导入设置默认展开：昵称和两个开关是最常改的地方，藏起来只是多一次点击。
  const capture = el('div', { class: 'home-capture' });
  const captureStatus = el('span', { class: 'home-capture-status', role: 'status' });
  const captureToggle = el('button', {
    type: 'button', class: 'btn btn-ghost btn-sm home-capture-toggle', 'aria-expanded': 'true', text: '收起设置',
    onclick: () => setCaptureOpen(!captureOpen)
  });
  const steps = el('ol', { class: 'home-steps' },
    el('li', { text: '填写并保存你的微信昵称' }),
    el('li', { text: '打开「剪贴板自动导入」' }),
    el('li', { text: '去微信多选聊天消息，点「复制」' }));
  const guide = el('section', { class: 'home-guide', 'aria-label': '从复制微信聊天开始' },
    el('div', { class: 'home-guide-main' },
      el('div', { class: 'home-guide-title' },
        el('h2', { class: 'home-guide-heading', text: '在微信里多选聊天消息，点「复制」' }),
        el('div', { class: 'home-guide-side' }, captureStatus, captureToggle)),
      el('div', { class: 'home-capabilities', 'aria-label': '复制聊天后可使用的核心功能' },
        el('span', { class: 'home-capabilities-label', text: '复制后，自动帮你' }),
        ...CAPABILITIES.map(label => el('span', { class: 'home-capability-tag', text: label })))),
    steps,
    capture);

  // —— 今日行动：组件自带标题和操作；还没有联系人时不显示 ——
  const actions = mountDailyActions(ctx);
  const actionsWrap = el('div', { class: 'home-actions', hidden: true }, actions.element);

  // —— 近期安排 ——
  const schedules = el('div', { class: 'home-schedules', 'aria-live': 'polite' });
  const agendaPanel = el('section', { class: 'home-panel' }, heading('近期安排', linkButton('查看日程', 'schedule-dashboard')), schedules);

  // —— 最近联系 ——
  const recents = el('div', { class: 'home-recents' });
  const recentPanel = el('section', { class: 'home-panel' }, heading('最近联系', linkButton('查看联系人', 'contacts')), recents);

  // —— 快捷工具 ——
  const tools = el('div', { class: 'home-tools' });
  const toolsPanel = el('section', { class: 'home-panel' }, heading('快捷工具'), tools);

  const dashboard = el('div', { class: 'home-content', hidden: true },
    el('div', { class: 'home-lower' }, agendaPanel, recentPanel),
    toolsPanel,
    el('section', { class: 'home-imports', 'aria-label': '其他导入方式' },
      el('span', { class: 'home-imports-label', text: '其他导入方式' }),
      linkButton('思必驰录音导入', 'chat-import', { source: 'aiworks' }, 'btn btn-sm'),
      linkButton('聊天文件与转写导入', 'chat-import', undefined, 'btn btn-sm')));

  const progress = el('p', { class: 'home-note', role: 'status' });
  container.append(el('div', { class: 'home-dashboard' }, header, guide, actionsWrap, progress, dashboard));

  function renderHello() {
    const name = (settings?.selfNicknames || [])[0];
    hello.textContent = name ? `${greetingFor(new Date())}，${name}` : greetingFor(new Date());
  }

  function renderCaptureStatus() {
    const on = settings?.capture?.enabled === true;
    captureStatus.textContent = on ? '剪贴板监听中' : '剪贴板监听未开启';
    captureStatus.setAttribute('data-on', on ? 'true' : 'false');
  }

  function setCaptureOpen(open) {
    captureOpen = open;
    capture.hidden = !open;
    captureToggle.setAttribute('aria-expanded', String(open));
    captureToggle.textContent = open ? '收起设置' : '导入设置';
  }

  function setOnboarding(onboarding) {
    guide.className = onboarding ? 'home-guide is-onboarding' : 'home-guide';
  }

  function onCaptureSaved(patch) {
    settings = { ...(settings || {}), ...patch, capture: { ...((settings && settings.capture) || {}), ...(patch.capture || {}) } };
    renderCaptureStatus();
    renderHello();
  }

  function renderPills(counts) {
    const items = [
      ['pending', '待确认', counts.pending, 'schedule-dashboard', { tab: 'pending' }, '待确认意图，去日历与日程里处理'],
      ['todo', '待办', counts.todo, 'schedule-dashboard', { tab: 'tasks' }, '未完成的待办，去日历与日程里处理'],
      ['unread', '未读', counts.unread, 'chat', undefined, '未读消息，去对话里看']
    ].filter(([, , value]) => typeof value === 'number');
    pills.replaceChildren(...items.map(([key, label, value, target, params, title]) =>
      el('button', { type: 'button', class: 'home-pill' + (value ? '' : ' is-zero'), 'data-pill': key, title, onclick: reach(target, params) },
        el('span', { class: 'home-pill-label', text: label }),
        el('strong', { class: 'home-pill-value', text: String(value) }))));
    pills.hidden = !items.length;
  }

  function renderRecents(people) {
    recents.replaceChildren(...people.slice(0, RECENT_LIMIT).map(person => {
      const name = displayName(person);
      const meta = [Number(person.messages) ? `${person.messages} 条消息` : '', lastSeenText(person.updatedAt)].filter(Boolean).join(' · ');
      return el('div', { class: 'home-recent' },
        el('button', { type: 'button', class: 'home-recent-name', title: '打开联系人资料', onclick: reach('contacts', { contactName: person.name }) },
          el('strong', { text: name }), el('span', { text: meta })),
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: '想回复', title: `让小鹈鹕想想怎么回复 ${name}`,
          onclick: reach('chat', { contactName: person.name, type: 'reply' }) }));
    }));
  }

  function renderTools(people) {
    const select = el('select', { class: 'select', 'aria-label': '选择对话联系人' },
      ...people.map(person => el('option', { value: person.name, text: displayName(person) })));
    tools.replaceChildren(
      el('label', { class: 'home-tools-pick' }, el('span', { text: '选择联系人' }), select),
      el('div', { class: 'home-tools-shortcuts' }, ...SHORTCUTS.map(([type, title, hint]) =>
        el('button', { type: 'button', class: 'home-tool', onclick: () => ctx.navigate('chat', { contactName: select.value, type }) },
          el('strong', { text: title }), el('span', { text: hint })))));
  }

  // 概览只是辅助信息：三个接口各自兜底，拿不到就不显示，不影响首页其余内容。
  async function loadOverview(current) {
    try {
      const [intents, tasks, status] = await Promise.all([
        api.intents.list('pending_confirm').catch(() => null),
        api.tasks.list('open').catch(() => null),
        api.status().catch(() => null)
      ]);
      if (current !== revision) return;
      renderPills({
        pending: Array.isArray(intents) ? intents.length : null,
        todo: Array.isArray(tasks) ? tasks.filter(task => task.type !== 'reminder').length : null,
        unread: status && typeof status.unread?.count === 'number' ? status.unread.count : null
      });
    } catch {
      // 保持上一次的结果
    }
  }

  async function loadAgenda(current) {
    const now = new Date();
    try {
      const agenda = await api.schedules.list('open');
      if (current !== revision) return;
      const entries = agenda.map(item => {
        const start = parseTime(item.startAt);
        return { item, start, end: parseTime(item.endAt) || start };
      }).filter(({ start, end }) => start && end >= now)
        .sort((left, right) => left.start - right.start)
        .slice(0, AGENDA_LIMIT);
      schedules.replaceChildren(...entries.map(({ item, start }) => el('button', {
        type: 'button', class: 'home-schedule' + (dayDiff(start, now) === 0 ? ' is-today' : ''), onclick: reach('schedule-dashboard')
      },
        el('time', { class: 'home-schedule-when', datetime: start.toISOString() },
          el('strong', { text: dayText(start, now) }), el('span', { text: clockLabel(start) })),
        el('span', { class: 'home-schedule-copy' }, el('strong', { text: item.title }), item.detail ? el('span', { text: item.detail }) : null))));
      if (!entries.length) schedules.append(el('div', { class: 'home-empty' },
        el('p', { text: '暂无近期安排。' }),
        el('p', { text: '聊天里提到的约定，会在你确认后出现在这里。' })));
    } catch {
      if (current === revision) schedules.replaceChildren(el('p', { class: 'home-note', text: '暂时无法读取日程。' }));
    }
  }

  async function loadContacts(current) {
    clearTimeout(pollTimer);
    try {
      const people = await api.contacts.list();
      if (current !== revision) return;
      // 首页按「最近聊过」排序：列表和快捷工具的默认联系人都应该是刚聊完的那个人。
      const recent = people
        .filter(item => item.name && item.name !== 'inbox' && item.kind !== 'group' && item.kind !== 'member')
        .sort((left, right) => (parseTime(right.updatedAt)?.getTime() || 0) - (parseTime(left.updatedAt)?.getTime() || 0));
      const ready = recent.length > 0;
      dashboard.hidden = !ready;
      actionsWrap.hidden = !ready;
      progress.hidden = ready;
      setOnboarding(!ready);
      if (!ready) {
        progress.textContent = '首次使用，请先保存自己的微信昵称。之后在微信多选并复制聊天消息即可开始。';
        actions.hide();
        pollTimer = setTimeout(() => loadContacts(current), POLL_MS);
        return;
      }
      actions.show();
      loadAgenda(current);
      loadOverview(current);
      renderRecents(recent);
      renderTools(recent);
    } catch {
      if (current !== revision) return;
      progress.hidden = false;
      progress.textContent = '暂时无法读取联系人，正在重试…';
      pollTimer = setTimeout(() => loadContacts(current), POLL_MS);
    }
  }

  // 切回应用时刷新概览和日程（不动列表，避免丢掉用户刚选的联系人）。
  const onVisibility = () => {
    if (!active || dashboard.hidden || document.visibilityState !== 'visible') return;
    loadAgenda(revision);
    loadOverview(revision);
  };
  document.addEventListener?.('visibilitychange', onVisibility);

  return {
    show() {
      const current = ++revision;
      active = true;
      const now = new Date();
      today.textContent = `${now.getMonth() + 1}月${now.getDate()}日 · ${WEEKDAYS[now.getDay()]}`;
      today.setAttribute('datetime', `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`);
      renderHello();
      if (!captureLoaded) {
        api.settings.get().then(loaded => {
          if (current !== revision) return;
          settings = loaded || {};
          capture.replaceChildren(captureEntry(settings, onCaptureSaved, { compact: true }));
          captureLoaded = true;
          renderCaptureStatus();
          renderHello();
        }).catch(() => {
          if (current !== revision) return;
          capture.replaceChildren(el('p', { class: 'home-note', text: '暂时无法读取微信导入设置。' }), linkButton('打开聊天导入', 'chat-import'));
        });
      }
      return loadContacts(current);
    },
    hide() {
      revision++;
      active = false;
      clearTimeout(pollTimer);
      actions.hide();
    }
  };
}
