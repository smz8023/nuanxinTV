import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';
import { createServer } from '../server/index.ts';
import { ProviderService } from '../server/providers/store.ts';
import { OPENTV_MCP_TOOL_MAP } from '../server/mcp/tools.ts';
import { LINGKE_H3 } from '../shared/lingke.ts';

test('legacy account pins remain inert, including when loaded from an existing config', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-local-service-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const file = path.join(root, 'config.json');
  await writeFile(file, JSON.stringify({ providers: [
    { id: 'opendesign-account', kind: 'opendesign-account', enabled: true, name: 'Old profile' },
  ], settings: { defaultModels: { video: LINGKE_H3 } } }));
  const service = new ProviderService(file);
  assert.equal((await service.listProviders()).some(p => p.kind === 'opendesign-account'), false);
  await assert.rejects(service.upsertProvider({id: 'opendesign-account', enabled: true}));
  assert.equal(await service.getAgentLinkProfile(), null);
  assert.equal(await service.getCanvasDraftScope(), 'local');
  assert.equal(await service.getAgentSessionIdentity(), undefined);
  assert.equal((await service.getAccountStatus()).signedIn, false);
  await assert.rejects(service.generateVideo({ model: 'opendesign:happywan', prompt: 'test' }), /removed/);
  assert.equal((await service.resolveNodeModelBinding({nodeType: 'video'})).model, LINGKE_H3);
  assert.ok(![...OPENTV_MCP_TOOL_MAP.keys()].some(name => name.startsWith('opentv_account_')));
});

test('local studio goes directly from home to provider settings with no billing or sign-in requests', async t => {
  const chrome = resolveChromeBinary();
  const webDistDir = path.resolve('web/dist');
  if (!chrome || !existsSync(path.join(webDistDir, 'index.html'))) return t.skip('Build and Chrome required.');
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-local-ui-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const handle = await createServer({
    projectsDir: path.join(root, 'projects'), configPath: path.join(root, 'config.json'),
    templatesPath: path.join(root, 'templates.json'), webDistDir, enableWatcher: false, tracking: { spmA: null },
  });
  t.after(() => handle.close());
  const addr = await handle.listen(0);
  const url = 'http://127.0.0.1:' + addr.port;
  const browser = await launchBrowser(t, { executablePath: chrome, headless: true, args: ['--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const accountRequests: string[] = [];
  const failures: string[] = [];
  page.on('pageerror', err => failures.push(String(err).slice(0, 200)));
  await page.setRequestInterception(true);
  page.on('request', req => {
    const target = new URL(req.url());
    if (target.origin !== url && target.protocol !== 'data:' && target.protocol !== 'blob:') return req.abort();
    if (/^\/api\/(account|billing|pricing|agent-models|models\/estimate|analytics\/usage)\b/.test(target.pathname)) {
      accountRequests.push(target.pathname);
    }
    return req.continue();
  });
  for (const width of [1280, 677]) {
    await page.setViewport({ width, height: 820 });
    await page.goto(url, {waitUntil:'domcontentloaded'});
    await page.waitForSelector('[data-testid="sidebar-providers-btn"]', {visible:true});
    const check = async () => {
      const text = await page.evaluate(() => document.body.innerText);
      assert.doesNotMatch(text, /OpenDesign|1\/10|\$\d|定价|充值|账号与工作区|订阅与用量|Pricing|Sign in with/i);
    };
    await check();
    await page.click('[data-testid="sidebar-providers-btn"]');
    await page.waitForSelector('[data-testid="settings-providers-panel"] input[type="password"]', {visible:true});
    assert.equal(new URL(page.url()).pathname, '/settings/providers');
    assert.match(await page.evaluate(() => document.body.innerText), /MiniMax H3/);
    assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /Lingke AI|灵客|lk888/);
    await check();
  }
  assert.deepEqual(accountRequests, []);
  assert.deepEqual(failures, []);
});
