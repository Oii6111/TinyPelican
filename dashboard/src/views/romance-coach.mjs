import { api } from '../api.mjs';
import { el } from '../ui.mjs';
import { mount as nativeChat } from './chat.mjs';

const questions = {
  reply: '请结合最近的聊天，帮我想想下一句怎么回复，给我几个自然的说法。',
  analysis: '请结合聊天帮我理解对方的感受，区分已知事实与猜测。',
  review: '请复盘最近的沟通，看看哪些地方可以调整，下一步可以怎么做。',
  schedule: '请结合我们的关系与已有安排，帮我计划下一次见面。'
};

export function mount(container, ctx) {
  container.className = 'view padless romance-native-coach';
  const context = el('p', { class: 'romance-native-context', text: '在这里提问、追问，获得回复建议与情感指导。' });
  let activeActionId = '';
  let recreatePlan = false;
  const planRetry = el('button', { class: 'btn btn-sm', text: '重试打开计划', hidden: true,
    onclick: () => loadActionPlan(activeActionId, recreatePlan, revision) });
  const sidebarHost = el('div', { id: 'dsh-sidebar-host' });
  const chatHost = el('div');
  const planStatus = el('div', { class: 'romance-plan-status', role: 'status', hidden: true }, context, planRetry);
  container.append(planStatus,
  el('div', { class: 'romance-native-workspace' },
    el('aside', { class: 'romance-native-sessions', 'aria-label': '教练会话' }, sidebarHost), chatHost));
  const chat = nativeChat(chatHost);
  if (ctx) ctx.connectDsh = chat.connect;
  sidebarHost.addEventListener('dsh-coach-contact-ready', event => {
    planStatus.hidden = true;
    context.textContent = `当前咨询对象：${event.detail}。可以继续提问，获得沟通建议。`;
  });
  let revision = 0;
  sidebarHost.addEventListener('dsh-coach-contact-error', event => {
    if (!activeActionId) return;
    context.textContent = event.detail || '计划会话打开失败，请重试。';
    planStatus.hidden = false;
    planRetry.hidden = false;
    planRetry.disabled = false;
  });
  const handledParams = new WeakSet();

  async function loadActionPlan(actionId, recreate, current) {
    if (!actionId || current !== revision) return;
    planRetry.hidden = true;
    planRetry.disabled = true;
    planStatus.hidden = false;
    context.textContent = '正在准备这条行动的详细计划…';
    try {
      const response = await fetch(`/api/romance/daily-actions/${encodeURIComponent(actionId)}/plan`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recreate })
      });
      const result = await response.json();
      if (current !== revision) return;
      if (!response.ok) {
        recreatePlan = result.code === 'plan_session_missing';
        planRetry.textContent = recreatePlan ? '重新创建计划' : '重试打开计划';
        context.textContent = result.error || '计划暂时无法打开，请重试。';
        planRetry.hidden = response.status === 404;
        return;
      }
      if (!result.contactName || !result.sessionId) throw new Error('计划会话返回不完整，请重试。');
      context.textContent = `关于${result.contactName}的行动计划。可以在同一会话中继续追问和调整。`;
      chat.openSession(result.contactName, result.sessionId, result.workspaceId);
    } catch (error) {
      if (current !== revision) return;
      recreatePlan = false;
      planRetry.textContent = '重试打开计划';
      context.textContent = error.message || '计划暂时无法打开，请重试。';
      planRetry.hidden = false;
    } finally {
      if (current === revision) planRetry.disabled = false;
    }
  }

  return {
    async show(params = {}) {
      chat.cancelPending();
      chat.show();
      const current = ++revision;
      activeActionId = String(params.actionId || '');
      planStatus.hidden = !activeActionId;
      planRetry.hidden = true;
      recreatePlan = false;
      if (activeActionId) { await loadActionPlan(activeActionId, false, current); return; }
      const question = questions[params.type] || '';
      const prepareDraft = () => {
        if (question && !handledParams.has(params)) {
          chat.setDraft(context.textContent + '\n请先按需查询相关联系人资料和聊天记录，再给出建议。');
          handledParams.add(params);
        }
      };
      context.textContent = question || '在这里提问、追问，获得回复建议与情感指导。';
      if (!params.relationshipId) { params.draft ? chat.setDraft(params.draft) : prepareDraft(); return; }
      try {
        const state = await api.romance.relationships.list();
        if (current !== revision) return;
        const relationship = state.relationships?.find(item => item.id === params.relationshipId);
        if (relationship) {
          chat.setContact(relationship.contactName);
          context.textContent = `关于${relationship.label || relationship.contactName}：${question || '可以在下方继续提问。'}`;
        }
        params.draft ? chat.setDraft(params.draft) : prepareDraft();
      } catch {
        if (current === revision) context.textContent = '关系信息暂时无法读取，你仍可在下方描述情况并提问。';
      }
    },
    hide() { revision++; activeActionId = ''; planRetry.hidden = true; chat.hide(); }
  };
}
