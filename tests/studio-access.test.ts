import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from '../server/index.ts';

test('manual provisioning, cookie revocation, private model keys, canvases and assets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-auth-'));
  const app = await createServer({ studioLogin: true, port: 0, configPath: join(root, '.opentv', 'config.json'),
    projectsDir: join(root, 'projects'), enableWatcher: false, tracking: { spmA: null } });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const { url } = await app.listen(0);
  const form = (path: string, fields: Record<string, string>, cookie = '') => fetch(url + '/studio/' + path,
    { redirect: 'manual', method: 'POST', headers: { cookie, origin: url }, body: new URLSearchParams(fields) });
  const call = (cookie: string, route: string, body?: unknown) => fetch(url + '/api/' + route, {
    method: body ? 'POST' : 'GET', headers: { cookie, origin: url, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined });
  const login = async (name: string, password: string) => {
    const res = await form('login', { name, password });
    assert.equal(res.status, 303);
    return res.headers.get('set-cookie')!.split(';')[0];
  };
  const json = async (response: Response) => {
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value).slice(0, 170));
    return value;
  };
  const doc = await fetch(url);
  assert.match(doc.url, /studio\/login$/);
  assert.match(await doc.text(), /<form/);
  assert.equal((await call('', 'projects')).status, 401);
  assert.equal((await call('', 'opentv/providers')).status, 401);
  assert.equal((await fetch(url + '/mcp')).status, 401);
  assert.equal((await form('register', {})).status, 404);
  const initial = await readFile(join(root, '.opentv', 'access', '首次登录.txt'), 'utf8');
  const owner = await login('admin', initial.split('\n')[2].split(' ')[1]);
  const password = 'only-a-test-password';
  for (const name of ['alice', 'bob']) {
    const res = await form('add', { name, password }, owner);
    assert.equal(res.headers.get('location'), '/studio/account?result=ok');
  }
  const alice = await login('alice', password);
  const bob = await login('bob', password);
  assert.equal((await form('add', { name: 'unauthorized', password }, bob)).status, 403);
  assert.equal((await call(alice, 'projects/link', { rootDir: root })).status, 403);
  assert.equal((await call(alice, 'mcp/config')).status, 403);
  assert.equal((await call(alice, 'diagnostics/export')).status, 403);
  assert.ok(!(await call(alice, 'providers', { id: 'local-test', kind: 'local-video', enabled: true })).ok);
  const a = await json(await call(alice, 'projects', { name: 'alpha' }));
  const route = 'projects/' + a.project.id;
  assert.equal((await json(await call(alice, 'projects'))).projects.length, 1);
  assert.equal((await json(await call(owner, 'projects'))).projects.length, 0);
  assert.equal((await json(await call(bob, 'projects'))).projects.length, 0);
  assert.ok(!(await call(bob, route)).ok);
  const sessions = route + '/agent/sessions';
  const fresh = (await json(await call(alice, sessions, {}))).session;
  assert.equal(fresh.modelId, '');
  assert.equal((await call(alice, sessions + '/' + fresh.id + '/turn', { content: 'No model' })).status, 409);
  for (const input of [{ modelId: 'default' }, { agentId: 'codex' }, { modelId: 'local-agent/codex' }, { modelId: 'byok:local-agent:codex' }]) {
    assert.equal((await call(alice, sessions, input)).status, 409);
  }
  const bound = (await json(await call(alice, sessions, { modelId: 'byok:custom:fixture' }))).session;
  assert.equal(bound.modelId, 'byok:custom:fixture');
  assert.ok(!(await call(bob, sessions + '/' + bound.id)).ok);
  assert.equal((await fetch(url + '/api/' + sessions + '/' + bound.id, {
    method: 'PATCH', headers: { cookie: alice, origin: url, 'content-type': 'application/json' },
    body: JSON.stringify({ agentId: 'codex' }),
  })).status, 409);
  const assets = new FormData();
  assets.set('file', new Blob(['synthetic'], { type: 'text/plain' }), 'text.txt');
  const uploaded = await json(await fetch(url + '/api/' + route + '/assets',
    { method: 'POST', headers: { cookie: alice, origin: url }, body: assets }));
  if (uploaded.jobId) {
    const jobRoute = 'jobs/' + uploaded.jobId + '?projectId=' + a.project.id;
    assert.equal((await call(bob, jobRoute)).status, 404);
    for (let i = 0; i < 50; i++) {
      const result = await json(await call(alice, jobRoute));
      if (result.result) { Object.assign(uploaded, result.result); break; }
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
  assert.ok(uploaded.asset.relativePath);
  const file = route + '/assets/file?path=' + encodeURIComponent(uploaded.asset.relativePath);
  assert.equal(await (await call(alice, file)).text(), 'synthetic');
  assert.ok(!(await call(bob, file)).ok);
  const saved = await json(await call(alice, 'providers', {
    id: 'lingke', expectedKind: 'lingke', apiKey: 'synthetic-example-only', enabled: true,
  }));
  assert.doesNotMatch(JSON.stringify(saved), /synthetic-example-only|lk888|Lingke AI/);
  for (const user of [alice, bob, owner]) {
    const list = await json(await call(user, 'providers'));
    const provider = list.providers.find((p: { id: string }) => p.id === 'lingke');
    assert.equal(provider.hasApiKey, user === alice);
    assert.equal(provider.baseUrl, undefined);
  }
  const account = await (await fetch(url + '/studio/account', { headers: { cookie: alice } })).text();
  const id = /name="id" value="([^"]+)"/.exec(account)![1];
  const config = await readFile(join(root, '.opentv', 'access', 'spaces', id, '.opentv', 'config.json'), 'utf8');
  assert.ok(config.includes('encryptedApiKey') && !config.includes('synthetic-example-only'));
  await form('status', { id, enabled: '0' }, owner);
  assert.equal((await call(alice, 'projects')).status, 401);
  assert.equal((await form('login', { name: 'alice', password })).status, 401);
  assert.equal((await form('status', { id, enabled: '1' }, owner)).status, 303);
  const next = await login('alice', password);
  assert.equal((await json(await call(next, 'projects'))).projects[0].id, a.project.id);
  const changed = await form('password', { id, password: 'changed-test-password' }, owner);
  assert.equal(changed.headers.get('location'), '/studio/account?result=ok');
  assert.equal((await call(next, 'settings')).status, 401);
  assert.equal((await form('login', { name: 'alice', password })).status, 401);
  const restored = await login('alice', 'changed-test-password');
  assert.equal((await call(restored, 'projects')).status, 200);
  const wrongTab = await fetch(url + '/api/projects', { headers: { cookie: bob, 'X-Studio-Space': id } });
  assert.equal(wrongTab.status, 401);
  assert.equal((await fetch(url + '/api/events?studioSpace=' + id, { headers: { cookie: bob } })).status, 401);
  const ownerPage = await (await fetch(url + '/studio/account', { headers: { cookie: owner } })).text();
  const ownerId = /name="id" value="([^"]+)"/.exec(ownerPage)![1];
  const reset = await form('password', { id: ownerId, password, current: initial.split('\n')[2].split(' ')[1] }, owner);
  assert.equal(reset.headers.get('location'), '/studio/login');
  assert.equal((await call(owner, 'settings')).status, 401);
  await assert.rejects(readFile(join(root, '.opentv', 'access', '首次登录.txt')), { code: 'ENOENT' });
  await form('logout', {}, bob);
  assert.equal((await call(bob, 'projects')).status, 401);
});

test('web login, manual user creation, member settings and sign out', async t => {
  const chrome = resolveChromeBinary();
  if (!chrome) return t.skip('Chrome required');
  const root = await mkdtemp(join(tmpdir(), 'studio-ui-'));
  const app = await createServer({ studioLogin: true, port: 0, configPath: join(root, 'config.json'),
    projectsDir: join(root, 'projects'), enableWatcher: false, tracking: { spmA: null } });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const { url } = await app.listen(0);
  const browser = await launchBrowser(t, { executablePath: chrome, headless: true, args: ['--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.setRequestInterception(true);
  const errors: string[] = [];
  let catalog = false;
  page.on('pageerror', e => errors.push(String(e).slice(0,100)));
  page.on('request', req => {
    const target = new URL(req.url());
    if (target.origin !== url && !['data:', 'blob:'].includes(target.protocol)) return req.abort();
    if (catalog && req.method() === 'GET') {
      const provider = { id: 'custom', name: 'Fixture', kind: 'openai-compatible', enabled: true, hasApiKey: true };
      const model = { providerId: 'custom', providerKind: provider.kind, modality: 'text', id: 'fixture',
        name: 'Test model', displayName: 'Test model', available: true, categories: [], costTier: 'standard' };
      if (target.pathname.endsWith('/providers')) return req.respond({
        contentType: 'application/json', body: JSON.stringify({ providers: [provider] }),
      });
      if (target.pathname.endsWith('/models')) return req.respond({
        contentType: 'application/json', body: JSON.stringify({ models: [model] }),
      });
    }
    return req.continue();
  });
  const nav = (selector: string) => Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.click(selector),
  ]);
  const signIn = async (name: string, password: string) => {
    await page.type('input[name=name]', name);
    await page.type('input[name=current]', password);
    await nav('button.primary');
    await page.waitForSelector('[data-testid="studio-account"]', { visible: true });
  };
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const initial = await readFile(join(root, 'access', '首次登录.txt'), 'utf8');
  await signIn('admin', initial.split('\n')[2].split(' ')[1]);
  await nav('[data-testid="studio-account"]');
  await page.type('input[name=name]', 'artist');
  await page.type('form[action="/studio/add"] input[name=password]', 'example-user-test');
  await nav('form[action="/studio/add"] button');
  assert.match(await page.evaluate(() => document.body.innerText), /artist/);
  await nav('form[action="/studio/logout"] button');
  await signIn('artist', 'example-user-test');
  const picker = '[data-testid="home-agent-picker"]';
  await page.waitForSelector(picker + '[data-value=""]');
  assert.equal(await page.$('[data-testid="home-featured-wall"], .otv-template-link'), null);
  await page.click(picker);
  await page.waitForSelector('.otv-picker-empty-cta');
  assert.equal(await page.$('.otv-picker-popover [role="option"]'), null);
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /智能导演|暖心TV Native/);
  await page.click('.otv-picker-empty-cta');
  await page.waitForSelector('[data-testid="settings-providers-panel"] input[type="password"]', { visible: true });
  assert.equal(await page.$('[data-testid="manage-templates"]'), null);
  const panel = await page.evaluate(() => document.body.innerText);
  assert.match(panel, /MiniMax H3/);
  assert.doesNotMatch(panel, /lingke|灵客|lk888|Base URL/i);
  catalog = true;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(picker + '[data-value=""]');
  await page.click(picker);
  const row = '.otv-picker-popover [role="option"]';
  await page.waitForSelector(row);
  assert.equal(await page.$$eval(row, rows => rows.length), 1);
  assert.match(await page.$eval(row, el => el.textContent ?? ''), /Test model/);
  const saved = page.waitForResponse(r => r.url().endsWith('/settings') && r.request().method() !== 'GET' &&
    r.request().postData()?.includes('byok:custom:fixture') === true);
  await page.click(row);
  assert.ok((await saved).ok());
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(picker + '[data-value="byok:custom:fixture"]');
  catalog = false;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector(picker + '[data-value=""]');
  await page.click(picker);
  await page.waitForSelector('.otv-picker-empty-cta');
  await page.goto(url + '/settings/about', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.otv-sc-about-hero', { visible: true });
  assert.match(await page.evaluate(() => document.body.innerText), /邵明振|Shao Mingzhen/);
  await page.goto(url + '/studio/account');
  assert.equal(await page.$('form[action="/studio/add"]'), null);
  await nav('form[action="/studio/logout"] button');
  assert.match(page.url(), /studio\/login/);
  assert.deepEqual(errors, []);
});
