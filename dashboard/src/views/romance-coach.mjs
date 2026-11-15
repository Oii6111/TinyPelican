import { api } from '../api.mjs';
import { el } from '../ui.mjs';
import { mount as nativeChat } from './chat.mjs';

const questions = {
  reply: '请结合最近的聊天，帮我想想下一句怎么回复，给我几个自然的说法。',
  analysis: '请结合聊天帮我理解对方的感受，区分已知事实与猜测。',
  review: '请复盘最近的沟通，看看哪些地方可以调整，下一步可以怎么做。',
  schedule: '请结合我们的关系与已有安排，帮我计划下一次见面。'
};

export function mount(container) {
  container.className = 'view padless romance-native-coach';
  const context = el('p', { class: 'romance-native-context', text: '在这里提问、追问，获得回复建议与关系指导。' });
  const sidebarHost = el('div', { id: 'dsh-sidebar-host' });
  const chatHost = el('div');
  container.append(el('header', { class: 'romance-native-header' },
    el('h1', { text: 'AI 教练' }), context),
  el('div', { class: 'romance-native-workspace' },
    el('aside', { class: 'romance-native-sessions', 'aria-label': '教练会话' }, sidebarHost), chatHost));
  const chat = nativeChat(chatHost);
  sidebarHost.addEventListener('dsh-coach-contact-ready', event => {
    context.textContent = `当前咨询对象：${event.detail}。可以继续提问，获得沟通建议。`;
  });
  let revision = 0;
  const handledParams = new WeakSet();

  return {
    async show(params = {}) {
      chat.show();
      const current = ++revision;
      const question = questions[params.type] || '';
      const prepareDraft = () => {
        if (question && !handledParams.has(params)) {
          chat.setDraft(context.textContent + '\n请先按需查询相关联系人资料和聊天记录，再给出建议。');
          handledParams.add(params);
        }
      };
      context.textContent = question || '在这里提问、追问，获得回复建议与关系指导。';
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
    hide() { revision++; chat.hide(); }
  };
}
