import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFile, realpathSync, type Stats } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { acceptsGzip, compressibleType, gzipAsync, minimumGzipBytes, varyOnEncoding } from './http-compression.ts';

const types: Record<string, string> = {
  '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};
export const isDesktopRequest = (url: string) => !/^\/v1(?:\/|\?|$)/.test(url);
const inside = (root: string, file: string) => {
  const path = relative(root, file);
  return path !== '..' && !path.startsWith('..'+(process.platform === 'win32' ? '\\' : '/')) && !isAbsolute(path);
};
interface PublicFile { file: string; stat: Stats }
function publicFile(directory: string, path: string): PublicFile | undefined {
  try {
    if (lstatSync(directory).isSymbolicLink()) return;
    const root = realpathSync(directory);
    let file = root;
    for (const segment of path.split('/')) {
      file = join(file, segment);
      if (lstatSync(file).isSymbolicLink()) return;
    }
    const stat = lstatSync(file);
    if (!stat.isFile() || !inside(root, realpathSync(file))) return;
    return { file, stat };
  } catch { return; }
}
export function desktopAvailable(directory: string): boolean {
  return !!publicFile(resolve(directory), 'index.html');
}
const read = promisify(readFile);
const versionOf = (stat: Stats) => `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
async function readPublicFile({ file, stat }: PublicFile, version = versionOf(stat)): Promise<Buffer | undefined> {
  // Open before yielding so a later path replacement cannot redirect the read.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (versionOf(fstatSync(fd)) !== version) return;
    const body = await read(fd);
    if (versionOf(fstatSync(fd)) === version) return body;
  } finally { closeSync(fd); }
}

type Asset = { body: Buffer; zipped?: Buffer; etag: string };
type Entry = { version: string; bytes: number; ready: Promise<Asset | undefined> };
const maxBytes = 32 * 1024 * 1024;
const maxEntries = 256;

export function registerDesktop(app: FastifyInstance, directory: string) {
  const root = resolve(directory);
  const cache = new Map<string, Entry>();
  let cacheBytes = 0;
  const drop = (file: string, entry: Entry) => {
    cache.delete(file);
    cacheBytes -= entry.bytes;
  };
  const trim = () => {
    for (const [file, entry] of cache) {
      if (cache.size <= maxEntries && cacheBytes <= maxBytes) break;
      drop(file, entry);
    }
  };
  const assetFor = (file: PublicFile, compressible: boolean) => {
    const version = versionOf(file.stat);
    const previous = cache.get(file.file);
    if (previous?.version === version) {
      cache.delete(file.file);
      cache.set(file.file, previous);
      return previous.ready;
    }
    if (previous) drop(file.file, previous);
    const ready = (async () => {
      const body = await readPublicFile(file, version);
      if (!body) return;
      const etag = `W/"${createHash('sha256').update(body).digest('hex')}"`;
      return compressible ? { body, etag, zipped: await gzipAsync(body, { level: 4 }) } : { body, etag };
    })();
    if (file.stat.size > maxBytes) return ready;
    const entry: Entry = { version, ready, bytes: file.stat.size };
    cache.set(file.file, entry);
    cacheBytes += entry.bytes;
    trim();
    void ready.then(asset => {
      if (cache.get(file.file) !== entry) return;
      if (!asset) { drop(file.file, entry); return; }
      const compressedBytes = asset.zipped?.byteLength ?? 0;
      entry.bytes += compressedBytes;
      cacheBytes += compressedBytes;
      trim();
    }, () => { if (cache.get(file.file) === entry) drop(file.file, entry); });
    return ready;
  };
  app.get('/*', async (request, reply) => {
    const missing = () => reply.code(404).send({ error: 'public_asset_not_found' });
    if (!isDesktopRequest(request.raw.url ?? request.url)) return missing();
    let path: string;
    try { path = decodeURIComponent((request.raw.url ?? request.url).split('?')[0] ?? ''); }
    catch { return missing(); }
    // Expo exports dependency fonts/images into this public directory. Only its
    // .pnpm segment is exempt from the hidden-path rule, never source bundles.
    const exportedAsset = /^\/assets\/__node_modules\/\.pnpm\//.test(path)
      && /\.(?:png|jpg|jpeg|webp|gif|svg|ico|ttf|otf|woff|woff2)$/.test(path);
    if (!path.startsWith('/') || /[\\%\u0000-\u001f\u007f]/.test(path)
      || path.split('/').some((s, i) => s.startsWith('.') && !(exportedAsset && i === 3 && s === '.pnpm'))) return missing();
    const spa = /^\/(?:index|settings|review|assistant)?\/?$/.test(path) || /^\/conversation\/[^/]+\/?$/.test(path);
    const extension = extname(path);
    const asset = path === '/favicon.ico' || /^\/(?:assets|_expo\/static)\//.test(path);
    if (!spa && (!asset || !types[extension])) return missing();
    const file = publicFile(root, spa ? 'index.html' : path.slice(1));
    if (!file) return missing();
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer');
    if (spa) {
      reply.header('Cache-Control', 'no-store');
      const body = await readPublicFile(file);
      return body ? reply.type('text/html').send(body) : missing();
    }
    const type = types[extension] ?? 'application/octet-stream';
    const compressible = file.stat.size >= minimumGzipBytes && compressibleType.test(type);
    const loaded = await assetFor(file, compressible);
    if (!loaded) return missing();
    const immutable = path !== '/favicon.ico' && /[-.][0-9a-f]{8,}\./i.test(basename(path));
    reply.header('Cache-Control', immutable ? 'private, max-age=31536000, immutable' : 'private, no-cache')
      .header('ETag', loaded.etag);
    if (compressible) varyOnEncoding(reply);
    const validators = request.headers['if-none-match']?.split(',') ?? [];
    if (validators.some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === loaded.etag.slice(2))) {
      return reply.code(304).send();
    }
    if (loaded.zipped && acceptsGzip(request.headers['accept-encoding'])) {
      return reply.header('Content-Encoding', 'gzip').type(type).send(loaded.zipped);
    }
    return reply.type(type).send(loaded.body);
  });
}
