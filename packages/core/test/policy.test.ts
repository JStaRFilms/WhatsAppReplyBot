import assert from 'node:assert/strict';
import test from 'node:test';
import { Action, actionUnits } from '../src/contracts.ts';
import { latestTen, automaticDecision, inPermittedHours } from '../src/policy.ts';
import { buildContext } from '../src/context.ts';

import { chat, message } from './fixtures.ts';
test('select ten after removing explicit modes, exclusion and non-direct chats', () => {
  const chats = Array.from({ length: 15 }, (_, i) => ({ ...chat('c' + i), lastHumanActivityAt: i }));
  const explicit = { ...chat('auto'), mode: 'auto_reply' as const, lastHumanActivityAt: 1000 };
  assert.equal(latestTen([...chats, explicit, { ...chat('never'), mode: 'never_reply' }, { ...chat('group'), kind: 'group' }], 'a', 100).length, 10);
  assert.deepEqual(latestTen(chats, 'a', 100), ['c14','c13','c12','c11','c10','c9','c8','c7','c6','c5']);
  assert.equal(automaticDecision(chats[0] ?? chat(), chats, 'a', 100, 'live', undefined), 'none');
  assert.equal(automaticDecision(explicit, chats, 'a', 100, 'live', undefined), 'draft');
});
test('history, unknown sources and manual control cannot trigger automatic work', () => {
  const c = chat();
  for (const source of ['backfill', 'replay', 'unknown'] as const)
    assert.equal(automaticDecision(c, [c], 'a', 100, source, undefined), 'none');
  assert.equal(automaticDecision({ ...c, control: 'manual' }, [c], 'a', 100, 'live', undefined), 'none');
});
test('overnight hours respect timezone and invalid zones fail closed', () => {
  const c = { ...chat(), hours: { timezone: 'UTC', start: 22, end: 6 } };
  const at = Date.UTC(2026, 9, 14, 23);
  assert.equal(inPermittedHours(c, at), true);
  assert.equal(inPermittedHours({ ...c, hours: { ...c.hours, start: 9, end: 17 } }, at), false);
  assert.equal(inPermittedHours({ ...c, hours: { ...c.hours, timezone: 'America/New_York' } }, at), false);
  assert.equal(inPermittedHours(c, Date.UTC(2026, 9, 15, 6)), false);
  assert.equal(inPermittedHours({ ...c, hours: { ...c.hours, timezone: 'bad-zone' } }, 100), false);
});
test('context isolates contacts/accounts and learns only verified owner examples', () => {
  const c = chat();
  const own = { ...message('own'), direction: 'outbound' as const, authorship: 'owner_written' as const, text: 'yeah bro' };
  const bot = { ...own, id: 'bot', authorship: 'assistant_written' as const, text: 'BOT STYLE' };
  const ctx = buildContext(c, 'a', [own, bot, message('other', 'c2'), { ...message('foreign'), accountId: 'b' }]);
  assert.deepEqual(ctx.styleExamples, ['yeah bro']);
  assert.equal(ctx.messages.length, 2);
  assert.throws(() => buildContext({ ...c, mode: 'never_reply' }, 'a', []), /ai_access_denied/);
  assert.throws(() => buildContext({ ...c, excluded: true }, 'a', []), /ai_access_denied/);
});
test('deleted source memory and view-once context are not exported', () => {
  const m = { ...message(), statusReply: true, media: { kind: 'image' as const, access: 'available' as const,
    fixture: 'image' as const, description: 'PRIVATE PIXELS', viewOnce: true, expiresAt: null } };
  const ctx = buildContext(chat(), 'a', [m], [{ accountId: 'a', contactId: 'c1', text: 'stale fact', sourceIds: ['deleted'], certainty: 'inferred' }]);
  assert.equal(ctx.memories.length, 0);
  assert.equal(JSON.stringify(ctx).includes('PRIVATE PIXELS'), false);
  assert.deepEqual(ctx.limitations, ['status_original_missing', 'view_once_not_exported']);
});
test('oversize required current input rejects rather than truncates policy', () => {
  assert.throws(() => buildContext(chat(), 'a', [{ ...message(), text: '字'.repeat(4000) }], [], 8000), /context_budget_exceeded/);
});
test('model output is strict and reactions consume units', () => {
  assert.equal(actionUnits(Action.parse({ kind: 'reaction', reaction: { targetMessageId: 'm', emoji: '😂' }, reason: 'fits' })), 1);
  assert.equal(actionUnits(Action.parse({ kind: 'reaction_plus_text', text: 'lol', reaction: { targetMessageId: 'm', emoji: '😂' }, reason: 'fits' })), 2);
  assert.equal(Action.safeParse({ kind: 'text', text: 'hello', reason: 'ok', grant: true }).success, false);
});

test('multi-hop quote chains remain required in context even when earlier hops sit beyond the recent window', () => {
  const c = chat();
  const root = { ...message('m-root'), text: 'Root topic from earlier', occurredAt: 1 };
  const filler = Array.from({ length: 26 }, (_, i) => ({ ...message('f-' + i), text: 'filler ' + i, occurredAt: 10 + i }));
  const hop1 = { ...message('m-hop1'), direction: 'outbound' as const, authorship: 'owner_written' as const, text: 'That?', quotedMessageId: 'm-root', occurredAt: 100 };
  const latest = { ...message('m-latest'), text: 'Yes classes ended', quotedMessageId: 'm-hop1', occurredAt: 101 };
  const ctx = buildContext(c, 'a', [root, ...filler, hop1, latest], [], 8000, 200);
  const ids = new Set(ctx.messages.map(m => m.id));
  assert.ok(ids.has('m-latest'));
  assert.ok(ids.has('m-hop1'));
  assert.ok(ids.has('m-root'));
});
