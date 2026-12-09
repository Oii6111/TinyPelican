// 小鹈鹕 Agent — 队列 Worker
// 由小模型（意图识别/潜意识）写入 agent-tasks.jsonl 的具体任务，
// 这里由 DSH 大模型逐个拉取执行，并把执行过程记录到 Agent 任务列表。
'use strict';

const fs = require('fs');
const { log } = require('../lib/log');
const { getPaths } = require('../lib/paths');
const { readJson, writeJson } = require('../lib/store');
const { displayName } = require('../lib/display-name.js');
const { notifyUser } = require('../notify');
const { runTaskAndWait } = require('./tasks');
const queue = require('./queue');
const tasks = require('../memory/stores/tasks');
const chatDb = require('../memory/chat-db');

const P = getPaths();

// 按身份键（或备注）回查联系人，只为拿备注当显示名；查不到就当没有。
function lookupMember(key) {
  try { return chatDb.getMember(key); } catch { return null; }
}

function buildQueueTaskPrompt(item, config = {}) {
  const lines = [];
  lines.push('你是「小鹈鹕」的 DSH Agent。现在有一个系统安排的具体任务需要你执行。');
  lines.push('');
  lines.push(`任务类型：${item.type || 'task'}`);
  lines.push(`任务摘要：${item.summary || ''}`);
  if (item.detail) lines.push(`任务详情：${item.detail}`);
  if (item.payload && item.payload.action) {
    lines.push(`结构化执行要求：${JSON.stringify(item.payload.action)}`);
  }
  if (item.source && item.source.contact) lines.push(`来源：${item.source.contact}`);
  const persona = String(config.userPersona || '').trim();
  if (item.type === 'relation' && persona) {
    lines.push('');
    lines.push('用户个人设定（仅用于模仿用户的表达方式，不要在消息中提及）：');
    lines.push(persona.slice(0, 2000));
  }
  lines.push('');
  lines.push('注意：只有已确认的 AI 任务会进入这里；用户日程只在日历展示，不要把日程当成工具执行请求。');
  lines.push('要求：');
  lines.push('1. 先理解任务，必要时读取本地文件、搜索资料或执行命令；');
  lines.push('2. 使用工具逐步完成，并把关键步骤展示出来；');
  lines.push('3. 最后用简洁中文汇报完成结果；如果无法完成，请说明原因。');
  return lines.join('\n');
}

// 关系维护类任务：DSH 生成问候语后，推送给用户确认
async function pushRelationResult(item, output, config) {
  // payload.remark 是入队时算好的显示名（relations.js 里已是备注优先）；只有没有它时
  // 才按身份键回查一次备注。任何一步都别把昵称当成唯一称呼。
  const payload = item.payload || {};
  const contact = payload.contact || (item.source && item.source.contact) || '';
  const member = contact && !String(payload.remark || '').trim() ? (lookupMember(contact) || null) : null;
  const label = String(payload.remark || '').trim() || (member ? displayName(member) : '') || contact || '联系人';
  const days = (item.payload && item.payload.days) || '';
  const msg = '🦩 关系维护提醒\n你和「' + label + '」已经 ' + days + ' 天没联系了。\n\n💬 DSH 建议：' + String(output || '').trim();
  const notifyResult = await notifyUser({ event: 'relation', title: '🦩 关系维护提醒', message: msg, config });
  const ok = !!(notifyResult && notifyResult.ok);
  if (ok && item.payload && item.payload.contact) {
    let pushed = {};
    if (fs.existsSync(P.relationPushed)) pushed = readJson(P.relationPushed, {}) || {};
    pushed[item.payload.contact] = Date.now();
    writeJson(P.relationPushed, pushed);
    log('info', 'agent', `关系维护结果已推送：${label}`);
  } else {
    log('warn', 'agent', `关系维护结果推送失败：${label}`);
  }
  return ok;
}

async function processOne(config) {
  const item = queue.claimNext();
  if (!item) return null;
  const queueCfg = (config && config.agent && config.agent.queue) || {};
  const timeoutMs = queueCfg.timeoutMs || 300000;
  if (item.taskId) {
    tasks.updateTask(item.taskId, { executionStatus: 'running' });
  }
  log('info', 'agent', `队列 Worker 拉取任务：${item.id} ${item.summary}`);
  try {
    const task = await runTaskAndWait(buildQueueTaskPrompt(item, config), {
      config,
      waitTimeoutMs: timeoutMs
    });
    if (task.status === 'completed') {
      queue.completeTask(item.id, { output: task.output, taskId: task.id });
      if (item.taskId) {
        const linkedTask = tasks.getTask(item.taskId);
        tasks.updateTask(item.taskId, {
          executionStatus: 'completed',
          executionOutput: task.output || '',
          executionError: ''
        });
        if (linkedTask && linkedTask.kind === 'cron') tasks.completeTask(item.taskId);
        else tasks.updateTask(item.taskId, { status: 'done' });
      }
      log('info', 'agent', `队列任务完成：${item.id} -> ${String(task.output || '').slice(0, 80)}`);
      if (item.type === 'relation') {
        await pushRelationResult(item, task.output, config);
      }
    } else {
      queue.failTask(item.id, task.error || 'DSH 执行失败', task.id);
      if (item.taskId) {
        tasks.updateTask(item.taskId, {
          executionStatus: 'failed',
          executionError: task.error || 'DSH 执行失败'
        });
      }
      log('error', 'agent', `队列任务失败：${item.id} ${task.error || ''}`);
    }
    return item.id;
  } catch (e) {
    queue.failTask(item.id, e);
    if (item.taskId) {
      tasks.updateTask(item.taskId, {
        executionStatus: 'failed',
        executionError: (e && e.message) || String(e)
      });
    }
    log('error', 'agent', `队列 Worker 异常：${item.id} ${(e && e.message) || e}`);
    return item.id;
  }
}

// 每次只处理一个，避免多任务并发互相干扰；由 scheduler 按 intervalMs 调用。
async function drainOnce(config) {
  try {
    return await processOne(config);
  } catch (e) {
    log('error', 'agent', '队列 drainOnce 异常：' + ((e && e.message) || e));
    return null;
  }
}

module.exports = { processOne, drainOnce, buildQueueTaskPrompt };
