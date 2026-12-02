import type { SocketConfig } from '@whiskeysockets/baileys';

// A log message can itself contain a message body or key. Emit only known labels,
// never arbitrary strings, serialized objects, bindings, or stacks.
const labels = new Set([
  'failed to decrypt message', 'failed to process sender key distribution message',
  'MAC error detected, forcing immediate session recreation', 'stream errored out',
  'error in handling message', 'Failed to send retry', 'failed to handle devices notification',
  'failed to ack message after error', 'failed to ack notification',
  'failed to parse mex notification JSON', 'failed to send initial passive iq',
  'Failed to store LID mapping', 'Failed to store LID-PN mapping',
  'Timeout in AwaitingInitialSync, forcing state to Online and flushing buffer',
]);
function safeMessage(message: unknown): string {
  if (typeof message !== 'string') return '[redacted]';
  if (labels.has(message)) return message;
  if (/^Bad MAC\b/i.test(message)) return 'Bad MAC';
  if (/^No sessions?\b/i.test(message)) return 'No session';
  if (/^Stream Errored\b/i.test(message)) return 'Stream error';
  if (/^WebSocket Error\b/i.test(message)) return 'WebSocket error';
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
