import { createRequire } from 'node:module';

export const name = 'tinypelican-contact-context';
export const inject = ['tools'];

const require = createRequire(import.meta.url);
const MAX_KEYWORD = 80;
const PAGE_SIZE = 25;
const SCOPES = ['context', 'recent', 'archive'];
const forbidden = () => ({ ok: false, error: '当前会话无权读取这个联系人的资料。' });

function messageDetails(row) {
  const { id, ts, type, content, source, speakerRole } = row;
  const attachments = (row.attachments || []).map(({ kind, name, description }) => ({ kind, name, description }));
  return {
    id, ts, type, source, content, speakerRole,
    sender: row.sender || row.name || row.senderName || '',
    isOwner: row.isOwner ?? null,
    ...(attachments.length ? { attachments } : {})
  };
}

function readContact(args, exec) {
  const agentId = exec?.agent?.id;
  const name = typeof args?.contact === 'string' ? args.contact : '';
  if (!agentId || !name) return forbidden();
  const chatDb = require('../memory/chat-db');
  const { sessionIdForContact } = require('./deep-reply-session');
  const member = chatDb.getMember(name);
  if (!member || member.name !== name || member.kind !== 'contact'
    || agentId !== sessionIdForContact({ contactId: member.id, contact: member.name })) return forbidden();

  const scope = args.scope;
  if (!SCOPES.includes(scope)) return { ok: false, error: '请选择有效的查询范围。' };
  if (scope === 'context') {
    const { deepContactContext } = require('./system-tools');
    const context = deepContactContext(member.name);
    if (!context) return forbidden();
    const { recentMessages, ...contact } = context.contact;
    return { ok: true, scope, contact: { ...contact, recentMessages: recentMessages.map(messageDetails) }, records: context.records };
  }

  const keyword = typeof args.keyword === 'string' ? args.keyword.trim() : '';
  const page = args.page ?? 1;
  if (!keyword || keyword.length > MAX_KEYWORD || !Number.isSafeInteger(page) || page < 1 || page > 1000) {
    return { ok: false, error: '请输入简短的关键词和有效的页码。' };
  }
  if (scope === 'recent') {
    const result = chatDb.searchMessagesForContact(member.name, keyword, { limit: PAGE_SIZE });
    return { ok: true, scope, contact: member.name, messages: result.messages.map(messageDetails) };
  }
  const result = chatDb.searchArchivedMessages(member.name, keyword, { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
  return {
    ok: true, scope, contact: member.name, page, total: result.total,
    hasMore: page * PAGE_SIZE < result.total && page < 1000,
    messages: result.messages.map(messageDetails)
  };
}

export function apply(ctx) {
  ctx.tools.register({
    name: 'read_reply_contact',
    description: '读取与本深度回复会话绑定的联系人资料、明确关联的事项，或按关键词查询聊天。不接受备注、其他联系人，也不改变资料。',
    parameters: {
      type: 'object',
      properties: {
        contact: { type: 'string', description: '当前联系人的规范姓名，使用输入资料中的 contact 字段' },
        scope: { type: 'string', enum: SCOPES, description: 'context 返回资料与近期消息，recent 搜尚未归档的消息（包括新导入的旧消息），archive 搜已归档消息' },
        keyword: { type: 'string', maxLength: MAX_KEYWORD, description: '近期或归档搜索的字面关键词' },
        page: { type: 'integer', minimum: 1, maximum: 1000, description: '仅归档搜索使用，从 1 开始' }
      },
      required: ['contact', 'scope'],
      additionalProperties: false
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }]
    },
    async execute(args, exec) {
      try {
        return JSON.stringify(readContact(args, exec));
      } catch {
        return JSON.stringify({ ok: false, error: '联系人资料暂不可用。' });
      }
    }
  });
}
