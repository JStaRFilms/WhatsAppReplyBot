import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as flush } from 'node:timers/promises';
import { SqliteStore, Workflow } from '@replybot/core';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { WhatsAppAdapter } from '../src/whatsapp.ts';

function fixture(requireLock = true, clock = Date.now) {
  const auth = mkdtempSync(join(tmpdir(), 'otherme-synthetic-adapter-'));
  writeFileSync(join(auth, 'owner-identity.json'), JSON.stringify({ owner: '456@s.whatsapp.net' }));
  const store = new SqliteStore(); const flow = new Workflow(store, 'a'); let losses = 0;
  const adapter = new WhatsAppAdapter(flow, auth, async () => {}, () => { losses++; }, clock, requireLock);
  return { auth, store, flow, adapter, losses: () => losses, dispose: () => { store.close(); rmSync(auth, { recursive: true, force: true }); } };
}

test('same-owner repair verifies before ingestion; wrong owner and a removed lock never ingest', async () => {
  for (const scenario of ['same', 'different', 'missing'] as const) {
    const f = fixture(); const ev = new EventEmitter(); let ended = 0;
    const creds: { me?: { id: string } } = {};
    const state = { creds, keys: {} };
    Object.defineProperties(f.adapter, {
      loadAuth: { value: async () => ({ state, saveCreds: async () => {} }) },
      makeSocket: { value: () => ({ ev, end: () => { ended++; } }) },
    });
    try {
      await f.adapter.start(); if (scenario === 'missing') unlinkSync(join(f.auth, 'owner-identity.json'));
      state.creds.me = { id: scenario === 'different' ? '999:1@s.whatsapp.net' : '456:1@s.whatsapp.net' };
      ev.emit('connection.update', { connection: 'open' });
      ev.emit('contacts.upsert', [{ id: '123@s.whatsapp.net', name: 'Synthetic' }]);
      ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: '123@s.whatsapp.net', id: 'same-id', fromMe: false }, messageTimestamp: Math.floor(Date.now()/1000), message: { conversation: 'Synthetic only' } }] });
      await f.adapter['events'];
      assert.equal(f.store.conversations('a').length, scenario === 'same' ? 1 : 0);
      assert.equal(f.store.messages('a', '123@s.whatsapp.net').length, scenario === 'same' ? 1 : 0);
      if (scenario !== 'same') { assert.equal(f.adapter.snapshot().state, 'error'); assert.equal(ended, 1); }
    } finally { await f.adapter.stop(); f.dispose(); }
  }
});

test('saved mismatched owner never opens a socket or rewrites auth; registered false alone does not reject the right owner', async () => {
  for (const sameOwner of [false, true]) {
    const f = fixture(); const ev = new EventEmitter(); let sockets = 0;
    const state = { creds: { registered: false, me: { id: sameOwner ? '456:1@s.whatsapp.net' : '999:1@s.whatsapp.net' } }, keys: {} };
    const path = join(f.auth, 'creds.json'); const saved = JSON.stringify(state.creds);
    writeFileSync(path, saved); const lock = readFileSync(join(f.auth, 'owner-identity.json'));
    Object.defineProperties(f.adapter, {
      loadAuth: { value: async () => ({ state, saveCreds: async () => assert.fail('must not rewrite auth') }) },
      makeSocket: { value: () => { sockets++; return { ev, end: () => {} }; } },
    });
    try {
      await f.adapter.start();
      assert.equal(sockets, sameOwner ? 1 : 0);
      if (sameOwner) {
        ev.emit('connection.update', { connection: 'open' });
        assert.equal(f.adapter.snapshot().state, 'connected');
      } else {
        assert.equal(f.adapter.snapshot().state, 'error');
        assert.match(f.adapter.snapshot().error ?? '', /different number.*Relink this profile.*Create profile/);
      }
      assert.equal(readFileSync(path, 'utf8'), saved);
      assert.deepEqual(readFileSync(join(f.auth, 'owner-identity.json')), lock);
      assert.deepEqual(f.store.conversations('a'), []);
    } finally { await f.adapter.stop(); f.dispose(); }
  }
});

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('shutdown wins an in-flight auth startup and clears connection callback only once', async () => {
  const f = fixture(); const { promise: authLoaded, resolve: release } = deferred();
  const { promise: loading, resolve: entered } = deferred();
  let sockets = 0;
  Object.defineProperties(f.adapter, {
    loadAuth: { value: async () => { entered(); await authLoaded; throw new Error('synthetic auth read failed'); } },
    makeSocket: { value: () => { sockets++; throw new Error('must not create a socket'); } },
  });
  try {
    const startup = f.adapter.start(); await loading; const stopped = f.adapter.quiesce();
    release(); await assert.rejects(startup, /synthetic auth read failed/); await stopped; await f.adapter.quiesce();
    assert.equal(sockets, 0); assert.equal(f.losses(), 1);
    await assert.rejects(f.adapter.start(), /profile_transition_in_progress/);
  } finally { release(); await f.adapter.stop(); f.dispose(); }
});

test('shutdown drains the socket close and admitted credential write, and rejects late credential events', async () => {
  const f = fixture(); const ev = new EventEmitter(); let writes = 0;
  const { promise: saving, resolve: entered } = deferred();
  const { promise: finish, resolve: release } = deferred();
  const { promise: socketClosed, resolve: finishClose } = deferred();
  Object.defineProperties(f.adapter, {
    loadAuth: { value: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => { writes++; entered(); await finish; } }) },
    makeSocket: { value: () => ({ ev, end: () => socketClosed }) },
  });
  try {
    await f.adapter.start(); ev.emit('creds.update', {}); await saving;
    let stopped = false; const closing = f.adapter.quiesce().then(() => { stopped = true; });
    ev.emit('creds.update', {}); ev.emit('connection.update', { connection: 'close' });
    await flush(); assert.equal(stopped, false);
    release(); await flush(); assert.equal(stopped, false);
    finishClose(); await closing;
    ev.emit('creds.update', {}); await f.adapter['events'];
    assert.equal(writes, 1); assert.equal(f.adapter.snapshot().state, 'disconnected'); assert.equal(f.losses(), 1);
  } finally { release(); finishClose(); await f.adapter.stop(); f.dispose(); }
});

const disconnect = (socket: EventEmitter, code: number, tag?: string) => {
  socket.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: code }, data: { tag } } } });
};

test('wrong-owner pairing rejects before restart-required and ignores late socket events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(), ev = new EventEmitter();
  const lock = join(f.auth, 'owner-identity.json'), original = readFileSync(lock);
  const creds: { me?: { id: string } } = {};
  let sockets = 0, ended = 0, writes = 0;
  Object.defineProperties(f.adapter, {
    loadAuth: { value: async () => ({ state: { creds, keys: {} }, saveCreds: async () => { writes++; } }) },
    makeSocket: { value: () => { sockets++; return { ev, end: () => { ended++; } }; } },
  });
  try {
    await f.adapter.start();
    const message = { type: 'notify', messages: [{ key: { remoteJid: '123@s.whatsapp.net', id: 'wrong', fromMe: false },
      messageTimestamp: Math.floor(Date.now()/1000), message: { conversation: 'Synthetic only' } }] };
    ev.emit('messages.upsert', message);
    ev.emit('creds.update', {});
    creds.me = { id: '999:1@s.whatsapp.net' };
    ev.emit('creds.update', { me: creds.me });
    disconnect(ev, DisconnectReason.restartRequired);
    const rejected = f.adapter.snapshot();
    assert.equal(rejected.state, 'error');
    assert.match(rejected.error ?? '', /different number.*Create profile/);
    assert.equal(rejected.qr, null);
    creds.me = { id: '456:1@s.whatsapp.net' };
    ev.emit('creds.update', { me: creds.me });
    ev.emit('connection.update', { qr: 'late' });
    ev.emit('connection.update', { connection: 'open' });
    ev.emit('messages.upsert', message);
    t.mock.timers.tick(60_000); await flush(); await f.adapter['events'];
    assert.deepEqual(f.adapter.snapshot(), rejected);
    assert.equal(sockets, 1); assert.equal(ended, 1); assert.equal(writes, 0);
    assert.deepEqual(readFileSync(lock), original);
    assert.deepEqual(f.store.conversations('a'), []);
  } finally { await f.adapter.stop(); f.dispose(); }
});

test('restart-required waits for saved credentials; transient drops back off and stop cancels retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 100_000, loads = 0;
  const f = fixture(true, () => now), sockets: EventEmitter[] = [];
  const creds: { me?: { id: string } } = {};
  const { promise: saving, resolve: entered } = deferred();
  const { promise: save, resolve: finishSave } = deferred();
  Object.defineProperties(f.adapter, {
    loadAuth: { value: async () => { loads++; return {
      state: { creds, keys: {} },
      saveCreds: async () => { entered(); await save; },
    }; } },
    makeSocket: { value: () => { const ev = new EventEmitter(); sockets.push(ev); return { ev, end: async () => {} }; } },
  });
  try {
    await f.adapter.start();
    const first = sockets[0]; assert.ok(first);
    creds.me = { id: '456:1@s.whatsapp.net' };
    first.emit('creds.update', { me: creds.me });
    disconnect(first, DisconnectReason.restartRequired);
    await saving;
    t.mock.timers.tick(1000); await flush(); assert.equal(loads, 1, 'new socket must not load stale credentials');
    finishSave(); await flush(); assert.equal(sockets.length, 2);
    for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) {
      const socket = sockets.at(-1); assert.ok(socket);
      socket.emit('connection.update', { connection: 'open' });
      f.adapter.requireReady();
      disconnect(socket, DisconnectReason.connectionLost);
      assert.equal(f.adapter.snapshot().state, 'disconnected');
      t.mock.timers.tick(delay - 1); await flush(); assert.equal(sockets.at(-1), socket);
      t.mock.timers.tick(1); await flush(); assert.notEqual(sockets.at(-1), socket);
    }
    const stable = sockets.at(-1); assert.ok(stable);
    stable.emit('connection.update', { connection: 'open' });
    now += 60_000;
    disconnect(stable, DisconnectReason.unavailableService);
    t.mock.timers.tick(1000); await flush();
    const replacement = sockets.at(-1); assert.ok(replacement); assert.notEqual(replacement, stable);
    disconnect(replacement, DisconnectReason.connectionClosed);
    const count = sockets.length;
    await f.adapter.stop(); t.mock.timers.tick(60_000); await flush();
    assert.equal(sockets.length, count);
  } finally { finishSave(); await f.adapter.stop(); f.dispose(); }
});

test('logout, conflicts and invalid sessions never create an automatic replacement socket', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [code, tag] of [[DisconnectReason.loggedOut], [DisconnectReason.connectionReplaced],
    [DisconnectReason.badSession], [DisconnectReason.connectionLost, 'conflict']] as const) {
    const f = fixture(), ev = new EventEmitter(); let sockets = 0;
    Object.defineProperties(f.adapter, {
      loadAuth: { value: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }) },
      makeSocket: { value: () => { sockets++; return { ev, end: async () => {} }; } },
    });
    try {
      await f.adapter.start(); disconnect(ev, code, tag);
      t.mock.timers.tick(60_000); await flush();
      assert.equal(sockets, 1); assert.equal(f.adapter.snapshot().state, 'error');
    } finally { await f.adapter.stop(); f.dispose(); }
  }
});

test('adapter passes fetched WA Web version, caches it across reconnects, and invalidates cache on 405', async () => {
  const f = fixture();
  const seenVersions: unknown[] = [];
  const sockets: EventEmitter[] = [];
  let fetches = 0;
  Object.defineProperties(f.adapter, {
    loadAuth: { value: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }) },
    loadVersion: { value: async () => { fetches++; return [2, 3000, 1056776230 + fetches]; } },
    makeSocket: { value: (cfg: { version?: unknown }) => { seenVersions.push(cfg.version); const ev = new EventEmitter(); sockets.push(ev); return { ev, end: async () => {} }; } },
  });
  try {
    await f.adapter.start();
    assert.equal(fetches, 1);
    assert.deepEqual(seenVersions[0], [2, 3000, 1056776231]);
    await f.adapter.stop();
    await f.adapter.start();
    assert.equal(fetches, 1);
    assert.deepEqual(seenVersions[1], [2, 3000, 1056776231]);
    disconnect(sockets[1]!, 405);
    assert.equal(f.adapter.snapshot().state, 'error');
    assert.match(f.adapter.snapshot().error ?? '', /405/);
    await f.adapter.start();
    assert.equal(fetches, 2);
    assert.deepEqual(seenVersions[2], [2, 3000, 1056776232]);
  } finally { await f.adapter.stop(); f.dispose(); }
});
