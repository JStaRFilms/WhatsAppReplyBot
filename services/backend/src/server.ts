import { messagePreview, type PushSender } from './android-push.ts';
import Fastify, { type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import { Action, OwnerAction, AiSpendingError, DomainError, Workflow, WRITING_STYLE_EXTRACTION_PROMPT, TranscriptRetry, requiredContextMessageIds, historyDigest, aiAccess, inPermittedHours, automaticDecision, latestTen, type Message, type SqliteStore } from '@replybot/core';
import { TaskListInput, TaskMutation, TaskSourceInput } from '@replybot/core/api';
import { CatchUpInput, MessageSearchInput, MessageSearchSource, WritingGuidanceInput, ContactMemoryInput, MediaVariant, ProfileScope, ProfileTransitionInput, OwnerInstructionsInput, ContinuityResetInput, ContactNamesInput, ContactNamesImportInput, DismissAllDraftsInput, DismissStaleDraftsInput, EditMessageInput, DeleteMessageInput, type ClientSnapshot, type ProfileOperation } from '@replybot/core/api';
import { ProfileRegistry, bounded } from './profiles.ts';
import { assistantTurn, attention } from './assistant.ts';
import { draftBudget, draftGenerator, type RemoteModel } from './draft-model.ts';
import { WhatsAppAdapter } from './whatsapp.ts';
import { DEMO_ACCOUNT, seedDemo } from './seed.ts';
import { MediaService,readableMedia } from './media.ts';
import { MediaDisplay } from './media-display.ts';
import { inspectHistoryRaw } from './whatsapp-normalize.ts';
import { ReplyWindow } from './reply-window.ts';
import { AudioService, readableAudio, registerAudioUploads } from './audio.ts';
import { registerImageUploads } from './image-uploads.ts';
import { desktopAvailable, isDesktopRequest, registerDesktop } from './desktop.ts';
import { acceptsGzip, compressibleType, gzipAsync, minimumGzipBytes, varyOnEncoding } from './http-compression.ts';
import { PcQrDisplay, type PcDisplayIntent } from './pc-display.ts';
import { canonicalIp, isPublicHost, loginInput, OwnerSessions, publicIpHeader, publicOrigin, type OwnerConfig } from './owner-auth.ts';

const Request = z.object({ requestId: z.string().min(1).max(96) });
const Id = z.object({ id: z.string().min(1).max(128) });
const MessageParams = Id.extend({ messageId: z.string().min(1).max(256) });
const localOrigin = (origin: string) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
const privateEndpoint = /^\/v1\/(?:health|local-provision|launcher)(?:[/?]|$)/;
const loginRoute = '/v1/auth/login';
const logoutRoute = '/v1/auth/logout';
const logoutOthersRoute = '/v1/auth/logout-others';
const authRoutes = new Set([loginRoute, logoutRoute, logoutOthersRoute]);
const emptyBody = z.object({}).strict();
const taskErrors = new Set(['owner_auth_required','profile_transition_in_progress','profile_scope_changed',
  'invalid_task_input','invalid_task_cursor','task_source_changed','task_duplicate','task_changed','task_gone','request_id_conflict']);
const ownerAuthRequired = () => new DomainError('owner_auth_required', 401);
export function createApp(options: { store: SqliteStore; token: string; accountId?: string; profileScope?: ProfileScope;
  profiles?: { registry: ProfileRegistry; onQuiesced?: (operation: ProfileOperation) => Promise<void>; activation?: boolean; drainTimeoutMs?: number };
  desktopDir?: string; headless?: boolean; onPcDisplay?: (intent: PcDisplayIntent) => Promise<void>;
  onShutdownPhase?: (phase: 'gating' | 'transport' | 'requests' | 'reply-work' | 'workflow' | 'profile-transition' | 'storage' | 'stopped') => void;
  now?: () => number; seed?: boolean; remoteModel?: RemoteModel; accountBackgroundDraftLimit?: number;
  whatsapp?: { authDir: string; requireOwnerLock?: boolean }; allowedOrigins?: string[]; launcher?: { rootId:string; instanceId:string };
  publicOwner?: OwnerConfig; publicSessionPath?: string; pushSender?: PushSender }) {
  // Outlast the upstream's usual 90s idle pool, but bound incomplete request bodies.
  // Neither timeout cuts off admitted work during the graceful drain.
  const app = Fastify({ logger: false, bodyLimit: 16384, trustProxy: false, keepAliveTimeout: 95_000, requestTimeout: 120_000 });
  const now = options.now ?? Date.now;
  const ownerSessions = options.publicOwner && new OwnerSessions(options.publicOwner, now, options.publicSessionPath);
  const accountBackgroundDraftLimit = options.accountBackgroundDraftLimit ?? null;
  const accountId = options.accountId ?? (options.whatsapp ? 'whatsapp-owner' : DEMO_ACCOUNT);
  const scope = Object.freeze(ProfileScope.parse(options.profileScope ?? { profileId: 'original', accountId, revision: 0 }));
  if (scope.accountId !== accountId) throw new Error('profile_account_mismatch');
  const registry = options.profiles?.registry;
  let gated = registry?.blocked() ?? false;
  const admitted = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  let transitionWork: Promise<void> | undefined;
  const blocked = () => gated || (registry?.blocked() ?? false);
  const pcDisplay = new PcQrDisplay({ rootId: options.launcher?.rootId ?? '', instanceId: options.launcher?.instanceId ?? '', profileScope: scope }, now);
  const pcQrDisplay = !!(options.launcher && options.onPcDisplay);
  const desktopBrowser = !!options.desktopDir && desktopAvailable(options.desktopDir);
  options.store.inspectHistoryRaw = inspectHistoryRaw;
  const flow = new Workflow(options.store, accountId, now);
  if (!options.whatsapp && options.seed !== false) seedDemo(options.store, now());
  flow.recover(gated || options.profiles?.activation);
  if (gated || options.profiles?.activation) flow.suspendAccount(!options.profiles?.activation);
  if (options.profiles?.activation) gated = false;
  const allowedOrigin = (origin: string) => localOrigin(origin) || (options.allowedOrigins ?? []).includes(origin);
  const replyWindow=new ReplyWindow(async(message,isCurrent,presence)=>{
    if(blocked() || !isCurrent() || whatsapp && (whatsapp.snapshot().state!=='connected' || !options.remoteModel || !options.store.modelConsent(accountId)))return;
    const c=flow.effectiveConversation(message.conversationId);
    const grant=options.store.grants(accountId,c.id).find(g=>g.state==='active');
    const decision=automaticDecision(c,flow.effectiveConversations(),accountId,now(),message.source,grant);
    if(decision==='none' || flow.groupUnknown(c.id))return;
    let draft;
    try{draft=await generateDraft(c.id,'window-'+message.id+':'+c.workflowVersion,decision==='auto'?'auto_reply':'background');}
    catch(error){if(error instanceof AiSpendingError)return;
      if(error instanceof DomainError && ['stale_workflow','stale_draft','ai_access_denied','model_consent_revoked',
      'draft_awaiting_review','draft_generation_in_progress','contact_draft_limit','account_draft_limit','no_inbound_message'].includes(error.code))return;throw error;}
    if(decision!=='auto' || blocked() || !isCurrent() || whatsapp && whatsapp.snapshot().state!=='connected')return;
    const current=flow.effectiveConversation(c.id);const allowance=options.store.grants(accountId,c.id).find(g=>g.state==='active');
    const latest=options.store.draft(accountId,draft.id);
    if(automaticDecision(current,flow.effectiveConversations(),accountId,now(),message.source,allowance)==='auto'
      && latest?.state==='pending' && !latest.edited){
      const outbox=flow.autoSend(latest.id,'window-auto-'+latest.id);
      presence?.trackOutbox(outbox.id);
      await dispatch(outbox.id);
    }
  },5000,(message,isCurrent)=>whatsapp?.schedulePresence(message.conversationId,isCurrent));
  const whatsapp=options.whatsapp ? new WhatsAppAdapter(flow,options.whatsapp.authDir,async message=>{
    if (!blocked() && options.pushSender && ownerSessions) {
      const id=flow.store.historyGroup(accountId,message.conversationId).id;
      const chat=flow.store.conversation(accountId,id);
      ownerSessions.notify(id,messagePreview(chat?.name,message),options.pushSender);
    }
    if(!blocked() && options.remoteModel && options.store.modelConsent(accountId))await replyWindow.enqueue(message);
  },()=>replyWindow.clear(),now,options.whatsapp.requireOwnerLock) : undefined;
  const media:MediaService=new MediaService(async (message,ownerVideo)=>{
    const upload=options.store.sentImageUpload(accountId,message.conversationId,message.transportId);
    if(upload)return Buffer.from(upload.bytes);
    if(!whatsapp)throw new DomainError('media_unavailable',404);
    return whatsapp.downloadMedia(message,ownerVideo);
  },message=>{
    const source=options.store.historySource(accountId,message.conversationId,message.id,now());
    const saved=source?.state==='available' ? source.message : undefined;
    const raw=options.store.waMessage(accountId,message.conversationId,message.transportId);
    if(raw && z.object({deleted:z.literal(true)}).safeParse(JSON.parse(raw)).success)return false;
    return !!saved && saved.conversationId===message.conversationId && readableMedia(saved,now())
      && (!!options.store.sentImageUpload(accountId,message.conversationId,message.transportId) || whatsapp?.mediaCurrent(message)===true);
  },now,message=>display.source(message.conversationId,message.id,'preview').sourceVersion);
  const display:MediaDisplay=new MediaDisplay(flow,media,now,()=>!blocked() && !shutdownStarted);
  const audio=new AudioService(async message=>{
    const upload=options.store.sentAudioUpload(accountId,message.conversationId,message.transportId);
    if(upload)return Buffer.from(upload.bytes);
    if(!whatsapp)throw new DomainError('media_unavailable',404);
    return whatsapp.downloadMedia(message);
  },message=>{
    const source=options.store.historySource(accountId,message.conversationId,message.id,now());
    const saved=source?.state==='available' ? source.message : undefined;
    const raw=options.store.waMessage(accountId,message.conversationId,message.transportId);
    if(raw && z.object({deleted:z.literal(true)}).safeParse(JSON.parse(raw)).success)return false;
    return !blocked() && !shutdownStarted && message.accountId===accountId && !!saved && readableAudio(saved,now())
      && (!!options.store.sentAudioIdentity(accountId,saved.conversationId,saved.transportId) || whatsapp?.mediaCurrent(saved)===true);
  },now,{store:options.store,profileId:scope.profileId,source:message=>{
    if(message.accountId!==accountId)return undefined;
    const source=options.store.historySource(accountId,message.conversationId,message.id,now());
    if(source?.state!=='available')return undefined;
    const original=source.message;
    const upload=options.store.sentAudioIdentity(accountId,original.conversationId,original.transportId);
    const contentId=whatsapp?.audioIdentity(original) ?? (upload ? historyDigest(['owner-audio-v1',upload.id,upload.identity,original.direction,original.authorship]) : undefined);
    const equivalents=source.candidateIds.flatMap(id=>{
      const copy=options.store.message(accountId,id);return copy && copy.id!==original.id ? [copy] : [];
    });
    return contentId ? {message:source.message,contentId,equivalents} : undefined;
  }});
  const generateDraft=draftGenerator(flow,options.remoteModel,media,audio,now,accountBackgroundDraftLimit);
  const mediaReplies=new Map<string,()=>void>();
  const publicPeers = new WeakMap<object, string>();
  // Run the peer, endpoint and Origin checks before CORS can answer a preflight.
  app.addHook('onRequest', async (request, reply) => {
    const ip = request.ip.replace(/^::ffff:/,'');
    if (!(ip === '::1' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip))) return reply.code(403).send({ error: 'private_network_only' });
    const origin = request.headers.origin;
    const forwardedIp = request.headers[publicIpHeader];
    if (forwardedIp !== undefined || isPublicHost(request.headers.host)) {
      if (!ownerSessions?.available) return reply.code(503).send({ error: 'public_auth_unavailable' });
      if (origin !== undefined && origin !== publicOrigin) return reply.code(403).send({ error: 'origin_denied' });
      let path: string;
      try { path = posix.normalize(decodeURIComponent(request.url.split('?', 1)[0] ?? '')); }
      catch { return reply.code(400).send({ error: 'invalid_request' }); }
      if (privateEndpoint.test(path) || privateEndpoint.test(request.routeOptions.url ?? ''))
        return reply.code(404).send({ error: 'private_endpoint' });
      // Only a local Caddy may supply a rate-limit key. Direct connections use the socket IP.
      const loopback = ip === '::1' || ip.startsWith('127.');
      const clientIp = loopback && forwardedIp !== undefined
        ? (typeof forwardedIp === 'string' ? canonicalIp(forwardedIp) : undefined)
        : canonicalIp(ip);
      if (!clientIp) return reply.code(400).send({ error: 'invalid_public_ip' });
      publicPeers.set(request, clientIp);
    } else if (origin && !allowedOrigin(origin)) return reply.code(403).send({ error: 'origin_denied' });
  });
  app.register(cors, {
    origin: (origin, callback) => callback(null, !!origin && (origin === publicOrigin || allowedOrigin(origin))),
    maxAge: 60, exposedHeaders: ['X-Otherme-Profile', 'X-Otherme-Revision', 'X-Otherme-Media-Version'],
  });
  app.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url;
    const publicRequest = publicPeers.has(request);
    // Check the matched route too, so an encoded API prefix cannot inherit asset access.
    if (options.desktopDir && ['GET', 'HEAD'].includes(request.method)
      && isDesktopRequest(request.url) && isDesktopRequest(route ?? request.url)) return;
    if (request.method === 'OPTIONS') return;
    if (publicRequest) {
      if (route !== loginRoute && !ownerSessions?.authenticate(request.headers.authorization)) throw ownerAuthRequired();
    } else {
      if (route && authRoutes.has(route)) return reply.code(404).send({ error: 'public_endpoint_only' });
      if (request.url === '/v1/health' || request.url === '/v1/local-provision') return;
      const auth = request.headers.authorization;
      const provided = Buffer.from(auth?.startsWith('Bearer ') ? auth.slice(7) : '');
      const expected = Buffer.from(options.token);
      if (!provided.length || provided.length !== expected.length || !timingSafeEqual(provided, expected)) throw ownerAuthRequired();
    }
    if (shutdownStarted) return reply.code(503).send({ error: 'service_stopping' });
    if (publicRequest && route && authRoutes.has(route)) return;
    const path = request.url.split('?')[0];
    if (path === '/v1/session' || path === '/v1/launcher' || /^\/v1\/profile-operations\/[^/]+$/.test(path ?? '')) return;
    if (options.profileScope) {
      const profile = request.headers['x-otherme-profile']; const revision = request.headers['x-otherme-revision'];
      if (typeof profile !== 'string' || typeof revision !== 'string' || !/^\d+$/.test(revision))
        return reply.code(426).send({ error: 'client_upgrade_required' });
      // Only an exact recorded transition may use its original source scope.
      if (path !== '/v1/profile-transitions') {
        if (blocked()) return reply.code(409).send({ error: 'profile_transition_in_progress' });
        if (profile !== scope.profileId || Number(revision) !== scope.revision)
          return reply.code(409).send({ error: 'profile_scope_changed' });
      }
      reply.header('X-Otherme-Profile', scope.profileId).header('X-Otherme-Revision', String(scope.revision));
    }
    if (path !== '/v1/profile-transitions') {
      let resolve = () => {};
      const promise = new Promise<void>(done => { resolve = done; });
      admitted.set(request.id, { promise, resolve });
    }
  });
  app.addHook('onSend', async (request, reply, payload) => {
    if (!isDesktopRequest(request.url) || !isDesktopRequest(request.routeOptions.url ?? request.url)) {
      reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff');
    }
    const guard=mediaReplies.get(request.id);
    mediaReplies.delete(request.id);
    if (guard) guard();
    if (shutdownStarted) reply.header('Connection', 'close');
    const contentType = String(reply.getHeader('content-type') ?? '');
    if (!reply.getHeader('content-encoding') && compressibleType.test(contentType)
      && (typeof payload === 'string' || Buffer.isBuffer(payload)) && Buffer.byteLength(payload) >= minimumGzipBytes) {
      varyOnEncoding(reply);
      if (request.method !== 'HEAD' && acceptsGzip(request.headers['accept-encoding'])) {
        const zipped = await gzipAsync(payload, { level: 4 });
        reply.header('Content-Encoding', 'gzip').removeHeader('content-length');
        return zipped;
      }
    }
    return payload;
  });
  app.addHook('onResponse', async request => {
    admitted.get(request.id)?.resolve(); admitted.delete(request.id);
  });
  app.setErrorHandler((error, request, reply) => {
    if (publicPeers.has(request) && !ownerSessions?.available) return reply.code(503).send({ error: 'public_auth_unavailable' });
    if (request.routeOptions.url === '/v1/contact-names/import' && error && typeof error === 'object'
      && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return reply.code(413).send({error:'body_too_large'});
    const route = request.routeOptions.url;
    if (route==='/v1/tasks' || route==='/v1/tasks/list' || route==='/v1/tasks/source') {
      if (error instanceof DomainError && taskErrors.has(error.code)) return reply.code(error.status).send({error:error.code});
      if (error && typeof error==='object' && 'statusCode' in error
        && (error.statusCode===400 || error.statusCode===413 || error.statusCode===415))
        return reply.code(422).send({error:'invalid_task_input'});
      return reply.code(503).send({error:'tasks_unavailable'});
    }
    if ((route==='/v1/reviews' || route==='/v1/message-search' || route==='/v1/message-search/open') && error && typeof error==='object' && 'statusCode' in error
      && (error.statusCode===400 || error.statusCode===413 || error.statusCode===415))
      return reply.code(422).send({error:route==='/v1/reviews'?'invalid_review_input':'invalid_search_input'});
    if (route && authRoutes.has(route) && error && typeof error === 'object' && 'statusCode' in error
      && (error.statusCode === 400 || error.statusCode === 413 || error.statusCode === 415))
      return reply.code(error.statusCode).send({ error: 'invalid_request' });
    if (error instanceof DomainError) return reply.code(error.status).send({ error: error.code });
    if (error instanceof z.ZodError) return reply.code(422).send({ error: 'invalid_request' });
    return reply.code(500).send({ error: 'service_error' });
  });
  if (options.desktopDir) registerDesktop(app, options.desktopDir);
  registerImageUploads(app,flow);
  registerAudioUploads(app,flow);
  const snapshot = (): ClientSnapshot => {
    const at = now();
    const base = flow.snapshot();
    const read = options.store.historyRead(accountId,base.conversations);
    const effective = flow.effectiveConversations(read,base.outbox,at);
    // Store reads already validate persisted records. Rebuild projections on every poll.
    return { ...base, taskErasureVersion:options.store.tasks.erasureVersion(accountId), profileScope:scope, serverTime:at, demo: !whatsapp, connection: whatsapp?.snapshot().state ?? 'disconnected', model: options.remoteModel ? 'openai/gpt-6-luna' : 'local-demo',
      modelConsent: options.store.modelConsent(accountId), unreadCounts:options.store.unreadCounts(accountId,read,at),historyVersions:options.store.historyVersions(accountId,read),
      conversations:base.conversations.map(c=>options.store.historyGroup(accountId,c.id,read).id===c.id ? flow.effectiveConversation(c.id,read,at):c),
      historyGroups:effective.map(c=>({...options.store.historyGroup(accountId,c.id,read),aiBlocked:!aiAccess(c,accountId) || c.control==='manual' || !inPermittedHours(c,at)})),
      lastMessages: options.store.lastMessages(accountId,at,read),
      latestTenIds: latestTen(effective, accountId, at) };
  };
  const dispatch = (id: string) => whatsapp ? whatsapp.dispatch(id) : flow.dispatch(id, async () => ({ state: 'accepted', transportId: 'demo-'+randomUUID() }));
  const ready = () => whatsapp?.requireReady();
  app.post('/v1/android/notifications', async request => {
    const key=ownerSessions?.authenticate(request.headers.authorization);
    if (!publicPeers.has(request) || !key || !ownerSessions) throw ownerAuthRequired();
    const {token}=z.object({token:z.string().min(20).max(4096).nullable()}).parse(request.body);
    if (token && !options.pushSender) throw new DomainError('notifications_unavailable',503);
    if (!ownerSessions.registerPhone(key,token)) throw new DomainError('phone_session_required',403);
    return {ok:true};
  });
  app.get('/v1/android/notifications/:id', async request => {
    if (!publicPeers.has(request)) throw ownerAuthRequired();
    const conversationId=ownerSessions?.alertTarget(Id.parse(request.params).id);
    if (!conversationId) throw new DomainError('notification_expired',404);
    return {conversationId};
  });
  app.post(loginRoute, { bodyLimit: 8192 }, async (request, reply) => {
    const ip = publicPeers.get(request);
    if (!ownerSessions || !ip) throw new DomainError('public_endpoint_only', 404);
    const result = await ownerSessions.login(loginInput.parse(request.body), ip);
    if (result.retryAfter !== undefined)
      return reply.code(429).header('Retry-After', result.retryAfter).send({ error: 'login_rate_limited' });
    if (!result.token) throw ownerAuthRequired();
    return { token: result.token };
  });
  for (const route of [logoutRoute, logoutOthersRoute]) {
    app.post(route, async request => {
      // Recheck after body parsing in case another request revoked this session.
      const key = ownerSessions?.authenticate(request.headers.authorization);
      if (!ownerSessions || !key) throw ownerAuthRequired();
      emptyBody.parse(request.body);
      if (route === logoutRoute) ownerSessions.logout(key);
      else ownerSessions.logoutOthers(key);
      return { ok: true };
    });
  }
  app.get('/v1/health', async () => ({ demo: !whatsapp, service: 'ready', whatsapp: whatsapp?.snapshot().state ?? 'disconnected', model: options.remoteModel ? 'openai/gpt-6-luna' : 'local-demo' }));
  // Minimal authenticated status for the Windows launcher. Never return chat data or pairing secrets.
  app.get('/v1/launcher', async () => {
    if(!options.launcher)throw new DomainError('launcher_identity_unavailable',503);
    return {service:'otherme-backend',protocol:2,accountId,profileScope:scope,...options.launcher,
      demo:!whatsapp,whatsapp:whatsapp?.snapshot().state ?? 'disconnected'};
  });
  app.get('/v1/session', async request => ({ protocol: 2, scope,
    label: registry?.list().find(p => p.profileId === scope.profileId)?.label ?? 'Original account', transition: registry?.current() ?? null,
    ...(z.object({ capabilities: z.literal('1') }).safeParse(request.query).success ? { capabilities: { pcQrDisplay, desktopBrowser, ownerInstructions: true, contactBookNames: true,
      ...(z.object({historyMedia:z.literal('1')}).safeParse(request.query).success ? {historyPaging:true,privateMediaCache:true} : {}),
      ...(z.object({tasks:z.literal('1')}).safeParse(request.query).success ? {tasks:true} : {}),
      ...(z.object({catchUp:z.literal('1')}).safeParse(request.query).success ? {catchUp:true} : {}),
      ...(z.object({messageSearch:z.literal('1')}).safeParse(request.query).success ? {messageSearch:true} : {}),
      ...(z.object({continuity:z.literal('1')}).safeParse(request.query).success ? {conversationContinuity:true} : {}),
      ...(z.object({writingGuidance:z.literal('1')}).safeParse(request.query).success ? {writingGuidance:true} : {}) } } : {}) }));
  app.get('/v1/profile-operations/:requestId', async request => {
    if (!registry) throw new DomainError('profile_operation_not_found', 404);
    return registry.operation(z.object({ requestId: z.string() }).parse(request.params).requestId);
  });
  app.get('/v1/profiles', async () => ({ profiles: registry?.list() ?? [{ profileId: scope.profileId, accountId, label: 'Original account', active: true }] }));
  app.post('/v1/profile-transitions', async (request, reply) => {
    const input = ProfileTransitionInput.parse(request.body);
    if (!registry) throw new DomainError('launcher_restart_required', 409);
    const profile = request.headers['x-otherme-profile']; const revision = request.headers['x-otherme-revision'];
    if (typeof profile !== 'string' || typeof revision !== 'string' || !/^\d+$/.test(revision)) throw new DomainError('client_upgrade_required', 426);
    const replay = registry.replay(input, profile, Number(revision));
    if (replay) return reply.code(202).send({ operation: replay });
    if (!options.profiles?.onQuiesced) throw new DomainError('launcher_restart_required', 409);
    if (blocked()) throw new DomainError('profile_transition_in_progress', 409);
    if (profile !== scope.profileId || Number(revision) !== scope.revision) throw new DomainError('profile_scope_changed', 409);
    // Admission closes before the handoff check, with no await before suspension.
    gated = true;
    pcDisplay?.expire();
    let operation: ProfileOperation;
    try {
      if (flow.hasActiveHandoff()) throw new DomainError('profile_handoff_active', 409);
      operation = registry.begin(input, scope);
      flow.suspendAccount();
    } catch (error) {
      if (registry.current()?.requestId === input.requestId) {
        // A journal rename may have succeeded even if the caller lost its write
        // acknowledgement. Once durable, this operation must stay stopped.
        replyWindow.clear(); clearInterval(timer); void whatsapp?.quiesce().catch(() => {});
        try { flow.suspendAccount(); } finally { registry.update(input.requestId, 'failed', 'profile_suspend_failed'); }
      } else gated = registry.blocked();
      throw error;
    }
    replyWindow.clear(); clearInterval(timer);
    const socketStopped = whatsapp?.quiesce();
    const responseFinished = new Promise<void>(resolve => { reply.raw.once('finish', resolve); });
    transitionWork = (async () => {
      try {
        await bounded(Promise.all([socketStopped, replyWindow.close(), flow.drain(),
          Promise.allSettled(catchUps.values()), Promise.all([...admitted.values()].map(a => a.promise)), responseFinished]),
        options.profiles?.drainTimeoutMs ?? 15000, 'profile_drain_timeout');
        const quiesced = registry.update(input.requestId, 'restarting');
        await options.profiles?.onQuiesced?.(quiesced);
      } catch (error) {
        const code = error instanceof Error && ['profile_drain_timeout', 'launcher_ack_timeout', 'launcher_ipc_unavailable'].includes(error.message)
          ? error.message : 'profile_transition_failed';
        registry.update(input.requestId, 'failed', code);
      }
    })();
    return reply.code(202).send({ operation });
  });
  app.post('/v1/local-provision', async request => {
    z.object({ confirmLocalDemo: z.literal(true) }).strict().parse(request.body);
    // A reverse proxy's loopback socket does not establish a local browser.
    if (options.headless || !['127.0.0.1', '::1'].includes(request.ip.replace(/^::ffff:/, '')) || !request.headers.origin || !localOrigin(request.headers.origin))
      throw new DomainError('local_browser_provision_only', 403);
    return { token: options.token, demo: !whatsapp };
  });
  app.get('/v1/snapshot', async () => snapshot());
  app.get('/v1/owner-instructions', async request => ({...options.store.ownerInstructions(accountId),
    ...(z.object({extractionPrompt:z.literal('1')}).safeParse(request.query).success ? {extractionPrompt:WRITING_STYLE_EXTRACTION_PROMPT} : {})}));
  app.post('/v1/owner-instructions', {bodyLimit:80*1024}, async request => flow.setOwnerInstructions(OwnerInstructionsInput.parse(request.body)));
  const guidanceQuery=z.object({contactId:z.string().min(1)});
  app.get('/v1/conversations/:id/writing-guidance', async request =>
    flow.writingGuidance(Id.parse(request.params).id,guidanceQuery.parse(request.query).contactId));
  app.post('/v1/conversations/:id/writing-guidance', async request =>
    flow.setWritingGuidance(Id.parse(request.params).id,WritingGuidanceInput.parse(request.body),guidanceQuery.parse(request.query).contactId));
  app.get('/v1/conversations/:id/continuity', async request => flow.continuity(Id.parse(request.params).id));
  // Installed clients validate the original response with a strict schema.
  const memoryResponse = (query:unknown, collection:ReturnType<Workflow['contactMemories']>) => {
    const {replyConsent,...legacy} = collection;
    return z.object({replyConsent:z.literal('1')}).safeParse(query).success ? collection : legacy;
  };
  app.get('/v1/conversations/:id/memories', async request =>
    memoryResponse(request.query,flow.contactMemories(Id.parse(request.params).id)));
  app.post('/v1/conversations/:id/memories', async request =>
    memoryResponse(request.query,flow.changeContactMemory(Id.parse(request.params).id,ContactMemoryInput.parse(request.body))));
  app.post('/v1/conversations/:id/continuity/reset', async request =>
    flow.resetContinuity(Id.parse(request.params).id,ContinuityResetInput.parse(request.body).requestId));
  app.get('/v1/contact-names', async () => options.store.contactNameSettings(accountId));
  app.post('/v1/contact-names', async request => flow.setContactNames(ContactNamesInput.parse(request.body)));
  app.post('/v1/contact-names/import', {bodyLimit:512*1024}, async request => flow.importContactNames(ContactNamesImportInput.parse(request.body)));
  const whatsappStatus = (query: unknown) => {
    const status = whatsapp?.snapshot() ?? { state: 'disconnected', qr: null, error: null, historyMessages: 0 };
    if (status.state === 'connected' || status.state === 'error' || blocked()) pcDisplay?.expire();
    const display = pcDisplay?.snapshot();
    const pairingId = z.object({ pairing: z.literal('1') }).safeParse(query).success ? whatsapp?.pairingId : undefined;
    return { ...status, ...(display ? { pcDisplay: display } : {}), ...(pairingId ? { pairingId } : {}) };
  };
  app.get('/v1/whatsapp', async request => whatsappStatus(request.query));
  const connects = new Map<string, { displayOnPc: boolean; work: Promise<void> }>();
  app.post('/v1/whatsapp/connect', async request => {
    const input = Request.extend({ confirm: z.literal(true), displayOnPc: z.boolean().optional() }).strict().parse(request.body);
    if (!whatsapp) throw new DomainError('start_live_backend',409);
    const displayOnPc = input.displayOnPc === true;
    let operation = connects.get(input.requestId);
    if (operation && operation.displayOnPc !== displayOnPc) throw new DomainError('request_id_conflict', 409);
    if (!operation) {
      const intent = displayOnPc ? pcDisplay.request(input.requestId, pcQrDisplay) : undefined;
      const work = (async () => {
        try {
          await whatsapp.start();
          const display = pcDisplay.snapshot();
          if (intent && pcQrDisplay && options.onPcDisplay && !blocked() && !shutdownStarted
            && display?.state === 'requested' && display.requestId === intent.requestId) {
            try { await options.onPcDisplay(intent); } catch { pcDisplay?.unavailable(intent); }
          }
        } catch (error) { if (intent) pcDisplay?.expire(); throw error; }
      })();
      operation = { displayOnPc, work }; connects.set(input.requestId, operation);
    }
    await operation.work; return whatsappStatus(request.query);
  });
  app.post('/v1/whatsapp/cancel', async request => {
    const { pairingId } = Request.extend({ pairingId: z.string().uuid() }).strict().parse(request.body);
    const stopping = whatsapp?.cancelPairing(pairingId);
    if (!stopping) throw new DomainError('pairing_not_active', 409);
    pcDisplay.expire();
    await stopping;
    return whatsappStatus(request.query);
  });
  app.post('/v1/whatsapp/disconnect', async request => {
    Request.strict().parse(request.body);pcDisplay?.expire();replyWindow.clear(); await whatsapp?.stop(); return { disconnected: true };
  });
  app.post('/v1/model-consent', async request => {
    const body = Request.extend({ consent: z.boolean() }).strict().parse(request.body);
    return flow.setModelConsent(body.consent, body.requestId);
  });
  app.get('/v1/conversations/:id/messages', async request => {
    const { id } = Id.parse(request.params); flow.conversation(id);
    return options.store.recentMessages(accountId,id,100,now());
  });
  app.get('/v1/conversations/:id/history',async request=>{
    const {id}=Id.parse(request.params);flow.conversation(id);
    const messages=options.store.recentMessages(accountId,id,100,now());
    return{messages,watermark:options.store.historyWatermark(accountId,id,messages.map(m=>m.id))};
  });
  const checkHistorySession=(request:FastifyRequest)=>{
    // A session admitted before body parsing may have expired or been revoked.
    if (publicPeers.has(request) && !ownerSessions?.authenticate(request.headers.authorization)) throw ownerAuthRequired();
  };
  const checkActiveSession=(request:FastifyRequest)=>{
    checkHistorySession(request);
    if (blocked()) throw new DomainError('profile_transition_in_progress',409);
    const active=registry?.scope();
    if (active && (active.profileId!==scope.profileId || active.revision!==scope.revision || active.accountId!==accountId))
      throw new DomainError('profile_scope_changed',409);
  };
  app.post('/v1/tasks/source',async request=>{
    checkActiveSession(request);
    const input=TaskSourceInput.safeParse(request.body);
    if (!input.success) throw new DomainError('invalid_task_input',422);
    return options.store.tasks.source(accountId,input.data,now());
  });
  app.post('/v1/tasks/list',async request=>{
    checkActiveSession(request);
    const input=TaskListInput.safeParse(request.body);
    if (!input.success) throw new DomainError('invalid_task_input',422);
    return options.store.tasks.list(accountId,input.data,now());
  });
  app.post('/v1/tasks',async request=>{
    checkActiveSession(request);
    const input=TaskMutation.safeParse(request.body);
    if (!input.success) throw new DomainError('invalid_task_input',422);
    return options.store.tasks.mutate(accountId,input.data,now());
  });
  app.post('/v1/reviews',async request=>{
    checkActiveSession(request);
    const input=CatchUpInput.safeParse(request.body);
    if (!input.success) throw new DomainError('invalid_review_input',422);
    return options.store.catchUp(accountId,input.data,now());
  });
  app.post('/v1/message-search',async request=>{
    checkHistorySession(request);
    const input=MessageSearchInput.safeParse(request.body);
    if (!input.success) throw new DomainError('invalid_search_input',422);
    return options.store.searchMessages(accountId,input.data,now());
  });
  app.post('/v1/message-search/open',async request=>{
    checkHistorySession(request);
    const source=MessageSearchSource.safeParse(request.body);
    if (!source.success) throw new DomainError('invalid_search_input',422);
    return options.store.openSearchSource(accountId,source.data,now());
  });
  app.get('/v1/conversations/:id/history-page',async request=>{
    const {id}=Id.parse(request.params);flow.conversation(id);
    const query=z.object({limit:z.coerce.number().int().min(1).max(100).optional(),before:z.string().max(2048).optional(),
      after:z.string().max(2048).optional(),around:z.string().min(1).max(256).optional()}).strict().parse(request.query);
    return options.store.historyPage(accountId,id,query,now());
  });
  app.post('/v1/conversations/:id/viewed-messages',async request=>{
    const {id}=Id.parse(request.params);
    const body=Request.extend({messageIds:z.array(z.string().min(1).max(256)).min(1).max(100)}).strict().parse(request.body);
    return flow.viewedMessages(id,body.messageIds,body.requestId);
  });
  const MediaParams=Id.extend({messageId:z.string().min(1).max(256)});
  app.get('/v1/conversations/:id/media/:messageId/source',async request=>{
    const {id,messageId}=MediaParams.parse(request.params);
    const {variant}=z.object({variant:MediaVariant}).strict().parse(request.query);
    return display.source(id,messageId,variant);
  });
  app.get('/v1/conversations/:id/media/:messageId/content',async(request,reply)=>{
    const {id,messageId}=MediaParams.parse(request.params);
    const {variant,sourceVersion}=z.object({variant:MediaVariant,sourceVersion:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(request.query);
    if(request.headers.range)throw new DomainError('media_range_unsupported',416);
    const result=await display.content(id,messageId,variant,sourceVersion);
    display.check(id,messageId,variant,sourceVersion);
    mediaReplies.set(request.id,()=>{display.check(id,messageId,variant,sourceVersion);});
    return reply.header('X-Otherme-Media-Version',sourceVersion).type(result.mime).send(result.bytes);
  });
  app.get('/v1/conversations/:id/media/:messageId',async(request,reply)=>{
    const {id,messageId}=Id.extend({messageId:z.string().min(1).max(256)}).parse(request.params);flow.conversation(id);
    const source=options.store.historySource(accountId,id,messageId,now());
    const message=source?.state==='available' ? source.message : undefined;
    if(!message)throw new DomainError('media_unavailable',404);
    if(message.media?.kind==='audio')return reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff').type('audio/mpeg').send(await audio.preview(message));
    const preview=await media.preview(message);
    return reply.header('Cache-Control','no-store').header('X-Content-Type-Options','nosniff').type(preview.mime).send(preview.bytes);
  });
  app.post('/v1/conversations/:id/viewed',async request=>{
    const {id}=Id.parse(request.params);flow.conversation(id);
    const body=Request.extend({watermark:z.number().int().nonnegative()}).strict().parse(request.body);
    options.store.markViewedPosition(accountId,id,body.watermark);return{viewed:true};
  });
  app.post('/v1/conversations/:id/pause', async request => {
    const { id } = Id.parse(request.params); const body = Request.strict().parse(request.body);
    return { acknowledged: true, conversation: flow.pause(id, body.requestId) };
  });
  app.post('/v1/conversations/:id/composer', async request => {
    const { id } = Id.parse(request.params);
    const body = Request.extend({ hasText:z.boolean(),clientId:z.string().uuid() }).strict().parse(request.body);
    return { acknowledged:true, conversation:flow.composer(id,body.hasText,body.requestId,body.clientId) };
  });
  app.post('/v1/conversations/:id/control', async request => {
    const { id } = Id.parse(request.params);
    const body = Request.extend({ action:z.enum(['resume','extend','indefinite']) }).strict().parse(request.body);
    return flow.quickControl(id,body.action,body.requestId);
  });
  app.post('/v1/conversations/:id/manual-send', async request => {
    const { id } = Id.parse(request.params);
    const body = Request.extend({ action: OwnerAction, quotedMessageId: z.string().nullable().default(null) }).strict().parse(request.body);
    const retired=options.store.historyGroup(accountId,id).id!==id;
    if(!retired)ready();
    const queued = flow.manualSend(id, body.action, body.requestId, body.quotedMessageId);
    return { simulated: !whatsapp, outbox: retired ? queued : await dispatch(queued.id) };
  });
  app.post('/v1/conversations/:id/messages/:messageId/edit', async request => {
    const {id,messageId} = MessageParams.parse(request.params);
    const {requestId,text} = EditMessageInput.parse(request.body);
    return flow.mutateOwnerMessage(id,messageId,{kind:'edit',text},requestId,whatsapp
      ? (target,mutation) => whatsapp.prepareMutation(id,target,mutation) : undefined);
  });
  app.post('/v1/conversations/:id/messages/:messageId/delete', async request => {
    const {id,messageId} = MessageParams.parse(request.params);
    const {requestId} = DeleteMessageInput.parse(request.body);
    return flow.mutateOwnerMessage(id,messageId,{kind:'delete'},requestId,whatsapp
      ? (target,mutation) => whatsapp.prepareMutation(id,target,mutation) : undefined);
  });
  app.post('/v1/conversations/:id/drafts/dismiss-all', async request => {
    const {id} = Id.parse(request.params);
    const {requestId} = DismissAllDraftsInput.parse(request.body);
    return flow.dismissAllDrafts(id,requestId);
  });
  app.post('/v1/drafts/dismiss-stale', async request => {
    const {requestId} = DismissStaleDraftsInput.parse(request.body);
    return flow.dismissStaleDrafts(requestId);
  });
  app.post('/v1/ai-usage/limits', async request => {
    const {requestId,expected,...limits}=Request.loose().parse(request.body);
    return options.store.saveAiLimits(accountId,requestId,limits,expected);
  });
  app.get('/v1/conversations/:id/insights', async (request,reply) => {
    const {id}=Id.parse(request.params);
    flow.conversation(id);
    reply.header('Cache-Control','no-store');
    return options.store.contactInsights(accountId,id,now());
  });
  app.get('/v1/ai-usage/periods', async () => options.store.aiUsagePeriods(accountId,now()));
  app.get('/v1/conversations/:id/ai-usage/periods', async request => {
    const {id}=Id.parse(request.params);
    flow.conversation(id);
    return options.store.aiUsagePeriods(accountId,now(),options.store.historyGroup(accountId,id).memberIds);
  });
  app.get('/v1/ai-usage', async () => options.store.aiUsage(accountId));
  app.get('/v1/conversations/:id/ai-usage', async request => {
    const {id}=Id.parse(request.params);
    flow.conversation(id);
    return options.store.aiUsage(accountId,options.store.historyGroup(accountId,id).memberIds);
  });
  app.get('/v1/conversations/:id/draft-budget', async request => {
    const {id} = Id.parse(request.params);
    flow.conversation(id);
    return draftBudget(flow,options.store.historyGroup(accountId,id).memberIds,now(),accountBackgroundDraftLimit);
  });
  function retryContext(id:string) {
    flow.assertFreshAction(id);
    const c=flow.effectiveConversation(id);
    const epoch=options.store.contextSourceEpoch(accountId,id,now());
    const historyRevision=options.store.historyGroup(accountId,id).revision;
    const guard=()=>{
      const current=flow.effectiveConversation(id);
      if(!options.remoteModel?.transcribe || !options.store.modelConsent(accountId) || !aiAccess(current,accountId)
        || current.control==='manual' || !inPermittedHours(current,now()))throw new DomainError('ai_access_denied',403);
      if(flow.groupUnknown(id))throw new DomainError('delivery_unknown');
      if(current.workflowVersion!==c.workflowVersion || current.policyVersion!==c.policyVersion
        || options.store.contextSourceEpoch(accountId,id,now())!==epoch
        || options.store.historyGroup(accountId,id).revision!==historyRevision)throw new DomainError('stale_workflow');
    };
    guard();
    const {messages}=flow.context(id,new Map(),{measureOnly:true});
    const required=requiredContextMessageIds(messages);
    return {guard,workflowVersion:c.workflowVersion,notes:messages.filter(m=>required.has(m.id) && m.direction==='inbound' && readableAudio(m,now()))};
  }
  app.get('/v1/conversations/:id/transcript-retry',async request=>{
    const {id}=Id.parse(request.params);
    const {notes,workflowVersion}=retryContext(id);
    return notes.flatMap(note=>{
      try{
        const candidate=audio.retryCandidate(note);
        return candidate ? [{messageId:note.id,attemptId:candidate.attemptId,workflowVersion}] : [];
      }catch(error){
        if(error instanceof DomainError && error.code==='media_unavailable')return [];
        throw error;
      }
    });
  });
  app.post('/v1/conversations/:id/transcript-retry',async request=>{
    const {id}=Id.parse(request.params);
    const body=Request.extend({...TranscriptRetry.shape,confirmCharge:z.literal(true)}).strict().parse(request.body);
    const {notes,guard,workflowVersion}=retryContext(id);
    const note=notes.find(m=>m.id===body.messageId);
    const remote=options.remoteModel;
    if(!note || !remote?.transcribe || workflowVersion!==body.workflowVersion)throw new DomainError('audio_attempt_unavailable',409);
    await audio.transcript(note,{transcribe:remote.transcribe,...(remote.asrProvenance ? {asrProvenance:remote.asrProvenance} : {})},guard,body.attemptId);
    return {completed:true};
  });
  app.post('/v1/conversations/:id/draft', async request => {
    const { id } = Id.parse(request.params); const body = Request.strict().parse(request.body);
    return generateDraft(id, body.requestId);
  });
  app.post('/v1/drafts/:id/decision', async request => {
    const { id } = Id.parse(request.params);
    const body = Request.extend({ operation: z.enum(['approve','send_stale','edit','dismiss','needs_owner']), revision: z.number().int().positive(), action: Action.optional() }).strict().parse(request.body);
    if (body.operation === 'dismiss') return { draft: flow.dismissDraft(id, body.requestId), outbox: null };
    if (body.operation === 'edit' || body.operation === 'needs_owner') {
      const action = body.operation === 'needs_owner' ? { kind: 'handover' as const, reason: 'The owner marked this conversation as their responsibility.' } : body.action;
      if (!action) throw new DomainError('action_required', 422);
      return { draft: flow.editDraft(id, action, body.revision, body.requestId), outbox: null };
    }
    const original=options.store.draft(accountId,id);
    const retired=original && options.store.historyGroup(accountId,original.conversationId).id!==original.conversationId;
    if(!retired)ready();
    const queued = body.operation === 'send_stale'
      ? flow.sendStaleDraft(id, body.revision, body.requestId)
      : flow.approve(id, body.revision, body.requestId);
    return { simulated: !whatsapp, outbox: retired ? queued : await dispatch(queued.id), draft: options.store.draft(accountId, id) };
  });
  app.post('/v1/conversations/:id/owner-actions', async request => {
    const { id } = Id.parse(request.params);
    const body = z.discriminatedUnion('kind', [
      Request.extend({ kind: z.literal('change_mode'), mode: z.enum(['never_reply','draft_only','auto_reply']) }).strict(),
      Request.extend({ kind: z.literal('delegate'), maxUnits: z.number().int().positive().nullable(), expiresAt: z.number().positive().nullable(), acknowledgeRisk:z.boolean().optional() }).strict(),
      Request.extend({ kind: z.literal('resume') }).strict(),
      Request.extend({ kind: z.literal('configure'), mode: z.enum(['never_reply','draft_only','auto_reply']), maxUnits: z.number().int().positive().nullable().optional(), expiresAt: z.number().positive().nullable().optional(), acknowledgeRisk:z.boolean().optional() }).strict(),
    ]).parse(request.body);
    const { requestId, ...input } = body;
    return flow.propose(id, input, requestId);
  });
  app.post('/v1/owner-actions/:id/confirm', async request => {
    const { id } = Id.parse(request.params);
    const body = Request.extend({ payloadHash: z.string().length(64) }).strict().parse(request.body);
    return flow.confirm(id, body.payloadHash, body.requestId);
  });
  app.get('/v1/assistant/turns', async () => options.store.assistantTurns(accountId));
  app.post('/v1/assistant/turns', async request => {
    const body = Request.extend({ text: z.string().trim().min(1).max(4000) }).strict().parse(request.body);
    return assistantTurn(flow, body.text, body.requestId, now(), generateDraft);
  });
  app.get('/v1/review', async () => attention(flow, now()-5*60*60*1000, now()));
  app.post('/v1/conversations/:id/demo-incoming', async request => {
    if (whatsapp) throw new DomainError('demo_endpoint_disabled',403);
    const { id } = Id.parse(request.params);
    const body = Request.extend({ text: z.string().max(4000), source: z.enum(['live','backfill','replay','unknown']).default('live'),
      media: z.enum(['image','sticker','gif']).nullable().default(null) }).strict().parse(request.body);
    const c = flow.conversation(id); const transportId = 'demo-inbound-'+body.requestId;
    const previous = options.store.messages(DEMO_ACCOUNT, id).find(m => m.transportId === transportId);
    if (previous && (previous.text !== body.text || previous.source !== body.source || previous.media?.kind !== (body.media ?? undefined)))
      throw new DomainError('request_id_conflict');
    const message: Message = { id: transportId, accountId: DEMO_ACCOUNT, conversationId: id, transportId,
      direction: 'inbound', authorship: 'contact_written', text: body.text, occurredAt: now(), source: body.source,
      quotedMessageId: null, statusReply: false, statusContext: null, reaction: null,
      media: body.media ? { kind: body.media, access: 'available', fixture: body.media, description: 'Synthetic demo media', viewOnce: false, expiresAt: null } : null };
    const inserted = flow.observe(message);
    if(inserted && aiAccess(c,DEMO_ACCOUNT))await replyWindow.enqueue(message);
    return snapshot();
  });
  const catchUps = new Map<string,Promise<void>>();
  const timer = setInterval(() => {
    if (blocked()) return;
    for (const job of flow.expirePauses()) {
      if (catchUps.size >= 4 || catchUps.has(job.conversationId)) continue;
      if (whatsapp && (!options.remoteModel || !options.store.modelConsent(accountId))) continue;
      const candidate = flow.conversation(job.conversationId);
      if (candidate.mode === null && !latestTen(flow.effectiveConversations(),accountId,now()).includes(candidate.id)) { flow.finishCatchUp(candidate.id,job.messageId); continue; }
      const current = options.store.recentMessages(accountId,job.conversationId,100,now()).at(-1);
      if (current?.id !== job.messageId || current.direction !== 'inbound') { flow.finishCatchUp(job.conversationId,job.messageId); continue; }
      const task = generateDraft(job.conversationId,'cooldown-'+job.messageId+':'+job.workflowVersion,'background').then(() => {}).catch(() => {
        // A catch-up attempt never sends. The owner can request a new draft explicitly.
      }).finally(() => { flow.finishCatchUp(job.conversationId,job.messageId); catchUps.delete(job.conversationId); });
      catchUps.set(job.conversationId,task);
    }
  },1000);
  timer.unref();
  let shutdownStarted = false;
  let transportStopped: Promise<void> | undefined;
  const phase = options.onShutdownPhase ?? (() => {});
  const beginShutdown = () => {
    if (shutdownStarted) return;
    shutdownStarted = true; gated = true; pcDisplay?.expire(); clearInterval(timer); replyWindow.clear();
    phase('gating');
    phase('transport');
    transportStopped = (async () => { await whatsapp?.quiesce(); })();
    // Attach a handler now even if an admitted HTTP request delays onClose.
    void transportStopped?.catch(() => {});
  };
  app.addHook('preClose', async () => {
    beginShutdown(); phase('requests'); app.server.closeIdleConnections();
  });
  app.addHook('onClose', async () => {
    beginShutdown();
    phase('transport'); await transportStopped;
    phase('requests'); await Promise.all([...admitted.values()].map(a => a.promise));
    phase('reply-work'); await replyWindow.close(); await Promise.allSettled(catchUps.values());
    phase('workflow'); await flow.drain();
    phase('profile-transition'); await transitionWork;
    phase('storage'); audio.close(); options.store.close();
    phase('stopped');
  });
  return Object.assign(app, { beginShutdown, acknowledgePcDisplay: (message: unknown) => pcDisplay?.acknowledge(message) });
}
