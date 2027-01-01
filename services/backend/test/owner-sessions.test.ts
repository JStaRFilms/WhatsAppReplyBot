import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SqliteStore } from '@replybot/core';
import { OwnerSessions, makeOwnerConfig, publicOrigin } from '../src/owner-auth.ts';
import { createApp } from '../src/server.ts';

const input = { email: 'owner@example.test', password: 'synthetic secret only' };
const config = await makeOwnerConfig(input.email, input.password);
const ip = '192.0.2.1';
const hour = 3600000;
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(process.cwd(), 'synthetic-sessions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'sessions.json');
}

async function login(sessions: OwnerSessions, device: 'browser' | 'phone') {
  const { token } = await sessions.login({ ...input, device }, ip);
  assert.ok(token);
  const bearer = 'Bearer ' + token;
  const key = sessions.authenticate(bearer);
  assert.ok(key);
  return { token, bearer, key };
}

test('restart preserves absolute deadlines and rejects changed credentials or damaged records', async t => {
  const path = fixture(t);
  const start = Date.now();
  const restart = (elapsed = 0, owner = config) => new OwnerSessions(owner, () => start + elapsed, path);
  const sessions = restart();
  const browser = await login(sessions, 'browser');
  const phone = await login(sessions, 'phone');
  assert.equal(restart(12 * hour - 1).authenticate(browser.bearer), browser.key);
  assert.equal(restart(12 * hour).authenticate(browser.bearer), undefined);
  assert.equal(restart(720 * hour - 1).authenticate(phone.bearer), phone.key);
  assert.equal(restart(720 * hour).authenticate(phone.bearer), undefined);
  assert.equal(restart(0, await makeOwnerConfig(input.email, 'new synthetic password')).authenticate(phone.bearer), undefined);
  assert.equal(restart(0, { ...config, email: 'changed@example.test' }).authenticate(phone.bearer), undefined);
  writeFileSync(path, readFileSync(path, 'utf8').replace('browser', 'phone'));
  assert.equal(restart().authenticate(phone.bearer), undefined);
  writeFileSync(path, '{');
  assert.equal(restart().available, false);
});

test('phone transfer, removal and both revocations survive restart without private content', async t => {
  const path = fixture(t);
  const restart = () => new OwnerSessions(config, Date.now, path);
  const sessions = restart();
  const first = await login(sessions, 'phone');
  const second = await login(sessions, 'phone');
  const push = 'synthetic-firebase-registration';
  const sent: string[] = [];
  const notify = (active: OwnerSessions) => active.notify('private-contact', { title: 'Private name', body: 'Private text' },
    async (token, alert) => { assert.equal(token, push); sent.push(alert); });
  sessions.registerPhone(first.key, push);
  notify(sessions);
  restart().registerPhone(second.key, push);
  const data = readFileSync(path, 'utf8');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  for (const secret of [first.token, second.token, ip, config.email, config.hash, config.salt, input.password,
    'private-contact', 'Private name', 'Private text', ...sent]) assert.ok(!data.includes(secret));
  assert.equal(restart().alertTarget(sent[0] ?? ''), undefined);
  restart().logout(first.key);
  assert.equal(restart().authenticate(first.bearer), undefined);
  notify(restart());
  assert.equal(sent.length, 2);
  restart().registerPhone(second.key, null);
  notify(restart());
  assert.equal(sent.length, 2);
  restart().registerPhone(second.key, push);
  const browser = await login(restart(), 'browser');
  restart().logoutOthers(browser.key);
  assert.equal(restart().authenticate(browser.bearer), browser.key);
  assert.equal(restart().authenticate(second.bearer), undefined);
  notify(restart());
  assert.equal(sent.length, 2);
});

test('a read-only session directory cannot restore authorization or push after failed logout', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async t => {
  const path = fixture(t);
  const sessions = new OwnerSessions(config, Date.now, path);
  const phone = await login(sessions, 'phone');
  sessions.registerPhone(phone.key, 'synthetic-firebase-registration');
  chmodSync(dirname(path), 0o500);
  try {
    assert.throws(() => sessions.logout(phone.key), /public_auth_unavailable/);
    const restarted = new OwnerSessions(config, Date.now, path);
    assert.equal(restarted.authenticate(phone.bearer), undefined);
    let pushes = 0;
    restarted.notify('test', { title: 'test', body: 'test' }, async () => { pushes++; });
    assert.equal(pushes, 0);
  } finally { chmodSync(dirname(path), 0o700); }
  assert.equal(new OwnerSessions(config, Date.now, path).authenticate(phone.bearer), undefined);
});

test('a browser logout prunes expired phone registrations from disk', async t => {
  const path = fixture(t);
  let now = Date.now();
  const sessions = new OwnerSessions(config, () => now, path);
  const phone = await login(sessions, 'phone');
  const push = 'synthetic-expired-registration';
  sessions.registerPhone(phone.key, push);
  now += 719 * hour;
  const browser = await login(sessions, 'browser');
  now += hour;
  sessions.logout(browser.key);
  assert.ok(!readFileSync(path, 'utf8').includes(push));
});

test('public sessions follow the active profile, never grant private access and fail closed on write failure', async t => {
  const path = fixture(t);
  const app = (revision: number) => createApp({ publicOwner: config, publicSessionPath: path, seed: false,
    store: new SqliteStore(), token: 'private', accountId: 'owner', profileScope: { profileId: 'original', accountId: 'owner', revision } });
  const host = { host: new URL(publicOrigin).host };
  const first = app(0);
  const result = await first.inject({ method: 'POST', url: '/v1/auth/login', headers: host, payload: { ...input, device: 'browser' } });
  assert.equal(result.statusCode, 200);
  await first.close();
  const auth = { authorization: 'Bearer ' + result.json().token };
  const headers = { ...host, ...auth };
  const next = app(1);
  t.after(() => next.close());
  assert.equal((await next.inject({ url: '/v1/session', headers })).json().scope.revision, 1);
  assert.equal((await next.inject({ url: '/v1/session', headers: auth })).statusCode, 401);
  unlinkSync(path);
  mkdirSync(path);
  const failure = await next.inject({ method: 'POST', url: '/v1/auth/logout', headers, payload: {} });
  assert.equal(failure.statusCode, 503);
  assert.deepEqual(failure.json(), { error: 'public_auth_unavailable' });
  assert.equal((await next.inject({ url: '/v1/session', headers })).statusCode, 503);
});
