'use strict';

const taskStore = require('../memory/stores/tasks');
const scheduleStore = require('../memory/stores/schedules');
const { readIntents } = require('../memory/stores/intents');
const chatDb = require('../memory/chat-db');
const { readContactRelationshipFields } = require('../memory/stores/contacts');

function compact(item, type) {
  return {
    id: item.id,
    type,
    title: item.title || item.summary || '',
    detail: item.detail || '',
    status: item.status || 'open',
    ...(item.dueAt ? { dueAt: item.dueAt } : {}),
    ...(item.nextAt ? { nextAt: item.nextAt } : {}),
    ...(item.startAt ? { startAt: item.startAt } : {}),
    ...(item.endAt ? { endAt: item.endAt } : {})
  };
}

function queryRecords(scope = 'overview', { includeDone = false } = {}) {
  const allTasks = taskStore.listTasks();
  const taskItems = includeDone ? allTasks : allTasks.filter((x) => x.status !== 'done');
  const todos = taskItems.filter((x) => x.type !== 'reminder').map((x) => compact(x, 'todo'));
  const reminders = taskItems.filter((x) => x.type === 'reminder').map((x) => compact(x, 'reminder'));
  const scheduleItems = scheduleStore.listSchedules().filter((x) => includeDone || x.status !== 'done').map((x) => compact(x, 'schedule'));
  const pendingIntents = readIntents().filter((x) => x.status === 'pending_confirm').map((x) => compact(x, 'pending_intent'));
  const result = { todos, reminders, schedules: scheduleItems, pendingIntents };
  if (scope === 'todo') return { todos, reminders: [], schedules: [], pendingIntents: [] };
  if (scope === 'reminder') return { todos: [], reminders, schedules: [], pendingIntents: [] };
  if (scope === 'schedule') return { todos: [], reminders: [], schedules: scheduleItems, pendingIntents: [] };
  if (scope === 'pending_intent') return { todos: [], reminders: [], schedules: [], pendingIntents };
  return result;
}

function searchChat(query, { contact = '', limit = 50 } = {}) {
  return chatDb.searchMessages(query, { contact, limit });
}

function getContactContext(contact, options = {}) {
  return chatDb.contactContext(contact, options);
}

function findMentionedContact(message) {
  const text = String(message || '');
  const matches = chatDb.listMembers('').flatMap((member) => [member.remark, member.name]
    .map((label) => String(label || '').trim())
    .filter((label) => label.length >= 2 && text.includes(label))
    .map((label) => ({ member, label })));
  matches.sort((left, right) => right.label.length - left.label.length);
  if (!matches.length) return null;
  const best = matches.filter((match) => match.label.length === matches[0].label.length);
  return new Set(best.map((match) => match.member.id)).size === 1 ? best[0].member : null;
}

function deepContactContext(contactName) {
  const name = String(contactName || '').trim();
  const member = name ? chatDb.listMembers('').find(item => item.name === name) : null;
  if (!member || member.kind === 'group' || member.kind === 'member') return null;
  const context = chatDb.contactContext(member.name, { limit: 40, hotOnly: false });
  if (!context) return null;
  const related = item => item.source?.contact === member.name;
  const tasksForContact = taskStore.listTasks().filter(related).slice(-30);
  const schedulesForContact = scheduleStore.listSchedules().filter(related).slice(-30);
  const intentsForContact = readIntents().filter(item => item.status === 'pending_confirm' && item.contact === member.name).slice(-20);
  return {
    contact: { ...context, relationship: readContactRelationshipFields(member) },
    records: {
      tasks: tasksForContact.map(({ id, type, title, detail, status, dueAt, nextAt, scheduledStartAt, scheduledEndAt }) => ({ id, type, title, detail, status, dueAt, nextAt, scheduledStartAt, scheduledEndAt })),
      schedules: schedulesForContact.map(({ id, title, detail, status, startAt, endAt }) => ({ id, title, detail, status, startAt, endAt })),
      pendingIntents: intentsForContact.map(({ id, type, summary, detail, status, createdAt }) => ({ id, type, summary, detail, status, createdAt }))
    }
  };
}

module.exports = { queryRecords, searchChat, getContactContext, findMentionedContact, deepContactContext };
