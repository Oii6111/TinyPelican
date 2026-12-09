import { api } from '../api.mjs';
import { el, empty } from '../ui.mjs';
import { displayLabel, displayName } from '../display-name.mjs';

export function mount(container) {
  empty(container);
  container.className = 'view';
  const sel = el('select', { class: 'select' });
  const search = el('input', { class: 'input', placeholder: '搜索关键词…' });
  const list = el('div');
  // name -> { name, remark }：下拉框的 value 只存身份键，弹窗文案要用回来查显示名。
  const contactByKey = new Map();
  const clearBtn = el('button', { class: 'btn btn-danger btn-sm', text: '清空该联系人记录', onclick: clearSelected });
  container.append(
    el('div', { class: 'card' },
      el('h2', { text: '聊天记录查看器' }),
      el('div', { class: 'desc', text: '按时间线查看与某位联系人的完整对话，支持关键词检索；导出功能后续版本接入。' }),
      el('div', { class: 'row', style: 'margin-bottom:14px;align-items:center;' },
        el('div', { class: 'field', style: 'margin:0;' }, sel),
        el('div', { class: 'field', style: 'margin:0;flex:1;' }, search),
        clearBtn
      ),
      list
    )
  );

  async function clearSelected() {
    // sel.value 是身份键（name），API 入参必须用它，不能换成备注。
    const name = sel.value;
    if (!name) {
      alert('请先选择联系人');
      return;
    }
    // 弹窗给人看：用备注优先的显示名，拿不到再退回身份名。
    if (!confirm('确定清空「' + displayName(contactByKey.get(name) || { name }) + '」的全部聊天记录？档案和画像会保留。')) return;
    try {
      await api.contacts.clearMessages(name);
      render();
    } catch (e) {
      alert('清空失败：' + e.message);
    }
  }

  async function loadContacts() {
    let items = [];
    try { items = await api.contacts.list(); } catch {}
    empty(sel);
    contactByKey.clear();
    sel.append(el('option', { value: '', text: '选择联系人…' }));
    for (const c of items) {
      contactByKey.set(c.name, c);
      // value 必须是身份键 name；给人看的文字备注优先（有备注时带上昵称，便于对照）。
      sel.append(el('option', { value: c.name, text: displayLabel(c, { withName: true }) }));
    }
  }

  async function render() {
    const name = sel.value;
    const kw = search.value.trim();
    empty(list);
    if (!name) {
      if (!kw) {
        list.append(el('div', { class: 'empty', text: '输入关键词可搜索全部联系人，或先选择联系人查看完整记录' }));
        return;
      }
      const results = await api.search(kw).catch(() => []);
      if (!results.length) {
        list.append(el('div', { class: 'empty', text: '没有匹配的消息' }));
        return;
      }
      for (const r of results) {
        const row = el('div', { class: 'msg', style: 'cursor:pointer;' },
          el('span', { class: 't', text: r.ts || '' }),
          // r.contact 是身份键；标题用备注优先的显示名，发言人是消息里的昵称。
          el('span', {}, el('b', { text: displayName({ name: r.contact, remark: r.remark }) + ' · ' + (r.name || '') + '　' }), r.content)
        );
        row.onclick = async () => {
          sel.value = r.contact;
          await loadContacts();
          sel.value = r.contact;
          render();
        };
        list.append(row);
      }
      return;
    }
    let result = null;
    try { result = await api.contacts.messages(name, kw, 300); } catch {}
    if (!result) {
      list.append(el('div', { class: 'empty', text: '加载失败' }));
      return;
    }
    const msgs = (result.messages || []).slice().reverse();
    if (!msgs.length) {
      list.append(el('div', { class: 'empty', text: '没有匹配的消息' }));
      return;
    }
    for (const m of msgs) {
      const content = (m.type && m.type !== 'text' && !m.content) ? ('[' + m.type + ']') : (m.content || '');
      list.append(
        el('div', { class: 'msg' },
          el('span', { class: 't', text: m.ts || '' }),
          el('span', {}, el('b', { text: (m.name || '') + '　' }), content)
        )
      );
    }
  }

  sel.onchange = render;
  search.addEventListener('input', render);

  return {
    show(params) {
      loadContacts();
      if (params && params.contact) {
        sel.value = params.contact;
      }
      render();
    },
    hide() {}
  };
}
