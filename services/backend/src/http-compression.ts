import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { FastifyReply } from 'fastify';

export const gzipAsync = promisify(gzip);
export const minimumGzipBytes = 1024;
export const compressibleType = /^(?:application\/json|text\/|image\/svg\+xml|font\/(?:ttf|otf)\b)/;

export function acceptsGzip(header: string | undefined): boolean {
  let wildcard = false;
  for (const entry of header?.split(',') ?? []) {
    const [coding, ...params] = entry.toLowerCase().split(';').map(part => part.trim());
    const quality = Number(params.find(param => /^q\s*=/.test(param))?.split('=')[1] ?? 1);
    const accepted = quality > 0 && quality <= 1;
    if (coding === 'gzip') return accepted;
    if (coding === '*') wildcard = accepted;
  }
  return wildcard;
}

export function varyOnEncoding(reply: FastifyReply): void {
  const vary = String(reply.getHeader('vary') ?? '');
  if (!vary.split(',').some(field => ['accept-encoding', '*'].includes(field.trim().toLowerCase()))) {
    reply.header('Vary', vary ? vary+', Accept-Encoding' : 'Accept-Encoding');
  }
}
