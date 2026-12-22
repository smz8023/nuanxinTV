import { resolve } from 'node:path';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import { getCookie, setCookie } from 'hono/cookie';
import type { Context, MiddlewareHandler } from 'hono';
import { httpOrigin, localRequestPort, peerSocket } from '../request-guard.ts';
import { openAccounts, sessionSeconds } from './accounts.ts';
import { accountPage, loginPage } from './pages.ts';
import { workspacePool } from './workspaces.ts';

export async function studioAccess(home: string, env: NodeJS.ProcessEnv) {
  const accounts = await openAccounts(home);
  const library = resolve(env.OPENTV_LOCAL_TEMPLATES_DIR?.trim() || resolve(home, '..', 'template-library'));
  const pool = await workspacePool(home, env, library);
  const publicOrigin = httpOrigin(env.OPENTV_PUBLIC_ORIGIN?.replace(/\/+$/, '') ?? '');
  const secure = publicOrigin?.startsWith('https://') ?? false;
  const cookie = secure ? '__Host-studio' : 'studio-session';
  const setSession = (c: Context, key: string) => setCookie(c, cookie, key, {
    httpOnly: true, sameSite: 'Strict', secure, path: '/', maxAge: key ? sessionSeconds : 0,
  });
  const middleware: MiddlewareHandler = async (c, next) => {
    const path = c.req.path;
    const req = c.req.raw;
    // MCP uses its own local bearer guard before this middleware.
    if (path === '/mcp') return next();
    const peer = peerSocket(c);
    const origin = publicOrigin ?? new URL(req.url).origin;
    const api = path === standaloneApiPrefix || path.startsWith(standaloneApiPrefix + '/');
    const read = ['GET','HEAD'].includes(req.method);
    if ((!publicOrigin && !localRequestPort(req, peer)) ||
        (!read && req.headers.get('origin') !== origin) ||
        req.headers.get('sec-fetch-site') === 'cross-site' && (!read || api)) {
      return c.json({ error: 'Invalid request origin' }, 403);
    }
    const key = getCookie(c, cookie) ?? '';
    const session = accounts.readSession(key);
    const me = session?.account;
    if (path.startsWith('/studio/')) {
      c.header('Cache-Control', 'no-store');
      c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
      c.header('Referrer-Policy', 'same-origin');
      if (read && path === '/studio/login') return me ? c.redirect('/') : c.html(loginPage());
      if (read && path === '/studio/account') return me
        ? c.html(accountPage(me, me.owner ? accounts.list() : [], c.req.query('result'))) : c.redirect('/studio/login');
      if (req.method !== 'POST' || !['login','logout','password','add','status'].includes(path.slice(8))) return c.notFound();
      if (!req.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded') ||
          !req.headers.has('content-length') || Number(req.headers.get('content-length')) > 4096) return c.body(null, 400);
      const fields = new URLSearchParams(await req.text());
      const password = fields.get('password') ?? '';
      const name = fields.get('name')?.trim() ?? '';
      const id = fields.get('id') ?? '';
      if (path === '/studio/login') {
        const nextKey = await accounts.login(name, fields.get('current') ?? password, peer?.remoteAddress ?? 'local');
        if (!nextKey) return c.html(loginPage(true), 401);
        accounts.logout(key);
        setSession(c, nextKey);
        return c.redirect('/', 303);
      }
      if (!me) return c.redirect('/studio/login', 303);
      const signedOut = () => {
        accounts.logout(key);
        setSession(c, '');
        return c.redirect('/studio/login', 303);
      };
      if (path === '/studio/logout') return signedOut();
      if (!me.owner && !(path === '/studio/password' && me.id === id)) return c.body(null, 403);
      let ok = false;
      if (path === '/studio/add') ok = await accounts.addMember(name, password);
      if (path === '/studio/status') ok = accounts.setEnabled(id, fields.get('enabled') === '1');
      if (path === '/studio/password') {
        ok = await accounts.password(me, id, fields.get('current') ?? '', password);
        if (ok && me.id === id) return signedOut();
      }
      return c.redirect('/studio/account?result=' + (ok ? 'ok' : 'failed'), 303);
    }
    if (path === standaloneApiPrefix + '/health' && !me && read) return c.json({ ok: true });
    if (!me || !session || (c.req.query('studioSpace') && c.req.query('studioSpace') !== me.id) ||
        (req.headers.has('x-studio-space') && req.headers.get('x-studio-space') !== me.id)) {
      if (!api && read) return c.redirect('/studio/login');
      return c.json({ error: 'Login required' }, 401, { 'X-Studio-Login': 'required', 'Cache-Control': 'no-store' });
    }
    const isStream = api && path.endsWith('/events');
    const controller = new AbortController();
    if (isStream) {
      session.streams.add(controller);
      const connection = peerSocket(c);
      const close = () => connection?.destroy();
      controller.signal.addEventListener('abort', close, { once: true });
      req.signal.addEventListener('abort', () => session.streams.delete(controller), { once: true });
    }
    if (me.owner) await next();
    else c.res = await pool.forward(c, me.id, AbortSignal.any([req.signal, controller.signal]));
    if (api) {
      c.res.headers.set('Cache-Control', 'private, no-store');
      c.res.headers.set('X-Content-Type-Options', 'nosniff');
      if (path.includes('/assets/')) c.res.headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
    } else if (c.res.headers.get('content-type')?.startsWith('text/html') && c.res.status === 200) {
      const attrs = 'data-studio-space="' + me.id + '" data-studio-role="' + (me.owner ? 'owner' : 'member') + '"';
      const html = (await c.res.text()).replace('<html ', '<html ' + attrs + ' ');
      const headers = new Headers(c.res.headers);
      headers.delete('content-length');
      headers.set('Cache-Control', 'private, no-store');
      c.res = new Response(html, { headers });
    }
  };
  return { middleware, publicOrigin, library, close: async () => { accounts.close(); await pool.close(); } };
}
