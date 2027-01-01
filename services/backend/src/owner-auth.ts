import type { Preview, PushSender } from './android-push.ts';
import { createHash, createHmac, randomUUID, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP, SocketAddress } from 'node:net';
import { dirname } from 'node:path';
import { z } from 'zod';

export const publicOrigin = 'https://otherme.jstarstudios.com';
export const publicIpHeader = 'x-otherme-public-ip';
export const ownerConfigPath = new URL('../../../.runtime/public-owner.json', import.meta.url);
export const isPublicHost = (host: string | undefined) => /^otherme\.jstarstudios\.com\.?(?::\d+)?$/i.test(host ?? '');

export function canonicalIp(value: string) {
  const family = isIP(value);
  if (!family) return;
  return SocketAddress.parse(family === 6 ? `[${value}]:0` : `${value}:0`)?.address.replace(/^::ffff:/, '');
}

const email = z.string().trim().toLowerCase().max(254).email();
const password = z.string().min(1).max(1024);
export const loginInput = z.object({ email, password, device: z.enum(['browser', 'phone']) }).strict();
const ownerConfig = z.object({
  version: z.literal(1), email, salt: z.string().regex(/^[a-f0-9]{32}$/), hash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type OwnerConfig = z.infer<typeof ownerConfig>;

// OWASP scrypt baseline: N=2^17, r=8, p=1. maxmem includes OpenSSL overhead.
const hashPassword = (value: string, salt: string) => new Promise<Buffer>((resolve, reject) => {
  scrypt(value, Buffer.from(salt, 'hex'), 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 144 * 1024 * 1024 },
    (error, key) => error ? reject(error) : resolve(key));
});
const digest = (value: string) => createHash('sha256').update(value).digest();

export async function makeOwnerConfig(ownerEmail: string, ownerPassword: string): Promise<OwnerConfig> {
  const normalized = email.parse(ownerEmail);
  const secret = password.parse(ownerPassword);
  if ([...secret].length < 15) throw new Error('password_too_short');
  const salt = randomBytes(16).toString('hex');
  return { version: 1, email: normalized, salt, hash: (await hashPassword(secret, salt)).toString('hex') };
}

export function readOwnerConfig(path: string | URL = ownerConfigPath): OwnerConfig | undefined {
  try { return ownerConfig.parse(JSON.parse(readFileSync(path, 'utf8'))); }
  catch { return undefined; }
}

const minute = 60_000;
const failureWindow = 15 * minute;
const maxIpFailures = 5;
const maxFailures = 30;
const maxSessions = 64;
const duration = { browser: 12 * 60 * minute, phone: 30 * 24 * 60 * minute };

const hexDigest = z.string().regex(/^[a-f0-9]{64}$/);
const sessionRecord = z.object({
  expiry: z.number().int().positive(), device: loginInput.shape.device,
  pushToken: z.string().min(20).max(4096).optional(),
}).strict();
const snapshot = z.object({
  mac: hexDigest, records: z.array(z.tuple([hexDigest, sessionRecord])).max(maxSessions),
}).strict();

export class OwnerSessions {
  private readonly sessions = new Map<string, z.infer<typeof sessionRecord>>();
  private unavailable = false;
  get available() { return !this.unavailable; }
  private readonly tagKey=randomBytes(32);
  private readonly alerts = new Map<string, string>();
  private readonly ipFailures = new Map<string, number>();
  private failures = 0;
  private resetAt = 0;
  private verifying = false;

  constructor(private readonly config: OwnerConfig, private readonly now: () => number, private readonly path?: string) {
    if (!path) return;
    try {
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (!file) return;
      if (!file.isFile() || (file.mode & 0o077) || file.size > 2_000_000) throw new Error();
      const { mac, records } = snapshot.parse(JSON.parse(readFileSync(path, 'utf8')));
      // A new credential generation starts empty, as does a tampered snapshot.
      if (!timingSafeEqual(Buffer.from(mac, 'hex'), this.mac(records))) return;
      const at = now();
      for (const [key, record] of records) {
        if (record.expiry > at) this.sessions.set(key, record);
      }
      // Never restore authorization or push delivery from a read-only store.
      this.persist();
    } catch {
      this.sessions.clear();
      this.unavailable = true;
    }
  }

  private mac(records: z.infer<typeof snapshot>['records']) {
    const { email, salt, hash } = this.config;
    return createHmac('sha256', Buffer.from(hash, 'hex'))
      .update(JSON.stringify(['owner-sessions-v1', email, salt, records])).digest();
  }

  // Single writer. Never acknowledge a mutation before the replacement is durable.
  private persist() {
    if (!this.path) return;
    const temp = this.path + '.' + randomUUID();
    try {
      const now = this.now();
      for (const [key, session] of this.sessions) if (session.expiry <= now) this.sessions.delete(key);
      const records = [...this.sessions];
      const data = JSON.stringify({ mac: this.mac(records).toString('hex'), records });
      writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true });
      renameSync(temp, this.path);
      const dir = openSync(dirname(this.path), 'r');
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch {
      this.sessions.clear();
      this.unavailable = true;
      // If storage is full, dropping the old snapshot can still prevent stale revocations on restart.
      try { unlinkSync(this.path); } catch {
        // A non-writable directory can still contain a writable snapshot. Invalidate
        // it in place so restoring directory permissions cannot revive old sessions.
        try {
          const fd = openSync(this.path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const file = fstatSync(fd);
            if (file.isFile() && file.nlink === 1 && !(file.mode & 0o077)) {
              ftruncateSync(fd, 0);
              fsyncSync(fd);
            }
          } finally { closeSync(fd); }
        } catch { /* Fully read-only storage requires operator recovery. */ }
      }
      try { unlinkSync(temp); } catch { /* Best effort only. */ }
      throw new Error('public_auth_unavailable');
    }
  }

  async login(input: z.infer<typeof loginInput>, ip: string) {
    if (this.unavailable) throw new Error('public_auth_unavailable');
    // Each verification costs about 128 MiB. Do not accumulate a queue.
    if (this.verifying) return { retryAfter: 1 };
    const at = this.now();
    if (at >= this.resetAt) {
      this.failures = 0;
      this.ipFailures.clear();
      this.resetAt = at + failureWindow;
    }
    const failures = this.ipFailures.get(ip) ?? 0;
    if (failures >= maxIpFailures || this.failures >= maxFailures)
      return { retryAfter: Math.ceil((this.resetAt - at) / 1000) };
    this.verifying = true;
    try {
      const hash = await hashPassword(input.password, this.config.salt);
      const passwordMatches = timingSafeEqual(hash, Buffer.from(this.config.hash, 'hex'));
      const emailMatches = timingSafeEqual(digest(input.email), digest(this.config.email));
      if (!passwordMatches || !emailMatches) {
        this.failures++;
        this.ipFailures.set(ip, failures + 1);
        return {};
      }
      if (this.unavailable) throw new Error('public_auth_unavailable');
      const issuedAt = this.now();
      for (const [key, session] of this.sessions) if (session.expiry <= issuedAt) this.sessions.delete(key);
      if (this.sessions.size >= maxSessions) {
        const oldest = this.sessions.keys().next();
        if (!oldest.done) this.sessions.delete(oldest.value);
      }
      const token = randomBytes(32).toString('base64url');
      this.sessions.set(digest(token).toString('hex'), {expiry:issuedAt + duration[input.device],device:input.device});
      this.persist();
      return { token };
    } finally { this.verifying = false; }
  }

  authenticate(authorization: string | undefined) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? '')?.[1];
    if (!token) return;
    const key = digest(token).toString('hex');
    const expiry = this.sessions.get(key)?.expiry;
    if (expiry === undefined) return;
    if (expiry > this.now()) return key;
    this.sessions.delete(key);
  }

  registerPhone(key: string, token: string|null) {
    const session=this.sessions.get(key);
    if (!session || session.device!=='phone' || session.expiry<=this.now()) return false;
    for (const other of this.sessions.values()) if (other.pushToken===token) delete other.pushToken;
    if (token) session.pushToken=token;
    else delete session.pushToken;
    this.persist();
    return true;
  }

  notify(conversationId: string, preview:Preview, send: PushSender) {
    const recipients=[...this.sessions.values()].filter(s=>s.pushToken && s.expiry>this.now());
    if (!recipients.length) return;
    // Keep WhatsApp identifiers off the push service. Lookup requires an authenticated profile.
    const alertId=randomUUID();
    const tag=createHmac('sha256',this.tagKey).update(conversationId).digest('hex');
    this.alerts.set(alertId,conversationId);
    if (this.alerts.size>512) {
      const oldest=this.alerts.keys().next();
      if (!oldest.done) this.alerts.delete(oldest.value);
    }
    for (const {pushToken} of recipients) if (pushToken)
      void send(pushToken,alertId,tag,preview).catch(()=>console.warn('Android notification delivery failed.'));
  }

  alertTarget(alertId:string) { return this.alerts.get(alertId); }

  logout(key: string) { this.sessions.delete(key); this.persist(); }

  logoutOthers(key: string) {
    for (const other of this.sessions.keys()) if (other !== key) this.sessions.delete(other);
    this.persist();
  }
}
