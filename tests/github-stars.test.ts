import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from './fixtures/server.ts';
import { rendererPolicy } from '../server/renderer-policy.ts';

test('Studio has no GitHub star relay or browser connection exception', async t => {
  const root = await mkdtemp(join(tmpdir(), 'opentv-no-stars-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = await createServer({
    projectsDir: join(root, 'projects'), configPath: join(root, 'config.json'),
    templatesPath: join(root, 'templates.json'), enableWatcher: false, writeRuntimeState: false,
    prismCatalog: { env: 'off' }, tracking: { spmA: null },
  });
  t.after(() => server.close());
  for (const prefix of ['/api', '/api/opentv']) {
    assert.equal((await server.app.request(prefix + '/github-stars')).status, 404);
  }
  assert.doesNotMatch(rendererPolicy(''), /api\.github\.com/);
});
