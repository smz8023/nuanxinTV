import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from './fixtures/server.ts';
import { resolveChromeBinary } from './helpers/browser.ts';
import { manageOpenDesignFixture } from './opendesign-fixture.ts';

test('home, help, settings and plugins have no community invites or GitHub requests', async t => {
  const executablePath = resolveChromeBinary();
  const webDistDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!executablePath || !existsSync(path.join(webDistDir, 'index.html'))) {
    return t.skip('Requires local Chrome and npm run build');
  }

  const home = await mkdtemp(path.join(tmpdir(), 'opentv-community-'));
  const fixture = manageOpenDesignFixture(t, home);
  fixture.setEnvironment({
    HOME: home, USERPROFILE: home, AMR_HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
    PATH: '/usr/bin:/bin', OPENTV_VELA_BIN: path.join(home, 'no-vela'), OPENTV_TELEMETRY: '0',
  });
  const server = await createServer({
    webDistDir, projectsDir: path.join(home, 'projects'), configPath: path.join(home, 'config.json'),
    templatesPath: path.join(home, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
    prismCatalog: { env: 'off' }, tracking: { spmA: null },
  });
  fixture.trackStudio(server);
  const { url } = await server.listen(0, '127.0.0.1');
  const browser = await fixture.launchBrowser({ executablePath, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.setViewport({ width: 1280, height: 768 });

  const unwanted: string[] = [];
  await page.setRequestInterception(true);
  page.on('request', req => {
    const target = new URL(req.url());
    if (/(^|\.)(github\.com|feishu\.cn|discord\.gg|discord\.com)$/.test(target.hostname) ||
        target.pathname.endsWith('/github-stars')) unwanted.push(target.host + target.pathname);
    if (target.origin !== new URL(url).origin && !['blob:', 'data:'].includes(target.protocol)) return req.abort();
    return req.continue();
  });
  async function checkPage(selector: string) {
    await page.waitForSelector(selector, { visible: true });
    const links = await page.evaluate(() => ({
      text: document.body.innerText,
      urls: Array.from(document.links, link => link.href).join('\n'),
      controls: document.querySelectorAll('[data-testid="github-stars-link"], [data-testid="community-chat"]').length,
    }));
    assert.equal(links.controls, 0);
    assert.doesNotMatch(links.text, /飞书|feishu|github|discord|OpenDesign/i);
    assert.doesNotMatch(links.urls, /feishu\.cn|github\.com|discord\.(com|gg)/i);
  }
  for (const [language, width] of [['zh', 1280], ['en', 390]] as const) {
    await page.setViewport({ width, height: 844 });
    await page.goto(url + '/?lang=' + language, { waitUntil: 'domcontentloaded' });
    await checkPage('[data-testid="home-view"]');
    await page.click('.otv-home-help-fab');
    await checkPage('.otv-modal-body');
    await page.goto(url + '/plugins', { waitUntil: 'domcontentloaded' });
    await checkPage('[data-testid="plugins-view"]');
    await page.goto(url + '/settings/help', { waitUntil: 'domcontentloaded' });
    await checkPage('.otv-sc-page .otv-sc-card');
    assert.match(await page.evaluate(() => document.body.innerText), /诊断日志|diagnostic/i);
  }
  assert.deepEqual(unwanted, []);
});
