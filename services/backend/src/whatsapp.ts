import makeWASocket, { useMultiFileAuthState, fetchLatestWaWebVersion, fetchLatestBaileysVersion, jidNormalizedUser, isJidGroup, isJidBroadcast, isJidNewsletter, DisconnectReason, proto, generateMessageIDV2, normalizeMessageContent, type WAMessage, type WAMessageContent, type Contact, type WAVersion } from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { z } from 'zod';
import { DomainError, historyDigest, automaticDecision, automaticTrigger, partialMessage, eventIdentity, aiAccess, inPermittedHours, type Workflow, type MessageMutation, type Message, type Conversation, type OutgoingReceipt } from '@replybot/core';
import { directJid, normalizeWhatsApp, isViewOnce, hasReplayRestriction, inspectHistoryRaw, decodeStoredMessage, attachmentIdentity, messageId } from './whatsapp-normalize.ts';
import { downloadAttachment, mediaDeadline } from './whatsapp-media.ts';
import { baileysLogger, safeWhatsAppError } from './whatsapp-diagnostics.ts';
import { decryptSecretEdit } from './whatsapp-secret-edit.ts';
import type { ReplyPresence } from './reply-window.ts';

export const WhatsAppStatus = z.object({
  state: z.enum(['disconnected','connecting','qr','connected','error']), qr: z.string().nullable(),
  error: z.string().nullable(), historyMessages: z.number(),
});
export type WhatsAppStatus = z.infer<typeof WhatsAppStatus>;
const Disconnect = z.object({ output: z.object({ statusCode: z.number().int().min(100).max(599) }), message: z.string().optional(), data: z.object({ tag: z.string() }).optional().catch(undefined) });
const protocolType = proto.Message.ProtocolMessage.Type;
const messageSecret = (raw?: WAMessage) => raw?.message?.messageContextInfo?.messageSecret ?? raw?.messageSecret;
const encodeMessage = (message: WAMessage) => JSON.stringify({protobuf:Buffer.from(proto.WebMessageInfo.encode(message).finish()).toString('base64')});
const recoverableDisconnects = new Set<number>([
  DisconnectReason.connectionClosed, DisconnectReason.connectionLost, DisconnectReason.restartRequired, DisconnectReason.unavailableService,
  502, 504, // WebSocket upgrade can report an upstream gateway failure.
]);
async function fetchLatestProtocolVersion(): Promise<WAVersion | undefined> {
  const opts = () => ({ signal: AbortSignal.timeout(5000) });
  try {
    const wa = await fetchLatestWaWebVersion(opts());
    if (wa.isLatest) return wa.version;
  } catch {}
  try {
    const baileys = await fetchLatestBaileysVersion(opts());
    if (baileys.isLatest) return baileys.version;
  } catch {}
  return undefined;
}
export class WhatsAppAdapter {
  private readonly loadAuth = useMultiFileAuthState;
  private readonly makeSocket = makeWASocket;
  private readonly loadVersion: (() => Promise<WAVersion | undefined>) | undefined = undefined;
  private cachedVersion: { version: WAVersion; fetchedAt: number } | undefined;
  private socket: ReturnType<typeof makeWASocket> | undefined;
  private verifiedSocket: ReturnType<typeof makeWASocket> | undefined;
  private status: WhatsAppStatus = { state: 'disconnected', qr: null, error: null, historyMessages: 0 };
  private pairing: { id: string; unpaired: () => boolean } | undefined;
  private starting: Promise<void> | undefined;
  private stopped = false;
  private sealed = false;
  private generation = 0;
  private stopping: Promise<void> | undefined;
  private rejectedSocketClosed: Promise<void> | undefined;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempts = 0;
  private protocolRetryOwner: string | undefined;
  private openedAt = 0;
  private events: Promise<void> = Promise.resolve();
  private preOpenEvents: Array<() => Promise<void>> = [];
  private credentialsSaved: Promise<void> = Promise.resolve();
  private batchItems = 0;
  private batchStartedAt = 0;
  private connectionLife = new AbortController();
  private readonly presence = new Map<string, () => void>();
  private readonly presenceLanes = new Map<string, Promise<void>>();
  constructor(private readonly flow: Workflow, private readonly authDir: string,
    private readonly incoming: (message: Message) => Promise<void>,private readonly onConnectionLost?:()=>void,
    private readonly clock = Date.now, private readonly requireOwnerLock = false) { flow.store.inspectHistoryRaw = inspectHistoryRaw; }
  snapshot(): WhatsAppStatus { return { ...this.status }; }
  requireReady(): void { if (this.status.state !== 'connected' || !this.socket || this.verifiedSocket !== this.socket) throw new DomainError('whatsapp_not_connected', 503); }
  get pairingId(): string | undefined {
    // Baileys updates live credentials before the post-scan restart, well before open.
    return this.pairing?.unpaired() ? this.pairing.id : undefined;
  }
  cancelPairing(id: string): Promise<void> | undefined {
    if (this.verifiedSocket || this.stopped || this.sealed || this.pairingId !== id) return;
    // Invalidate the socket and pending retry synchronously, before draining either.
    this.status = { ...this.status, state: 'disconnected', qr: null, error: null };
    return this.stop();
  }
  start(): Promise<void> { return this.startConnection(false); }
  private async startConnection(automatic: boolean): Promise<void> {
    if (this.sealed || this.stopping) throw new DomainError('profile_transition_in_progress', 409);
    if (this.starting) return this.starting;
    if (this.socket && ['connecting','connected','qr'].includes(this.status.state)) return;
    if (!automatic) this.protocolRetryOwner = undefined;
    this.stopped = false;
    clearTimeout(this.reconnect); this.reconnect = undefined;
    this.starting = this.connect(this.generation);
    try { await this.starting; }
    catch (error) { this.pairing = undefined; throw error; }
    finally { this.starting = undefined; }
  }
  private scheduleReconnect(generation: number): void {
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.reconnectAttempts++, 5));
    this.reconnect = setTimeout(() => {
      this.reconnect = undefined;
      if (this.stopped || this.sealed || generation !== this.generation) return;
      void this.startConnection(true).catch(() => {
        if (!this.stopped && generation === this.generation) this.fail('WhatsApp reconnection failed. Check the saved login and use Connect WhatsApp again.');
      });
    }, delay);
  }
  private async connect(generation: number): Promise<void> {
    await this.rejectedSocketClosed;
    // Baileys may ask for a new socket immediately after emitting pairing credentials.
    await this.credentialsSaved;
    if (this.stopped || this.sealed || generation !== this.generation) return;
    const ownerPath = join(this.authDir, 'owner-identity.json');
    let owner: string | undefined;
    if (this.requireOwnerLock || existsSync(ownerPath)) {
      try { owner = z.object({ owner: z.string().min(1) }).parse(JSON.parse(readFileSync(ownerPath, 'utf8'))).owner; }
      catch { throw new DomainError('owner_identity_required', 409); }
    }
    mkdirSync(this.authDir, { recursive: true, mode: 0o700 });
    const { state, saveCreds } = await this.loadAuth(this.authDir);
    if (this.stopped || this.sealed || generation !== this.generation) return;
    if (owner && state.creds.me && jidNormalizedUser(state.creds.me.id) !== owner) {
      this.stopped = true;
      this.fail('The saved WhatsApp login belongs to a different number. In Settings, choose “Relink this profile” for the original number or “Create profile” for a different number.');
      return;
    }
    const savedOwner = jidNormalizedUser(state.creds.me?.id);
    // Never let an automatic protocol refresh fall through to a new pairing.
    const retryOwner = this.protocolRetryOwner;
    if (retryOwner && savedOwner !== retryOwner) {
      this.stopped = true;
      this.fail('WhatsApp login changed. Check the saved login and use Link WhatsApp again.');
      return;
    }
    owner ??= retryOwner;
    const unpaired = () => !state.creds.me && !state.creds.registered;
    const pairing = unpaired() ? { id: this.pairingId ?? randomUUID(), unpaired } : undefined;
    this.pairing = pairing;
    this.status = { ...this.status, state: 'connecting', qr: null, error: null };
    let version: WAVersion | undefined;
    if (this.cachedVersion && this.clock() - this.cachedVersion.fetchedAt < 6 * 60 * 60 * 1000) {
      version = this.cachedVersion.version;
    } else if (this.loadVersion || this.makeSocket === makeWASocket) {
      const fetched = await (this.loadVersion ?? fetchLatestProtocolVersion)();
      if (this.stopped || this.sealed || generation !== this.generation) return;
      if (fetched) { version = fetched; this.cachedVersion = { version: fetched, fetchedAt: this.clock() }; }
    }
    const socket = this.makeSocket({ auth: state, logger: baileysLogger,
      ...(version ? { version } : {}),
      browser: ['Otherme','Chrome','1.0'], markOnlineOnConnect: false, syncFullHistory: false,
      generateHighQualityLinkPreview: false, emitOwnEvents: true, maxMsgRetryCount: 5,
      enableRecentMessageCache: true, enableAutoSessionRecreation: true,
      // This also filters notification and receipt stanzas before decryption.
      shouldIgnoreJid: jid => isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid),
      getMessage: async key => {
        if (this.socket !== socket || this.verifiedSocket !== socket || !key.remoteJid || !key.id) return undefined;
        const raw = this.raw(this.canonical(key.remoteJid,key.remoteJidAlt),key.id);
        // Retry requests ask us to resend our own bytes, never someone else's.
        return key.fromMe !== true || raw?.key.fromMe === true ? raw?.message ?? undefined : undefined;
      },
    });
    this.socket = socket;
    const retry = socket.messageRetryManager;
    if (retry) {
      // Baileys tries its 512-entry, five-minute cache before getMessage.
      // Apply the same account and tombstone checks to that faster path.
      const getRecent = retry.getRecentMessage.bind(retry);
      retry.getRecentMessage = (jid,id) => {
        if (this.socket !== socket || this.verifiedSocket !== socket) return undefined;
        const chat = this.flow.store.waCanonical(this.flow.accountId,jidNormalizedUser(jid));
        if (!directJid(chat) || !this.retrySourceAvailable(chat,id)) return undefined;
        const cached = getRecent(jid,id);
        const content = normalizeMessageContent(cached?.message);
        const protocol = content?.protocolMessage;
        const target = protocol?.type === protocolType.MESSAGE_EDIT ? protocol.key : content?.reactionMessage?.key;
        if (target?.id && !this.retrySourceAvailable(chat,target.id)) return undefined;
        return cached;
      };
    }
    const rejectIdentity = (message: string) => {
      if (this.verifiedSocket === socket) {
        this.connectionLife.abort(); this.clearPresence(); this.onConnectionLost?.();
      }
      this.stopped = true; this.generation++;
      this.socket = undefined; this.verifiedSocket = undefined; this.preOpenEvents = [];
      this.fail(message);
      this.rejectedSocketClosed = Promise.resolve(socket.end(new Error('owner_identity_unverified')));
      void this.rejectedSocketClosed.catch(() => {});
    };
    socket.ev.on('creds.update', update => {
      if (this.stopped || this.socket !== socket || generation !== this.generation) return;
      // Pairing can trigger a restart-required close before open or the queued save.
      const me = update.me ?? state.creds.me;
      if (owner && (me || retryOwner) && jidNormalizedUser(me?.id) !== owner) {
        rejectIdentity('This WhatsApp login belongs to a different number. Scan with the original number or choose “Create profile” in Settings for a different number.');
        return;
      }
      this.credentialsSaved = this.credentialsSaved.then(async () => {
        if (this.stopped || generation !== this.generation) return;
        if (owner && (state.creds.me || retryOwner) && jidNormalizedUser(state.creds.me?.id) !== owner) return;
        await saveCreds();
      }).catch(() => {
        if (!this.stopped && generation === this.generation) this.status = { ...this.status, error: 'WhatsApp credentials could not be saved.' };
      });
    });
    socket.ev.on('connection.update', update => {
      if (this.stopped || this.socket !== socket || generation !== this.generation) return;
      if (retryOwner && (update.qr || update.isNewLogin)) {
        rejectIdentity('WhatsApp requested a new login. Check linked devices before using Link WhatsApp.');
        return;
      }
      if (update.isNewLogin || update.connection === 'open' || !unpaired()) this.pairing = undefined;
      if (update.isNewLogin && !this.verifiedSocket) this.status = { ...this.status, state: 'connecting', qr: null };
      if (update.qr) {
        const qr = update.qr;
        this.enqueue(async () => { const image = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
          if (this.socket === socket && this.pairing === pairing && this.status.state !== 'connected') this.status = { ...this.status, state: 'qr', qr: image, error: null }; });
      }
      if (update.connection === 'open') {
        const me = state.creds.me?.id;
        const owner = jidNormalizedUser(me);
        if (!directJid(owner) || (retryOwner && owner !== retryOwner)) { rejectIdentity('WhatsApp did not provide a valid owner identity.'); return; }
        const path = join(this.authDir, 'owner-identity.json');
        try {
          if (existsSync(path)) {
            if (z.object({ owner: z.string().min(1) }).parse(JSON.parse(readFileSync(path,'utf8'))).owner !== owner) throw new Error('owner_mismatch');
          } else {
            if (this.requireOwnerLock) throw new Error('owner_identity_required');
            writeFileSync(path, JSON.stringify({ owner }), { mode: 0o600, flag: 'wx' });
          }
        } catch {
          rejectIdentity('Owner identity could not be verified. Account history was not mixed.'); return;
        }
        this.connectionLife = new AbortController();
        this.verifiedSocket = socket;
        this.openedAt = this.clock(); this.status = { ...this.status, state: 'connected', qr: null, error: null };
        for (const operation of this.preOpenEvents) this.enqueue(operation);
        this.preOpenEvents = [];
      }
      if (update.connection === 'close') {
        this.connectionLife.abort(); this.clearPresence(); this.onConnectionLost?.();
        const wasVerified = this.verifiedSocket === socket;
        if (wasVerified && this.clock() - this.openedAt >= 30000) {
          this.reconnectAttempts = 0;
          this.protocolRetryOwner = undefined;
        }
        this.socket = undefined; this.verifiedSocket = undefined; this.preOpenEvents = [];
        this.status = { ...this.status, state: 'disconnected', qr: null, error: null };
        const disconnect = Disconnect.safeParse(update.lastDisconnect?.error);
        const code = disconnect.data?.output.statusCode;
        const conflict = code === DisconnectReason.connectionReplaced || disconnect.data?.data?.tag === 'conflict';
        if (code === 405) this.cachedVersion = undefined;
        // Baileys uses 500 both for bad sessions and for unclassified socket/stream errors.
        const badSession = /\bbad[\s_-]*session\b/i.test(disconnect.data?.data?.tag ?? '')
          || /\bbad[\s_-]*session\b/i.test(disconnect.data?.message ?? '');
        const transportError = /^(WebSocket Error|Stream Errored)\b/.test(disconnect.data?.message ?? '');
        const transient500 = code === DisconnectReason.badSession && !badSession
          && (wasVerified || transportError || this.reconnectAttempts > 0) && this.reconnectAttempts < 5;
        if (code === 405 && !conflict && !badSession && !this.protocolRetryOwner
          && directJid(savedOwner) && jidNormalizedUser(state.creds.me?.id) === savedOwner) {
          this.protocolRetryOwner = savedOwner;
          this.scheduleReconnect(generation);
        } else if (!conflict && (transient500 || code !== undefined && recoverableDisconnects.has(code) || !update.lastDisconnect?.error)) {
          this.scheduleReconnect(generation);
        } else {
          console.warn('WhatsApp connection closed.', { code: code ?? null, conflict });
          this.stopped = true; this.generation++; this.reconnectAttempts = 0;
          this.fail(code === DisconnectReason.loggedOut
            ? 'WhatsApp logged out. In Settings, choose “Relink this profile” for the original number or “Create profile” for a different number.'
            : conflict ? 'Another WhatsApp connection replaced this one. Check linked devices before reconnecting.'
              : code === 405 ? 'WhatsApp rejected this client version (405). Try Link WhatsApp again to refresh the protocol version.'
                : 'WhatsApp rejected the connection. Check linked devices and the saved login before reconnecting.');
        }
      }
    });
    socket.ev.on('lid-mapping.update', mapping => {
      this.enqueueData(socket, async () => { this.canonical(mapping.lid, mapping.pn); });
    });
    socket.ev.on('contacts.upsert', contacts => {
      this.enqueueData(socket, async current => {
        await this.processBatch(contacts,current,contact => {
          const jid = this.contactChat(contact);
          this.contactNames(jid,contact);
        });
      });
    });
    socket.ev.on('contacts.update', contacts => {
      this.enqueueData(socket, async current => {
        await this.processBatch(contacts,current,contact => {
          if (contact.id) this.contactNames(this.contactChat({...contact,id:contact.id}),contact);
        });
      });
    });
    socket.ev.on('messaging-history.set', history => {
      this.enqueueData(socket, async current => {
        await this.processBatch(history.contacts,current,contact => { this.contactChat(contact); });
        await this.receiveBatch(history.messages,current,{event:'history'},() => 'backfill');
        // History messages may establish a chat. Names alone still cannot create one.
        await this.processBatch(history.contacts,current,contact => {
          this.contactNames(this.contactChat(contact),contact);
        });
      });
    });
    socket.ev.on('messages.upsert', event => {
      // A pre-open notify belongs to catch-up, even if its timestamp is recent.
      const mayBeLive = event.type === 'notify' && !event.requestId && this.verifiedSocket === socket;
      const oldestLive = this.openedAt - 5000;
      const type = event.type === 'notify' || event.type === 'append' ? event.type : 'unknown';
      this.enqueueData(socket, current => this.receiveBatch(event.messages,current,{event:'upsert',type},raw =>
        mayBeLive && Number(raw.messageTimestamp ?? 0)*1000 >= oldestLive ? 'live' : 'replay'));
    });
    socket.ev.on('messages.reaction', reactions => {
      this.enqueueData(socket, async () => {
        // This event has no upsert source. Only a matching live upsert may pause work.
        for (const event of reactions) this.receiveReaction(event.key,event.reaction,'unknown');
      });
    });
    // Known outgoing IDs are already durable before sendMessage. Observe their evidence
    // during history yields, without waiting for the bulk event lane. Unresolved aliases
    // and store errors still get the original ordered processing below.
    const receiptCurrent=()=>!this.stopped && !this.sealed && generation===this.generation && this.socket===socket && this.verifiedSocket===socket;
    const receiptNow=(key:WAMessage['key'],receipt:OutgoingReceipt):boolean=>{
      if(!receiptCurrent())return false;
      try{return this.receipt(key,receipt);}catch{return false;}
    };
    socket.ev.on('messages.update', updates => {
      const observed=updates.map(({key,update})=>{
        const level=update.status===proto.WebMessageInfo.Status.SERVER_ACK ? 'sent'
          : update.status===proto.WebMessageInfo.Status.DELIVERY_ACK ? 'delivered'
          : update.status===proto.WebMessageInfo.Status.READ ? 'read' : undefined;
        return level ? receiptNow(key,{level,source:'wa_status',observedAt:this.clock()}) : false;
      });
      this.enqueueData(socket, async () => {
        for (const [index,{ key, update }] of updates.entries()) {
          const level = update.status === proto.WebMessageInfo.Status.SERVER_ACK ? 'sent'
            : update.status === proto.WebMessageInfo.Status.DELIVERY_ACK ? 'delivered'
            : update.status === proto.WebMessageInfo.Status.READ ? 'read' : undefined;
          if (level && !observed[index]) this.receipt(key,{level,source:'wa_status',observedAt:this.clock()});
          if (this.receiveMutation(key,update.message,update.messageTimestamp) !== undefined) continue;
          if (update.messageStubType === proto.WebMessageInfo.StubType.REVOKE && key.id) {
            const chat = this.scopedChat(key,update.key);
            if (chat) this.revoke(chat,key.id,update.key?.fromMe ?? key.fromMe);
          }
        }
      });
    });
    socket.ev.on('message-receipt.update', updates => {
      const observe=({key,receipt}:(typeof updates)[number],immediate:boolean):boolean=>{
        const chat=this.receiptChat(key);
        if(!chat || !receipt.userJid || this.receiptIdentity(receipt.userJid)!==chat)return false;
        const read=Number(receipt.readTimestamp ?? 0),delivered=Number(receipt.receiptTimestamp ?? 0);
        const level=Number.isFinite(read) && read>0 ? 'read' : Number.isFinite(delivered) && delivered>0 ? 'delivered' : undefined;
        const evidence:OutgoingReceipt|undefined=level ? {level,source:'wa_recipient',observedAt:this.clock()} : undefined;
        return evidence ? immediate ? receiptNow(key,evidence) : this.receipt(key,evidence) : false;
      };
      const observed=receiptCurrent() ? updates.map(update=>observe(update,true)) : [];
      this.enqueueData(socket, async () => { for(const [index,update] of updates.entries())if(!observed[index])observe(update,false); });
    });
    socket.ev.on('messages.delete', event => {
      this.enqueueData(socket, async () => {
        const chat = 'keys' in event ? undefined : this.canonical(event.jid);
        const keys = 'keys' in event ? event.keys : this.flow.store.historyGroup(this.flow.accountId,chat ?? event.jid).memberIds
          .flatMap(id => this.flow.store.messages(this.flow.accountId,id)).map(m => ({ remoteJid: event.jid, id: m.transportId }));
        for (const key of keys) if (key.remoteJid && key.id) {
          const chat = this.scopedChat(key);
          if (chat) this.erase(chat,key.id);
        }
      });
    });
  }
  private enqueueData(socket: ReturnType<typeof makeWASocket>, operation: (current: () => boolean) => Promise<void>): void {
    const generation = this.generation;
    const active = () => !this.stopped && !this.sealed && generation === this.generation && this.socket === socket;
    const current = () => active() && this.verifiedSocket === socket;
    if (!active()) return;
    const run = async () => { if (current()) await operation(current); };
    // Do not block QR handling or shutdown while the socket waits for verification.
    if (current()) this.enqueue(run);
    else this.preOpenEvents.push(run);
  }
  private async receiveBatch(messages: readonly WAMessage[], current: () => boolean,
    batch: {event:'upsert';type:'notify'|'append'|'unknown'} | {event:'history'}, source: (raw: WAMessage) => Message['source']): Promise<void> {
    const total = messages.length;
    let stored = 0;
    try {
      await this.processBatch(messages,current,raw => { if (this.receive(raw,source(raw))) stored++; });
    } finally {
      if (total > 0) console.info('WhatsApp sync.', { ...batch, total, stored, skipped: total - stored });
    }
  }
  private async processBatch<T>(items: readonly T[], current: () => boolean, operation: (item: T) => void | Promise<void>): Promise<void> {
    for (const item of items) {
      if (!current()) return;
      // Share the budget across queued events too. Resolved awaits do not admit HTTP or IPC.
      if (this.batchItems >= 32 || this.batchItems > 0 && performance.now()-this.batchStartedAt >= 8) {
        await yieldToIO();
        this.batchItems = 0;
        if (!current()) return;
      }
      if (this.batchItems === 0) this.batchStartedAt = performance.now();
      await operation(item);
      this.batchItems++;
    }
  }
  private receiptIdentity(jid: string): string | undefined {
    if (!directJid(jid) || jid.includes(':')) return undefined;
    const chat = this.flow.store.waCanonical(this.flow.accountId,jidNormalizedUser(jid));
    const owner = this.socket?.user?.id;
    const ownerLid = this.socket?.user?.lid;
    if (!owner || chat === jidNormalizedUser(owner) || ownerLid && chat === jidNormalizedUser(ownerLid)) return undefined;
    return /^\d+@s\.whatsapp\.net$/.test(chat) ? chat : undefined;
  }
  private receiptChat(key: WAMessage['key']): string | undefined {
    if (key.fromMe !== true || !key.remoteJid || !key.id) return undefined;
    const chat = this.receiptIdentity(key.remoteJid);
    if (!chat || key.remoteJidAlt && this.receiptIdentity(key.remoteJidAlt) !== chat
      || key.participant && this.receiptIdentity(key.participant) !== chat) return undefined;
    return chat;
  }
  private receipt(key: WAMessage['key'], receipt: OutgoingReceipt): boolean {
    const chat = this.receiptChat(key);
    return !!(chat && key.id && this.flow.store.observeOutgoingReceipt(this.flow.accountId,chat,key.id,receipt));
  }
  private contactChat(contact: Pick<Contact,'id'|'lid'|'phoneNumber'>): string {
    const jid = jidNormalizedUser(contact.id);
    // Some sync entries supply both fields even when id is already their LID.
    return this.canonical(jid,jid.endsWith('@lid') ? contact.phoneNumber : contact.lid);
  }
  private contactNames(jid: string, contact: Partial<Contact>): void {
    this.flow.observeContactNames(jid,{
      ...(contact.name !== undefined ? {wa_saved:contact.name} : {}),
      ...(contact.notify !== undefined ? {wa_notify:contact.notify} : {}),
      ...(contact.verifiedName !== undefined ? {wa_verified:contact.verifiedName} : {}),
    });
  }
  private erase(chat: string, transportId: string): void {
    this.flow.restrictSource(chat,transportId,'deleted');
  }
  private revoke(chat: string, transportId: string, fromMe?: boolean | null): void {
    // A direct-chat revoke must target a message authored by its sender.
    const copies = this.flow.store.eventMessages(this.flow.accountId,chat,transportId);
    if (fromMe == null || copies.every(m => (m.direction === 'outbound') === fromMe)) this.erase(chat,transportId);
  }
  private enqueue(operation: () => Promise<void>): void {
    this.events = this.events.then(operation).catch(error => {
      console.error('WhatsApp event error.', safeWhatsAppError(error));
      this.status = { ...this.status, error: 'A WhatsApp event could not be processed. No automatic retry or send was attempted.' };
    });
  }
  private fail(message: string): void { this.pairing = undefined; this.status = { ...this.status, state: 'error', error: message, qr: null }; }
  private canonical(jid: string, alternate?: string | null): string {
    const first = jidNormalizedUser(jid);
    const second = alternate ? jidNormalizedUser(alternate) : undefined;
    const phone = [first,second].find(j => j?.endsWith('@s.whatsapp.net'));
    const lid = [first,second].find(j => j?.endsWith('@lid'));
    if (phone && lid && directJid(phone) && directJid(lid)) {
      // Only an existing LID chat needs a canonical target for the guarded join.
      // Trusted contact mappings can otherwise precede the first real message.
      if (this.flow.store.conversation(this.flow.accountId,lid)) this.conversation(phone);
      this.flow.verifyAlias(lid,phone);
    }
    return this.flow.store.waCanonical(this.flow.accountId, first);
  }
  private conversation(jid: string): Conversation {
    const current = this.flow.store.conversation(this.flow.accountId,jid);
    if (current) return current;
    const unresolved = jid.endsWith('@lid');
    const c: Conversation = { id: jid, accountId: this.flow.accountId, contactId: jid,
      name: unresolved ? 'Unknown contact' : jid.split('@')[0] || 'Unknown contact', nameSource: unresolved ? 'unknown' : 'number', nameRevision: 0, kind: unresolved ? 'unknown' : 'direct',
      mode: null, excluded: false, control: 'manual', workflowVersion: 1, policyVersion: 1,
      lastHumanActivityAt: 0, hours: null,
      pause: { until: null, indefinite: true, handover: false, composing: false, typingUntil: null, sending: false, catchUpMessageId: null } };
    this.flow.store.saveConversation(c); return c;
  }
  private scopedChat(envelope: WAMessage['key'], target?: WAMessage['key'] | null): string | undefined {
    if (envelope.remoteJid && !directJid(jidNormalizedUser(envelope.remoteJid))
      || target?.remoteJid && !directJid(jidNormalizedUser(target.remoteJid))) return undefined;
    const sender = envelope.remoteJid ? this.canonical(envelope.remoteJid,envelope.remoteJidAlt) : undefined;
    const destination = target?.remoteJid ? this.canonical(target.remoteJid,target.remoteJidAlt) : undefined;
    const chat = sender ? this.flow.store.waCanonical(this.flow.accountId,sender) : destination;
    return chat && (!destination || destination === chat) ? chat : undefined;
  }
  private hasTombstone(chat: string, id: string): boolean {
    return this.flow.store.historyGroup(this.flow.accountId,chat).memberIds.some(member => {
      const raw = this.flow.store.waMessage(this.flow.accountId,member,id);
      return !!raw && inspectHistoryRaw(raw).deleted;
    });
  }
  private retrySourceAvailable(chat: string, id: string): boolean {
    const source = this.flow.store.historySource(this.flow.accountId,chat,messageId(chat,id),this.clock());
    return source ? source.state === 'available' : !this.hasTombstone(chat,id);
  }
  private raw(chat: string, id: string): WAMessage | undefined {
    const source = this.flow.store.historySource(this.flow.accountId,chat,messageId(chat,id),this.clock());
    if (source?.state !== 'available') return undefined;
    return decodeStoredMessage(this.flow.store.waMessage(this.flow.accountId,source.conversationId,source.transportId));
  }
  private receiveReaction(key: WAMessage['key'], reaction: Omit<proto.IReaction,'key'> & {key?: WAMessage['key'] | null}, source: Message['source']): void {
    const reactor = reaction.key;
    if (!key.id || !reactor?.id) return;
    // Baileys uses the target key here, and the reactor's envelope key in reaction.key.
    // A missing chat is scoped by the other key, never by a global message-ID lookup.
    const chat = this.scopedChat(reactor,key);
    if (!chat) return;
    const target = this.flow.store.historySource(this.flow.accountId,chat,messageId(chat,key.id),this.clock());
    if (target?.state !== 'available') return;
    const rawAt = Number(reaction.senderTimestampMs ?? 0);
    const at = Number.isFinite(rawAt) && rawAt > 0 ? rawAt : this.clock();
    if (!Number.isFinite(at) || at <= 0) return;
    this.flow.observeReaction(chat,target.messageId,{
      actor:reactor.fromMe === false ? 'contact' : 'unknown', actorId:reactor.fromMe ? 'owner' : chat,
      transportId:reactor.id,emoji:reaction.text || null,occurredAt:at,source,
    },reactor.fromMe === true);
  }
  private receiveSecretEdit(key: WAMessage['key'], edit: proto.Message.ISecretEncryptedMessage,
    timestamp: WAMessage['messageTimestamp'], source: Message['source']): void {
    const {encPayload,encIv,secretEncType} = edit;
    const target: WAMessage['key'] | null | undefined = edit.targetMessageKey;
    if (secretEncType !== proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT
      || !target?.id || !encPayload?.length || !encIv?.length || key.fromMe == null) return;
    const chat = this.scopedChat(key,target);
    if (!chat) return;
    // Task evidence depends on the original text, even when the replacement cannot be read.
    this.flow.store.tasks.restrictSource(this.flow.accountId,chat,target.id,key.fromMe);
    const secret = messageSecret(this.raw(chat,target.id));
    if (!secret?.length) {
      console.warn('WhatsApp secret edit skipped.', { reason: 'missing_message_secret' });
      return;
    }
    const candidates = key.fromMe ? [this.socket?.user?.id,this.socket?.user?.lid]
      : [key.remoteJid,key.remoteJidAlt,target.remoteJid,target.remoteJidAlt,chat,
        ...this.flow.store.historyGroup(this.flow.accountId,chat).memberIds];
    const decoded = decryptSecretEdit(encPayload,encIv,secret,target.id,candidates);
    if (!decoded) {
      console.warn('WhatsApp secret edit skipped.', { reason: 'decrypt_failed' });
      return;
    }
    const content = normalizeMessageContent(decoded);
    const protocol = content?.protocolMessage;
    const edited = protocol ? normalizeMessageContent(protocol.editedMessage) : content;
    const text = edited?.conversation ?? edited?.extendedTextMessage?.text;
    if (!text?.trim() || text.length > 100_000 || edited?.imageMessage || edited?.videoMessage || edited?.documentMessage
      || edited?.stickerMessage || edited?.audioMessage) return;
    const innerAt = Number(protocol?.timestampMs ?? 0);
    const precise = Number.isFinite(innerAt) && innerAt > 0;
    const seconds = Number(timestamp ?? 0);
    const outerAt = seconds * 1000;
    const stampedAt = Number.isFinite(outerAt) && outerAt > 0;
    let editedAt = precise ? innerAt : stampedAt ? outerAt : this.clock();
    if (!precise && (!stampedAt || source === 'live' && key.fromMe && Number.isInteger(seconds))) {
      const existing = this.flow.store.historySource(this.flow.accountId,chat,messageId(chat,target.id),this.clock())?.message;
      if (!stampedAt && existing?.editedAt !== undefined) return;
      // A live phone edit can share the last local edit's second. Move it to the
      // end of that second so catch-up events from the same bucket can't replace it.
      if (existing?.editedLocally && existing.editedAt !== undefined && Math.floor(existing.editedAt/1000) === seconds) {
        editedAt = Math.max(outerAt+999,existing.editedAt+1);
      }
    }
    this.flow.observeEdit(chat,target.id,text,editedAt,key.fromMe);
  }
  private receiveMutation(key: WAMessage['key'], message: WAMessageContent | null | undefined,
    timestamp: WAMessage['messageTimestamp'], source: Message['source'] = 'unknown', upsert?: WAMessage): 'handled' | 'stored' | undefined {
    const content = normalizeMessageContent(message);
    const secretEdit = content?.secretEncryptedMessage ?? message?.secretEncryptedMessage;
    if (secretEdit) {
      this.receiveSecretEdit(key,secretEdit,timestamp,source);
      return 'handled';
    }
    const protocol = content?.protocolMessage;
    const wrapped = message?.editedMessage ?? message?.ephemeralMessage?.message?.editedMessage;
    if (!protocol && !wrapped) return;
    const target = protocol ? protocol.key : key;
    if (!target?.id) return 'handled';
    const chat = this.scopedChat(key,target);
    if (!chat) return 'handled';
    if (protocol?.type === protocolType.REVOKE) {
      this.revoke(chat,target.id,key.fromMe);
      return 'handled';
    }
    if (protocol && protocol.type !== protocolType.MESSAGE_EDIT) return 'handled';
    if (typeof key.fromMe === 'boolean') this.flow.store.tasks.restrictSource(this.flow.accountId,chat,target.id,key.fromMe);
    const edited = normalizeMessageContent(protocol?.editedMessage ?? wrapped?.message);
    const text = edited?.conversation ?? edited?.extendedTextMessage?.text;
    if (!text?.trim() || text.length > 100_000 || edited?.imageMessage || edited?.videoMessage || edited?.documentMessage) return 'handled';
    const candidateAt = Number(protocol?.timestampMs ?? 0);
    const stampedAt = Number.isFinite(candidateAt) && candidateAt > 0 ? candidateAt : Number(timestamp ?? 0)*1000;
    const editedAt = Number.isFinite(stampedAt) && stampedAt > 0 ? stampedAt : this.clock();
    if (editedAt !== stampedAt && this.flow.store.eventMessages(this.flow.accountId,chat,target.id).some(m => m.editedAt !== undefined)) return 'handled';
    if (!this.flow.observeEdit(chat,target.id,text,editedAt,key.fromMe) && wrapped && upsert
      && !this.flow.store.eventMessages(this.flow.accountId,chat,target.id).length && !this.hasTombstone(chat,target.id)
      && !isViewOnce(upsert)) {
      // Baileys can fold an edit into the original upsert while buffering. This
      // is an existing message, but not a new input for unread counts or AI.
      const seed = normalizeWhatsApp(upsert,this.flow.accountId,chat,'replay');
      if (seed && !seed.media && !seed.statusReply) {
        this.conversation(chat);
        if (this.flow.observe({...seed,editedAt},key.fromMe === true,encodeMessage(upsert))) return 'stored';
      }
    }
    return 'handled';
  }
  private receive(raw: WAMessage, source: Message['source']): boolean {
    if (this.stopped || this.sealed) return false;
    const jid = jidNormalizedUser(raw.key.remoteJid ?? undefined);
    if (!directJid(jid)) return false;
    const mutation = this.receiveMutation(raw.key,raw.message,raw.messageTimestamp,source,raw);
    if (mutation) return mutation === 'stored';
    const reaction = normalizeMessageContent(raw.message)?.reactionMessage;
    if (reaction?.key) {
      const reactionTs = Number(reaction.senderTimestampMs ?? 0);
      const messageTs = Number(raw.messageTimestamp ?? 0) * 1000;
      const senderTimestampMs = Number.isFinite(reactionTs) && reactionTs > 0 ? reactionTs : (Number.isFinite(messageTs) && messageTs > 0 ? messageTs : this.clock());
      this.receiveReaction(reaction.key,{key:raw.key,text:reaction.text ?? null,senderTimestampMs},source);
      return false;
    }
    const chat = this.canonical(jid,raw.key.remoteJidAlt);
    const stored = this.receiveContent(raw,source,chat);
    for (const reaction of raw.reactions ?? []) {
      // The buffer can attach these to the target, and history can include them
      // without an envelope upsert. They are evidence, not fresh activity.
      this.receiveReaction(raw.key,reaction,source === 'live' ? 'unknown' : source);
    }
    return stored;
  }
  private receiveContent(raw: WAMessage, source: Message['source'], chat: string): boolean {
    const canonicalQuote = (id: string) => this.flow.store.waCanonical(this.flow.accountId, id);
    const message = normalizeWhatsApp(raw,this.flow.accountId,chat,source,
      id=>this.flow.store.historyGroup(this.flow.accountId,chat).memberIds.includes(id),canonicalQuote);
    const transportId=raw.key.id;
    if (!transportId) return false;
    const existing=this.flow.store.eventMessages(this.flow.accountId,chat,transportId)[0];
    if (existing && raw.message?.messageContextInfo?.botMetadata && raw.key.fromMe === (existing.direction==='outbound')) {
      this.flow.store.tasks.restrictSource(this.flow.accountId,existing.conversationId,transportId,raw.key.fromMe);
    }
    const bodyless=!message || partialMessage(message) || !message.media && !message.text.trim() && !!raw.message?.messageContextInfo;
    const restrictiveReplay=bodyless && (isViewOnce(raw) || hasReplayRestriction(raw));
    if (restrictiveReplay) {
      if (!existing || existing.direction!==(raw.key.fromMe ? 'outbound' : 'inbound')) return false;
    } else {
      if (!message || bodyless && existing) return false;
      this.conversation(chat);
      if (!raw.key.fromMe && raw.pushName !== undefined) this.flow.observeContactNames(chat,{wa_notify:raw.pushName},source !== 'live');
    }
    if (existing) {
      const sourceRef = this.flow.store.historySource(this.flow.accountId,chat,existing.id,this.clock());
      if (sourceRef?.state !== 'available') return false;
      const stored = this.flow.store.waMessage(this.flow.accountId,existing.conversationId,existing.transportId);
      const original = decodeStoredMessage(stored);
      if(isViewOnce(raw)){this.flow.restrictSource(chat,transportId,'view_once');return false;}
      const {expiresAt:expiry,searchRestricted,activityMedia}=inspectHistoryRaw(encodeMessage(raw));
      // A replay can add restrictions without changing the displayed text or attachment.
      if (searchRestricted && !(activityMedia && partialMessage(existing))
        && (!existing.media || !activityMedia && (existing.media.kind==='audio' || existing.media.kind==='image'))) {
        this.flow.store.saveWaMessage(this.flow.accountId,existing.conversationId,transportId,
          JSON.stringify({...JSON.parse(stored ?? '{}'),historySearchRestricted:true}));
      }
      if (expiry !== null && (sourceRef.expiresAt === null || expiry < sourceRef.expiresAt)) {
        this.flow.restrictSource(chat,transportId,'expiry',expiry);
        if (expiry <= this.clock()) return false;
      }
      if (!message || bodyless) return false;
      if(!partialMessage(existing)){
        // A replay of the original cannot displace an edit folded into its upsert.
        if (existing.editedAt !== undefined && original?.message?.editedMessage && existing.direction === message.direction && !message.media) return false;
        const group=this.flow.store.historyGroup(this.flow.accountId,chat);
        const known=group.memberIds.flatMap(id=>this.flow.store.outboxes(this.flow.accountId,id))
          .find(o=>o.components.some(p=>p.transportId===message.transportId));
        const baseline=original ? normalizeWhatsApp(original,this.flow.accountId,existing.conversationId,existing.source,id=>group.memberIds.includes(id),canonicalQuote) : null;
        const comparable=(m:Message)=>({...m,source:existing.source,quotedMessageId:m.quotedMessageId
          ? this.flow.store.historySource(this.flow.accountId,chat,m.quotedMessageId,this.clock())?.messageId ?? m.quotedMessageId : null});
        const incoming={...message,authorship:raw.key.fromMe ? known?.authoredAs ?? message.authorship : message.authorship,
          ...(known && raw.key.fromMe ? {occurredAt:existing.occurredAt} : {})};
        if(eventIdentity(comparable({...(baseline ?? existing),authorship:existing.authorship,
          ...(known && raw.key.fromMe ? {occurredAt:existing.occurredAt} : {})}),original?attachmentIdentity(original):null)
          !==eventIdentity(comparable(incoming),original?attachmentIdentity(raw):null))this.flow.restrictSource(chat,message.transportId,'conflict');
        else if (!original && known) this.flow.store.saveWaMessage(this.flow.accountId,existing.conversationId,message.transportId,encodeMessage(raw));
        else if (original && !messageSecret(original)?.length) {
          const secret = messageSecret(raw);
          if (secret?.length) {
            const upgraded = original.message ? {...original,message:{...original.message,
              messageContextInfo:{...original.message.messageContextInfo,messageSecret:secret}}} : {...original,messageSecret:secret};
            this.flow.store.saveWaMessage(this.flow.accountId,existing.conversationId,message.transportId,encodeMessage(upgraded));
          }
        }
        return false;
      }
      if(message.direction!==existing.direction || message.occurredAt!==existing.occurredAt
        || original && attachmentIdentity(original)!==null && attachmentIdentity(original)!==attachmentIdentity(raw)) {
        this.flow.restrictSource(chat,message.transportId,'conflict');return false;
      }
      const full: WAMessage = {...(original ?? raw),key:original?.key ?? {...raw.key,remoteJid:existing.conversationId},message:raw.message ?? null};
      return this.flow.recoverMessage(chat,{...message,id:existing.id},encodeMessage(full));
    }
    if (!message || this.hasTombstone(chat,message.transportId)) return false;
    const observed = this.flow.observe(message,raw.key.fromMe === true,isViewOnce(raw) ? undefined : encodeMessage(raw));
    if (observed && source === 'backfill') this.status.historyMessages++;
    if (observed && source === 'live' && message.direction === 'inbound' && automaticTrigger(message)) {
      // Do not hold the event lane while a model runs; owner takeover must remain immediate.
      void this.incoming(message).catch(() => { this.status = { ...this.status, error: 'A reply could not be drafted. Review this chat manually.' }; });
    }
    return observed;
  }
  mediaCurrent(message:Message):boolean {
    const source=this.flow.store.historySource(this.flow.accountId,message.conversationId,message.id,this.clock());
    const saved=source?.state==='available' ? source.message : undefined;
    const raw=this.raw(message.conversationId,message.transportId);
    const normalized=raw ? normalizeWhatsApp(raw,this.flow.accountId,message.conversationId,message.source) : null;
    return message.accountId===this.flow.accountId && saved?.conversationId===message.conversationId && !!saved.media && !!raw && !isViewOnce(raw) && !!normalized?.media
      && !saved.media.viewOnce && (saved.media.expiresAt===null || saved.media.expiresAt>this.clock())
      && (normalized.media.expiresAt===null || normalized.media.expiresAt>this.clock());
  }
  audioIdentity(message:Message):string|undefined {
    const source=this.flow.store.historySource(this.flow.accountId,message.conversationId,message.id,this.clock());
    const original=source?.message,media=original?.media;
    if(message.accountId!==this.flow.accountId || source?.state!=='available' || original?.conversationId!==message.conversationId
      || media?.kind!=='audio' || media.access!=='available' || media.viewOnce || media.expiresAt!==null && media.expiresAt<=this.clock())return undefined;
    const raw=decodeStoredMessage(this.flow.store.waMessage(this.flow.accountId,source.conversationId,source.transportId));
    if(!raw || !attachmentIdentity(raw) || !normalizeMessageContent(raw.message)?.audioMessage || raw.key.id!==source.transportId)return undefined;
    const fingerprint=(item:WAMessage,m:Message)=>historyDigest(['audio-source-v1',attachmentIdentity(item),item.key.fromMe ?? false,
      item.key.participant ?? null,item.key.participantAlt ?? null,m.direction,m.authorship,m.source==='unknown'?'unknown':'whatsapp',m.occurredAt]);
    const identity=fingerprint(raw,original);
    for(const id of source.candidateIds){
      if(id===source.messageId)continue;
      const copy=this.flow.store.message(this.flow.accountId,id);
      const stored=copy ? decodeStoredMessage(this.flow.store.waMessage(this.flow.accountId,copy.conversationId,copy.transportId)) : undefined;
      if(!copy || !stored || stored.key.id!==message.transportId || fingerprint(stored,copy)!==identity)return undefined;
    }
    return identity;
  }
  async downloadMedia(message:Message, ownerVideo = false):Promise<Buffer> {
    this.requireReady();
    if(!this.mediaCurrent(message))throw new DomainError('media_unavailable',404);
    const raw=this.raw(message.conversationId,message.transportId);
    if(!raw)throw new DomainError('media_unavailable',404);
    const content=normalizeMessageContent(raw.message);
    const attachment=content?.imageMessage ?? content?.stickerMessage ?? content?.audioMessage ?? (content?.videoMessage && (ownerVideo || content.videoMessage.gifPlayback) ? content.videoMessage : undefined);
    if(!attachment || Number(attachment.fileLength ?? 0)>10*1024*1024)throw new DomainError('media_too_large',413);
    const signal=AbortSignal.timeout(15000);const socket=this.socket;
    const kind=content?.imageMessage ? 'image' : content?.stickerMessage ? 'sticker' : content?.audioMessage ? 'audio' : 'video';
    let bytes:Buffer;
    try{bytes=await downloadAttachment(attachment,kind,signal);}
    catch(error){
      if(!(error instanceof DomainError) || ![404,410].includes(error.status) || error.code!=='media_download_failed')throw error;
      if(!socket || this.socket!==socket || this.verifiedSocket!==socket || !this.mediaCurrent(message))throw new DomainError('media_unavailable',404);
      const updated=await mediaDeadline(socket.updateMediaMessage(raw),signal);
      if(this.socket!==socket || this.verifiedSocket!==socket || !this.mediaCurrent(message) || isViewOnce(updated)
        || updated.key.id!==raw.key.id || updated.key.remoteJid!==raw.key.remoteJid)throw new DomainError('media_unavailable',404);
      const fresh=normalizeMessageContent(updated.message);
      const next=fresh?.imageMessage ?? fresh?.stickerMessage ?? fresh?.audioMessage ?? (fresh?.videoMessage && (ownerVideo || fresh.videoMessage.gifPlayback) ? fresh.videoMessage : undefined);
      if(!next || attachmentIdentity(updated)!==attachmentIdentity(raw))throw new DomainError('media_unavailable',404);
      bytes=await downloadAttachment(next,kind,signal);
      if(this.socket!==socket || this.verifiedSocket!==socket || !this.mediaCurrent(message))throw new DomainError('media_unavailable',404);
      this.flow.store.saveWaMessage(this.flow.accountId,message.conversationId,message.transportId,
        encodeMessage(updated));
    }
    if(!this.mediaCurrent(message))throw new DomainError('media_unavailable',404);
    return bytes;
  }
  schedulePresence(chat: string, isCurrent: () => boolean): ReplyPresence | undefined {
    this.presence.get(chat)?.();
    const socket = this.socket;
    const c = this.flow.effectiveConversation(chat);
    const sourceEpoch = this.flow.store.historyGroup(this.flow.accountId,chat).sourceEpoch;
    let outboxId: string | undefined;
    const eligible = () => {
      if (!socket || this.socket !== socket || this.verifiedSocket !== socket || this.status.state !== 'connected'
        || !isCurrent() || !this.flow.store.modelConsent(this.flow.accountId)) return false;
      const current = this.flow.effectiveConversation(chat);
      if (!chat.endsWith('@s.whatsapp.net') || !aiAccess(current,this.flow.accountId) || current.mode !== 'auto_reply' || current.control !== 'assistant_allowed'
        || current.workflowVersion !== c.workflowVersion || current.policyVersion !== c.policyVersion
        || !inPermittedHours(current,this.clock()) || sourceEpoch !== this.flow.store.historyGroup(this.flow.accountId,chat).sourceEpoch
        || this.flow.groupUnknown(chat,outboxId)) return false;
      const grant = this.flow.store.grants(this.flow.accountId,chat).find(g => g.state === 'active');
      if (!outboxId) return automaticDecision(current,this.flow.effectiveConversations(),this.flow.accountId,this.clock(),'live',grant) === 'auto';
      const outbox = this.flow.store.outbox(this.flow.accountId,outboxId);
      return !!outbox && outbox.origin === 'assistant_auto' && outbox.conversationId === chat && outbox.grantId === grant?.id
        && outbox.workflowVersion === current.workflowVersion && !!grant && grant.reservedUnits > 0
        && (grant.expiresAt === null || grant.expiresAt > this.clock())
        && (grant.maxUnits === null || grant.successfulUnits + grant.reservedUnits <= grant.maxUnits)
        && outbox.components.some(p => p.state === 'queued' || p.state === 'dispatching');
    };
    if (!eligible()) return;
    let refresh: ReturnType<typeof setInterval> | undefined;
    let announced = false;
    const send = (state: 'composing' | 'paused') => {
      const previous = this.presenceLanes.get(chat) ?? Promise.resolve();
      const job = previous.then(async () => {
        if (!socket || this.socket !== socket || this.verifiedSocket !== socket) return;
        if (state === 'composing') {
          if (this.presence.get(chat) !== finish || !eligible()) return;
          announced = true;
        }
        await socket.sendPresenceUpdate(state,chat);
      }).catch(() => {}).finally(() => { if (this.presenceLanes.get(chat) === job) this.presenceLanes.delete(chat); });
      this.presenceLanes.set(chat,job);
    };
    const finish = () => {
      if (this.presence.get(chat) !== finish) return;
      this.presence.delete(chat); clearTimeout(start); clearInterval(refresh); unsubscribe();
      if (announced) send('paused');
    };
    this.presence.set(chat,finish);
    const unsubscribe = this.flow.onChange(id => { if (id === chat) finish(); });
    const start = setTimeout(() => {
      if (!eligible()) { finish(); return; }
      send('composing');
      let ticks = 0;
      refresh = setInterval(() => { if (!eligible()) finish(); else if (++ticks % 4 === 0) send('composing'); },1000);
      refresh.unref();
    },3000 + Math.floor(Math.random() * 4001));
    start.unref();
    // Dispatch uses the same turn timer, but checks its reserved allowance instead.
    return { finish, trackOutbox: id => { outboxId = id; } };
  }
  private clearPresence(): void { for (const finish of this.presence.values()) finish(); }
  prepareMutation(chat: string, target: Message, mutation: MessageMutation): () => Promise<number | null> {
    this.requireReady();
    const socket = this.socket;
    if (!socket || !/^\d+@s\.whatsapp\.net$/.test(chat)) throw new DomainError('unverified_chat_identity',403);
    const raw = decodeStoredMessage(this.flow.store.waMessage(this.flow.accountId,target.conversationId,target.transportId));
    const key = raw?.key;
    const jid = key?.remoteJid;
    if (!key || key.id !== target.transportId || key.fromMe !== true || !jid
      || this.flow.store.waCanonical(this.flow.accountId,jidNormalizedUser(jid)) !== chat)
      throw new DomainError('whatsapp_message_key_unavailable',422);
    const content = normalizeMessageContent(raw.message);
    if (mutation.kind === 'edit' && !(content?.conversation?.trim() || content?.extendedTextMessage?.text?.trim()))
      throw new DomainError('invalid_message_target',422);
    return async () => {
      const messageId = generateMessageIDV2(socket.user?.id);
      const sent = await socket.sendMessage(jid,
        mutation.kind === 'edit' ? {text:mutation.text,edit:key} : {delete:key}, {messageId});
      if (this.socket !== socket || this.verifiedSocket !== socket || sent?.key.id !== messageId) return null;
      const at = Number(sent.message?.protocolMessage?.timestampMs ?? 0);
      return Number.isFinite(at) && at > 0 ? at : this.clock();
    };
  }
  async dispatch(outboxId: string) {
    const outbox = this.flow.store.outbox(this.flow.accountId,outboxId);
    if (!outbox) throw new DomainError('outbox_not_found',404);
    if (outbox.action.kind !== 'text_sequence') this.requireReady();
    const c = this.flow.conversation(outbox.conversationId);
    if (c.kind !== 'direct' || !c.id.endsWith('@s.whatsapp.net')) throw new DomainError('unverified_chat_identity',403);
    const dispatchSocket = this.socket;
    return this.flow.dispatch(outboxId, async component => {
      const socket = this.socket;
      if (!socket || this.verifiedSocket !== socket || this.status.state !== 'connected') return { state: 'failed' };
      const transportId = generateMessageIDV2(socket.user?.id);
      const current = this.flow.store.outbox(this.flow.accountId,outboxId);
      if (!current) return { state: 'failed' };
      const part = current.components.find(p => p.id === component.id);
      if (!part) return { state: 'failed' };
      part.transportId = transportId; this.flow.store.saveOutbox(current);
      const target = component.reaction ? this.flow.store.historySource(this.flow.accountId,c.id,component.reaction.targetMessageId,this.clock())?.message : undefined;
      const reactionRaw = target ? this.raw(c.id,target.transportId) : undefined;
      const quoteId = component.quotedMessageId !== undefined ? component.quotedMessageId : outbox.quotedMessageId;
      const quote = quoteId ? this.flow.store.historySource(this.flow.accountId,c.id,quoteId,this.clock())?.message : undefined;
      const quoted = quote ? this.raw(c.id,quote.transportId) : undefined;
      if (component.kind === 'reaction' && !reactionRaw || quoteId && (!quote || !quoted || quote.media?.viewOnce || quote.media?.expiresAt!==undefined && quote.media.expiresAt!==null && quote.media.expiresAt<=this.clock())) return { state: 'failed' };
      const audio = component.kind==='audio' && component.uploadId ? this.flow.store.audioUpload(this.flow.accountId,c.id,component.uploadId) : undefined;
      if(component.kind==='audio' && (!audio || outbox.origin!=='owner_manual'))return {state:'failed'};
      const upload = component.kind==='image' && component.uploadId ? this.flow.store.imageUpload(this.flow.accountId,c.id,component.uploadId) : undefined;
      if (component.kind === 'image' && (!upload || outbox.origin !== 'owner_manual')) return {state:'failed'};
      const content = component.kind==='audio' && audio
        ? {audio:Buffer.from(audio.bytes),mimetype:audio.mime,ptt:true,seconds:Math.ceil(audio.duration)}
        : component.kind === 'image' && upload
        ? {image:Buffer.from(upload.bytes),mimetype:upload.mime,caption:component.text ?? ''}
        : component.kind === 'reaction' && component.reaction && reactionRaw
          ? {react:{text:component.reaction.emoji,key:reactionRaw.key}} : {text:component.text ?? ''};
      const sent = await socket.sendMessage(c.id,content,{messageId:transportId,...(quoted ? {quoted} : {})});
      if (this.socket !== socket || this.verifiedSocket !== socket || sent?.key.id !== transportId) return {state:'unknown'};
      if (sent.message && sent.key.fromMe === true && component.kind !== 'reaction' && !isViewOnce(sent)
        && !this.hasTombstone(c.id,transportId)) this.flow.store.saveWaMessage(this.flow.accountId,c.id,transportId,encodeMessage(sent));
      return sent?.key.id ? { state: 'accepted', transportId: sent.key.id } : { state: 'unknown' };
    }, {signal:this.connectionLife.signal,check:() => {
      this.requireReady();
      if (!dispatchSocket || this.socket !== dispatchSocket || this.verifiedSocket !== dispatchSocket) throw new DomainError('whatsapp_not_connected',503);
      if (outbox.origin !== 'owner_manual') {
        if (!this.flow.store.modelConsent(this.flow.accountId)) throw new DomainError('model_consent_revoked',403);
        for (const id of outbox.audioSourceIds ?? []) {
          const message = this.flow.store.message(this.flow.accountId,id);
          const uploaded = message && !this.hasTombstone(message.conversationId,message.transportId)
            && !!this.flow.store.sentAudioIdentity(this.flow.accountId,message.conversationId,message.transportId);
          if (!message || (!uploaded && !this.mediaCurrent(message))) throw new DomainError('audio_source_unavailable',410);
        }
      }
    }});
  }
  quiesce(): Promise<void> { this.sealed = true; return this.stop(); }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.pairing = undefined;
    const alreadyStopped = this.stopped && !this.socket && !this.starting;
    this.stopped = true; this.generation++; this.reconnectAttempts = 0;
    clearTimeout(this.reconnect); this.reconnect = undefined;
    this.connectionLife.abort(); this.clearPresence();
    if (!alreadyStopped) this.onConnectionLost?.();
    const socket = this.socket; this.socket = undefined; this.verifiedSocket = undefined; this.preOpenEvents = [];
    const work = (async () => {
      await socket?.end(new Error('Owner disconnected'));
      await this.rejectedSocketClosed;
      // Startup failures are reported by start(); they must not prevent draining.
      await this.starting?.catch(() => {});
      await this.credentialsSaved;
      await this.events;
      await Promise.allSettled(this.presenceLanes.values());
      this.status = { ...this.status, state: 'disconnected', qr: null };
    })();
    this.stopping = work.finally(() => { this.stopping = undefined; });
    return this.stopping;
  }
}
