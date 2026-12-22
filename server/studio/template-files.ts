import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import { MAX_TEMPLATE_BUNDLE_BYTES, SHA256_PATTERN } from '../../shared/prism-templates.ts';
import type { WorkflowTemplate } from '../../shared/types.ts';

const limits = { covers: 10 << 20, videos: 128 << 20, bundles: MAX_TEMPLATE_BUNDLE_BYTES };
export type MediaKind = keyof typeof limits;
const fields = { covers: 'coverImageUrl', videos: 'previewVideoUrl', bundles: 'bundleUrl' } as const;

function filename(root: string, kind: MediaKind, hash: string) {
  if (!Object.hasOwn(limits, kind) || !SHA256_PATTERN.test(hash)) throw new Error('Invalid asset');
  return join(root, kind, hash + (kind === 'bundles' ? '.zip' : ''));
}

function mediaUrl(kind: MediaKind, hash: string) {
  return standaloneApiPrefix + '/templates/media/' + kind + '/' + hash;
}

function mime(kind: MediaKind, data: Buffer) {
  if (kind === 'covers') {
    if (data.readUIntBE(0, 3) === 0xffd8ff) return 'image/jpeg';
    if (data.readUInt32BE(0) === 0x89504e47) return 'image/png';
    if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  }
  if (kind === 'videos' && data.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4';
  if (kind === 'bundles' && data.readUInt32BE(0) === 0x504b0304) return 'application/zip';
  throw new Error('Invalid template file format');
}

async function checkHeader(path: string, kind: MediaKind) {
  const file = await open(path, 'r');
  try {
    const { buffer } = await file.read(Buffer.alloc(12), 0, 12, 0);
    return mime(kind, buffer);
  } finally {
    await file.close();
  }
}

async function store(root: string, kind: MediaKind, body: AsyncIterable<Uint8Array>, expected?: string, bytes?: number) {
  await mkdir(join(root, kind), { recursive: true });
  const temp = join(root, kind, randomUUID() + '.part');
  const digest = createHash('sha256');
  let size = 0;
  try {
    await pipeline(body, async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.byteLength;
        if (size > limits[kind]) throw new Error('Template file exceeds size limit');
        digest.update(chunk);
        yield chunk;
      }
    }, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
    const hash = digest.digest('hex');
    if ((expected && expected !== hash) || (bytes && size !== bytes)) throw new Error('Template file integrity error');
    await checkHeader(temp, kind);
    await rename(temp, filename(root, kind, hash));
    return mediaUrl(kind, hash);
  } finally {
    await rm(temp, { force: true });
  }
}

export function uploadMedia(root: string, kind: 'covers' | 'videos', file: File) {
  return store(root, kind, Readable.fromWeb(file.stream() as import('node:stream/web').ReadableStream));
}

export async function mirrorTemplates(root: string, templates: WorkflowTemplate[], fetcher = fetch) {
  const jobs = new Map<string, () => Promise<void>>();
  const output = structuredClone(templates);
  for (const item of output) {
    for (const kind of Object.keys(fields) as MediaKind[]) {
      const field = fields[kind];
      const url = item[field];
      if (!url && !(kind === 'bundles' && item.bundleSha256)) continue;
      const hash = url?.match(/^https:\/\/r\.open-design\.ai\/files\/([a-f0-9]{64})$/)?.[1];
      if (!hash || !url || (kind === 'bundles' && hash !== item.bundleSha256)) throw new Error('Invalid template media URL');
      item[field] = mediaUrl(kind, hash);
      jobs.set(item[field], async () => {
        const path = filename(root, kind, hash);
        const bytes = kind === 'bundles' ? item.bundleBytes : undefined;
        const info = await stat(path).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (info && (!bytes || info.size === bytes) && info.size <= limits[kind]) {
          const digest = createHash('sha256');
          for await (const chunk of createReadStream(path)) digest.update(chunk);
          if (digest.digest('hex') === hash) {
            await checkHeader(path, kind);
            return;
          }
        }
        const res = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(180_000) });
        if (!res.ok || !res.body) throw new Error('Template download failed');
        await store(root, kind, Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), hash, bytes);
      });
    }
  }
  const queue = [...jobs.values()];
  const workers = await Promise.allSettled(Array.from({ length: 4 }, async () => {
    while (queue.length) await queue.pop()!();
  }));
  for (const result of workers) if (result.status === 'rejected') throw result.reason;
  return output;
}

export async function readBundle(root: string, template: WorkflowTemplate, signal?: AbortSignal) {
  const hash = template.bundleSha256!;
  const path = filename(root, 'bundles', hash);
  if ((await stat(path)).size > limits.bundles) throw new Error('Template bundle exceeds size limit');
  const data = await readFile(path, { signal });
  if ((template.bundleBytes && template.bundleBytes !== data.length) || createHash('sha256').update(data).digest('hex') !== hash) {
    throw new Error('Template bundle integrity error');
  }
  return data;
}

export async function serveMedia(root: string, templates: WorkflowTemplate[], kind: MediaKind, hash: string, request: Request) {
  if (!Object.hasOwn(fields, kind) || !SHA256_PATTERN.test(hash) ||
      !templates.some(t => t[fields[kind]] === mediaUrl(kind, hash))) return new Response(null, { status: 404 });
  const path = filename(root, kind, hash);
  const { size } = await stat(path);
  const headers = new Headers({ 'Content-Type': await checkHeader(path, kind), 'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
  const range = request.headers.get('range')?.match(/^bytes=(\d*)-(\d*)$/);
  let start = 0;
  let end = size - 1;
  if (range) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    if (range[1] && range[2]) end = Math.min(end, Number(range[2]));
    if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
    headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
  }
  headers.set('Content-Length', String(end - start + 1));
  const body = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream;
  return new Response(body, { headers, status: range ? 206 : 200 });
}
