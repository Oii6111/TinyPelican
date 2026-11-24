import { api } from '../api.mjs';
import { el, fmtTime, toast } from '../ui.mjs';
import { mount as mountContact } from './contacts.mjs';
import { contactIcon } from '../components/contact-visuals.mjs';

export function mount(container, ctx) {
  container.className = 'view padless relationship-workspace';
  let state = { relationships: [], primaryId: '' };
  let contacts = [];
  let groups = [];
  let mode = 'contact';   // 'contact' 联系人 / 'group' 群聊：群不是人，列表和详情都分开
  let selected = '';
  let tab = 'overview';
  let visible = false;
  let revision = 0;
  let detailRevision = 0;
  let detailView;
  let modal;
  const search = el('input', { class: 'input', placeholder: '搜索姓名、备注或关系', 'aria-label': '搜索联系人', oninput: renderList });
  const modeNav = el('nav', { class: 'relationship-modes', 'aria-label': '切换联系人与群聊' });
  const list = el('div', { class: 'relationship-list', 'aria-label': '对象列表' });
  const heading = el('header', { class: 'relationship-heading' });
  const tabs = el('nav', { class: 'relationship-tabs', 'aria-label': '详情' });
  const overview = el('div', { class: 'relationship-overview' });
  const detail = el('div', { hidden: true });
  container.append(el('aside', { class: 'relationship-sidebar' },
    el('div', { class: 'relationship-sidebar-head' }, el('h1', { text: '我的关系' }),
      el('button', { class: 'btn btn-primary btn-sm', text: '添加关系', onclick: () => openEditor() })), modeNav, search, list),
  el('section', { class: 'relationship-main' }, heading, tabs, overview, detail));

  const card = (label, value, note) => el('article', { class: 'relationship-stat' },
    el('span', { text: label }), el('strong', { text: value }), el('small', { text: note }));

  const relationshipFor = name => state.relationships.find(item => item.contactName === name && item.id === state.primaryId)
    || state.relationships.find(item => item.contactName === name);
  const displayName = contact => relationshipFor(contact.name)?.label || contact.remark || contact.name;
  const selectedGroup = () => (mode === 'group' ? groups.find(item => item.name === selected) || null : null);
  const selectedContact = () => (mode === 'group' ? null : contacts.find(item => item.name === selected) || null);

  function renderModes() {
    const items = [['contact', '联系人', contacts.filter(item => item.kind !== 'group' && item.kind !== 'member').length],
      ['group', '群聊', groups.length]];
    modeNav.replaceChildren(...items.map(([id, label, count]) => el('button', {
      class: 'relationship-mode' + (mode === id ? ' active' : ''),
      'aria-pressed': String(mode === id),
      onclick: () => {
        if (mode === id) return;
        mode = id;
        revision++;
        // 切分区以后直接落到第一个对象上，不然右边只剩空欢迎页
        const pool = id === 'group' ? groups : contacts.filter(item => item.kind !== 'group' && item.kind !== 'member');
        selected = pool[0]?.name || '';
        tab = 'overview';
        renderModes();
        renderList();
        renderDetail();
      }
    }, el('span', { text: label }), el('small', { text: String(count) }))));
  }

  function renderList() {
    const query = search.value.trim().toLocaleLowerCase();
    if (mode === 'group') {
      const filtered = groups.filter(group => [group.name, group.remark]
        .some(value => String(value || '').toLocaleLowerCase().includes(query)));
      list.replaceChildren(...filtered.map(group => el('button', {
        class: 'relationship-person' + (selected === group.name ? ' active' : ''),
        'aria-pressed': String(selected === group.name),
        onclick: () => { revision++; selected = group.name; tab = 'overview'; renderList(); renderDetail(); }
      },
      el('span', { class: 'relationship-person-copy' },
        // 截图读到的真群名在 remark 里；name 是按发言人拼出来的身份名
        el('strong', { text: group.remark || group.name }),
        el('small', { text: `${group.memberCount} 人 · ${group.lastMessageAt ? fmtTime(group.lastMessageAt) : '暂无聊天'}` })),
      el('span', { class: 'relationship-message-count', text: String(group.messages || 0), title: '已导入消息' }))));
      if (!filtered.length) list.append(el('p', { class: 'empty', text: query ? '没有匹配的群聊' : '还没有群聊。复制一段群聊记录后会出现在这里。' }));
      return;
    }
    const people = contacts.filter(contact => contact.kind !== 'group' && contact.kind !== 'member');
    const filtered = people.filter(contact => [contact.name, contact.remark, relationshipFor(contact.name)?.label]
      .some(value => String(value || '').toLocaleLowerCase().includes(query)));
    list.replaceChildren(...filtered.map(contact => {
      const relationship = relationshipFor(contact.name);
      return el('button', { class: 'relationship-person' + (selected === contact.name ? ' active' : ''), 'aria-pressed': String(selected === contact.name), onclick: () => {
        revision++;
        selected = contact.name;
        tab = 'overview';
        renderList();
        renderDetail();
      } },
      el('span', { class: 'relationship-person-copy' }, el('strong', { text: displayName(contact) }),
        el('small', { text: relationship ? [relationship.stage, relationship.id === state.primaryId ? '重点关注' : ''].filter(Boolean).join(' · ') : '尚未建立关系档案' })),
      el('span', { class: 'relationship-message-count', text: String(contact.messages || 0), title: '已导入消息' }));
    }));
    if (!filtered.length) list.append(el('p', { class: 'empty', text: query ? '没有匹配的联系人' : '还没有联系人，添加关系或从「聊天导入」添加记录。' }));
  }

  function renderTabs() {
    tabs.replaceChildren(...[['overview', '看板'], ['profile', '画像'], ['history', '聊天记录']].map(([id, label]) =>
      el('button', { class: 'relationship-tab' + (tab === id ? ' active' : ''), 'aria-current': tab === id ? 'page' : null, text: label, onclick: () => { tab = id; renderDetail(); } })));
  }

  function renderHeading(contact) {
    const relationship = relationshipFor(contact.name);
    const name = displayName(contact);
    const meta = [relationship?.type, relationship?.stage, contact.name !== name ? contact.name : '', `${contact.messages || 0} 条消息`].filter(Boolean).join(' · ');
    const star = el('button', { class: 'relationship-header-icon' + (contact.important ? ' on' : ''), title: '特别关心', 'aria-label': '特别关心', 'aria-pressed': String(!!contact.important), onclick: async () => {
      star.disabled = true;
      try {
        const important = !contact.important;
        await api.contacts.setImportant(contact.name, important);
        contact.important = important;
        if (selected === contact.name && visible) renderHeading(contact);
      } catch (error) { toast(error.message, false); }
      finally { star.disabled = false; }
    } }, contactIcon('star'));
    const find = el('button', { class: 'relationship-header-icon', title: '搜索聊天记录', 'aria-label': '搜索聊天记录', onclick: async () => {
      tab = 'history';
      await renderDetail();
      if (selected === contact.name && tab === 'history' && visible) detailView?.focusSearch();
    } }, contactIcon('search'));
    heading.replaceChildren(el('div', { class: 'relationship-heading-copy' }, el('h2', { text: name, title: contact.name }), el('p', { text: meta, title: meta })),
      el('div', { class: 'relationship-header-actions' }, star, find,
        el('button', { class: 'btn btn-sm', text: relationship ? '编辑关系' : '建立关系档案', onclick: () => openEditor(relationship, contact.name) })));
  }

  function renderWelcome() {
    heading.replaceChildren();
    tabs.replaceChildren();
    detail.hidden = true;
    overview.hidden = false;
    overview.replaceChildren(el('div', { class: 'relationship-welcome' },
      el('h2', { text: mode === 'group' ? '群聊是认识人的地方' : '把每一段关系放在心上' }),
      el('p', { text: mode === 'group'
        ? '从左侧选择群聊，看看成员和他们最近聊了什么。点开某个成员，才是他的关系档案。'
        : '从左侧选择联系人，了解现状、查看画像和回顾聊天。' }),
      el('button', { class: 'btn', text: '导入聊天', onclick: () => ctx.navigate('chat-import') })));
  }

  // 群没有「画像」，也没有「关系档案」：它不是一个有人格的对象，也不进情感大师的联系人备选。
  // 这里只给成员、群里的对话和「谁还没加为联系人」。
  function renderGroupHeading(group) {
    // 标题用截图读到的真群名（remark），身份名（发言人拼出来的那个）退到副行
    const title = group.remark || group.name;
    const meta = [group.remark && group.remark !== group.name ? group.name : '',
      `${group.memberCount} 人`, `${group.messages || 0} 条消息`].filter(Boolean).join(' · ');
    heading.replaceChildren(
      el('div', { class: 'relationship-heading-copy' }, el('h2', { text: title, title }), el('p', { text: meta, title: meta })));
    tabs.replaceChildren();
  }

  async function renderGroupOverview(group, current) {
    overview.hidden = false;
    detail.hidden = true;
    overview.replaceChildren(el('p', { role: 'status', text: '正在读取群聊…' }));
    try {
      const data = await api.romance.groups.get(group.name);
      if (!visible || current !== detailRevision) return;
      const members = data.members || [];
      const messages = data.recentMessages || [];
      const added = members.filter(member => member.kind === 'contact').length;
      overview.replaceChildren(
        el('div', { class: 'relationship-stats' },
          card('群成员', `${members.length} 人`, '从群聊记录里识别到的发言人'),
          card('消息积累', `${data.messages || 0} 条`, '已导入的群消息'),
          card('最近活跃', messages.length ? fmtTime(messages.at(-1).ts) : '暂无记录', '以已导入的聊天为准'),
          card('已加为联系人', `${added} 人`, added ? '点开就是他的关系档案' : '点一下才加，群里的陌生人不会自己进联系人')),
        el('div', { class: 'relationship-board-grid' },
          el('article', { class: 'relationship-board-card' },
            el('h3', { text: '群成员' }),
            el('p', { text: '点开就是那个人的档案。他在群里的发言会作为「对别人怎么说」的依据进入画像，不会算作和你的私聊。' }),
            el('div', { class: 'relationship-members' }, ...members.map(member => {
              const added = member.kind === 'contact';
              return el('button', {
                class: 'relationship-member' + (added ? '' : ' is-pending'),
                title: added ? '打开这个人的档案' : '只在群里见过，还没加为联系人',
                onclick: async () => {
                  if (added) {
                    mode = 'contact';
                    revision++;
                    selected = member.name;
                    tab = 'overview';
                    renderModes();
                    renderList();
                    renderDetail();
                    return;
                  }
                  // 群里的陌生人：不自动建联系人，等用户点了才加
                  try {
                    await api.romance.groups.addMember(group.name, member.name);
                    await load({});
                    toast('已加为联系人');
                  } catch (error) {
                    toast(error.message, false);
                  }
                }
              },
              el('strong', { text: member.displayName || member.name }),
              el('small', { text: added ? (member.displayName && member.displayName !== member.name ? member.name : '查看档案') : '未添加 · 点一下加入' }));
            })),
            !members.length ? el('p', { text: '还没有识别到发言人。' }) : null),
          el('article', { class: 'relationship-board-card' },
            el('h3', { text: '群里的最近对话' }),
            ...messages.slice(-8).map(message => el('div', { class: 'relationship-message-preview' },
              el('small', { text: `${message.name || message.sender || ''} · ${fmtTime(message.ts)}` }),
              el('p', { text: message.content || `[${message.type || '附件'}]` }))),
            !messages.length ? el('p', { text: '暂时没有群消息。' }) : null)));
    } catch (error) {
      if (visible && current === detailRevision) {
        overview.replaceChildren(el('p', { role: 'alert', text: '读取失败：' + error.message }),
          el('button', { class: 'btn', text: '重试', onclick: renderDetail }));
      }
    }
  }

  async function renderDetail() {
    const current = ++detailRevision;
    detailView?.hide();
    overview.hidden = tab !== 'overview';
    detail.hidden = tab === 'overview';
    if (mode === 'group') {
      const group = selectedGroup();
      if (!group) return renderWelcome();
      renderGroupHeading(group);
      return renderGroupOverview(group, current);
    }
    const contact = selectedContact();
    if (!contact) return renderWelcome();
    const relationship = relationshipFor(selected);
    renderHeading(contact);
    renderTabs();
    if (tab !== 'overview') {
      if (!detailView) detailView = mountContact(detail, ctx, {
        embedded: true,
        onChange: () => { tab = 'overview'; load(); },
        onContactLoaded: fullContact => {
          const cached = contacts.find(item => item.name === fullContact.name);
          if (cached) Object.assign(cached, fullContact);
          if (visible && selected === fullContact.name) { renderHeading(fullContact); renderList(); }
        }
      });
      detail.hidden = false;
      await detailView.show({ contactName: selected, tab });
      return;
    }
    overview.replaceChildren(el('p', { role: 'status', text: '正在读取关系近况…' }));
    try {
      const [fullContact, history] = await Promise.all([api.contacts.get(selected), api.contacts.messages(selected, '', 6)]);
      if (!visible || current !== detailRevision) return;
      Object.assign(contact, fullContact);
      renderHeading(contact);
      const messages = history.messages || [];
      const latest = messages.at(-1);
      const coach = type => {
        if (relationship) ctx.navigate('romance-coach', { relationshipId: relationship.id, type });
        else openEditor(null, contact.name);
      };
      overview.replaceChildren(
        el('div', { class: 'relationship-stats' },
          card('当前阶段', relationship?.stage || '待记录', '由你记录和更新'),
          card('关系状态', relationship?.status || '待记录', '你的观察与感受'),
          card('最近聊天', latest ? fmtTime(latest.ts) : '暂无记录', '以已导入的聊天为准'),
          card('聊天积累', `${fullContact.messages || 0} 条`, '已导入的消息')),
        el('div', { class: 'relationship-board-grid' },
          el('article', { class: 'relationship-board-card' }, el('h3', { text: '我们现在的方向' }), el('p', { class: 'relationship-goal', text: relationship?.goal || '写下一个具体的小目标，让下一次沟通更有方向。' }),
            el('h4', { text: '相处备忘' }), el('p', { text: relationship?.note || '记录值得记住的感受、边界或下一次想聊的事。' }),
            el('div', { class: 'relationship-actions' }, el('button', { class: 'btn', text: '更新目标与备注', onclick: () => openEditor(relationship, contact.name) }),
              relationship ? el('button', { class: 'btn btn-ghost', disabled: relationship.id === state.primaryId, text: relationship.id === state.primaryId ? '当前重点关注' : '设为重点关注', onclick: async event => {
                event.currentTarget.disabled = true;
                try { await api.romance.relationships.setPrimary(relationship.id); await load({ contactName: contact.name }); }
                catch (error) { toast(error.message, false); event.currentTarget.disabled = false; }
              } }) : null)),
          el('article', { class: 'relationship-board-card' }, el('h3', { text: '接下来，聊聊什么？' }), el('p', { text: '带着这段关系的背景，向 AI 情感大师寻求具体建议。' }),
            ...[['reply', '帮我想想怎么回复'], ['analysis', '理解彼此的感受'], ['review', '复盘最近的聊天']].map(([type, label]) => el('button', { class: 'relationship-coach-link', text: label + ' →', onclick: () => coach(type) })))),
        el('article', { class: 'relationship-board-card' }, el('div', { class: 'relationship-section-heading' }, el('h3', { text: '最近的对话' }), el('button', { class: 'btn btn-ghost btn-sm', text: '查看全部聊天', onclick: () => { tab = 'history'; renderDetail(); } })),
          ...messages.slice(-3).map(message => el('div', { class: 'relationship-message-preview' }, el('small', { text: `${message.name || message.sender || contact.name} · ${fmtTime(message.ts)}` }), el('p', { text: message.content || `[${message.type || '附件'}]` }))),
          !messages.length ? el('p', { text: '暂时没有聊天记录，导入后会显示在这里。' }) : null));
    } catch (error) {
      if (visible && current === detailRevision) overview.replaceChildren(el('p', { role: 'alert', text: '读取失败：' + error.message }), el('button', { class: 'btn', text: '重试', onclick: renderDetail }));
    }
  }

  function openEditor(item, contactName = '') {
    modal?.remove();
    const field = (label, input) => el('label', { class: 'romance-field' }, el('span', { text: label }), input);
    const name = el('select', { class: 'select', disabled: !!item, 'aria-label': '关联对象' },
      ...contacts.filter(contact => contact.kind !== 'group' && contact.kind !== 'member').map(contact => el('option', { value: contact.name, text: contact.remark || contact.name })),
      el('option', { value: '__new__', text: '＋ 新建联系人' }));
    name.value = item?.contactName || contactName || contacts.filter(contact => contact.kind !== 'group' && contact.kind !== 'member')[0]?.name || '__new__';
    if (item) name.value = item.contactName;
    else if (contactName && ![...name.options].some(option => option.value === contactName)) name.value = '__new__';
    const newName = el('input', { class: 'input', placeholder: '新联系人姓名', hidden: name.value !== '__new__' });
    name.onchange = () => { newName.hidden = name.value !== '__new__'; };
    const label = el('input', { class: 'input', value: item?.label || '' });
    const choice = (values, value) => {
      const select = el('select', { class: 'select' }, ...[...new Set([value, ...values].filter(Boolean))].map(text => el('option', { value: text, text })));
      select.value = value || values[0];
      return select;
    };
    const type = choice(['恋人', '正在追求的人', '想要了解', '伴侣'], item?.type);
    const stage = choice(['了解中', '暧昧期', '稳定相处', '需要修复'], item?.stage);
    const status = el('input', { class: 'input', value: item?.status || '', placeholder: '例如：沟通顺畅、想多了解彼此' });
    const goal = el('textarea', { class: 'textarea', rows: 3, text: item?.goal || '' });
    const note = el('textarea', { class: 'textarea', rows: 3, text: item?.note || '' });
    const error = el('p', { role: 'alert' });
    const close = () => { modal?.remove(); modal = null; };
    const save = el('button', { class: 'btn btn-primary', text: '保存', onclick: async () => {
      if (name.value === '__new__' && !newName.value.trim()) { error.textContent = '请填写联系人姓名'; return; }
      save.disabled = true;
      const existing = item || relationshipFor(name.value === '__new__' ? newName.value.trim() : name.value);
      if (existing && !item) { error.textContent = '这个联系人已有关系档案，请选择该联系人后点击“编辑关系”。'; save.disabled = false; return; }
      const payload = { contactName: name.value === '__new__' ? '' : name.value, newContactName: name.value === '__new__' ? newName.value.trim() : '', label: label.value.trim(), type: type.value, stage: stage.value, status: status.value.trim(), goal: goal.value.trim(), note: note.value.trim() };
      try {
        const result = existing ? await api.romance.relationships.update(existing.id, payload) : await api.romance.relationships.create(payload);
        close();
        tab = 'overview';
        await load({ contactName: result.relationship?.contactName || payload.contactName || payload.newContactName });
        toast('关系档案已保存');
      } catch (failure) { error.textContent = failure.message; }
      finally { save.disabled = false; }
    } });
    modal = el('div', { class: 'romance-modal' }, el('div', { class: 'romance-modal-card relationship-editor', role: 'dialog', 'aria-modal': 'true', 'aria-label': item ? '编辑关系' : '添加关系' },
      el('h2', { text: item ? '编辑关系' : '添加关系' }), field('联系人', name), newName, field('关系称呼', label), field('关系类型', type), field('当前阶段', stage), field('当前状态', status), field('近期目标', goal), field('相处备忘', note), error,
      el('div', { class: 'romance-modal-actions' }, el('button', { class: 'btn btn-ghost', text: '取消', onclick: close }), save)));
    modal.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
    document.body.append(modal);
    label.focus();
  }

  async function load(params = {}) {
    const current = ++revision;
    try {
      const [nextState, nextContacts, nextGroups] = await Promise.all([
        api.romance.relationships.list(), api.contacts.list(), api.romance.groups.list()
      ]);
      if (!visible || current !== revision) return;
      state = nextState;
      contacts = nextContacts;
      groups = nextGroups.groups || [];
      const people = contacts.filter(contact => contact.kind !== 'group' && contact.kind !== 'member');
      const requested = params.contactName || state.relationships.find(item => item.id === params.relationshipId)?.contactName;
      const known = name => !!name && (people.some(item => item.name === name) || groups.some(item => item.name === name));
      // 记住上次选中的对象；换了模式也能对上，对不上就退回第一个
      const remembered = known(selected) ? selected : '';
      const picked = [requested, remembered,
        state.relationships.find(item => item.id === state.primaryId)?.contactName,
        people[0]?.name].find(known) || '';
      if (picked) {
        const isGroup = groups.some(item => item.name === picked) && !people.some(item => item.name === picked);
        mode = isGroup ? 'group' : 'contact';
        selected = picked;
      } else {
        selected = '';
      }
      if (params.tab) tab = ['overview', 'profile', 'history'].includes(params.tab) ? params.tab : 'overview';
      renderModes();
      renderList();
      await renderDetail();
    } catch (error) {
      if (visible && current === revision) {
        overview.hidden = false;
        detail.hidden = true;
        overview.replaceChildren(el('p', { role: 'alert', text: '无法读取联系人：' + error.message }), el('button', { class: 'btn', text: '重试', onclick: () => load(params) }));
      }
    }
  }
  return {
    show(params = {}) { visible = true; return load(params); },
    hide() { visible = false; revision++; detailRevision++; detailView?.hide(); modal?.remove(); modal = null; }
  };
}
