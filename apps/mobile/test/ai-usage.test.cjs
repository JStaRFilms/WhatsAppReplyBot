const test = require('node:test');
const assert = require('node:assert/strict');
const { load, hooks, nodes, deferred } = require('./render-harness.cjs');

function fixture(conversationId, ...responses) {
  const h = hooks(), paths = [], writes = [], cleanups = [];
  const client = { async request(path, schema, payload) {
    paths.push(path);
    if (payload) writes.push(structuredClone(payload));
    const response = await responses.shift();
    if (response instanceof Error) throw response;
    return schema.parse(response);
  }};
  const { AiUsage } = load('components/ai-usage.tsx', {
    react: h.react, 'react-native': { View: 'view', Text: 'text', TextInput: 'input' }, zod: require('zod'),
    '../lib/app-state': { useApp: () => ({ client, status: 'online' }) },
    '../lib/theme': { fonts: {} }, './ui': { Button: 'button' },
  });
  const render = () => {
    const tree = nodes(h.render(() => AiUsage({ conversationId, colors: {} })));
    cleanups.push(...h.flush());
    return tree;
  };
  const copy = () => render().filter(n => n.type === 'text').map(n => [n.props.children].flat().join('')).join('\n');
  const button = label => render().find(n => n.type === 'button' && (label ? n.props.label === label : /usage/.test(n.props.label)))?.props;
  const field = name => render().find(n => n.props.accessibilityLabel === `${name} in USD`)?.props;
  const press = label => button(label).onPress();
  return { paths, writes, copy, press, button, field, unmount: () => cleanups.forEach(fn => fn()) };
}

const unknown = { calls: 1, knownCostUsd: null, unknownCostCalls: 1 };
const voice = { ...unknown, purpose: 'asr', reportedTokens: null };

const empty = { calls: 0, knownCostUsd: null, unknownCostCalls: 0, byPurpose: [] };
const off = { warningUsd: null, stopUsd: null, warningReached: false, blockedReason: null };
const periods = {
  dayStart: Date.UTC(2026, 11, 31), dayEnd: Date.UTC(2027, 0, 1),
  monthStart: Date.UTC(2026, 11, 1), monthEnd: Date.UTC(2027, 0, 1),
  today: empty, month: { ...unknown, byPurpose: [voice] }, lifetime: empty,
};
const account = { ...periods, limits: off };

test('account usage loads on demand and shows coverage for totals and each purpose', async () => {
  const ui = fixture(undefined, { ...account, lifetime: { calls: 3, knownCostUsd: 0.000123, unknownCostCalls: 1, byPurpose: [
    { purpose: 'reply', calls: 1, knownCostUsd: 0.000123, unknownCostCalls: 0, reportedTokens: 25 },
    { purpose: 'summary', calls: 1, knownCostUsd: 0, unknownCostCalls: 0, reportedTokens: 0 }, voice,
  ] } });
  assert.match(ui.copy(), /this account/);
  assert.deepEqual(ui.paths, []);
  await ui.press();
  assert.match(ui.copy(), /3 calls · \$0.000123 reported · 1 with unknown cost/);
  assert.match(ui.copy(), /Replies\n1 call · \$0.000123 reported.*\nReported tokens: 25/);
  assert.match(ui.copy(), /Summaries\n1 call · \$0.00 reported.*\nReported tokens: 0/);
  assert.match(ui.copy(), /Voice transcription\n1 call · No reported cost · 1 with unknown cost\nTokens not reported/);
  assert.match(ui.copy(), /00:00 UTC/);
  assert.match(ui.copy(), /Today · 2026-12-31 to 2027-01-01\nNo calls recorded/);
  assert.match(ui.copy(), /This month · 2026-12-01 to 2027-01-01\n1 call · No reported cost/);
  ui.press('This month');
  assert.doesNotMatch(ui.copy(), /Replies/);
  assert.match(ui.copy(), /Voice transcription/);
  assert.deepEqual(ui.paths, ['/v1/ai-usage/periods']);
  assert.deepEqual(ui.writes, []);
});

test('chat usage keeps unknown costs distinct from zero and never falls back to account data', async () => {
  const ui = fixture('a/b@chat', { ...periods, limits: { ...off, warningReached: true } }, new Error('404'), {}, periods);
  await ui.press();
  assert.match(ui.copy(), /this chat/);
  assert.match(ui.copy(), /1 call · No reported cost · 1 with unknown cost/);
  assert.doesNotMatch(ui.copy(), /\$|warning|spending controls/i);
  assert.equal(ui.field('Stop'), undefined);
  assert.equal(ui.button('Save limits'), undefined);
  for (let i = 0; i < 2; i++) {
    await ui.press();
    assert.match(ui.copy(), /usage is unavailable/);
    assert.doesNotMatch(ui.copy(), /404|1 call|No calls/);
  }
  await ui.press();
  assert.match(ui.copy(), /No calls recorded/);
  assert.deepEqual(ui.paths, Array(4).fill('/v1/conversations/a%2Fb%40chat/ai-usage/periods'));
  assert.deepEqual(ui.writes, []);
});

test('a stale warning edit requires refresh before saving again', async () => {
  const ui = fixture(undefined, account, Object.assign(new Error(), {code:'ai_limits_changed'}));
  await ui.press();
  ui.field('Warning').onChangeText('2');
  await ui.press('Save limits');
  assert.match(ui.copy(), /Limits changed elsewhere/);
  assert.equal(ui.button('Save limits'), undefined);
  assert.equal(ui.writes.length, 1);
});

test('validate edits, refresh after saving, and require explicit disable', async () => {
  const amounts = { warningUsd: 0.1, stopUsd: 2 };
  const active = { ...account, limits: { ...off, ...amounts, warningReached: true, blockedReason: 'ai_cost_unknown' } };
  const ui = fixture(undefined, account, amounts, active, off, account);
  await ui.press();
  assert.equal(ui.field('Stop').placeholder, 'Off');
  assert.equal(ui.button('Disable stop').disabled, true);
  assert.equal(ui.button('Save limits').disabled, true);
  assert.match(ui.copy(), /last call can exceed/);
  ui.field('Warning').onChangeText('.1');
  for (const bad of ['0', '-1', 'Infinity', '1e500', '0x10', '1,2', '']) {
    ui.field('Stop').onChangeText(bad);
    assert.match(ui.copy(), /positive USD/);
    assert.equal(ui.button('Save limits').disabled, true);
  }
  ui.field('Stop').onChangeText('0.01');
  assert.match(ui.copy(), /Warning cannot exceed/);
  ui.field('Stop').onChangeText('2');
  assert.equal(ui.button('Save limits').disabled, false);
  await ui.press('Save limits');
  assert.match(ui.copy(), /Monthly warning reached/);
  assert.match(ui.copy(), /blocked by unknown cost/);
  assert.equal(ui.field('Warning').value, '0.1');
  ui.field('Stop').onChangeText('');
  assert.equal(ui.button('Save limits').disabled, true);
  ui.press('Disable stop');
  ui.press('Disable warning');
  await ui.press('Save limits');
  assert.doesNotMatch(ui.copy(), /warning reached|New calls blocked/);
  const disabled = { warningUsd: null, stopUsd: null };
  assert.deepEqual(ui.writes, [{ ...amounts, expected: disabled }, { ...disabled, expected: amounts }]);
  assert.deepEqual(ui.paths.map(p => p.split('/').pop()), ['periods', 'limits', 'periods', 'limits', 'periods']);
});

test('monthly block clears on refresh, warning alone stays advisory', async () => {
  const limits = { ...off, warningReached: true, warningUsd: 1 };
  const ui = fixture(undefined, { ...account, limits: { ...limits, stopUsd: 2, blockedReason: 'ai_monthly_limit' } }, { ...account, limits });
  await ui.press();
  assert.match(ui.copy(), /Monthly stop reached.*2027-01-01 UTC/);
  await ui.press('Refresh usage');
  assert.match(ui.copy(), /warning reached/);
  assert.doesNotMatch(ui.copy(), /New calls blocked/);
});

test('unmount on profile switch ignores late reads and prevents follow-up requests', async () => {
  const read = deferred(), write = deferred();
  const old = fixture(undefined, read.promise);
  const loading = old.press();
  old.unmount();
  read.resolve(account);
  await loading;
  assert.equal(old.field('Stop'), undefined);
  const ui = fixture(undefined, account, write.promise);
  await ui.press();
  ui.field('Stop').onChangeText('1');
  const saving = ui.press('Save limits');
  assert.equal(ui.button('Refresh usage').disabled, true);
  assert.equal(ui.field('Stop').editable, false);
  ui.unmount();
  write.resolve({ stopUsd: 1, warningUsd: null });
  await saving;
  assert.deepEqual(ui.paths, ['/v1/ai-usage/periods', '/v1/ai-usage/limits']);
  assert.doesNotMatch(ui.copy(), /Settings saved/);
});

test('distinguish unconfirmed writes from failed reads after a successful save', async () => {
  const ui = fixture(undefined, account, new Error(), account, off, new Error());
  for (const message of [/Save not confirmed/, /Settings saved. Refresh/]) {
    await ui.press();
    ui.field('Stop').onChangeText('5');
    await ui.press('Save limits');
    assert.match(ui.copy(), message);
    assert.equal(ui.field('Stop'), undefined);
  }
});
