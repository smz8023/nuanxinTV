import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';
import { createServer } from '../server/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WEB_DIST_DIR = path.join(REPO_ROOT, 'web', 'dist');

describe('Retired interactive workspace routes', () => {
  const tempDirs: string[] = [];

  after(async () => {
    for (const dir of tempDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('redirects old links without losing the existing project or exposing interactive actions', async (t) => {
    const chrome = resolveChromeBinary();
    if (!chrome || !existsSync(path.join(WEB_DIST_DIR, 'index.html'))) {
      return t.skip('Requires built web/dist and local Chrome binary');
    }

    const dir = await mkdtemp(path.join(os.tmpdir(), 'opentv-interactive-e2e-'));
    tempDirs.push(dir);

    const handle = await createServer({
      projectsDir: path.join(dir, 'projects'),
      configPath: path.join(dir, 'config.json'),
      templatesPath: path.join(dir, 'templates.json'),
      webDistDir: WEB_DIST_DIR,
      prismCatalog: { env: 'off' },
      enableWatcher: false,
      writeRuntimeState: false,
      tracking: { spmA: null },
    });
    t.after(() => handle.close());
    const { url } = await handle.listen(0, '127.0.0.1');

    const browser = await launchBrowser(t, { executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] });

    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    page.setDefaultTimeout(12000);
    await page.setRequestInterception(true);
    page.on('request', req => {
      const target = new URL(req.url());
      if (target.origin !== url && !['data:', 'blob:'].includes(target.protocol)) return req.abort();
      return req.continue();
    });
    const { project, canvas } = await handle.store.createProject({ name: 'Legacy project' });
    await page.goto(url + '/interactive', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="home-view"]');
    assert.equal(new URL(page.url()).pathname, '/');
    assert.equal(await page.$('[data-testid="nav-interactive"]'), null);

    const base = url + '/projects/' + project.id;
    await page.goto(base + '/interactive/' + canvas.id + '?story=legacy', { waitUntil: 'domcontentloaded' });
    const toggle = '.otv-canvas-bottom-bar button:has(.otv-bar-view-label)';
    await page.waitForSelector(toggle);
    assert.ok(page.url().startsWith(base + '/canvas'));
    await page.click(toggle);
    const storyboard = '.otv-canvas-bottom-bar .otv-popover button.otv-mention-item:not(.active)';
    await page.waitForSelector(storyboard, { visible: true });
    assert.equal(await page.$('[data-testid="switch-view-interactive"]'), null);
    await page.click(storyboard);
    await page.waitForSelector('.otv-storyboard');
    assert.equal(await page.$('[data-testid="storyboard-open-interactive-btn"]'), null);
    assert.equal((await handle.store.getProject(project.id)).name, 'Legacy project');
  });
});
