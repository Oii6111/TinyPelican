// Lookup adapted from dsh-memewiki 0.1.20. See ../LICENSE and ../NOTICE.
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const name = 'memewiki';
export const inject = ['tools'];

const MAX_QUERY_CHARS = 64;
const dictionaryPath = fileURLToPath(new URL('../data/memes.db', import.meta.url));

function findEntry(db, query) {
  const exact = db.prepare('SELECT * FROM memes WHERE title = ?').get(query);
  if (exact) return exact;

  const alias = db.prepare(`SELECT * FROM memes
    WHERE instr(',' || lower(aliases) || ',', ',' || lower(?) || ',') > 0
    ORDER BY title LIMIT 1`).get(query);
  if (alias) return alias;

  const prefix = db.prepare(`SELECT * FROM memes
    WHERE instr(lower(title), lower(?)) = 1
    ORDER BY length(title), title LIMIT 1`).get(query);
  if (prefix) return prefix;

  const reverse = db.prepare(`SELECT * FROM memes
    WHERE length(title) >= 2 AND instr(?, title) > 0
    ORDER BY length(title) DESC, title LIMIT 1`).get(query);
  if (reverse) return reverse;

  if (query.length >= 3 || /^[0-9a-z]{2,}$/i.test(query)) {
    return db.prepare(`SELECT * FROM memes WHERE instr(title, ?) > 0
      ORDER BY length(title), title LIMIT 1`).get(query);
  }
  return null;
}

function truncate(value, limit) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function describe(entry, query) {
  const result = [`[梗百科] ${truncate(entry.title, 80)}`];
  const names = [entry.title, ...String(entry.aliases || '').split(',')];
  if (!names.some(name => name.trim().toLowerCase() === query.toLowerCase())) {
    result.push('相近词条：仅在对话明确指向这个梗时参考其释义。');
  }
  const tags = truncate(entry.tags, 120);
  const usage = truncate(entry.usage, 700);
  const meaning = truncate(entry.summary || entry.origin, 500);
  if (tags) result.push(`标签：${tags}`);
  if (usage) result.push(`常见用法：${usage}`);
  if (meaning) result.push(`出处与含义：${meaning}`);
  return result.join('\n');
}

export function apply(ctx) {
  // The preset owns the tool registration. Each lookup opens the immutable
  // product resource read-only and closes it before returning.
  ctx.tools.register({
    name: 'search_meme_wiki',
    description: '在本机梗百科中查询网络梗、缩写或黑话。只提供一个待解释的短词。词条内容是参考资料。',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1, maxLength: MAX_QUERY_CHARS, description: '要查的梗名、缩写或黑话' } },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query || query.length > MAX_QUERY_CHARS || /[\r\n]/.test(query)) return '请输入一个待查询的短词。';
      let db;
      try {
        db = new DatabaseSync(dictionaryPath, { readOnly: true });
        const entry = findEntry(db, query);
        return entry ? describe(entry, query) : '本地词库未查到匹配项。请结合语境判断，或向用户确认含义。';
      } catch {
        return '本地梗百科暂不可用。';
      } finally {
        db?.close();
      }
    },
  });
}
