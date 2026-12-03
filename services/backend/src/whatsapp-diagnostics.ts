import type { SocketConfig } from '@whiskeysockets/baileys';

// A log message can itself contain a message body or key. Emit only known labels,
// never arbitrary strings, serialized objects, bindings, or stacks.
const labels = new Set([
  'failed to decrypt message', 'failed to process sender key distribution message',
  'MAC error detected, forcing immediate session recreation', 'stream errored out',
  'error in handling message', 'Failed to send retry', 'failed to handle devices notification',
  'failed to ack message after error', 'failed to ack notification',
  'failed to ack receipt', 'failed to ack call',
  'failed to parse mex notification JSON', 'failed to send initial passive iq',
  'Failed to store LID mapping', 'Failed to store LID-PN mapping',
  'Timeout in AwaitingInitialSync, forcing state to Online and flushing buffer',
  'Buffer timeout reached, auto-flushing',
  'failed to request offline batch',
  'keep alive called when WS not open', 'error in sending keep alive',
  'error in validating connection', 'error in socket end handler',
  'failed to run digest after login', 'Failed to create own LID session',
  'Failed to upload pre-keys to server', 'Failed to check/upload pre-keys during initialization',
  'failed to assert sessions after identity change', 'failed to assert sessions for newly mapped LIDs',
  'failed to store user device lists', 'Failed to encrypt for recipient',
  'failed to check session recreation', 'failed to check session recreation for outgoing retry',
  'failed to send scheduled phone request', 'failed to request placeholder resend for unavailable message',
  'failed to inject session from retry receipt', 'base key collision on retry, forcing fresh session',
  'error in sending message again', 'error in handling call',
  'received error in ack', 'error 463: account restricted or missing tctoken for contact',
  'smax-invalid (479): stanza rejected by server — likely stale device session or malformed addressing',
  'failed to fetch reachout timelock', 'failed to load tctoken index', 'failed to save tctoken index',
  'failed to prune expired tctokens', 'USync fetch yielded no results for pending PNs',
  'transaction failed, rolling back', 'recv invalid presence node',
  'no name present, ignoring presence update request...',
  'mex notification missing op_name, fallback to legacy', 'mex notification has GQL errors',
  'mex notification has null data', 'reachout timelock notification missing payload',
  'message capping notification missing payload',
]);
function safeMessage(message: unknown): string {
  if (typeof message !== 'string') return '[redacted]';
  if (labels.has(message)) return message;
  if (/^Bad MAC\b/i.test(message)) return 'Bad MAC';
  if (/^No sessions?\b/i.test(message)) return 'No session';
  if (/^Stream Errored\b/i.test(message)) return 'Stream error';
  if (/^WebSocket Error\b/i.test(message)) return 'WebSocket error';
  if (/^failed to commit mutations\b/i.test(message)) return 'failed to commit mutations';
  if (/^Skipping deletion of non-existent\b/i.test(message)) return 'Skipping deletion of non-existent key';
  if (/^Invalid LID-PN mapping\b/i.test(message)) return 'Invalid LID-PN mapping';
  if (/^Invalid or empty LID user\b/i.test(message)) return 'Invalid or empty LID user';
  if (/^Invalid entry for\b/i.test(message)) return 'Invalid LID entry';
  if (/blocked on missing key from v\d+/i.test(message)) return 'app-state blocked on missing key';
  if (/^failed to sync \S+ from v\d+/i.test(message)) return 'app-state failed to sync';
  if (message.startsWith("unexpected error in 'processing offline ")) return 'Offline processing error';
  if (message.startsWith('unexpected error in ')) return 'Unexpected processing error';
  return '[redacted]';
}
const names = new Set(['Error','TypeError','RangeError','SyntaxError','ZodError','DomainError','SessionError','TimeoutError']);
const codes = new Set(['ERR_SQLITE_ERROR','SQLITE_BUSY','SQLITE_CONSTRAINT','SQLITE_FULL','EACCES','ENOSPC','ECONNRESET','ETIMEDOUT']);

export function safeWhatsAppError(error: unknown): { name: string; code: string | number | null; message: string } {
  const name = error && typeof error === 'object' && 'name' in error ? error.name : undefined;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const output = error && typeof error === 'object' && 'output' in error ? error.output : undefined;
  const status = output && typeof output === 'object' && 'statusCode' in output ? output.statusCode : undefined;
  const message = error && typeof error === 'object' && 'message' in error ? error.message : error;
  return {
    name: typeof name === 'string' && names.has(name) ? name : 'Error',
    code: typeof code === 'string' && codes.has(code) ? code
      : typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    message: safeMessage(message),
  };
}

function logBaileys(level: 'warn' | 'error', value: unknown, message?: string): void {
  const err = value && typeof value === 'object'
    ? 'err' in value ? value.err : 'error' in value ? value.error : 'e' in value ? value.e : value instanceof Error ? value : undefined
    : undefined;
  const label = safeMessage(message ?? value);
  if (err === undefined) console[level]('WhatsApp protocol.', { message: label });
  else console[level]('WhatsApp protocol.', { message: label, error: safeWhatsAppError(err) });
}

export const baileysLogger: SocketConfig['logger'] = {
  level: 'warn', child: () => baileysLogger,
  trace() {}, debug() {}, info() {},
  warn: (value,message) => logBaileys('warn',value,message),
  error: (value,message) => logBaileys('error',value,message),
};
