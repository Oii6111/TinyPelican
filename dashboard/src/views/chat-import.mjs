import { api } from '../api.mjs';
import { el } from '../ui.mjs';
import { captureEntry } from '../components/capture-entry.mjs';
import { aiworksImport } from '../components/aiworks-import.mjs';

export function mount(container, ctx) {
  const header = el('header', { class: 'source-page-heading' },
    el('h1', { text: '聊天导入' }),
    el('p', { text: '把微信聊天和线下录音转写导入联系人的聊天时间线。' }));
  const body = el('div', { class: 'source-page-body' });
  container.append(header, body);
  let revision = 0;
  const openHistory = contactName => ctx.navigate('romance-relationships', { contactName, tab: 'history' });

  function openRecording(textOnly) {
    ++revision;
    body.replaceChildren(aiworksImport({ onImported: openHistory, onBack: showSources, textOnly }));
  }

  function openFile() {
    const current = ++revision;
    const picker = el('input', { type: 'file', accept: '.jsonl,.json,.txt', id: 'chat-import-file' });
    const nickname = el('input', { class: 'input', id: 'chat-import-nickname' });
    const result = el('div', { class: 'source-page-result', role: 'status' });
    const submit = el('button', { class: 'btn btn-primary', text: '导入文件', onclick: async () => {
      const file = picker.files?.[0];
      if (!file || file.size > 16 * 1024 * 1024) {
        result.textContent = file ? '单个文件最多 16 MB，请拆分后导入。' : '请先选择聊天文件。';
        return;
      }
      submit.disabled = picker.disabled = nickname.disabled = true;
      result.textContent = '正在导入…';
      try {
        const summary = await api.chatImport.file({ mode: 'file', filename: file.name, selfNickname: nickname.value.trim(), text: await file.text() });
        if (current !== revision) return;
        result.replaceChildren(el('p', { text: `新增 ${summary.added || 0} 条聊天消息。` }),
          ...Object.keys(summary.contacts || {}).map(name => el('button', { class: 'btn', text: `查看与 ${name} 的聊天记录`, onclick: () => openHistory(name) })));
      } catch (error) {
        if (current === revision) result.textContent = error.message || '导入失败，请重试。';
      } finally { submit.disabled = picker.disabled = nickname.disabled = false; }
    } });
    body.replaceChildren(el('section', { class: 'romance-start-panel' },
      el('h2', { text: '导入聊天文件' }),
      el('p', { text: '支持 ChatLab JSON / JSONL，以及包含发送者、时间和正文的 TXT 文件。' }),
      el('label', { for: 'chat-import-file', text: '聊天文件' }), picker,
      el('label', { for: 'chat-import-nickname', text: '我的微信昵称（文件缺少本人身份时填写）' }), nickname,
      el('div', { class: 'romance-start-actions' }, submit, el('button', { class: 'btn', text: '返回消息来源', onclick: showSources })), result));
  }

  function sourceCard(title, description, action, label, status) {
    return el('section', { class: 'source-channel' }, el('h3', { text: title }),
      el('p', { text: description }), status,
      el('button', { class: 'btn', text: label, onclick: action }));
  }

  function showSources() {
    const current = ++revision;
    const wechat = el('div', { role: 'status', text: '正在读取微信导入设置…' });
    const aiworks = el('small', { role: 'status', text: '正在读取连接状态…' });
    body.replaceChildren(wechat, el('h2', { text: '录音与聊天文件' }),
      el('div', { class: 'source-channel-grid' },
        sourceCard('思必驰录音', '连接配套 App 的账号，从云端选择已转写的录音笔记。', () => openRecording(false), '管理连接与导入', aiworks),
        sourceCard('其他录音产品', '粘贴设备或 ClawHub 导出的转写，确认联系人、开始时间和说话人后导入。', () => openRecording(true), '粘贴转写'),
        sourceCard('聊天文件', '导入 ChatLab 导出文件或有时间与发送者的聊天文本。', openFile, '选择文件')));
    api.settings.get().then(settings => {
      if (revision === current) {
        wechat.removeAttribute('role');
        wechat.replaceChildren(captureEntry(settings, undefined, { importPage: true }));
      }
    }).catch(() => {
      if (revision === current) wechat.replaceChildren(el('p', { text: '微信导入设置加载失败。' }), el('button', { class: 'btn', text: '重试', onclick: showSources }));
    });
    api.aiworks.status().then(state => {
      if (revision === current) aiworks.textContent = state.error || (state.connected ? '已连接' : '未连接');
    }).catch(() => { if (revision === current) aiworks.textContent = '暂时无法读取连接状态'; });
  }

  return {
    show(params) { if (params?.source === 'aiworks') openRecording(false); else showSources(); },
    hide() { ++revision; }
  };
}
