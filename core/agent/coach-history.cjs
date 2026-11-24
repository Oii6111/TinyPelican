'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

async function main() {
  const [queryValue = '', pageValue = '1', sizeValue = '50'] = process.argv.slice(2);
  const query = queryValue === '--all' ? '' : queryValue;
  const page = Number(pageValue);
  const size = Number(sizeValue);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(size) || size < 1 || size > 200) {
    throw new Error('页码必须为正整数，每页条数必须在 1–200 之间');
  }
  const lines = readline.createInterface({ input: fs.createReadStream(path.join(__dirname, 'chat-history.jsonl'), 'utf8'), crlfDelay: Infinity });
  const messages = [];
  let matched = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (query && ![message.content, message.ts, message.sender].some(value => String(value || '').toLowerCase().includes(query.toLowerCase()))) continue;
    if (matched >= (page - 1) * size && messages.length < size) messages.push(message);
    matched++;
  }
  process.stdout.write(JSON.stringify({ query, page, pageSize: size, totalMatches: matched, hasMore: page * size < matched, messages }));
}

main().catch(error => { process.stderr.write(error.message); process.exitCode = 1; });
