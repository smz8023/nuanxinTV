import { credentialBridge } from './credentials.ts';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import type { Context } from 'hono';
import { REPO_ROOT } from '../paths.ts';
import { hostedApiPrefix, standaloneApiPrefix } from '../../shared/api-prefix.ts';

type Worker = { child: ChildProcess; ready: Promise<string> };

// Only product routes are exposed. Local agents, installation tools, account
// discovery, host file selection and MCP are reserved for the machine owner.
function memberRoute(c: Context): Response | undefined {
  const prefix = c.req.path.startsWith(hostedApiPrefix + '/') ? hostedApiPrefix : standaloneApiPrefix;
  if (!c.req.path.startsWith(prefix + '/')) {
    if (c.req.method === 'GET' && !c.req.path.startsWith('/mcp')) return;
    return c.body(null, 404);
  }
  const route = c.req.path.slice(prefix.length);
  if (c.req.method === 'GET') {
    if (route === '/agents') return c.json({ agents: [] });
    if (route === '/agent/tasks') return;
    if (route === '/skills') return c.json({ skills: [] });
  }
  // The member runtime rejects CLI sessions and unbound model requests.
  if (/^\/projects\/[^/]+\/agent\/sessions(?:\/[^/]+(?:\/(?:read|turn|stop|abort|approve|confirm|events|messages))?)?$/.test(route)) return;
  if (/^\/(?:health|events|tracking\/config|runtime-config|update-readiness|models|assets|settings|analytics\/usage|prompt\/(?:optimize|translate))$/.test(route)) return;
  if (/^\/(?:providers|jobs|materials|templates|remake)(?:\/|$)/.test(route)) return;
  if (/^\/projects(?:\/|$)/.test(route) && !/\/(?:link|agent|3d)(?:\/|$)/.test(route)) return;
  return c.json({ error: 'Local feature unavailable' }, 403);
}

export async function workspacePool(root: string, env: NodeJS.ProcessEnv, library: string) {
  const attach = await credentialBridge(root);
  await mkdir(library, { recursive: true, mode: 0o700 });
  const workers = new Map<string, Worker>();
  const sockets = await mkdtemp(join(tmpdir(), 'otv-'));
  async function open(id: string) {
    const home = join(root, 'spaces', id);
    const temp = join(home, 'tmp');
    await mkdir(temp, { recursive: true, mode: 0o700 });
    const existing = workers.get(id);
    if (existing) return existing.ready;
    const socket = join(sockets, randomUUID().slice(0, 16));
    const child = fork(new URL('./member-process.ts', import.meta.url), [socket, home, id], {
      cwd: home, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      execArgv: ['--experimental-strip-types', '--permission', '--allow-child-process',
        ...['server', 'shared', 'scripts', 'mcp', 'node_modules', 'web/dist', 'templates', 'skills', 'package.json', 'packages/opentv/open-design.json']
          .map(item => '--allow-fs-read=' + join(REPO_ROOT, item)),
        '--allow-fs-read=' + library,
        '--allow-fs-read=' + home, '--allow-fs-write=' + home,
        '--allow-fs-write=' + socket, '--allow-fs-read=' + socket,
        ...['/usr/bin','/usr/local/bin','/opt/homebrew/bin','/bin',process.execPath].map(p => '--allow-fs-read=' + p)],
      env: {
        OPENTV_LOCAL_TEMPLATES_DIR: library,
        PATH: env.PATH, HOME: home, USERPROFILE: home, TMPDIR: temp, TMP: temp, TEMP: temp,
        OPENTV_SAFE_STORAGE: '1', OPENTV_HOME: join(home, '.opentv'), OPENTV_CONFIG_PATH: join(home, '.opentv', 'config.json'),
        OPENTV_PROJECTS_DIR: join(home, 'projects'), OPENTV_TELEMETRY: '0', OPENTV_WORKSPACE_CHILD: '1',
        FFMPEG_PATH: env.FFMPEG_PATH, FFPROBE_PATH: env.FFPROBE_PATH,
      },
    });
    attach(child, id);
    const ready = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('Workspace startup timeout')); }, 30_000);
      child.on('message', message => {
        if (message === 'ready') { clearTimeout(timer); resolve(socket); }
      });
      const closed = () => {
        clearTimeout(timer);
        if (workers.get(id)?.child === child) workers.delete(id);
        reject(new Error('Workspace stopped'));
      };
      child.once('error', closed);
      child.once('exit', closed);
    });
    workers.set(id, { child, ready });
    return ready;
  }
  return {
    async forward(c: Context, id: string, signal: AbortSignal) {
      const denied = memberRoute(c);
      if (denied) return denied;
      const socketPath = await open(id);
      const source = c.req.raw;
      const url = new URL(source.url);
      const headers: Record<string, string> = { host: 'localhost' };
      for (const name of ['accept','content-length','content-type','range','if-range','if-match','x-opentv-draft-scope','x-opentv-settings-source','x-file-name','idempotency-key','x-opentv-account-scope']) {
        const value = source.headers.get(name);
        if (value) headers[name] = value;
      }
      return new Promise<Response>((resolve, reject) => {
        const upstream = request({ socketPath, method: source.method, path: url.pathname + url.search,
          headers, signal, agent: false }, incoming => {
          const output = new Headers();
          for (const [key, value] of Object.entries(incoming.headers)) {
            if (typeof value === 'string' && !['connection','keep-alive','transfer-encoding','set-cookie'].includes(key)) {
              output.set(key, value);
            }
          }
          const status = incoming.statusCode ?? 502;
          const empty = [204,205,304].includes(status) || source.method === 'HEAD';
          if (empty) incoming.resume();
          resolve(new Response(empty ? null : Readable.toWeb(incoming) as ReadableStream, { status, headers: output }));
        });
        upstream.on('error', reject);
        if (source.body && !['GET','HEAD'].includes(source.method)) {
          Readable.fromWeb(source.body as import('node:stream/web').ReadableStream)
            .on('error', error => upstream.destroy(error)).pipe(upstream);
        } else upstream.end();
      });
    },
    async close() {
      for (const { child } of workers.values()) if (child.connected) child.disconnect();
      await rm(sockets, { recursive: true, force: true });
    },
  };
}
