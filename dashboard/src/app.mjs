import { api } from './api.mjs';
import { el } from './ui.mjs';
import { mount as settings } from './views/settings.mjs';
import { mount as romanceHome } from './views/romance-home.mjs';
import { mount as romanceRelationships } from './views/romance-relationships.mjs';
import { mount as romanceCoach } from './views/romance-coach.mjs';
import { mount as chatImport } from './views/chat-import.mjs';
import { mount as dshPlugins } from './views/dsh-plugins.mjs';
import { mount as scheduleDashboard } from './views/proactive.mjs';

document.documentElement.classList.toggle('desktop-shell', /Windows/.test(navigator.userAgent) && /Electron\//.test(navigator.userAgent));
document.documentElement.classList.add('romance-edition');

const icons = {
  calendar: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4M17 3v4M3 10h18"/></svg>',
  heart: '<svg viewBox="0 0 24 24"><path d="M20.8 8.8c0 5.2-8.8 10.2-8.8 10.2S3.2 14 3.2 8.8A4.5 4.5 0 0 1 12 6.5a4.5 4.5 0 0 1 8.8 2.3Z"/></svg>',
  spark: '<svg viewBox="0 0 24 24"><path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3ZM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z"/></svg>',
  folder: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M12 10v6m-3-3 3 3 3-3"/></svg>',
  plugin: '<svg viewBox="0 0 24 24"><path d="M8 3v5m8-5v5M5 8h14m-2 0v4a5 5 0 0 1-10 0V8m5 9v4"/></svg>',
  memory: '<svg viewBox="0 0 24 24"><path d="M12 4a7.5 7.5 0 0 0-7.2 9.5L4 18l4.2-.8A7.5 7.5 0 1 0 12 4Z"/><circle cx="12" cy="11.5" r="2.2"/></svg>'
};
const nav = document.getElementById('nav');
const viewBox = document.getElementById('view');
const foot = document.getElementById('sidebar-foot');
const settingsBtn = document.getElementById('nav-settings');
const instances = {};
let currentId = null;
let settingsOpen = false;

const ctx = { openChatImport: params => show('chat-import', params), navigate: (id, params) => id === 'settings' ? openSettings(params) : show(id, params), closeSettings };
const routes = [
  { id: 'romance-home', label: '今天', group: '今天', icon: 'heart', mount: romanceHome },
  { id: 'schedule-dashboard', label: '日历与日程', group: '今天', icon: 'calendar', mount: scheduleDashboard },
  { id: 'romance-relationships', label: '我的关系', group: '关系工作台', icon: 'heart', mount: romanceRelationships },
  { id: 'romance-coach', label: 'AI 情感大师', group: '关系工作台', icon: 'spark', mount: romanceCoach },
  { id: 'chat-import', label: '聊天导入', group: '工具', icon: 'folder', mount: chatImport },
  { id: 'dsh-plugins', label: 'DSH 插件', group: '工具', icon: 'plugin', mount: dshPlugins }
];

function mountView(id, mount) {
  const section = el('section', { class: 'view', 'data-view': id, style: 'display:none;' });
  viewBox.append(section);
  try {
    instances[id] = mount(section, ctx);
  } catch (error) {
    section.append(el('div', { class: 'empty', text: '视图加载失败：' + error.message }));
    instances[id] = {};
  }
}

let lastGroup = '';
for (const route of routes) {
  if (route.group !== lastGroup) {
    nav.append(el('div', { class: 'nav-group-label', text: route.group }));
    lastGroup = route.group;
  }
  const button = el('button', { class: 'nav-item nav-standalone romance-primary-nav', 'data-view': route.id },
    el('span', { class: 'nav-icon', 'aria-hidden': 'true', html: icons[route.icon] }),
    el('span', { text: route.label }));
  button.onclick = () => show(route.id);
  nav.append(button);
  mountView(route.id, route.mount);
}

mountView('settings', settings);
settingsBtn.onclick = () => openSettings();

function openSettings(params) {
  const section = viewBox.querySelector('[data-view="settings"]');
  settingsOpen = true;
  section.style.display = '';
  settingsBtn.classList.add('active');
  settingsBtn.setAttribute('aria-expanded', 'true');
  instances.settings?.show?.(params);
}

function closeSettings() {
  if (!settingsOpen) return;
  settingsOpen = false;
  instances.settings?.hide?.();
  viewBox.querySelector('[data-view="settings"]').style.display = 'none';
  settingsBtn.classList.remove('active');
  settingsBtn.removeAttribute('aria-expanded');
}

function show(id, params) {
  if (id === 'contacts') id = 'romance-relationships';
  if (['chat', 'romance-reply', 'romance-review', 'channels'].includes(id)) {
    const type = id === 'romance-reply' ? 'reply' : id === 'romance-review' ? 'review' : undefined;
    params = { ...params, ...(type ? { type } : {}) };
    id = 'romance-coach';
  }
  if (!instances[id]) return;
  closeSettings();
  if (currentId) {
    instances[currentId]?.hide?.();
    viewBox.querySelector(`[data-view="${currentId}"]`).style.display = 'none';
  }
  currentId = id;
  for (const button of nav.querySelectorAll('.nav-item')) {
    const active = button.dataset.view === id;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  viewBox.querySelector(`[data-view="${id}"]`).style.display = '';
  instances[id]?.show?.(params);
}

show('romance-home');
(async () => {
  try {
    const health = await api.health();
    foot.textContent = '核心 v' + (health.version || '') + ' 在线';
    const { active } = await api.edition.get();
    document.querySelector('.brand-copy strong')?.replaceChildren(document.createTextNode(active?.brand?.title || '小鹈鹕'));
    document.querySelector('.brand-copy span')?.replaceChildren(document.createTextNode(active?.brand?.subtitle || '关系指导'));
  } catch {
    foot.textContent = '核心未连接';
  }
})();
