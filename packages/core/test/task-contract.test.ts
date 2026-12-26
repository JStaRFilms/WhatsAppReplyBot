import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OwnerTask, SessionDiscovery, TaskGroup, TaskListInput, TaskMutation, TaskPage, TaskReceipt, TaskSource, TaskSourceInput,
} from '../src/api.ts';

const ids = { conversationId: 'chat', memberId: 'alias', messageId: 'message', contactId: 'contact' };
const input: TaskSourceInput = { ...ids, displayVersion: 'ab01'.repeat(16) };
const source: TaskSource = { ...input, sourceVersion: 'server' };
const id = '1ca7207f-cd9b-44ba-9286-50dde1ff7345';
const fields = { text: 'Call back', dueAt: null };
const create: TaskMutation = { action: 'create', requestId: 'new', source, ...fields };
const task: OwnerTask = { id, ...ids, ...fields, createdAt: 0, completedAt: null, revision: 0 };

test('discovery accepts legacy sessions and only advertises tasks as true', () => {
  const session = { protocol: 2, scope: { profileId: 'p', accountId: 'a', revision: 0 }, label: 'A', transition: null };
  for (const value of [session, { ...session, capabilities: { catchUp: true } }, { ...session, capabilities: { tasks: true } }])
    assert.deepEqual(SessionDiscovery.parse(value), value);
  for (const tasks of [false, 1, 'true', null])
    assert.equal(SessionDiscovery.safeParse({ ...session, capabilities: { tasks } }).success, false);
});

test('source lookup accepts a display digest, creation requires the issued version too', () => {
  TaskSourceInput.parse(input);
  assert.equal(TaskSourceInput.safeParse(source).success, false);
  for (const displayVersion of ['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64)])
    assert.equal(TaskSourceInput.safeParse({ ...input, displayVersion }).success, false);
  for (const key of [...Object.keys(ids), 'sourceVersion']) {
    TaskSource.parse({ ...source, [key]: 'a'.repeat(512) });
    for (const value of ['', 'a'.repeat(513)]) assert.equal(TaskSource.safeParse({ ...source, [key]: value }).success, false);
  }
  for (const invalid of [input, { ...source, text: 'raw' }])
    assert.equal(TaskMutation.safeParse({ ...create, source: invalid }).success, false);
});

test('task text is trimmed and bounded in code points and UTF-8 bytes', () => {
  for (const text of ['界'.repeat(500), '🌱'.repeat(375)])
    assert.deepEqual(TaskMutation.parse({ ...create, text: ` ${text}\n` }), { ...create, text });
  for (const text of [' \t', 'a'.repeat(501), '🌱'.repeat(375) + 'a', 'x\0', '\ud800'])
    assert.equal(TaskMutation.safeParse({ ...create, text }).success, false);
});

test('timestamps are integer JS dates, with due dates capped at the end of UTC year 9999', () => {
  const maxDue = Date.parse('9999-12-31T23:59:59.999Z');
  const maxTime = 8_640_000_000_000_000;
  OwnerTask.parse({ ...task, createdAt: maxTime, completedAt: maxTime, dueAt: maxDue });
  for (const dueAt of [-1, 0.1, maxDue + 1, '0', undefined])
    assert.equal(TaskMutation.safeParse({ ...create, dueAt }).success, false);
  for (const value of [-1, 0.5, maxTime + 1]) {
    for (const key of ['createdAt', 'completedAt']) assert.equal(OwnerTask.safeParse({ ...task, [key]: value }).success, false);
    assert.equal(TaskPage.safeParse({ group: 'done', items: [], nextCursor: null, asOf: value }).success, false);
  }
});

test('list reads stay grouped, bounded and free of source versions', () => {
  for (const group of ['due', 'upcoming', 'undated', 'done']) TaskListInput.parse({ group });
  assert.equal(TaskGroup.safeParse('all').success, false);
  const page: TaskPage = { group: 'undated', items: Array(20).fill(task), asOf: 0, nextCursor: null };
  TaskPage.parse(page);
  for (const cursor of ['', 'a'.repeat(2049), 'a'.repeat(2048)]) {
    const valid = cursor.length === 2048;
    assert.equal(TaskListInput.safeParse({ group: page.group, cursor }).success, valid);
    assert.equal(TaskPage.safeParse({ ...page, nextCursor: cursor }).success, valid);
  }
  assert.equal(TaskListInput.safeParse({ group: page.group, limit: 21 }).success, false);
  for (const items of [[...page.items, task], [{ ...task, ...source }]])
    assert.equal(TaskPage.safeParse({ ...page, items }).success, false);
});

test('mutations enforce action-specific fields, UUIDs, request IDs and safe revisions', () => {
  const target = { id, expectedRevision: 0, requestId: 'r'.repeat(96) };
  const update = { ...target, action: 'update', ...fields };
  TaskMutation.parse(update);
  for (const action of ['complete', 'reopen', 'delete']) {
    TaskMutation.parse({ action, ...target });
    assert.equal(TaskMutation.safeParse({ ...update, action }).success, false);
  }
  for (const invalid of [{ ...create, id }, { ...update, source }, { ...target, action: 'update' },
    { ...update, id: 'bad' }, { ...update, action: 'erase' }, { ...create, requestId: '' }, { ...create, requestId: 'r'.repeat(97) }])
    assert.equal(TaskMutation.safeParse(invalid).success, false);
  const receipt: TaskReceipt = { id, revision: Number.MAX_SAFE_INTEGER, deleted: true };
  TaskReceipt.parse(receipt);
  assert.equal(TaskReceipt.safeParse({ ...receipt, ...fields }).success, false);
  for (const revision of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(TaskReceipt.safeParse({ ...receipt, revision }).success, false);
    assert.equal(TaskMutation.safeParse({ ...update, expectedRevision: revision }).success, false);
  }
});
