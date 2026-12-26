import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqliteStore } from '@replybot/core';
import { createApp } from '../src/server.ts';
import { makeOwnerConfig, publicOrigin, readOwnerConfig } from '../src/owner-auth.ts';

const credentials = { email: 'owner@example.test', password: 'a fake test password only' };
const config = await makeOwnerConfig(credentials.email, credentials.password);
const privateToken = 'invented-local-owner-token';
const host = { host: new URL(publicOrigin).host };
const proxy = { ...host, 'x-otherme-public-ip': '192.0.2.1' };
const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const setup = (options: Partial<Parameters<typeof createApp>[0]> = {}) =>
  createApp({ store: new SqliteStore(), token: privateToken, seed: false, ...options });

function login(app: ReturnType<typeof setup>, headers: Record<string, string>, device: 'browser' | 'phone' = 'browser', input = credentials) {
  return app.inject({ method: 'POST', url: '/v1/auth/login', headers, payload: { ...input, device } });
}

test('public host and proxy marker both fail closed before CORS or private auth exceptions', async t => {
  const app = setup();
  t.after(() => app.close());
  for (const headers of [host, { 'x-otherme-public-ip': '192.0.2.1' }, { host: 'OTHERME.JSTARSTUDIOS.COM.:443' }]) {
    const request = await app.inject({ url: '/v1/health', headers: { ...headers, ...auth(privateToken) } });
    assert.equal(request.statusCode, 503);
    assert.equal(request.json().error, 'public_auth_unavailable');
    const preflight = await app.inject({ method: 'OPTIONS', url: '/v1/auth/login', headers: { ...headers,
      origin: publicOrigin, 'access-control-request-method': 'POST' } });
    assert.equal(preflight.statusCode, 503);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
  }
  assert.equal((await app.inject('/v1/health')).statusCode, 200);
  assert.equal((await app.inject({ url: '/v1/session', headers: auth(privateToken) })).statusCode, 200);
});

test('public requests can load frontend assets, but cannot reach local endpoints or use a different Origin', async t => {
  const runtime = fileURLToPath(new URL('../.runtime/', import.meta.url));
  mkdirSync(runtime, { recursive: true });
  const desktopDir = mkdtempSync(join(runtime, 'auth-test-'));
  writeFileSync(join(desktopDir, 'index.html'), '<!doctype html><title>Test</title>');
  const invalidConfig = join(desktopDir, 'invalid.json');
  t.after(() => rmSync(desktopDir, { recursive: true, force: true }));
  assert.equal(readOwnerConfig(invalidConfig), undefined);
  writeFileSync(invalidConfig, '{"version":1,"password":"plaintext fixture"}');
  assert.equal(readOwnerConfig(invalidConfig), undefined);
  await assert.rejects(makeOwnerConfig(credentials.email, 'too-short'), /password_too_short/);
  const app = setup({ publicOwner: config, desktopDir, allowedOrigins: ['https://private.example.test'] });
  t.after(() => app.close());
  assert.equal((await app.inject({ url: '/', headers: proxy })).statusCode, 200);
  for (const [method, url] of [
    ['GET', '/v1/health?probe=1'], ['HEAD', '/%761/%68ealth'], ['GET', '/v1%2Fhealth'],
    ['GET', '/v1/launcher'], ['GET', '/%761/%6cauncher'],
    ['POST', '/%761/%6cocal-provision'], ['OPTIONS', '/v1/%6cocal-provision'],
  ] as const) {
    const response = await app.inject({ method, url, headers: { ...proxy, ...auth(privateToken), origin: publicOrigin,
      ...(method === 'OPTIONS' ? { 'access-control-request-method': 'POST' } : {}) } });
    assert.equal(response.statusCode, 404, url);
    assert.doesNotMatch(response.body, /invented-local-owner-token/);
  }
  for (const origin of ['http://localhost:3210', 'https://private.example.test', publicOrigin + '/', 'null', '']) {
    const denied = await login(app, { ...proxy, origin });
    assert.equal(denied.statusCode, 403, origin);
    assert.equal(denied.json().error, 'origin_denied');
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
  }
  const allowed = await app.inject({ method: 'OPTIONS', url: '/v1/auth/login', headers: { ...proxy,
    origin: publicOrigin, 'access-control-request-method': 'POST' } });
  assert.equal(allowed.statusCode, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], publicOrigin);
  assert.equal((await app.inject({ url: '/%761/session', headers: { ...proxy, ...auth(privateToken) } })).statusCode, 401);
  const provision = await app.inject({ method: 'POST', url: '/v1/local-provision', headers: { origin: 'http://localhost:3210' },
    payload: { confirmLocalDemo: true } });
  assert.equal(provision.json().token, privateToken);
  assert.equal((await login(app, {})).statusCode, 404);
});

test('public sessions are separate, expire and support both logout operations', async t => {
  let at = Date.now();
  const app = setup({ publicOwner: config, now: () => at });
  t.after(() => app.close());
  const browser = await login(app, { ...proxy, origin: publicOrigin });
  const phone = await login(app, host, 'phone');
  const expiring = await login(app, proxy);
  for (const result of [browser, phone, expiring]) {
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.match(result.json().token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(result.json().token, 'base64url').length, 32);
  }
  const browserToken: string = browser.json().token;
  const phoneToken: string = phone.json().token;
  assert.notEqual(browserToken, phoneToken);
  const session = (token: string, headers = host) => app.inject({ url: '/v1/session', headers: { ...headers, ...auth(token) } });
  const logout = (others: boolean, token: string) => app.inject({ method: 'POST', url: `/v1/auth/logout${others ? '-others' : ''}`,
    headers: { ...proxy, ...auth(token) }, payload: {} });
  assert.equal((await session(browserToken)).statusCode, 200);
  assert.equal((await app.inject({ url: '/v1/session', headers: auth(phoneToken) })).statusCode, 401);
  assert.equal((await session(privateToken)).json().error, 'owner_auth_required');
  assert.equal((await logout(true, privateToken)).statusCode, 401);
  assert.deepEqual((await logout(false, browserToken)).json(), { ok: true });
  assert.equal((await session(browserToken)).statusCode, 401);
  const peer = await login(app, proxy, 'phone');
  at += 12 * 60 * 60_000;
  assert.equal((await session(expiring.json().token)).json().error, 'owner_auth_required');
  assert.equal((await session(phoneToken)).statusCode, 200);
  assert.deepEqual((await logout(true, phoneToken)).json(), { ok: true });
  assert.equal((await session(peer.json().token)).statusCode, 401);
  assert.equal((await session(phoneToken)).statusCode, 200);
  at += 30 * 24 * 60 * 60_000;
  assert.equal((await logout(false, phoneToken)).statusCode, 401);
});

test('search rechecks the owner session after parsing each request',async t=>{
  let at=Date.now();
  const app=setup({publicOwner:config,now:()=>at});
  t.after(()=>app.close());
  app.addHook('preValidation',async request=>{
    if(request.url.startsWith('/v1/message-search'))at+=12*60*60_000;
  });
  for(const url of ['/v1/message-search','/v1/message-search/open']){
    const session=await login(app,proxy);
    assert.equal(session.statusCode,200);
    const payload=url.endsWith('/open')?{conversationId:'c',memberId:'c',messageId:'m',sourceEpoch:0,sourceVersion:'v'}:{query:'private'};
    const response=await app.inject({method:'POST',url,headers:{...proxy,...auth(session.json().token)},payload});
    assert.equal(response.statusCode,401);
  }
});

test('failed logins are capped by normalized IP and globally, with no scrypt queue', async t => {
  let at = Date.now();
  const app = setup({ publicOwner: config, now: () => at });
  t.after(() => app.close());
  const from = (ip: string) => ({ ...host, 'x-otherme-public-ip': ip });
  const fail = (ip: string) => login(app, from(ip), 'browser', { ...credentials, password: 'wrong-password' });
  const simultaneous = await Promise.all([fail('192.0.2.8'), fail('192.0.2.8')]);
  assert.deepEqual(simultaneous.map(result => result.statusCode).sort(), [401, 429]);
  assert.equal(simultaneous.find(result => result.statusCode === 429)?.headers['retry-after'], '1');
  assert.equal((await login(app, from('192.0.2.8'), 'browser', { ...credentials, email: 'unknown@example.test' })).json().error, 'owner_auth_required');
  for (let attempt = 0; attempt < 3; attempt++) assert.equal((await fail('::ffff:c000:208')).statusCode, 401);
  const locked = await login(app, from('::ffff:192.0.2.8'));
  assert.equal(locked.statusCode, 429);
  assert.equal(locked.headers['retry-after'], '900');
  assert.equal((await login(app, from('192.0.2.8, 192.0.2.9'))).statusCode, 400);
  for (let attempt = 0; attempt < 25; attempt++) assert.equal((await fail(`198.51.100.${attempt}`)).statusCode, 401);
  assert.equal((await login(app, from('192.0.2.9'))).statusCode, 429);
  at += 15 * 60_000;
  assert.equal((await login(app, from('192.0.2.8'))).statusCode, 200);
});
