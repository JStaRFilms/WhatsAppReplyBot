const test = require('node:test');
const assert = require('node:assert/strict');
const { load, hooks, nodes } = require('./render-harness.cjs');

function fixture(conversationId, ...responses) {
  const h = hooks(), paths = [];
  const client = { async request(path, schema, payload) {
    paths.push(path);
    assert.equal(payload, undefined);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return schema.parse(response);
  }};
  const { AiUsage } = load('components/ai-usage.tsx', {
    react: h.react, 'react-native': { View: 'view', Text: 'text' }, zod: require('zod'),
    '../lib/app-state': { useApp: () => ({ client, status: 'online' }) },
    '../lib/theme': { fonts: {} }, './ui': { Button: 'button' },
  });
  const render = () => nodes(h.render(() => AiUsage({ conversationId, colors: {} })));
  const copy = () => render().filter(n => n.type === 'text').map(n => n.props.children).join('\n');
  const press = () => render().find(n => n.type === 'button').props.onPress();
  return { paths, copy, press };
}

const unknown = { calls: 1, knownCostUsd: null, unknownCostCalls: 1 };
const voice = { ...unknown, purpose: 'asr', reportedTokens: null };

test('account usage loads on demand and shows coverage for totals and each purpose', async () => {
  const ui = fixture(undefined, { calls: 3, knownCostUsd: 0.000123, unknownCostCalls: 1, byPurpose: [
    { purpose: 'reply', calls: 1, knownCostUsd: 0.000123, unknownCostCalls: 0, reportedTokens: 25 },
    { purpose: 'summary', calls: 1, knownCostUsd: 0, unknownCostCalls: 0, reportedTokens: 0 }, voice,
  ] });
  assert.match(ui.copy(), /this account/);
  assert.deepEqual(ui.paths, []);
  await ui.press();
  assert.match(ui.copy(), /3 calls · \$0.000123 reported · 1 with unknown cost/);
  assert.match(ui.copy(), /Replies\n1 call · \$0.000123 reported.*\nReported tokens: 25/);
  assert.match(ui.copy(), /Summaries\n1 call · \$0.00 reported.*\nReported tokens: 0/);
  assert.match(ui.copy(), /Voice transcription\n1 call · No reported cost · 1 with unknown cost\nTokens not reported/);
  assert.deepEqual(ui.paths, ['/v1/ai-usage']);
});

test('chat usage keeps unknown costs distinct from zero and never falls back to account data', async () => {
  const ui = fixture('a/b@chat', { ...unknown, byPurpose: [voice] }, new Error('404'), {},
    { calls: 0, knownCostUsd: null, unknownCostCalls: 0, byPurpose: [] });
  await ui.press();
  assert.match(ui.copy(), /this chat/);
  assert.match(ui.copy(), /1 call · No reported cost · 1 with unknown cost/);
  assert.doesNotMatch(ui.copy(), /\$/);
  for (let i = 0; i < 2; i++) {
    await ui.press();
    assert.match(ui.copy(), /usage is unavailable/);
    assert.doesNotMatch(ui.copy(), /404|1 call|No calls/);
  }
  await ui.press();
  assert.match(ui.copy(), /No calls recorded/);
  assert.deepEqual(ui.paths, Array(4).fill('/v1/conversations/a%2Fb%40chat/ai-usage'));
});
