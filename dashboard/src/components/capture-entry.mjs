import { api } from '../api.mjs';
import { el } from '../ui.mjs';

export function parseSelfNicknames(value) {
  return [...new Set(String(value || '').split(/[,，;；\n]+/).map(name => name.trim()).filter(Boolean))];
}

export function captureEntry(settings = {}, onSaved = () => {}, { importPage = false, compact = false } = {}) {
  const capture = el('input', { type: 'checkbox', 'aria-label': '剪贴板自动导入' });
  const suggestions = el('input', { type: 'checkbox', 'aria-label': 'AI 建议回复' });
  capture.checked = settings.capture?.enabled === true;
  suggestions.checked = settings.capture?.replySuggestions?.enabled !== false;
  const captureStatus = el('span');
  const suggestionStatus = el('span');
  const updateStatus = () => {
    captureStatus.textContent = capture.checked ? '已开启' : '已关闭';
    suggestionStatus.textContent = !suggestions.checked ? '已关闭' : capture.checked ? '已开启' : '需开启剪贴板监听';
  };
  const names = el('input', {
    class: 'input', value: (settings.selfNicknames || []).join('，'),
    placeholder: '例如：小林，林同学', 'aria-label': '我的微信昵称'
  });
  const notice = el('p', { class: 'home-quick-hint', role: 'status', 'aria-live': 'polite' });
  const save = el('button', { class: 'btn btn-primary', text: '保存昵称', onclick: async () => {
    const selfNicknames = parseSelfNicknames(names.value);
    if (!selfNicknames.length) { notice.textContent = '请至少填写一个自己的微信昵称，用于区分你和对方。'; return; }
    save.disabled = names.disabled = true;
    try {
      await api.settings.save({ selfNicknames });
      names.value = selfNicknames.join('，');
      onSaved({ selfNicknames });
      notice.textContent = '昵称已保存，服务重连后生效。去微信多选聊天消息并复制即可。';
    } catch (error) { notice.textContent = '保存失败：' + error.message; }
    finally { save.disabled = names.disabled = false; }
  } });
  const setFeature = async (input, patch) => {
    capture.disabled = suggestions.disabled = save.disabled = true;
    try {
      await api.settings.save({ capture: patch });
      onSaved({ capture: patch });
      notice.textContent = '设置已保存，服务重连后生效。';
    } catch (error) { input.checked = !input.checked; notice.textContent = '保存失败：' + error.message; }
    finally { capture.disabled = suggestions.disabled = save.disabled = false; updateStatus(); }
  };
  capture.addEventListener('change', () => setFeature(capture, { enabled: capture.checked }));
  suggestions.addEventListener('change', () => setFeature(suggestions, { replySuggestions: { enabled: suggestions.checked } }));
  updateStatus();
  return el('section', { class: 'home-quick-action' + (compact ? ' home-quick-compact' : ''), 'aria-label': '微信自动导入与回复建议' },
    compact ? null : el('div', { class: 'home-quick-copy' },
      el('h2', { text: importPage ? '微信复制导入' : '在微信复制，在微信继续聊' }),
      el('p', { text: '填写并保存自己的微信昵称，然后在微信打开与同一人的聊天，手动多选消息并复制。小鹈鹕会识别剪贴板里的聊天格式并导入。' }),
      el('p', { class: 'home-quick-hint', text: '剪贴板自动导入需手动开启。生成回复建议需要配置可用模型。' })),
    el('div', { class: 'home-quick-form' },
      el('label', { class: 'home-feature-row' }, capture, el('strong', { text: '剪贴板自动导入' }), captureStatus),
      el('label', { class: 'home-feature-row' }, suggestions, el('strong', { text: 'AI 建议回复' }), suggestionStatus),
      el('label', {}, el('strong', { text: '我的微信昵称' }), names),
      compact ? null : el('span', { class: 'home-quick-hint', text: '可以填写多个自己的昵称，用中文或英文逗号分隔。请填写聊天记录中显示的名字，不要填对方的昵称。' }),
      save, notice));
}

