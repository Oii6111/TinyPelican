import { api } from '../api.mjs';
import { el, empty } from '../ui.mjs';

export function mount(container) {
  empty(container);
  container.className = 'view padless dsh-chat-view';

  const frame = el('iframe', { class: 'dsh-chat-frame', title: 'AI 情感大师对话', referrerpolicy: 'no-referrer', hidden: true });
  const title = el('strong', { text: '正在连接 AI 情感大师…' });
  const detail = el('p', { text: '首次启动可能需要一些时间，准备完成后自动显示对话。' });
  const retry = el('button', { class: 'btn', text: '重新连接', hidden: true, onclick: connect });
  const status = el('div', { class: 'dsh-chat-status', role: 'status', 'aria-live': 'polite' }, title, detail, retry);
  container.append(status, frame);
  const sidebar = document.getElementById('dsh-sidebar-host');

  let connecting = false;
  let initialized = false;
  let loadTimer = null;
  let pendingDraft = '';
  let visible = false;
  let pendingContact = '';
  let pendingSessionId = '';
  let pendingWorkspaceId = '';
  let selectingContact = false;

  async function applyContact() {
    const bridge = frame.contentWindow?.__TP_EMBED__;
    if (!visible || !pendingContact || selectingContact || !bridge?.selectCoachContact) return;
    const name = pendingContact;
    const sessionId = pendingSessionId;
    if (sessionId && !bridge.openCoachSession) return;
    selectingContact = true;
    try {
      if (await (sessionId ? bridge.openCoachSession(name, sessionId, pendingWorkspaceId) : bridge.selectCoachContact(name))) {
        if (pendingContact === name && pendingSessionId === sessionId) {
          pendingContact = '';
          pendingSessionId = '';
        }
      }
    } finally {
      selectingContact = false;
      if (pendingContact && (pendingContact !== name || pendingSessionId !== sessionId)) applyContact();
      else applyDraft();
    }
  }

  function applyDraft() {
    if (!visible || !pendingDraft || pendingContact || selectingContact) return;
    const result = frame.contentWindow?.__TP_EMBED__?.setCoachDraft?.(pendingDraft);
    if (result === 'applied' || result === 'occupied') pendingDraft = '';
  }

  sidebar?.addEventListener('dsh-coach-input-ready', applyDraft);
  sidebar?.addEventListener('dsh-coach-workspace-ready', applyContact);

  function failed(message) {
    clearTimeout(loadTimer);
    connecting = false;
    initialized = false;
    frame.hidden = true;
    status.hidden = false;
    title.textContent = '暂时无法打开 AI 情感大师';
    detail.textContent = message;
    retry.hidden = false;
    sidebar?.dispatchEvent(new CustomEvent('dsh-sidebar-error', { detail: message }));
  }

  sidebar?.addEventListener('dsh-sidebar-ready', () => {
    clearTimeout(loadTimer);
    connecting = false;
    initialized = true;
    status.hidden = true;
    frame.hidden = false;
    applyContact();
    applyDraft();
  });
  sidebar?.addEventListener('dsh-sidebar-disconnected', () => { initialized = false; });
  frame.addEventListener('load', () => {
    if (!connecting || !frame.getAttribute('src')) return;
    try {
      if (!frame.contentWindow.__TP_EMBED__) failed(frame.contentDocument.body.textContent.slice(0, 300) || '对话页面加载失败，请重试。');
    } catch { failed('对话页面来源不匹配，请重新连接。'); }
  });
  frame.addEventListener('error', () => failed('页面加载失败，请重新连接。'));

  async function connect() {
    if (connecting) return;
    connecting = true;
    status.hidden = false;
    retry.hidden = true;
    frame.hidden = true;
    title.textContent = '正在连接 AI 情感大师…';
    detail.textContent = '首次启动可能需要一些时间，准备完成后自动显示对话。';
    try {
      const connection = await api.agent.webui();
      const url = new URL(connection.url);
      if (url.origin !== location.origin || url.pathname !== '/dsh/') {
        throw new Error('DSH 返回的页面地址与当前应用不匹配。');
      }
      loadTimer = setTimeout(() => failed('对话页面加载超时，请重新连接。'), 60000);
      frame.setAttribute('src', url.href);
    } catch (error) {
      failed(error.message || '连接失败，请稍后重试。');
    }
  }

  return {
    connect() { if (!initialized) connect(); },
    show() {
      visible = true;
      if (!initialized) connect();
      else { applyContact(); applyDraft(); }
      api.unread.read().catch(() => {});
    },
    setDraft(text) { pendingDraft = text; applyDraft(); },
    setContact(name) { pendingContact = name; pendingSessionId = ''; applyContact(); },
    openSession(name, sessionId, workspaceId = '') { pendingDraft = ''; pendingContact = name; pendingSessionId = sessionId; pendingWorkspaceId = workspaceId; applyContact(); },
    cancelPending() { pendingDraft = ''; pendingContact = ''; pendingSessionId = ''; },
    hide() { visible = false; pendingDraft = ''; pendingContact = ''; pendingSessionId = ''; }
  };
}
