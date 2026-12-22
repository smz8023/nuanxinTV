import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { exportProjectZip } from '../server/projects/archive.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { TemplateStore } from '../server/projects/templates.ts';
import { createServer } from '../server/index.ts';
import { TemplateLibrary, LibraryConflict } from '../server/studio/template-library.ts';
import { PrismTemplateCatalog } from '../server/projects/prism-templates.ts';
import { shareGraph } from '../server/studio/template-admin.ts';
import type { WorkflowTemplate } from '../shared/types.ts';
import { launchBrowser, resolveChromeBinary } from './helpers/browser.ts';

const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1]);
const media = (bytes: Buffer) => 'https://r.open-design.ai/files/' + createHash('sha256').update(bytes).digest('hex');

test('verified incremental sync retains overrides, drafts, removed IDs and the last good snapshot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'library-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lib = new TemplateLibrary(dir);
  const member = new TemplateLibrary(dir);
  const upstream = new PrismTemplateCatalog({ env: 'off', cacheDir: dir, repoRoot: dir });
  const fixture: WorkflowTemplate = {
    id: 'sample', name: 'Sample', category: 'custom', description: '', aspectRatio: '9:16', createdAt: '',
    tags: [], nodes: [], edges: [], coverImageUrl: media(jpeg), i18n: { 'en-US': { name: 'Original', description: '' } },
  };
  const items = [fixture];
  upstream.listPrismTemplatesWithStatus = async () => ({ templates: items, syncError: null });
  let downloads = 0;
  const download = async () => { downloads++; return new Response(jpeg); };
  const initial = await lib.sync('0', upstream, download);
  assert.equal(initial.items[0].published, true);
  assert.ok(initial.items[0].coverImageUrl?.startsWith('/api/templates/media/covers/'));
  assert.equal((await member.list([], 'en-US'))[0].name, 'Original');
  await assert.rejects(lib.remove('0', 'sample'), LibraryConflict);
  const saved = await lib.save(initial.revision, fixture.id, async () => ({
    changes: { name: 'Local' }, order: 3, published: true,
  }));
  items.push({ ...fixture, id: 'second' });
  const updated = await lib.sync(saved.revision, upstream, download);
  assert.equal(downloads, 1);
  assert.equal(updated.items.find(row => row.id === 'second')?.published, false);
  assert.deepEqual((await member.list([], 'en-US')).map(t => t.name), ['Local']);
  items.push({ ...fixture, id: 'third', coverImageUrl: media(Buffer.from('wrong')) });
  await assert.rejects(lib.sync(updated.revision, upstream, download), /integrity/);
  assert.deepEqual(await lib.summary(), updated);
  items.pop();
  const deleted = await lib.remove(updated.revision, 'sample');
  const final = await lib.sync(deleted.revision, upstream, download);
  assert.deepEqual(final.items.map(row => row.id), ['second']);
  assert.deepEqual(await member.list([], 'en-US'), []);
});

test('a verified local bundle creates independent projects without calling the upstream', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'library-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = new ProjectStore(join(dir, 'source'));
  const seed = await source.createProject({ name: 'Fixture' });
  const { buffer } = await exportProjectZip(source, seed.project.id);
  const upstream = new PrismTemplateCatalog({ env: 'off', cacheDir: dir, repoRoot: dir });
  const bundleUrl = media(buffer);
  const bundleSha256 = bundleUrl.split('/').at(-1)!;
  const entry: WorkflowTemplate = { id: 'workflow', name: 'Workflow', description: '', tags: [], category: 'custom',
    aspectRatio: '9:16', createdAt: '', nodes: [], edges: [], bundleUrl, bundleSha256, bundleBytes: buffer.length };
  upstream.listPrismTemplatesWithStatus = async () => ({ templates: [entry], syncError: null });
  const library = new TemplateLibrary(join(dir, 'shared'));
  await library.sync('0', upstream, async () => new Response(new Uint8Array(buffer)));
  const store = new TemplateStore(join(dir, 'private.json'), { env: 'off', cacheDir: dir });
  store.library = new TemplateLibrary(library.root);
  store.prismCatalog.downloadVerifiedBundle = async () => { throw new Error('Remote request'); };
  const one = new ProjectStore(join(dir, 'one'));
  const two = new ProjectStore(join(dir, 'two'));
  const first = await store.instantiateProject(one, entry.id);
  const second = await store.instantiateProject(two, entry.id);
  assert.equal(first.project.sourceTemplateId, entry.id);
  assert.notEqual(first.project.rootDir, second.project.rootDir);
  // The archive can retain its original ID in both namespaces. Edits must remain private.
  await one.updateProject(first.project.id, { name: 'Private edit' });
  assert.equal((await one.getProject(first.project.id)).name, 'Private edit');
  assert.equal((await two.getProject(second.project.id)).name, second.project.name);
  const copy = await store.instantiateProject(one, entry.id);
  assert.notEqual(copy.project.id, first.project.id);
  await rm(join(library.root, 'bundles', bundleSha256 + '.zip'));
  await assert.rejects(store.instantiateProject(one, entry.id), { code: 'ENOENT' });
});

test('shared workflow keeps layout and prompts without private project data', () => {
  const graph = shareGraph({ nodes: [{ id: 'private', type: 'image', position: { x: 12, y: 43 },
    data: { label: 'Shot', prompt: 'Sky', nodeType: 'image', providerId: 'private', status: 'completed',
      outputText: 'private', apiKey: 'private' } }], edges: [] });
  assert.equal(graph.nodes[0].data.prompt, 'Sky');
  assert.doesNotMatch(JSON.stringify(graph), /private/);
});

test('owner manages shared templates and members see only live media, without remote fallback', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-library-'));
  const app = await createServer({ studioLogin: true, port: 0, configPath: join(root, 'config.json'),
    templatesPath: join(root, 'private.json'), projectsDir: join(root, 'projects'), enableWatcher: false,
    prismCatalog: { env: 'off', cacheDir: root }, tracking: { spmA: null } });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const { url } = await app.listen(0);
  const auth = (route: string, name: string, password: string, cookie = '') => fetch(url + '/studio/' + route,
    { redirect: 'manual', method: 'POST', headers: { cookie, origin: url }, body: new URLSearchParams({ name, password }) });
  const login = async (name: string, password: string) => {
    const res = await auth('login', name, password);
    assert.equal(res.status, 303);
    return res.headers.get('set-cookie')!.split(';')[0];
  };
  const initial = await readFile(join(root, 'access', '首次登录.txt'), 'utf8');
  const owner = await login('admin', initial.split('\n')[2].split(' ')[1]);
  await auth('add', 'artist', 'private-test-password', owner);
  const member = await login('artist', 'private-test-password');
  const get = (cookie: string, path: string, headers = {}) => fetch(url + path, { headers: { cookie, ...headers } });
  const library = '/api/template-library';
  const list = async () => {
    const response = await get(member, '/api/templates?refresh=1');
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value).slice(0, 280));
    return value.templates;
  };
  assert.equal((await get('', library)).status, 401);
  assert.equal((await get(member, library)).status, 403);
  assert.equal((await get(member, '/api/opentv/template-library')).status, 403);
  assert.equal((await get(owner, '/api/interactive/templates')).status, 404);
  assert.deepEqual(await list(), []);
  const save = (cookie: string, body: FormData) =>
    fetch(url + library, { method: 'POST', headers: { cookie, origin: url }, body });
  const form = new FormData();
  for (const [name, value] of Object.entries({ name: 'New', revision: '0', order: '1', category: 'mv',
    aspectRatio: '9:16', prompt: 'Sample' })) form.set(name, value);
  form.set('covers', new Blob([jpeg]), 'cover.jpg');
  form.set('videos', new Blob(['0000ftypmp420000']), 'clip.mp4');
  assert.equal((await save(member, form)).status, 403);
  const draft = await save(owner, form);
  assert.equal(draft.status, 200);
  const { items: [row], revision } = await draft.json();
  assert.deepEqual(await list(), []);
  assert.equal((await get(member, row.coverImageUrl)).status, 404);
  assert.equal((await get(owner, row.coverImageUrl)).status, 200);
  assert.equal((await save(owner, form)).status, 409);
  form.delete('covers');
  form.delete('videos');
  form.set('published', 'on');
  form.set('id', row.id);
  form.set('revision', revision);
  const live = await (await save(owner, form)).json();
  assert.deepEqual((await list()).map((t: WorkflowTemplate) => t.id), [row.id]);
  const preview = await get(member, row.previewVideoUrl, { range: 'bytes=4-7' });
  assert.equal(preview.status, 206);
  assert.equal(await preview.text(), 'ftyp');
  assert.equal((await get('', row.previewVideoUrl)).status, 401);
  await assert.rejects(app.templateStore.saveTemplate({ id: row.id, name: 'Shadow', nodes: [], edges: [] }), /Reserved/);
  const project = await app.templateStore.instantiateProject(app.store, row.id);
  assert.equal(project.canvas.nodes[0].data.prompt, 'Sample');
  form.delete('published');
  form.set('revision', live.revision);
  assert.equal((await save(owner, form)).status, 200);
  assert.deepEqual(await list(), []);
  assert.equal((await get(member, row.previewVideoUrl)).status, 404);
  assert.equal(await app.templateStore.getTemplate(row.id), undefined);
  assert.equal((await app.store.getProject(project.project.id)).name, project.project.name);
  form.delete('id');
  form.set('revision', (await (await get(owner, library)).json()).revision);
  form.set('project', project.project.id);
  form.set('published', 'on');
  assert.equal((await save(owner, form)).status, 200);
  const [shared] = await list();
  assert.equal(shared.workflowMode, 'canvas');
  assert.equal(shared.nodes[0].data.prompt, 'Sample');
  assert.ok(!JSON.stringify(shared).includes(project.project.rootDir));
  const latest = await (await get(owner, library)).json();
  const deleted = await fetch(url + library + '/' + shared.id + '?revision=' + latest.revision,
    { method: 'DELETE', headers: { cookie: owner, origin: url, 'content-type': 'application/json' } });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await list(), []);
});

test('studio home stays template-free after publishing from settings and visiting legacy links', async t => {
  const chrome = resolveChromeBinary();
  if (!chrome) return t.skip('Chrome required');
  const root = await mkdtemp(join(tmpdir(), 'library-ui-'));
  const app = await createServer({ studioLogin: true, port: 0, configPath: join(root, 'config.json'),
    templatesPath: join(root, 'private.json'), projectsDir: join(root, 'projects'), enableWatcher: false,
    prismCatalog: { env: 'off', cacheDir: root }, tracking: { spmA: null } });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const { url } = await app.listen(0);
  const browser = await launchBrowser(t, { executablePath: chrome, headless: true, args: ['--disable-gpu'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.setRequestInterception(true);
  page.on('request', req => {
    const target = new URL(req.url());
    if (target.origin !== url && !['data:', 'blob:'].includes(target.protocol)) return req.abort();
    return req.continue();
  });
  const initial = await readFile(join(root, 'access', '首次登录.txt'), 'utf8');
  await page.goto(url);
  await page.type('input[name=name]', 'admin');
  await page.type('input[name=current]', initial.split('\n')[2].split(' ')[1]);
  await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), page.click('button.primary')]);
  for (const route of ['academy', 'challenge', 'interactive']) {
    await page.goto(url + '/' + route, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="home-view"]');
    assert.equal(new URL(page.url()).pathname, '/');
    assert.equal(await page.$('a[href="/' + route + '"]'), null);
  }
  const lists: string[] = [];
  page.on('request', req => {
    if (/^\/api\/(?:opentv\/)?(?:templates|skills)(?:\/|$)/.test(new URL(req.url()).pathname)) lists.push(req.url());
  });
  for (const tab of ['featured', 'skills']) {
    await page.goto(url + '/' + tab, { waitUntil: 'networkidle2' });
    await page.waitForSelector('[data-testid="nav-' + tab + '"].active');
    assert.equal(await page.$eval('main.otv-home-main', el => el.innerText.trim()), '');
    assert.equal(await page.$('.otv-home-container > *'), null);
  }
  assert.deepEqual(lists, []);
  await page.click('[data-testid="nav-home"]');
  const checkHome = async () => {
    await page.waitForSelector('[data-testid="home-composer-input"]');
    assert.equal(await page.$('.otv-home-templates, .otv-featured-grid, .otv-template-link, [data-testid="manage-templates"]'), null);
  };
  await checkHome();
  await page.click('[data-testid="sidebar-settings-btn"]');
  await page.waitForSelector('[data-testid="manage-templates"]');
  await page.click('[data-testid="manage-templates"]');
  await page.waitForSelector('[data-testid="library-new"]:not(:disabled)');
  await page.click('[data-testid="library-new"]');
  await page.waitForSelector('dialog input[name="name"]');
  await page.type('dialog input[name="name"]', 'Studio sample');
  await page.type('dialog textarea[name="prompt"]', 'Test story');
  await page.click('dialog input[name="published"]');
  await page.click('dialog button[type="submit"]');
  await page.waitForSelector('.otv-library-item');
  assert.match(await page.$eval('.otv-library-item', el => el.textContent), /Studio sample/);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.otv-library', { hidden: true });
  lists.length = 0;
  for (const path of ['/', '/?templates=all', '/?template=sample']) {
    await page.goto(url + path, { waitUntil: 'networkidle2' });
    await checkHome();
    assert.doesNotMatch(await page.$eval('main', el => el.innerText), /Studio sample/);
  }
  assert.deepEqual(lists, []);
});
