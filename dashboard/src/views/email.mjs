import { api } from '../api.mjs';
import { el, empty, fmtTime, toast } from '../ui.mjs';

const UNSAFE_TAGS = 'script, iframe, frame, frameset, object, embed, form, input, button, textarea, select, option, link, meta, base, svg, math';
const URL_ATTRIBUTES = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'background']);
const CSP = "default-src 'none'; img-src http: https: data: cid:; style-src 'unsafe-inline'; font-src http: https: data:; media-src http: https: data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

function safeCss(value) {
  return String(value || '')
    .replace(/@import[\s\S]*?;/gi, '')
    .replace(/(?:expression|behavior|-moz-binding)\s*:[^;}]*/gi, '')
    .replace(/url\s*\(\s*(?:"|')?\s*(?:javascript|vbscript):[\s\S]*?\)/gi, 'url()');
}

function safeUrl(value) {
  const compact = String(value || '').replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  return !/^(?:javascript|vbscript|file):|^data:text\/html/.test(compact);
}

export function sanitizeEmailHtml(value) {
  const parsed = new DOMParser().parseFromString(String(value || ''), 'text/html');
  parsed.querySelectorAll(UNSAFE_TAGS).forEach((node) => node.remove());
  for (const node of parsed.querySelectorAll('*')) {
    for (const attribute of [...node.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc' || name === 'ping') {
        node.removeAttribute(attribute.name);
      } else if (URL_ATTRIBUTES.has(name) && !safeUrl(attribute.value)) {
        node.removeAttribute(attribute.name);
      } else if (name === 'style') {
        node.setAttribute(attribute.name, safeCss(attribute.value));
      }
    }
  }
  for (const style of parsed.querySelectorAll('style')) style.textContent = safeCss(style.textContent);

  const policy = parsed.createElement('meta');
  policy.setAttribute('http-equiv', 'Content-Security-Policy');
  policy.setAttribute('content', CSP);
  parsed.head.prepend(policy);
  const baseStyle = parsed.createElement('style');
  baseStyle.textContent = 'html,body{margin:0;background:#fff}body{padding:16px}img{max-width:100%;height:auto}table{max-width:100%}a{overflow-wrap:anywhere}';
  parsed.head.append(baseStyle);
  return '<!doctype html>' + parsed.documentElement.outerHTML;
}

function createEmailFrame(message) {
  const frame = el('iframe', {
    class: 'email-memory-frame',
    title: `邮件正文：${message.subject || '无主题'}`,
    sandbox: 'allow-same-origin',
    referrerpolicy: 'no-referrer',
    loading: 'lazy'
  });
  frame.addEventListener('load', () => {
    try {
      const root = frame.contentDocument?.documentElement;
      if (!root) return;
      frame.style.height = `${Math.min(900, Math.max(220, root.scrollHeight + 4))}px`;
    } catch {
      frame.style.height = '480px';
    }
  });
  frame.srcdoc = sanitizeEmailHtml(message.html);
  return frame;
}

function createEmailBody(message) {
  const text = String(message.text || message.body || message.snippet || '').trim();
  if (String(message.html || '').trim()) {
    const host = el('div', { class: 'email-memory-rich' });
    let loaded = false;
    host.load = () => {
      if (loaded) return;
      loaded = true;
      host.append(createEmailFrame(message));
    };
    return host;
  }
  return el('div', { class: 'email-memory-body', text: text || '（无正文）' });
}

function senderOf(message) {
  const value = message.from || message.sender || message.fromAddress || '未知发件人';
  return typeof value === 'object' ? (value.name || value.address || '未知发件人') : value;
}

const CATEGORY_LABEL = { important: '重要', ads: '广告', noise: '噪音', unknown: '待分类' };
const CATEGORY_CLASS = { important: 'info', ads: 'muted', noise: 'muted', unknown: 'warn' };
const CATEGORY_FILTERS = [['all', '全部'], ['important', '重要'], ['unknown', '待分类'], ['ads', '广告'], ['noise', '噪音']];

export function mountInbox(container, ctx) {
  container.className = `view${container.className ? ' ' + container.className : ''}`;
  const status = el('span', { class: 'badge warn', text: '读取状态中' });
  const list = el('div', { class: 'email-list' });
  let category = 'all';
  const filters = el('div', { class: 'email-filters', role: 'tablist', 'aria-label': '按分类筛选' },
    ...CATEGORY_FILTERS.map(([value, label]) => el('button', {
      type: 'button', class: 'chip' + (value === category ? ' active' : ''), 'data-category': value, text: label,
      onclick: () => { category = value; filters.querySelectorAll('.chip').forEach((chip) => chip.classList.toggle('active', chip.getAttribute('data-category') === value)); load(); }
    })));
  const important = el('input', { type: 'checkbox', id: 'email-important-only' });
  const loadButton = el('button', { class: 'btn btn-ghost btn-sm', text: '刷新' });
  const syncButton = el('button', { class: 'btn btn-ghost btn-sm', text: '立即同步' });
  const testButton = el('button', { class: 'btn btn-ghost btn-sm', text: '测试连接' });
  loadButton.onclick = load; syncButton.onclick = sync; testButton.onclick = test; important.onchange = load;
  container.append(el('div', { class: 'card email-inbox-card' },
    el('div', { class: 'email-inbox-head' },
      el('div', {}, el('h2', { text: '收件箱' }), el('div', { class: 'desc', text: '未知分类会交给 Agent 再读一遍。' })),
      el('div', { class: 'email-inbox-head-actions' }, status,
        el('button', { class: 'btn btn-primary btn-sm', text: '新邮件', onclick: () => ctx.navigate('email-compose') }))),
    el('div', { class: 'email-toolbar' },
      filters,
      el('div', { class: 'email-toolbar-right' },
        el('label', { class: 'inline-check', for: 'email-important-only' }, important, el('span', { text: '只看重要邮件' })),
        loadButton, syncButton, testButton)),
    list));

  async function load() {
    status.textContent = '加载中'; status.className = 'badge warn'; empty(list);
    try {
      const result = await api.email.messages({ limit: 50, ...(important.checked ? { important: true } : {}) });
      let messages = Array.isArray(result) ? result : (result?.messages || result?.items || []);
      if (category !== 'all') messages = messages.filter((message) => String(message.category || message.analysis?.category || 'unknown') === category);
      if (!messages.length) { status.textContent = important.checked ? '暂无重要邮件' : '暂无邮件'; list.append(el('div', { class: 'empty', text: '还没有符合条件的邮件。' })); return; }
      status.textContent = `${messages.length} 封邮件`; status.className = 'badge info';
      for (const message of messages) {
        const cat = String(message.category || message.analysis?.category || 'unknown');
        const categoryClass = CATEGORY_CLASS[cat] || 'warn';
        const categoryLabel = CATEGORY_LABEL[cat] || cat;
        const body = createEmailBody(message);
        const item = el('details', { class: 'email-item' },
          el('summary', { class: 'email-item-summary' },
            el('span', { class: `badge ${categoryClass}`, text: categoryLabel }),
            el('div', { class: 'email-item-head' },
              el('strong', { class: 'email-item-subject', text: message.subject || '无主题' }),
              el('span', { class: 'email-item-from', text: senderOf(message) }),
              message.summary ? el('span', { class: 'email-item-summary-text', text: message.summary }) : null),
            el('time', { class: 'email-item-time', text: fmtTime(message.date || message.receivedAt || message.ts) })),
          el('div', { class: 'email-item-detail' },
            body,
            message.contact ? el('div', { class: 'meta', text: `联系人：${message.contact}` }) : null,
            message.attachments?.length ? el('div', { class: 'meta', text: `附件：${message.attachments.map((x) => x.filename || x.name || x).join(', ')}` }) : null));
        item.addEventListener('toggle', () => { if (item.open) body.load?.(); });
        list.append(item);
      }
    } catch (error) { status.textContent = '加载失败'; list.append(el('div', { class: 'empty', text: `邮件加载失败：${error.message}` })); }
  }
  async function sync() { syncButton.disabled = true; try { await api.email.sync(); await load(); toast('邮件同步已开始'); } catch (error) { toast(`同步失败：${error.message}`, false); } finally { syncButton.disabled = false; } }
  async function test() { testButton.disabled = true; try { const result = await api.email.test(); if (result?.ok === false || result?.imap?.ok === false || result?.smtp?.ok === false) throw new Error(result.error || result.message || '连接失败'); toast('邮件连接测试成功'); } catch (error) { toast(`连接测试失败：${error.message}`, false); } finally { testButton.disabled = false; } }
  return { show: load, hide() {} };
}

export function mountCompose(container, ctx) {
  container.className = `view${container.className ? ' ' + container.className : ''}`;
  const status = el('span', { class: 'muted', role: 'status' });
  const to = el('input', { class: 'input', type: 'email', placeholder: '例如：friend@example.com' });
  const cc = el('input', { class: 'input', type: 'text', placeholder: '抄送，可选' });
  const subject = el('input', { class: 'input', placeholder: '写一个主题' });
  const text = el('textarea', { class: 'input email-compose-textarea', rows: 12, placeholder: '纯文本正文' });
  const html = el('textarea', { class: 'input email-compose-textarea', rows: 6, placeholder: '如果需要带格式的正文，可以在这里粘贴 HTML（可选）' });
  const send = el('button', { class: 'btn btn-primary', text: '发送邮件' });
  container.append(el('div', { class: 'card email-compose-card' },
    el('div', { class: 'email-compose-head' },
      el('button', { class: 'btn btn-ghost btn-sm', text: '← 返回收件箱', onclick: () => ctx.navigate('email-inbox') })),
    el('h2', { text: '新邮件' }), el('div', { class: 'desc', text: '只在你点击发送后发出，不会自动回复或群发。' }),
    el('div', { class: 'email-compose-grid' },
      el('div', { class: 'field' }, el('label', { text: '收件人' }), to),
      el('div', { class: 'field' }, el('label', { text: '抄送' }), cc)),
    el('div', { class: 'field' }, el('label', { text: '主题' }), subject),
    el('div', { class: 'field' }, el('label', { text: '正文' }), text),
    el('details', { class: 'email-compose-html' }, el('summary', { text: 'HTML 正文（可选）' }), html),
    el('div', { class: 'email-compose-footer' }, send, status)));
  send.onclick = async () => {
    if (!to.value.trim() || !subject.value.trim() || (!text.value.trim() && !html.value.trim())) { status.textContent = '请填写收件人、主题和正文。'; return; }
    send.disabled = true; status.textContent = '发送中…';
    try { const result = await api.email.send({ to: to.value.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean), cc: cc.value.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean), subject: subject.value.trim(), text: text.value, html: html.value.trim() }); if (result?.ok === false) throw new Error(result.error || result.message || '发送失败'); status.textContent = '邮件已发送'; to.value = ''; cc.value = ''; subject.value = ''; text.value = ''; html.value = ''; }
    catch (error) { status.textContent = `发送失败：${error.message}`; } finally { send.disabled = false; }
  };
  return { show() {}, hide() {} };
}

export function mount(container, ctx = {}) {
  container.className = 'view email-page';
  empty(container);
  const tabs = el('nav', { class: 'email-tabs', 'aria-label': '邮件页面' });
  const inboxPane = el('section', { class: 'email-pane', 'data-email-pane': 'inbox' });
  const composePane = el('section', { class: 'email-pane', 'data-email-pane': 'compose', hidden: true });
  const wrapper = el('div', { class: 'email-page-content' }, tabs, inboxPane, composePane);
  container.append(wrapper);

  let active = 'inbox';
  let inboxView;
  let composeView;
  const localCtx = {
    ...ctx,
    navigate(id, params) {
      if (id === 'email-inbox') return activate('inbox');
      if (id === 'email-compose') return activate('compose');
      return ctx.navigate?.(id, params);
    }
  };

  function activate(next, { load = true } = {}) {
    active = next === 'compose' ? 'compose' : 'inbox';
    const inboxActive = active === 'inbox';
    inboxPane.hidden = !inboxActive;
    composePane.hidden = inboxActive;
    tabs.querySelectorAll('.email-tab').forEach((tab) => {
      const selected = tab.getAttribute('data-email-tab') === active;
      tab.classList.toggle('active', selected);
      tab.setAttribute('aria-selected', String(selected));
    });
    if (load) {
      if (inboxActive) inboxView?.show?.();
      else composeView?.show?.();
    }
  }

  for (const [id, label] of [['inbox', '收件箱'], ['compose', '新邮件']]) {
    tabs.append(el('button', {
      class: 'email-tab' + (id === active ? ' active' : ''),
      type: 'button',
      'data-email-tab': id,
      'aria-selected': id === active,
      text: label,
      onclick: () => activate(id)
    }));
  }
  inboxView = mountInbox(inboxPane, localCtx);
  composeView = mountCompose(composePane, localCtx);
  activate('inbox');

  return {
    show(params = {}) { activate(params.tab === 'compose' ? 'compose' : 'inbox'); },
    hide() { inboxView?.hide?.(); composeView?.hide?.(); }
  };
}
