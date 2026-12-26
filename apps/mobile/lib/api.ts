import { z } from 'zod';
import { randomUUID } from './uuid';
import { Conversation, Draft, Outbox, Message, ImageUpload, AudioUpload, TranscriptRetry } from '@replybot/core/contracts';
import { TaskSourceInput, TaskSource, TaskListInput, TaskPage, TaskMutation, TaskReceipt } from '@replybot/core/api';
import { ProfileScope, ProfileOperation, SessionDiscovery, HistoryPage, CatchUpInput, CatchUpDigest, MessageSearchInput, MessageSearchPage, MessageSearchSource, MediaSource, DismissAllDraftsResult, MessageMutationResult, type MediaVariant } from '@replybot/core/api';
export const PauseResult = z.object({ acknowledged: z.literal(true), conversation: Conversation });
export const DecisionResult = z.object({ draft: Draft.nullable().optional(), outbox: Outbox.nullable().optional(), simulated: z.boolean().optional() });
export const SendResult = z.object({ simulated: z.boolean(), outbox: Outbox });
export const Messages = z.array(Message);
export const History=z.object({messages:Messages,watermark:z.number().int().nonnegative()});
export type History=z.infer<typeof History>;
const searchPath = '/v1/message-search';
const openSearchPath = '/v1/message-search/open';
const reviewPath = '/v1/reviews';
const taskPath = '/v1/tasks';
const taskSourcePath = '/v1/tasks/source';
const taskListPath = '/v1/tasks/list';
const scopeErrors = ['profile_scope_changed','profile_transition_in_progress','client_upgrade_required','owner_auth_required'];
const searchErrors = new Set([...scopeErrors,'message_not_found','invalid_search_cursor','search_source_changed','invalid_search_input']);
const reviewErrors = new Set([...scopeErrors,'invalid_review_input']);
const taskErrors = new Set([...scopeErrors,'invalid_task_input','invalid_task_cursor','task_source_changed','task_gone',
  'task_duplicate','task_changed','request_id_conflict','tasks_unavailable']);
const Failure = z.object({ error: z.string() });
const labels: Record<string, string> = {
  composer_has_text: 'Send or clear your draft first.',
  whatsapp_not_connected: 'Connect WhatsApp in Settings before sending.',
  start_live_backend: 'Start pnpm backend:live on your computer first.',
  unverified_chat_identity: 'This contact identity is not verified yet. No send was attempted.',
  owner_auth_required: 'Reconnect this client to the Otherme service.',
  ai_access_denied: 'AI is off or paused for this contact.',
  stale_draft: 'This draft is outdated. Request a fresh one.',
  contact_draft_limit: 'This chat has used all its drafts for today.',
  account_draft_limit: 'The daily cap across chats has been reached.',
  no_inbound_message: 'Wait for an incoming message before drafting a reply.',
  draft_generation_in_progress: 'Otherme is already preparing a reply for this chat.',
  stale_workflow: 'The conversation changed. Request a fresh draft.',
  grant_limit: 'The reply limit is reached.',
  delivery_unknown: 'A send outcome is unknown. It will not be retried automatically.',
  confirmation_expired: 'This confirmation expired. Open a new proposal.',
  model_consent_required: 'Allow OpenRouter text drafts in Settings first.',
  model_consent_revoked: 'OpenRouter consent was disabled. This draft was discarded.',
  media_unavailable: 'This attachment is unavailable.',
  media_encoder_unavailable: 'Install FFmpeg on the device running Otherme to display media.',
  image_too_large:'Choose an image under 10 MB.',
  invalid_image:'This image could not be read. Choose another.',
  unsupported_image:'This image format is not supported.',
  image_upload_busy:'Another image is processing. Try again shortly.',
  model_request_failed: 'The model request failed. No draft was approved or sent.',
  invalid_model_response: 'The model returned an invalid action. Nothing was sent.',
  local_browser_provision_only: 'Enter the service token from the device running Otherme.',
  client_upgrade_required: 'Update the Otherme app and service, then reconnect. Profile protocol 2 is required.',
  profile_scope_changed: 'The active account changed. Review it before continuing.',
  profile_transition_in_progress: 'An account change is still in progress. No action was retried.',
  launcher_restart_required: 'Start the service with the Otherme launcher before changing accounts.',
  profile_busy: 'A send is still in progress. Wait for its outcome before changing accounts.',
  invalid_task_input: 'Check the task details and try again.',
  invalid_task_cursor: 'The task list changed. Refresh it to continue.',
  task_source_changed: 'This message changed or is no longer available.',
  task_gone: 'This task is no longer available.',
  task_duplicate: 'You already saved this task for this message.',
  task_changed: 'This task changed. Refresh it before making more changes.',
  tasks_unavailable: 'Tasks are unavailable. Try again later.',
  invalid_review_input: 'Check the catch-up time range and try again.',
  review_unavailable: 'Catch-up is unavailable. Try again later.',
  invalid_search_input: 'Check your search and try again.',
  invalid_search_cursor: 'Search results changed. Search again.',
  search_source_changed: 'This message changed or is no longer available.',
  search_unavailable: 'Message search is unavailable. Try again later.',
  message_not_found: 'That message is no longer available.',
  invalid_message_target: 'Only your own non-deleted text messages can be edited, and only your own messages can be deleted.',
  whatsapp_message_key_unavailable: 'This message does not have a stored WhatsApp key for editing or deleting.',
  request_id_conflict: 'That request conflicted with an earlier action. Refresh and try again.',
};
export class ApiError extends Error {
  constructor(readonly code: string) { super(labels[code] ?? code.replaceAll('_',' ')); }
}
export function sameScope(a: ProfileScope | null | undefined, b: ProfileScope | null | undefined): boolean {
  return !!a && !!b && a.profileId === b.profileId && a.accountId === b.accountId && a.revision === b.revision;
}
export class ReadError extends Error {}
export class UnconfirmedMutationError extends Error {
  constructor(connectionChanged = false) { super((connectionChanged ? 'Connection changed. ' : '') + 'The Otherme service did not acknowledge this request. Its outcome is unconfirmed. No action was retried.'); }
}
export const publicService = 'https://otherme.jstarstudios.com';

export class ApiClient {
  static async signIn(email: string, password: string): Promise<string> {
    const abort = new AbortController();
    const timer = setTimeout(()=>abort.abort(),15000);
    try {
      const response = await fetch(publicService+'/v1/auth/login', {
        method:'POST', headers:{'Content-Type':'application/json'}, redirect:'error', signal:abort.signal,
        body:JSON.stringify({email:email.trim(),password,device:process.env.EXPO_OS==='web'?'browser':'phone'}),
      });
      if (response.status===429) throw new Error('Too many sign-in attempts. Try again later.');
      if ([400,401,422].includes(response.status)) throw new Error('Check your email and password.');
      if (!response.ok) throw new Error('Sign-in is unavailable. Try again later.');
      return z.object({token:z.string().min(32)}).parse(await response.json()).token;
    } finally { clearTimeout(timer); }
  }
  async signOut(others: boolean): Promise<void> {
    if (this.baseUrl!==publicService) throw new Error('Sign in to Otherme first.');
    const result=await this.fetchResponse(others?'/v1/auth/logout-others':'/v1/auth/logout',{
      method:'POST',headers:this.headers('application/json'),body:'{}',
    },'json');
    z.object({ok:z.literal(true)}).parse(result);
  }

  readonly scope: ProfileScope | undefined;
  private revoked = false;
  private readonly requests = new Map<AbortController, boolean>();
  constructor(readonly baseUrl: string, private readonly token: string, scope?: ProfileScope,
    private readonly invalidScope?: (error: ApiError) => void) {
    this.scope = scope ? Object.freeze(ProfileScope.parse(scope)) : undefined;
  }
  revoke(): void {
    this.revoked = true;
    this.abortReads();
  }
  abortReads(): void {
    for (const [request, read] of this.requests) if (read) request.abort();
  }
  assertActive(): void {
    if (this.revoked) throw new Error('Connection changed. Try again.');
  }
  private headers(contentType?: string): Record<string,string> {
    this.assertActive();
    if (!this.token) throw new Error('Connect to the Otherme service first.');
    return { Authorization: 'Bearer '+this.token, ...(contentType ? {'Content-Type':contentType} : {}),
      ...(this.scope ? {'X-Otherme-Profile':this.scope.profileId,'X-Otherme-Revision':String(this.scope.revision)} : {}) };
  }
  private requireScope(): void {
    this.assertActive();
    if (!this.scope) throw new Error('Review the active account before continuing.');
  }
  private async fetchResponse(path: string, init: RequestInit, read: 'json' | 'bytes', byteLimit?: number, expectedVersion?: string): Promise<unknown> {
    this.assertActive();
    const abort = new AbortController();
    const cancel = () => abort.abort();
    init.signal?.addEventListener('abort',cancel,{once:true});
    if(init.signal?.aborted) abort.abort();
    const searchRead = init.method === 'POST' && (path === searchPath || path === openSearchPath);
    const reviewRead = init.method === 'POST' && path === reviewPath;
    const taskRead = path === taskSourcePath || path === taskListPath;
    const taskRequest = taskRead || path === taskPath;
    const readOnly = init.method === undefined || init.method === 'GET' || searchRead || reviewRead || taskRead;
    this.requests.set(abort,readOnly);
    const timeout = setTimeout(()=>abort.abort(),path.endsWith('/transcript-retry') && init.method==='POST' ? 100000 : expectedVersion ? 45000 : path === '/v1/snapshot' ? 20000 : 10000);
    const interrupted = () => readOnly
      ? new ReadError('Could not refresh from the Otherme service. Showing cached data, if available.')
      : new UnconfirmedMutationError();
    const check = () => {
      this.assertActive();
      if (abort.signal.aborted) throw interrupted();
    };
    let rejectAbort: (()=>void) | undefined;
    const aborted = new Promise<never>((_resolve,reject)=>{
      rejectAbort=()=>reject(interrupted());
      abort.signal.addEventListener('abort',rejectAbort,{once:true});
      if(abort.signal.aborted)rejectAbort();
    });
    void aborted.catch(()=>{});
    const wait = <T,>(work: Promise<T>): Promise<T> => { void work.catch(()=>{}); return Promise.race([work,aborted]); };
    try {
      const response = await wait(fetch(this.baseUrl.replace(/\/$/,'')+path,{...init,...(taskRequest ? {cache:'no-store'} : {}),signal:abort.signal}));
      check();
      if (taskRequest && response.redirected) throw interrupted();
      if (!response.ok) {
        const endpoint = path.replace(/\?.*$/, '');
        const upgradeRequired = response.status === 426 || (endpoint === '/v1/session' && response.status === 404);
        let code = upgradeRequired ? 'client_upgrade_required' : 'service_error';
        const parsed = Failure.safeParse(await wait(response.json().catch(()=>null)));
        check();
        if (parsed.success && !upgradeRequired) code = parsed.data.error;
        if (taskRequest) {
          if (response.status === 401) code = 'owner_auth_required';
          if (!taskErrors.has(code)) {
            if (!taskRead) throw interrupted();
            code = 'tasks_unavailable';
          }
        }
        // A proxy error page is not an authoritative rejection from Otherme.
        const refreshRead = readOnly && (searchRead || reviewRead || endpoint === '/v1/session' || endpoint === '/v1/snapshot'
          || endpoint.endsWith('/history') || endpoint.endsWith('/history-page'));
        const gatewayFailure = (refreshRead || !parsed.success) && [408, 502, 503, 504].includes(response.status);
        if (gatewayFailure || readOnly && (response.status === 429 || code === 'service_stopping')) throw interrupted();
        if (searchRead && !searchErrors.has(code)) code = 'search_unavailable';
        if (reviewRead && !reviewErrors.has(code)) code = 'review_unavailable';
        const error = new ApiError(code);
        if (code === 'profile_scope_changed' || code === 'profile_transition_in_progress' || code === 'client_upgrade_required') {
          this.invalidScope?.(error);this.revoke();
        }
        throw error;
      }
      // Headers are a second guard for raw media as well as JSON responses.
      const profile = response.headers.get('X-Otherme-Profile');
      const revision = response.headers.get('X-Otherme-Revision');
      if (this.scope && ((profile !== null && profile !== this.scope.profileId) || (revision !== null && revision !== String(this.scope.revision)))) {
        const error = new ApiError('profile_scope_changed');
        this.invalidScope?.(error); this.revoke(); throw error;
      }
      if (expectedVersion && (response.headers.get('X-Otherme-Media-Version') !== expectedVersion
        || profile !== this.scope?.profileId || revision !== String(this.scope?.revision))) throw new Error('Media source changed.');
      const length = Number(response.headers.get('Content-Length'));
      if (byteLimit && length > byteLimit) throw new Error('Media exceeds its size limit.');
      const result: unknown = read === 'json' ? await wait(response.json()) : {
        mime:response.headers.get('Content-Type')?.split(';')[0], bytes:await (async()=>{
          if (!byteLimit || !response.body?.getReader) return new Uint8Array(await wait(response.arrayBuffer()));
          const reader=response.body.getReader(), bytes=new Uint8Array(byteLimit);let size=0;
          try { for (;;) { const part=await wait(reader.read());if(part.done)break;
            if(size+part.value.byteLength>byteLimit)throw new Error('Media exceeds its size limit.');bytes.set(part.value,size);size+=part.value.byteLength; }
          } finally { await reader.cancel().catch(()=>{}); }
          return bytes.subarray(0,size);
        })(),
      };
      check();
      return result;
    } catch (error) {
      if (error instanceof ApiError || error instanceof UnconfirmedMutationError) throw error;
      if (!readOnly) throw new UnconfirmedMutationError(this.revoked);
      check();
      if (error instanceof ReadError) throw error;
      throw new ReadError('Could not reach the Otherme service to refresh. Showing cached data, if available.');
    } finally {
      clearTimeout(timeout);
      if(rejectAbort)abort.signal.removeEventListener('abort',rejectAbort);
      init.signal?.removeEventListener('abort',cancel);
      this.requests.delete(abort);
    }
  }
  async request<T>(path: string, schema: z.ZodType<T>, payload?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    this.requireScope();
    const result = await this.fetchResponse(path,{
      method:payload === undefined ? 'GET' : 'POST',headers:this.headers('application/json'),
      ...(payload === undefined ? {signal} : {}),
      ...(payload === undefined ? {} : {body:JSON.stringify({requestId:randomUUID(),...payload})}),
    },'json');
    try {
      this.assertActive();
      return schema.parse(result);
    } catch (error) {
      if (payload !== undefined) throw new UnconfirmedMutationError(this.revoked);
      throw error;
    }
  }
  private async postRead<T>(path: typeof searchPath | typeof openSearchPath | typeof reviewPath | typeof taskSourcePath | typeof taskListPath,
    input: unknown, inputSchema: z.ZodType, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    this.requireScope();
    const task = path === taskSourcePath || path === taskListPath;
    const review = path === reviewPath;
    const unavailable = task ? labels.tasks_unavailable : review ? labels.review_unavailable : labels.search_unavailable;
    const body = inputSchema.safeParse(input);
    if (!body.success) throw new ApiError(task ? 'invalid_task_input' : review ? 'invalid_review_input' : 'invalid_search_input');
    if (signal?.aborted) throw new ReadError(unavailable);
    const result = await this.fetchResponse(path,{
      method:'POST', headers:this.headers('application/json'), body:JSON.stringify(body.data), signal, redirect:'error',
    },'json');
    this.assertActive();
    const parsed = schema.safeParse(result);
    if (!parsed.success || signal?.aborted) throw new ReadError(unavailable);
    return parsed.data;
  }
  searchMessages(input: MessageSearchInput, signal?: AbortSignal): Promise<MessageSearchPage> {
    return this.postRead(searchPath,input,MessageSearchInput,MessageSearchPage,signal);
  }
  openSearchSource(source: MessageSearchSource, signal?: AbortSignal): Promise<HistoryPage> {
    return this.postRead(openSearchPath,source,MessageSearchSource,HistoryPage,signal);
  }
  catchUp(input: CatchUpInput, signal?: AbortSignal): Promise<CatchUpDigest> {
    return this.postRead(reviewPath,input,CatchUpInput,CatchUpDigest,signal);
  }
  taskSource(input: TaskSourceInput, signal?: AbortSignal): Promise<TaskSource> {
    return this.postRead(taskSourcePath,input,TaskSourceInput,TaskSource,signal);
  }
  listTasks(input: TaskListInput, signal?: AbortSignal): Promise<TaskPage> {
    return this.postRead(taskListPath,input,TaskListInput,TaskPage,signal);
  }
  async mutateTask(input: TaskMutation): Promise<TaskReceipt> {
    this.requireScope();
    const body = TaskMutation.safeParse(input);
    if (!body.success) throw new ApiError('invalid_task_input');
    const result = await this.fetchResponse(taskPath,{
      method:'POST', headers:this.headers('application/json'), body:JSON.stringify(body.data), redirect:'error',
    },'json');
    const receipt = TaskReceipt.safeParse(result);
    if (this.revoked || !receipt.success || receipt.data.deleted !== (body.data.action === 'delete')
      || (body.data.action !== 'create' && receipt.data.id !== body.data.id)) throw new UnconfirmedMutationError(this.revoked);
    return receipt.data;
  }
  async session(signal?: AbortSignal): Promise<SessionDiscovery> {
    const result = await this.fetchResponse('/v1/session?capabilities=1&historyMedia=1&continuity=1&writingGuidance=1&messageSearch=1&catchUp=1&tasks=1',{headers:this.headers(),signal},'json');
    this.assertActive();
    const parsed = SessionDiscovery.safeParse(result);
    if (!parsed.success) throw new ApiError('client_upgrade_required');
    return parsed.data;
  }
  async operation(requestId: string, signal?: AbortSignal): Promise<ProfileOperation> {
    const result=await this.fetchResponse('/v1/profile-operations/'+encodeURIComponent(requestId),{headers:this.headers(),signal},'json');
    this.assertActive();return ProfileOperation.parse(result);
  }
  async uploadImage(conversationId:string,base64:string,requestId:string):Promise<z.infer<typeof ImageUpload>> {
    this.requireScope();
    if(base64.length>14*1024*1024)throw new Error(labels.image_too_large);
    const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0));
    if(bytes.length>10*1024*1024)throw new Error(labels.image_too_large);
    const result=await this.fetchResponse('/v1/conversations/'+encodeURIComponent(conversationId)+'/uploads',{
      method:'POST',headers:{...this.headers('application/octet-stream'),'X-Request-Id':requestId},body:bytes,
    },'json');
    this.assertActive();return ImageUpload.parse(result);
  }
  async uploadAudio(conversationId:string,bytes:Uint8Array<ArrayBuffer>,requestId:string):Promise<z.infer<typeof AudioUpload>> {
    this.requireScope();
    if(!bytes.length || bytes.length>10*1024*1024)throw new Error('Choose non-empty audio under 10 MB.');
    const result=await this.fetchResponse('/v1/conversations/'+encodeURIComponent(conversationId)+'/audio-uploads',{
      method:'POST',headers:{...this.headers('application/octet-stream'),'X-Request-Id':requestId},body:bytes,
    },'json');
    this.assertActive();return AudioUpload.parse(result);
  }
  private async binary(conversationId:string,messageId:string,signal:AbortSignal) {
    this.requireScope();
    const result=await this.fetchResponse('/v1/conversations/'+encodeURIComponent(conversationId)+'/media/'+encodeURIComponent(messageId),{headers:this.headers(),signal},'bytes');
    this.assertActive();return z.object({mime:z.string(),bytes:z.instanceof(Uint8Array)}).parse(result);
  }
  async audio(conversationId:string,messageId:string,signal:AbortSignal):Promise<Uint8Array<ArrayBuffer>> {
    const {mime,bytes}=await this.binary(conversationId,messageId,signal);
    this.assertActive();
    if(mime!=='audio/mpeg')throw new Error('Audio unavailable.');
    if(bytes.length>10*1024*1024)throw new Error('Audio exceeds 10 MB.');return new Uint8Array(bytes);
  }
  async media(conversationId:string,messageId:string,signal:AbortSignal):Promise<string> {
    const {mime,bytes}=await this.binary(conversationId,messageId,signal);
    this.assertActive();
    if(mime!=='image/png' && mime!=='image/gif')throw new Error('Unsupported media');
    if(bytes.length>4*1024*1024)throw new Error('Media too large');
    let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return 'data:'+mime+';base64,'+btoa(binary);
  }
  async mediaSource(conversationId:string,messageId:string,variant:MediaVariant,signal?:AbortSignal):Promise<MediaSource> {
    return this.request('/v1/conversations/'+encodeURIComponent(conversationId)+'/media/'+encodeURIComponent(messageId)+'/source?variant='+variant,MediaSource,undefined,signal);
  }
  transcriptRetries(id:string) {
    return this.request('/v1/conversations/'+encodeURIComponent(id)+'/transcript-retry',TranscriptRetry.array());
  }
  retryTranscript(id:string,retry:TranscriptRetry) {
    return this.request('/v1/conversations/'+encodeURIComponent(id)+'/transcript-retry',z.object({completed:z.literal(true)}),{...retry,confirmCharge:true});
  }
  dismissAllDrafts(conversationId:string,requestId:string) {
    return this.request('/v1/conversations/'+encodeURIComponent(conversationId)+'/drafts/dismiss-all',DismissAllDraftsResult,{requestId});
  }
  dismissStaleDrafts(requestId:string) {
    return this.request('/v1/drafts/dismiss-stale',DismissAllDraftsResult,{requestId});
  }
  editMessage(conversationId:string,messageId:string,text:string,requestId:string) {
    return this.request('/v1/conversations/'+encodeURIComponent(conversationId)+'/messages/'+encodeURIComponent(messageId)+'/edit',MessageMutationResult,{requestId,text});
  }
  deleteMessage(conversationId:string,messageId:string,requestId:string) {
    return this.request('/v1/conversations/'+encodeURIComponent(conversationId)+'/messages/'+encodeURIComponent(messageId)+'/delete',MessageMutationResult,{requestId});
  }
  async mediaContent(source:MediaSource,signal:AbortSignal):Promise<{mime:string;bytes:Uint8Array<ArrayBuffer>}> {
    this.requireScope();
    const result=await this.fetchResponse('/v1/conversations/'+encodeURIComponent(source.conversationId)+'/media/'+encodeURIComponent(source.messageId)
      +'/content?variant='+source.variant+'&sourceVersion='+source.sourceVersion,{headers:this.headers(),signal},'bytes',source.maxBytes,source.sourceVersion);
    this.assertActive();
    const parsed=z.object({mime:z.string(),bytes:z.instanceof(Uint8Array)}).parse(result);
    if(parsed.mime!==source.mime || !parsed.bytes.length || parsed.bytes.length>source.maxBytes)throw new Error('Invalid media content.');
    if(!(parsed.bytes.buffer instanceof ArrayBuffer))throw new Error('Invalid media buffer.');
    return {mime:parsed.mime,bytes:new Uint8Array(parsed.bytes.buffer,parsed.bytes.byteOffset,parsed.bytes.byteLength)};
  }
  static async provision(baseUrl: string): Promise<string> {
    const address = new URL(baseUrl);
    if (!['localhost', '127.0.0.1'].includes(address.hostname)) throw new ApiError('local_browser_provision_only');
    const abort = new AbortController();
    const failure = new Error('Could not connect to Otherme on this computer. Check that it is running, or enter its service token.');
    let timeout: ReturnType<typeof setTimeout> | undefined;
    // Bound both headers and body, even if the transport ignores cancellation.
    const expired = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => { abort.abort(); reject(failure); }, 10000);
    });
    try {
      const response = await Promise.race([fetch(baseUrl.replace(/\/$/,'')+'/v1/local-provision', {
        method: 'POST', signal: abort.signal,
        headers: { 'Content-Type': 'application/json', ...(process.env.EXPO_OS === 'web' ? {} : { Origin: 'http://localhost' }) }, body: JSON.stringify({ confirmLocalDemo: true }),
      }), expired]);
      if (response.status === 403) throw new ApiError('local_browser_provision_only');
      if (!response.ok) throw failure;
      const body: unknown = await Promise.race([response.json(), expired]);
      return z.object({ token: z.string().min(16), demo: z.boolean() }).parse(body).token;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw failure;
    } finally { if (timeout !== undefined) clearTimeout(timeout); }
  }
}
