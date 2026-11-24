import { el } from '../ui.mjs';
import { captureEntry } from '../components/capture-entry.mjs';

function formatDate(value, options) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '时间待确认' : date.toLocaleString('zh-CN', options);
}

function daysSince(value) {
  const stamp = Date.parse(String(value || ''));
  return Number.isFinite(stamp) ? Math.max(0, Math.floor((Date.now() - stamp) / 86400000)) : null;
}

export function renderDashboard(data, ctx, onImport, settings = {}, onSaved, dailyActions = null, onRecordingImport) {
  const relationships = data.relationships || [];
  const schedules = data.schedules || [];
  const first = data.primary || relationships[0] || null;
  const openBoard = item => ctx.navigate('romance-relationships', { contactName: item.contactName });
  const coach = (item, type) => item ? ctx.navigate('romance-coach', { relationshipId: item.id, type }) : ctx.navigate('romance-relationships');
  const relationshipCard = item => {
    const gap = daysSince(item.lastMessageAt);
    const warning = gap !== null && gap >= 3;
    const status = warning ? `已 ${gap} 天没有新消息` : item.status || item.stage || '等待记录近况';
    return el('button', { class: 'romance-global-card', onclick: () => openBoard(item), 'aria-label': `打开${item.label || item.contactName}关系看板` },
      el('span', { class: 'romance-global-card-top' }, el('span', { class: `romance-global-badge ${warning ? 'warn' : ''}`, text: warning ? '需要留意' : '关系进行中' }), el('span', { text: item.stage || '了解中' })),
      el('strong', { text: item.label || item.contactName }), el('span', { class: 'romance-global-status', text: status }),
      el('span', { class: 'romance-global-goal' }, el('strong', { text: String(item.messageCount || 0) }), el('span', { text: ' 条已导入消息' })),
      el('span', { class: 'romance-global-goal', text: item.goal ? `目标：${item.goal}` : '还没有设置近期目标' }), el('span', { class: 'romance-global-link', text: '进入关系看板 →' }));
  };
  const relationshipGrid = el('div', { class: 'romance-global-grid' }, ...relationships.map(relationshipCard));
  relationshipGrid.addEventListener('wheel', event => {
    if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    const maximum = relationshipGrid.scrollWidth - relationshipGrid.clientWidth;
    if (maximum <= 0 || (event.deltaY < 0 && relationshipGrid.scrollLeft <= 0) || (event.deltaY > 0 && relationshipGrid.scrollLeft >= maximum)) return;
    event.preventDefault();
    relationshipGrid.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? relationshipGrid.clientWidth : 1);
  }, { passive: false, capture: true });
  const today = schedules.find(item => new Date(item.startAt).toDateString() === new Date().toDateString());
  return el('div', { class: 'romance-dashboard romance-global-dashboard' },
    el('header', { class: 'romance-dash-header' }, el('div', {}, el('span', { class: 'romance-kicker', text: '小鹈鹕 · 全局驾驶舱' }), el('h1', { text: '今天，先处理最重要的一次沟通' }), el('p', { text: '从一条消息开始，快速获得建议；需要深入了解时，再进入关系看板。' })), el('span', { class: 'romance-dash-date', text: formatDate(Date.now(), { month: 'long', day: 'numeric', weekday: 'long' }) })),
    ctx.openChatImport ? null : captureEntry(settings, onSaved),
    dailyActions,
    el('section', { class: 'romance-global-section', 'aria-label': '全部关系' }, el('div', { class: 'romance-dash-section-head' }, el('div', {}, el('h2', { text: '全部关系' }), el('p', { class: 'romance-section-note', text: relationships.length ? '从全局了解每段关系，再进入具体看板。' : '导入聊天后，这里会显示你的关系卡片。' })), el('button', { class: 'btn btn-ghost btn-sm', text: '管理关系', onclick: () => ctx.navigate('romance-relationships') })), relationships.length ? relationshipGrid : el('div', { class: 'romance-global-empty' }, el('p', { text: '还没有关系档案。' }), el('button', { class: 'btn btn-primary', text: '导入聊天并开始', onclick: ctx.openChatImport || onImport }))),
    el('div', { class: 'romance-global-lower' },
      el('section', { class: 'romance-dash-panel romance-guide-panel' },
        el('div', { class: 'romance-dash-section-head' }, el('h2', { text: '近期安排' }), el('button', { class: 'btn btn-ghost btn-sm', text: '看日程', onclick: () => ctx.navigate('schedule-dashboard') })),
        el('p', { class: 'romance-guide-main', text: today ? `今天 ${formatDate(today.startAt, { hour: '2-digit', minute: '2-digit' })} · ${today.title || '关系日程'}` : '今天没有安排，按自己的节奏来。' }),
        el('span', { class: 'romance-dash-description', text: '在日历中查看和安排见面时间。' }),
        !today ? el('button', { class: 'btn btn-ghost btn-sm', text: '去安排一次见面', onclick: () => ctx.navigate('schedule-dashboard') }) : null
      ),
      el('section', { class: 'romance-dash-panel' },
        el('div', { class: 'romance-dash-section-head' }, el('h2', { text: '快捷工具' }), el('span', { class: 'romance-section-note', text: '先选对象，再开始' })),
        el('div', { class: 'romance-tool-dock' }, ...[['reply', '↗', '帮我想想怎么回复'], ['analysis', '♡', '理解彼此的感受'], ['review', '↺', '复盘最近的聊天']].map(([type, symbol, label]) => el('button', { class: 'romance-tool', onclick: () => coach(first, type), disabled: !first }, el('strong', { text: symbol }), el('span', { text: label }))))
      )
    ),
    el('footer', { class: 'romance-dash-footer' }, el('span', { text: '有新的聊天？在微信多选消息并复制，继续积累你们的故事。' }),
      el('div', { class: 'romance-start-actions' },
        el('button', { class: 'btn btn-ghost btn-sm', text: '思必驰录音导入', onclick: onRecordingImport }),
        el('button', { class: 'btn btn-ghost btn-sm', text: '导入与添加关系', onclick: ctx.openChatImport || onImport })))
  );
}
