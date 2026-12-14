// 小鹈鹕核心 — 模型结构化输出解析
'use strict';

// 从模型文本中提取 JSON 数组（容忍 Markdown 代码块与前后缀）
function extractJsonArray(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/```(?:json)?/gi, '').trim();
  try {
    const arr = JSON.parse(cleaned);
    return Array.isArray(arr) ? arr : null;
  } catch {}
  const match = cleaned.match(/\[[\s\S]*\]/);
  if (match) {
    try {
      const arr = JSON.parse(match[0]);
      return Array.isArray(arr) ? arr : null;
    } catch {}
  }
  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try {
      const obj = JSON.parse(objMatch[0]);
      return Array.isArray(obj) ? obj : [obj];
    } catch {}
  }
  return null;
}

function tryParseObject(text) {
  // 模型常见的两种小毛病：对象/数组最后多一个逗号、字符串里混进裸换行。
  // 先按原样解析，不行再修一遍——为这点格式问题把整批消息作废太亏。
  const attempts = [
    text,
    String(text).replace(/,\s*([}\]])/g, '$1'),
    String(text).replace(/,\s*([}\]])/g, '$1').replace(/[\u0000-\u001f]+/g, ' ')
  ];
  for (const candidate of attempts) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

// 从 start 处的 { 开始按括号配对截出一个完整对象；认得字符串和转义。
// 模型经常在 JSON 后面补一句说明，或者一次吐两个对象，直接 JSON.parse 会报
// "Unexpected non-whitespace character after JSON"。
function scanBalancedObject(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return '';
}

function parseJsonObject(text, accept = null) {
  if (!text) return null;
  const cleaned = String(text).replace(/```(?:json)?/gi, '').trim();
  const direct = tryParseObject(cleaned);
  if (direct && (!accept || accept(direct))) return direct;
  // 整段不是纯 JSON：扫出第一个完整的对象（后面的说明、第二个对象都不影响）。
  // 输出被截断时，外层对象不闭合，会先扫到里面的小对象——accept 就是用来
  // 跳过这种「长得像但不是我要的」的对象。
  let from = 0;
  while (from < cleaned.length) {
    const start = cleaned.indexOf('{', from);
    if (start < 0) break;
    const candidate = scanBalancedObject(cleaned, start);
    if (candidate) {
      const parsed = tryParseObject(candidate);
      if (parsed && (!accept || accept(parsed))) return parsed;
    }
    from = start + 1;
  }
  return null;
}

// 把所有能解析出来的对象都抠出来（用于「外层坏了、里层还能救」的场景）
function extractObjects(text) {
  const cleaned = String(text || '').replace(/```(?:json)?/gi, '').trim();
  const out = [];
  let from = 0;
  while (from < cleaned.length) {
    const start = cleaned.indexOf('{', from);
    if (start < 0) break;
    const candidate = scanBalancedObject(cleaned, start);
    if (candidate) {
      const parsed = tryParseObject(candidate);
      if (parsed) out.push(parsed);
    }
    from = start + 1;
  }
  return out;
}

// JSON.parse 失败时给出「错在第几个字符、附近长什么样」，日志里才看得出模型哪里写坏了
function describeParseFailure(text) {
  const cleaned = String(text || '').replace(/```(?:json)?/gi, '').trim();
  for (const candidate of [cleaned, cleaned.replace(/,\s*([}\]])/g, '$1')]) {
    try { JSON.parse(candidate); return { message: '', position: -1, around: '' }; }
    catch (error) {
      const message = String(error.message || error);
      const match = message.match(/position (\d+)/);
      const position = match ? Number(match[1]) : -1;
      return { message, position, around: position >= 0 ? cleaned.slice(Math.max(0, position - 80), position + 80) : '' };
    }
  }
  return { message: '', position: -1, around: '' };
}

module.exports = { extractJsonArray, parseJsonObject, extractObjects, describeParseFailure };
