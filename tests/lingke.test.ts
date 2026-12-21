import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { LINGKE_H3, LINGKE_URL, lingkeModel } from '../shared/lingke.ts';
import { selectMediaModel } from '../shared/model-capabilities.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { evaluateCanvasNodeAvailability } from '../web/src/components/canvas/nodeModelAvailability.ts';
import { modelDefaults } from '../web/src/platform/models.ts';
import { resolveTurnDecisions } from '../server/agents/turn-decisions.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { createWorkflowProviderAdapter, ProviderService } from '../server/providers/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';

const key = 'fake-test-credential';
const request = { providerId: 'lingke', model: LINGKE_H3, prompt: 'Cloudscape' };
const catalog = LINGKE_URL + '/v1/skills/models?type=video';
const audioCatalog = LINGKE_URL + '/v1/skills/models?type=audio';
const create = LINGKE_URL + '/v1/media/generate';
const poll = LINGKE_URL + '/v1/skills/task-status?task_id=123456';
const output = 'https://1.1.1.1/example.mp4';
const { ffmpeg } = await resolveMediaBinaries();
const media = (type: string, args: string[]) => execFileSync(ffmpeg!, [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=320x320:d=0.5', ...args, '-f', type, '-',
]);
const mp4 = media('mp4', ['-movflags', 'frag_keyframe+empty_moov']);
const frame = media('image2pipe', ['-frames:v', '1', '-c:v', 'png']);

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-lingke-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new ProviderService(path.join(root, 'config.json'));
  const calls: string[] = [];
  const bodies: Array<{ model: string; prompt: string; params: Record<string, unknown> }> = [];
  const state = { allowed: true, fail: false, running: false, badOutput: false };
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit = {}) => {
    calls.push(String(url));
    if (url === output) {
      assert.equal(new Headers(options.headers).has('Authorization'), false);
      return new Response(mp4);
    }
    if (!url.startsWith(LINGKE_URL)) return Response.json({}, { status: 503 });
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer ' + key);
    assert.equal(options.redirect, 'error');
    if (url === catalog) return Response.json({ models: [{ name: 'minimax-h3', available_for_this_key: state.allowed }] });
    if (url === create) {
      assert.equal(options.method, 'POST');
      bodies.push(JSON.parse(String(options.body)));
      return Response.json({ code: 200, data: { task_id: 123456 } });
    }
    assert.equal(url, poll);
    if (state.fail) return Response.json({ is_final: true, state: 'failed', error_code: 'invalid_request', error: key });
    if (state.running) return Response.json({ is_final: false, progress: '45%' });
    return Response.json({ is_final: true, state: 'success', result_type: 'video',
      result_url: state.badOutput ? 'https://127.0.0.1/file' : output });
  });
  assert.ok(!(await service.listProviders()).some(p => p.kind === 'opendesign-account'));
  await service.updateUserSettings({ defaultModels: { video: LINGKE_H3 } });
  return { root, service, state, calls, bodies };
}

test('Lingke chat instructions pin video independently of other providers', () => {
  for (const name of ['灵客', '灵客 AI', 'Lingke AI']) {
    const result = resolveTurnDecisions([], {
      id: 'turn', role: 'user', content: '视频只用' + name + '。', createdAt: '2026-01-01',
    }, { agentId: 'codex', modelId: 'default', mode: 'auto' }, []);
    assert.deepEqual(result.requiredProviderIds, { video: 'lingke' });
  }
});

test('Lingke preset stays pinned even with a signed-in account, missing credentials or conflicting provider', async t => {
  const { service, calls } = await setup(t);
  const providers = await service.listProviders();
  assert.equal(providers.find(p => p.id === 'lingke')?.baseUrl, undefined);
  assert.equal(providers.find(p => p.id === 'lingke')?.name, 'MiniMax H3');
  assert.equal(lingkeModel('other', { displayName: 'Lingke AI · Other' }).displayName, 'Other');
  const od = { ...lingkeModel(), providerKind: 'opendesign-account' as const, id: 'opendesign:happywan', providerId: 'opendesign-account' };
  assert.equal(selectMediaModel([od], providers, true, 'video', LINGKE_H3, 'text-to-video')?.id, LINGKE_H3);
  const pin = await service.resolveNodeModelBinding({ nodeType: 'video', mode: 'text-to-video', resolution: '720p' });
  assert.equal(pin.providerId, 'lingke');
  assert.equal(pin.reconciledParams?.resolution, '768p');
  await assert.rejects(service.generateVideo({ prompt: 'test' }), /MiniMax H3/);
  await assert.rejects(service.generateVideo({ ...request, requiredProviderId: 'opendesign-account' }), /provider was removed/);
  await assert.rejects(service.upsertProvider({ id: 'lingke', baseUrl: 'https://other.example', apiKey: key }), /fixed API/);
  assert.deepEqual(calls, []);
});

test('Lingke canvas checks keep the selected provider with stale sign-in data before and after key entry', async t => {
  const { service, root } = await setup(t);
  const store = new ProjectStore(path.join(root, 'projects'));
  const { project, canvas } = await store.createProject({ name: 'Check' });
  const { node } = await store.addNode(project.id, canvas.id, {
    type: 'video', data: { ...request, mode: 'text-to-video', resolution: '768p', durationSec: 5 },
  });
  for (const ready of [false, true]) {
    if (ready) await service.upsertProvider({ id: 'lingke', apiKey: key });
    const providers = await service.listProviders();
    const models = await service.listModels({ providerId: 'lingke' });
    assert.equal(models.length, 1);
    assert.equal(modelDefaults(models, { video: LINGKE_H3 }).video, 'lingke:' + LINGKE_H3);
    const result = evaluateCanvasNodeAvailability({
      providers: providers.map(p => p.id === 'opendesign-account' ? { ...p, enabled: true } : p),
      node, models, standalone: true, modelsLoaded: true, modelsStatus: 'ready', modelWarnings: [],
      forExecution: true, isZh: true, preferredVideoModelId: LINGKE_H3,
      accountStatus: { signedIn: true, mode: 'opendesign', connectorInstalled: true, checkedAt: new Date().toISOString() },
    });
    assert.equal(result.ready, ready, JSON.stringify(result));
    if (!result.ready) assert.match(result.reason, /MiniMax H3/);
  }
});

test('Lingke tests and channel permission checks never create a task or disclose the key', async t => {
  const { service, state, calls } = await setup(t);
  assert.equal((await service.testProvider('lingke', { apiKey: key })).ok, true);
  await service.upsertProvider({ id: 'lingke', apiKey: key });
  assert.equal(JSON.stringify(await service.listProviders()).includes(key), false);
  state.allowed = false;
  assert.equal((await service.testProvider('lingke')).ok, false);
  await assert.rejects(service.generateVideo(request), /no media models/);
  assert.deepEqual(calls, Array(3).fill([catalog, audioCatalog]).flat());
});

test('Lingke text, first/last and reference payloads, task reuse, validation and MP4 output', async t => {
  const { service, bodies, calls } = await setup(t);
  await service.upsertProvider({ id: 'lingke', apiKey: key });
  const input = { ...request, mode: 'text-to-video', aspectRatio: '9:16', idempotencyKey: 'a' };
  const result = await service.generateVideo(input);
  assert.equal(result.predictionId, '123456');
  assert.deepEqual(result.outputs[0].buffer, mp4);
  assert.deepEqual(calls, [catalog, audioCatalog, create, poll, output]);
  await service.generateVideo(input);
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0], { model: 'minimax-h3', prompt: 'Cloudscape',
    params: { mode: 'shouweizhen', duration: '5', resolution: '768P', aspect_ratio: '9:16' } });
  const img = 'data:image/png;base64,' + frame.toString('base64');
  await service.generateVideo({ ...request, image: frame, lastImage: frame, duration: 15, resolution: '2K' });
  assert.deepEqual(bodies[1].params, { mode: 'shouweizhen', duration: '15', resolution: '2K', images: [img, img] });
  await service.generateVideo({ ...request, referenceImages: [frame, frame], resolution: '1080p' });
  assert.deepEqual(bodies[2].params, { mode: 'cankaosheng', duration: '5', resolution: '1080P', aspect_ratio: 'adaptive', image_url: [img, img] });
  await assert.rejects(service.generateVideo({ ...request, lastImage: frame }), /first frame/);
  await assert.rejects(service.generateVideo({ ...request, duration: 16 }), /duration/);
  await assert.rejects(service.generateVideo({ ...request, image: frame, referenceImages: [Buffer.from(frame)] }), /references/);
  assert.equal(bodies.length, 3);
});

test('Lingke failures, private result URLs and abort stop polling without fallback', async t => {
  const { service, state, calls } = await setup(t);
  await service.upsertProvider({ id: 'lingke', apiKey: key });
  state.fail = true;
  await assert.rejects(service.generateVideo(request), (err: Error) => {
    assert.match(err.message, /invalid_request/);
    assert.doesNotMatch(err.message, new RegExp(key));
    return true;
  });
  state.fail = false;
  state.badOutput = true;
  await assert.rejects(service.generateVideo(request), /123456/);
  state.running = true;
  const controller = new AbortController();
  await assert.rejects(service.generateVideo({ ...request, signal: controller.signal, onProgressUpdate(pct) {
    assert.equal(pct, 45);
    controller.abort();
  } }), { name: 'AbortError' });
  assert.deepEqual(calls, Array(3).fill([catalog, audioCatalog, create, poll]).flat());
});

test('Lingke canvas run saves a video in an isolated project', async t => {
  const { service, root, bodies } = await setup(t);
  await service.upsertProvider({ id: 'lingke', apiKey: key });
  const store = new ProjectStore(path.join(root, 'projects'));
  const { project, canvas } = await store.createProject({ name: 'Lingke test' });
  const target = await store.addNode(project.id, canvas.id, { type: 'video', data: { ...request, mode: 'text-to-video' } });
  await new WorkflowExecutor(store, createWorkflowProviderAdapter(service)).runNode(project.id, canvas.id, target.node.id);
  assert.equal(bodies[0].params.resolution, '768P');
  const saved = await store.getCanvas(project.id, canvas.id);
  const data = saved.nodes.find(n => n.id === target.node.id)!.data;
  assert.equal(data.status, 'completed');
  assert.equal(data.resolution, '768p');
  assert.match(data.outputAssets![0].relativePath, /\.mp4$/);
});
