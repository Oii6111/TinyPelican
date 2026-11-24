import { api } from '../api.mjs';
import { el, fmtTime } from '../ui.mjs';

const kinds = { reply: '接续聊天', topic: '新话题', invite: '邀约', care: '具体关心', repair: '沟通修复', pause: '留出空间' };

export function mountDailyActions(ctx) {
  const element = el('section', { class: 'daily-actions', 'aria-label': '今日行动' });
  let state = null;
  let visible = false;
  let revision = 0;
  let timer = null;
  let error = '';
  let signature = '';
  const pending = new Set();
  const notices = new Map();
  const drafts = new Map();
  const expanded = new Set();

  const control = (key, attrs, ...children) => el('button', { type: 'button', 'data-daily-control': key, ...attrs }, ...children);
  const coach = action => ctx.navigate('romance-coach', { actionId: action.id });

  function disclosure(key, title, ...children) {
    const details = el('details', { class: 'daily-disclosure', open: expanded.has(key) }, el('summary', { text: title }), ...children);
    details.addEventListener('toggle', () => {
      if (details.open) expanded.add(key);
      else expanded.delete(key);
    });
    return details;
  }

  function schedule() {
    clearTimeout(timer);
    if (!visible || document.visibilityState === 'hidden') return;
    const generating = state?.contacts?.some(contact => ['queued', 'running'].includes(contact.status));
    timer = setTimeout(() => refresh(), generating ? 2000 : 60000);
  }

  async function refresh() {
    if (!visible) return;
    clearTimeout(timer);
    const current = ++revision;
    try {
      let next = await api.romance.dailyActions.list();
      if (!visible || current !== revision) return;
      // 有新资料只提示，不自动重算：文档承诺「已有建议保持稳定，点更新才重新分析」，
      // 自动强制重算还会绕过行动节奏、白烧模型调用。
      if (next.contacts?.some(contact => contact.status === 'missing')) {
        state = next;
        render();
        await api.romance.dailyActions.generate();
        if (!visible || current !== revision) return;
        next = await api.romance.dailyActions.list();
      }
      if (!visible || current !== revision) return;
      const nextSignature = JSON.stringify(next);
      const changed = signature !== nextSignature || error;
      state = next;
      signature = nextSignature;
      error = '';
      if (changed) render();
    } catch (failure) {
      if (!visible || current !== revision) return;
      error = failure.message || '暂时无法读取今日行动，请重试。';
      render();
    } finally {
      if (visible && current === revision) schedule();
    }
  }

  async function perform(contact, key, operation) {
    if (pending.has(key)) return;
    pending.add(key);
    notices.delete(contact.contactName);
    ++revision;
    clearTimeout(timer);
    render();
    try {
      await operation();
      await refresh();
    } catch (failure) {
      notices.set(contact.contactName, failure.message || '操作未完成，请重试。');
      if (failure.status === 409 || failure.status === 404) await refresh();
    } finally {
      pending.delete(key);
      if (visible) { render(); schedule(); }
    }
  }

  function actionView(contact, action, processed = false) {
    const busy = pending.has(`feedback:${action.id}`);
    const setStatus = status => perform(contact, `feedback:${action.id}`, () => api.romance.dailyActions.feedback(action.id, status));
    if (processed) return el('div', { class: 'daily-action-row is-processed' },
      el('span', { class: 'daily-action-state', text: action.status === 'done' ? '已完成' : '已忽略' }),
      el('span', { class: 'daily-action-row-title', text: action.title }),
      control(`contact:${action.id}`, { class: 'daily-action-contact', text: contact.label || contact.contactName,
        onclick: () => ctx.navigate('romance-relationships', { contactName: contact.contactName }) }),
      control(`plan:${action.id}`, { class: 'btn btn-ghost btn-sm', text: '查看详细计划', onclick: () => coach(action) }),
      control(`undo:${action.id}`, { class: 'btn btn-ghost btn-sm', text: '撤销', disabled: busy, onclick: () => setStatus('pending') }));
    return el('article', { class: 'daily-action-row', title: action.summary || action.reason || '' },
      el('span', { class: 'daily-action-kind', text: kinds[action.kind] || '今日建议' }),
      el('span', { class: 'daily-action-row-title', text: action.title }),
      el('button', { type: 'button', class: 'daily-action-contact', 'data-daily-control': `contact:${action.id}`, text: contact.label || contact.contactName,
        onclick: () => ctx.navigate('romance-relationships', { contactName: contact.contactName }) }),
      control(`done:${action.id}`, { class: 'btn btn-ghost btn-sm', text: '完成', disabled: busy, onclick: () => setStatus('done') }),
      control(`dismiss:${action.id}`, { class: 'btn btn-ghost btn-sm', text: '忽略', disabled: busy, onclick: () => setStatus('dismissed') }),
      control(`plan:${action.id}`, { class: 'btn btn-ghost btn-sm daily-plan-link', text: '查看详细计划', onclick: () => coach(action) }));
  }

  // 间隔 = 社交目的基准 + 客观信号修正，只读展示；关系状态不参与这里。
  function intervalText(contact) {
    const days = contact.intervalDays;
    if (days == null) {
      return contact.interval === 'unset' ? '未填社交目的 · 暂不生成' : '间隔：暂停，只在有日程时提醒';
    }
    const pace = days === 1 ? '每天一次' : `约每 ${days} 天一次`;
    const label = contact.intervalLabel || '';
    const base = contact.intervalBaseDays;
    const reasons = contact.intervalReasons?.length ? `（${contact.intervalReasons.join('、')}）` : '';
    // 基准被客观信号修正过就显示「了解 2 天→约每 1 天一次」，否则只报节奏，别把同一个数字写两遍
    const from = base && base !== days
      ? `${label ? `${label} ` : ''}${base} 天→`
      : (label ? `${label} · ` : '');
    return `间隔：${from}${pace}${reasons}`;
  }

  function goalEditor(contact) {
    if (!contact.relationshipId) return null;
    const key = `goal:${contact.contactName}`;
    const input = el('textarea', {
      class: 'input daily-goal-input', rows: 2, maxlength: 1000, disabled: pending.has(key),
      'aria-label': `${contact.label || contact.contactName}的近期目标`, 'data-daily-control': key,
      placeholder: '例如：了解彼此的兴趣，找机会自然地见面',
      text: drafts.get(key) ?? contact.goal ?? '',
      oninput: event => drafts.set(key, event.target.value)
    });
    return el('div', { class: 'daily-goal-row' },
      el('span', { class: 'daily-goal-label', text: contact.goal ? `你的目标：${contact.goal}` : '未设置目标' }),
      contact.gap?.known ? el('span', { class: 'daily-gap-note',
        text: `距上次对话 ${contact.gap.daysSinceLastMessage} 天 · 最后一句是${contact.gap.lastSpeaker}说的` }) : null,
      el('span', { class: 'daily-interval-note', 'data-daily-interval': contact.contactName, text: intervalText(contact) }),
      disclosure(key, contact.missingGoal ? '填写目标，让建议更贴近你' : '调整近期目标', input,
      control(`save:${key}`, { class: 'btn btn-sm', text: '保存目标', disabled: pending.has(key), onclick: () => perform(contact, key, async () => {
        await api.romance.relationships.update(contact.relationshipId, { goal: input.value.trim() });
        drafts.delete(key);
        expanded.delete(key);
        notices.set(contact.contactName, '目标已保存。点“更新此人推荐”可以按新目标重新分析，间隔也会跟着目标变化。');
      }) })));
  }

  function contactOptions(contact) {
    const generating = ['queued', 'running'].includes(contact.status);
    const busy = generating || pending.has(`generate:${contact.contactName}`);
    const actions = contact.actions || [];
    const refreshLabel = contact.status === 'error' ? '重试生成' : '更新此人推荐';
    return el('div', { class: 'daily-contact-options' },
      el('strong', { text: contact.label || contact.contactName }), goalEditor(contact),
      contact.hasNewData ? el('p', { class: 'daily-new-data', text: '有新资料，可按需更新今日建议。' }) : null,
      ...actions.filter(action => action.evidence?.length).map(action => disclosure(`evidence:${action.id}`, `${action.title} · 依据`,
        ...action.evidence.map(item => el('div', { class: 'daily-evidence' },
          el('strong', { text: [item.label || '参考资料', item.timestamp ? fmtTime(item.timestamp) : ''].filter(Boolean).join(' · ') }),
          el('p', { text: item.text }))))),
      el('div', { class: 'daily-action-meta' },
      control(`generate:${contact.contactName}`, { class: 'btn btn-ghost btn-sm daily-regenerate', text: busy ? '正在准备…' : refreshLabel,
        disabled: busy || !contact.relationshipId,
        onclick: () => perform(contact, `generate:${contact.contactName}`, () => api.romance.dailyActions.generate({ relationshipId: contact.relationshipId, force: true })) })));
  }

  function render() {
    const focused = document.activeElement;
    const focusKey = element.contains?.(focused) ? focused?.getAttribute?.('data-daily-control') : null;
    const selection = focusKey && typeof focused.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd] : null;
    const contacts = state?.contacts || [];
    const entries = contacts.flatMap(contact => (contact.actions || []).map(action => ({ contact, action })));
    const open = entries.filter(({ action }) => action.status === 'pending');
    const processed = entries.filter(({ action }) => action.status !== 'pending');
    const statusRows = contacts.flatMap(contact => {
      const messages = [];
      if (['queued', 'running'].includes(contact.status)) messages.push('正在准备今日行动…');
      else if (contact.error) messages.push(contact.error);
      else if (contact.status === 'resting') messages.push(contact.emptyReason || '按节奏今天先不生成建议。');
      else if (!contact.actions?.length) messages.push(contact.emptyReason || '目前资料不足以给出具体建议。');
      if (notices.has(contact.contactName)) messages.push(notices.get(contact.contactName));
      const quiet = contact.status === 'resting';
      return messages.map(message => el('p', { class: quiet ? 'daily-list-status is-resting' : 'daily-list-status',
        role: contact.error ? 'alert' : 'status', text: `${contact.label || contact.contactName}：${message}` }));
    });
    element.replaceChildren(...[
      el('div', { class: 'romance-dash-section-head' },
        el('div', {}, el('h2', { text: '今日行动' }), el('p', { class: 'romance-section-note', text: state?.date ? `${state.date} · ${open.length} 项待办` : '读取今日待办' })),
        control('check', { class: 'btn btn-ghost btn-sm', text: '检查更新', onclick: refresh })),
      error ? el('p', { class: 'daily-error', role: 'alert', text: error }) : null,
      state ? el('div', { class: 'daily-actions-list', 'aria-label': '今日待办列表' }, ...open.map(({ contact, action }) => actionView(contact, action)), ...statusRows,
        !contacts.length ? el('p', { class: 'daily-list-status', text: '导入聊天后，这里会显示今日行动。' }) : null,
        !open.length && processed.length ? el('p', { class: 'daily-list-status', text: '今日行动已处理完。' }) : null)
        : el('div', { class: 'daily-loading', role: 'status', text: error ? '今日行动暂时不可用，点击“检查更新”重试。' : '正在读取今日行动…' }),
      processed.length ? disclosure('processed', `已处理 ${processed.length} 项`, ...processed.map(({ contact, action }) => actionView(contact, action, true))) : null,
      contacts.length ? disclosure('options', '推荐设置与依据', ...contacts.map(contactOptions)) : null
    ].filter(node => node != null));
    if (focusKey) {
      const next = Array.from(element.querySelectorAll?.('[data-daily-control]') || []).find(node => node.getAttribute('data-daily-control') === focusKey);
      next?.focus({ preventScroll: true });
      if (selection) next?.setSelectionRange?.(...selection);
    }
  }

  const onVisibility = () => { if (visible && document.visibilityState !== 'hidden') refresh(); else clearTimeout(timer); };
  render();
  return {
    element,
    show() {
      if (visible) return;
      visible = true;
      document.addEventListener?.('visibilitychange', onVisibility);
      refresh();
    },
    hide() {
      visible = false;
      ++revision;
      clearTimeout(timer);
      document.removeEventListener?.('visibilitychange', onVisibility);
    }
  };
}
