import { el } from '../ui.mjs';

export function mount(container, ctx) {
  container.classList.add('dsh-plugins-view');
  const host = el('div', { id: 'dsh-plugins-host' });
  const status = el('p', { role: 'status' });
  const retry = el('button', { class: 'btn', text: '重新连接', hidden: true, onclick: connect });
  const state = el('div', { class: 'source-page-result' }, status, retry);
  container.append(el('header', { class: 'source-page-heading' },
    el('h1', { text: 'DSH 插件' }),
    el('p', { text: '添加插件，查看已安装的插件并管理启用状态。' })), state, host);
  let visible = false;
  let timer;

  function failed(message) {
    clearTimeout(timer);
    state.hidden = false;
    status.textContent = message;
    retry.hidden = false;
  }

  function connect() {
    clearTimeout(timer);
    timer = setTimeout(() => failed('DSH 插件管理加载超时，请重试。'), 65000);
    state.hidden = false;
    retry.hidden = true;
    status.textContent = '正在连接 DSH 插件管理…';
    ctx.connectDsh?.();
    host.dispatchEvent(new Event('dsh-plugins-select'));
  }

  host.addEventListener('dsh-plugins-ready', () => {
    if (visible) host.dispatchEvent(new Event('dsh-plugins-select'));
  });
  host.addEventListener('dsh-plugins-opened', () => { clearTimeout(timer); if (visible) state.hidden = true; });
  host.addEventListener('dsh-plugins-disconnected', () => {
    if (visible) failed('DSH 插件管理连接已断开。');
  });

  const sidebar = document.getElementById('dsh-sidebar-host');
  sidebar?.addEventListener('dsh-sidebar-error', event => {
    if (!visible) return;
    failed(event.detail || '暂时无法连接 DSH。');
  });

  return {
    show() { visible = true; connect(); },
    hide() {
      visible = false;
      clearTimeout(timer);
      host.dispatchEvent(new Event('dsh-plugins-deselect'));
    }
  };
}
