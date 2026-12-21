import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { LINGKE_AUDIO_GENERATION_MODEL, LINGKE_AUDIO_SEPARATION_MODEL, LINGKE_H3, LINGKE_MODEL_PREFIX, LINGKE_URL, lingkeModel, lingkeModes, lingkeRatios, lingkeResolutions } from '../../shared/lingke.ts';
import { normalizeVideoMode } from '../../shared/node-validation.ts';
import { resolveMediaBinaries, validateMp4Buffer } from '../media/ffmpeg.ts';
import { resolvePublicUrl } from '../remake/url-ingest.ts';
import { compatibleFetch } from './compatible.ts';
import { toAtlasMediaInput } from './atlascloud.ts';
import { downloadMediaOutput } from './atlascloud.ts';
import type { AudioGenerationRequest, VideoGenerationRequest } from './store.ts';

// https://lingkeai.vip/apidoc#model/minimax-h3 — Media service Media API, not the MiniMax direct endpoint.
type ApiResult = {
  code?: number;
  data?: { task_id?: string | number };
  models?: Array<{
    name: string;
    display_name?: string;
    type?: string;
    tags?: string[];
    description?: string;
    available_for_this_key?: boolean;
  }>;
  is_final?: boolean;
  state?: string;
  task_id?: number | string;
  progress?: number | string;
  result_url?: string;
  result_urls?: string[];
  result_type?: string;
  error_code?: string;
};

const MODEL_CATALOG_TTL_MS = 5 * 60_000;
const modelCatalogCache = new Map<string, { fetchedAt: number; models: ReturnType<typeof lingkeModel>[] }>();

class LingkeError extends Error {
  readonly retryable: boolean;
  constructor(publicStatus: number, code?: string) {
    const reason = code && ['content_policy_violation', 'invalid_request', 'insufficient_balance', 'quota_exceeded',
      'key_config_error', 'channel_unavailable', 'upstream_error', 'server_error', 'channel_not_configured'].includes(code)
      ? code
      : publicStatus === 401 ? 'invalid_api_key'
        : publicStatus === 403 ? 'generation_permission_denied'
          : publicStatus === 402 ? 'insufficient_balance'
            : '';
    const detail = publicStatus === 403
      ? '; check generation access for this key, the model channel, and the proxy exit IP'
      : publicStatus === 401
        ? '; check that the API key is valid'
        : '';
    super('Media service (' + publicStatus + (reason ? ' ' + reason : '') + ')' + detail);
    this.retryable = publicStatus === 429 || publicStatus >= 500;
  }
}

async function request(path: string, key: string, signal: AbortSignal, body?: string): Promise<ApiResult> {
  const response = await compatibleFetch(LINGKE_URL + path, {
    method: body ? 'POST' : 'GET', redirect: 'error',
    headers: { Authorization: 'Bearer ' + key, Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
    body, signal: AbortSignal.any([signal, AbortSignal.timeout(body ? 90_000 : 15_000)]),
  });
  // Do not propagate remote messages, prompts, URLs or credential fragments to job logs.
  const json: ApiResult | null = await response.json().catch(() => {
    signal.throwIfAborted();
    throw new LingkeError(response.ok ? 502 : response.status);
  });
  if (!response.ok || !json || (json.code !== undefined && json.code !== 200)) {
    throw new LingkeError(response.ok ? Number(json?.code) || 502 : response.status, json?.error_code);
  }
  return json;
}

export async function listLingkeModels(
  key: string,
  signal = AbortSignal.timeout(15_000),
  forceRefresh = false,
  modality?: 'video' | 'audio',
) {
  const cacheKey = createHash('sha256').update(key).digest('hex');
  const cached = modelCatalogCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < MODEL_CATALOG_TTL_MS) {
    return cached.models.filter(model => !modality || model.modality === modality).map(model => ({ ...model }));
  }
  const catalogs = await Promise.allSettled((['video', 'audio'] as const).map(async type => ({
    type,
    data: await request(`/v1/skills/models?type=${type}`, key, signal),
  })));
  const successful = catalogs.filter((result): result is PromiseFulfilledResult<{ type: 'video' | 'audio'; data: ApiResult }> => result.status === 'fulfilled');
  if (!successful.length) throw (catalogs[0] as PromiseRejectedResult).reason;
  const models = successful.flatMap(({ value: { type, data } }) => (data.models ?? [])
    .filter(model => typeof model.name === 'string' && model.name.trim() && model.available_for_this_key !== false)
    .map(model => lingkeModel(model.name.trim(), {
      modality: type,
      ...(model.display_name ? { displayName: model.display_name } : {}),
      ...(model.description ? { description: model.description } : {}),
      ...(model.tags?.length ? { tags: model.tags } : {}),
      available: true,
    })));
  if (models.length === 0) {
    throw new Error('Media service returned no media models for this API key.');
  }
  modelCatalogCache.set(cacheKey, { fetchedAt: Date.now(), models });
  return models.filter(model => !modality || model.modality === modality).map(model => ({ ...model }));
}

export async function checkLingkeModel(
  key: string,
  modelName: string,
  signal = AbortSignal.timeout(15_000),
  modality: 'video' | 'audio' = 'video',
) {
  const models = await listLingkeModels(key, signal, true, modality);
  const selected = models.find(model => model.id === `${LINGKE_MODEL_PREFIX}${modelName}`);
  if (!selected || selected.available === false) {
    throw new Error(`Media service: this ${modality} model is not enabled for the API key.`);
  }
}

export async function checkLingkeKey(key: string, signal = AbortSignal.timeout(15_000)) {
  await checkLingkeModel(key, LINGKE_H3.slice(LINGKE_MODEL_PREFIX.length), signal);
}

function bufferMime(bytes: Buffer, audio: boolean) {
  const tag = bytes.toString('ascii', 0, 4);
  if (audio) return tag === 'RIFF' ? 'audio/wav' : bytes.toString('ascii', 4, 8) === 'ftyp' ? 'audio/mp4' : 'audio/mpeg';
  return bytes[0] === 0xff ? 'image/jpeg' : tag === 'RIFF' ? 'image/webp' : 'image/png';
}

async function buildRequest(req: VideoGenerationRequest, modelName: string) {
  const prompt = req.prompt.trim();
  if (!prompt || [...prompt].length > 7000) throw new Error('MiniMax H3 requires a prompt of 1–7000 characters.');
  const duration = req.duration ?? 5;
  if (!Number.isInteger(duration) || duration < 4 || duration > 15) throw new Error('MiniMax H3 duration must be 4–15 seconds.');
  const resolution = lingkeResolutions.find(r => r.toLowerCase() === (req.resolution || '768p').toLowerCase().replace(/^720p$/, '768p'));
  if (!resolution) throw new Error('MiniMax H3 supports 768P, 1080P, 2K and 4K.');
  const ratio = req.aspectRatio || 'auto';
  if (!lingkeRatios.includes(ratio)) throw new Error('Unsupported MiniMax H3 aspect ratio.');
  const refs = (req.referenceImages ?? []).filter(ref => ref !== req.image && ref !== req.lastImage);
  const useRefs = Boolean(refs.length || req.video || req.audio);
  const mode = req.mode ? normalizeVideoMode(req.mode, req.model) : useRefs ? 'reference-to-video' :
    req.lastImage ? 'first-last-frame' : req.image ? 'image-to-video' : 'text-to-video';
  if (!lingkeModes.includes(mode) || refs.length > 9 || (useRefs && (req.image || req.lastImage)) ||
      (mode === 'reference-to-video') !== useRefs || (mode === 'first-last-frame') !== Boolean(req.lastImage) ||
      (mode === 'image-to-video' || mode === 'first-last-frame') !== Boolean(req.image)) {
    throw new Error('MiniMax H3: choose text only, first frame, first + last frames, or up to 9 references without frames.');
  }
  let total = 0;
  async function media(input: string | Buffer, audio = false) {
    const src = await toAtlasMediaInput(input, Buffer.isBuffer(input) ? bufferMime(input, audio) : undefined);
    if (/^https?:\/\//i.test(src)) return src;
    const comma = src.indexOf(',');
    const type = src.slice(0, comma).toLowerCase();
    if (!(audio ? /^data:audio\/(mpeg|mp3|wav|mp4|m4a|x-m4a);base64$/ : /^data:image\/(png|jpe?g|webp);base64$/).test(type)) {
      throw new Error('MiniMax H3 supports JPG/PNG/WebP images and WAV/MP3/M4A audio.');
    }
    const bytes = Buffer.byteLength(src.slice(comma + 1), 'base64');
    total += bytes;
    if (bytes > 10 * 1024 ** 2 || total > 30 * 1024 ** 2) throw new Error('Media service inline media limit: 10 MB each, 30 MB total.');
    return src;
  }
  const params: Record<string, unknown> = {
    mode: useRefs ? 'cankaosheng' : 'shouweizhen', duration: String(duration), resolution: resolution.toUpperCase(),
    ...(!req.image && { aspect_ratio: ratio === 'auto' ? 'adaptive' : ratio }),
  };
  Object.assign(params, req.extraParams ?? {});
  if (req.image) params.images = [await media(req.image), ...(req.lastImage ? [await media(req.lastImage)] : [])];
  if (refs.length) {
    const images = [];
    for (const ref of refs) images.push(await media(ref));
    params.image_url = images;
  }
  if (req.audio) params.audio_url = [await media(req.audio, true)];
  if (req.video) {
    if (typeof req.video !== 'string' || !/^https?:\/\//i.test(req.video)) {
      throw new Error('MiniMax H3 video references require a public URL. Local video files cannot be sent inline.');
    }
    params.video_url = [(await resolvePublicUrl(req.video)).url.href];
  }
  return { body: JSON.stringify({ model: modelName, prompt, params }), spec: { durationSec: duration, resolution } };
}

async function download(raw: string, signal: AbortSignal) {
  const { url } = await resolvePublicUrl(raw);
  if (url.protocol !== 'https:') throw new Error('Expected an HTTPS video URL.');
  // The output may be on a different CDN. Never include the API Authorization header.
  const response = await compatibleFetch(url.href, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
  if (!response.ok || !response.body) throw new Error('Could not download the generated video.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 500 * 1024 ** 2) throw new Error('Media service video exceeds 500 MB.');
    chunks.push(Buffer.from(chunk));
  }
  const buffer = Buffer.concat(chunks);
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('FFmpeg is required for MiniMax H3.');
  await validateMp4Buffer(buffer, ffmpeg, signal);
  return { buffer, mimeType: 'video/mp4' };
}

export async function generateLingkeVideo(
  req: VideoGenerationRequest,
  key: string,
  tasks: Map<string, Promise<string>>,
  modelName = LINGKE_H3.slice(LINGKE_MODEL_PREFIX.length),
) {
  const timeout = AbortSignal.timeout(20 * 60_000);
  const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
  const { body, spec } = await buildRequest(req, modelName);
  const hash = req.idempotencyKey && createHash('sha256').update(JSON.stringify([key, req.idempotencyKey, body])).digest('hex');
  async function submit() {
    await checkLingkeModel(key, modelName, signal);
    signal.throwIfAborted();
    await req.beforeDispatch?.(undefined, spec);
    const created = await request('/v1/media/generate', key, signal, body);
    const id = String(created.data?.task_id ?? '');
    if (!/^\d{1,30}$/.test(id)) throw new Error('Media service did not return a task ID. Check task history before retrying.');
    return id;
  }
  // A failed poll/download must never submit the same paid task again on an in-process retry.
  let pending = hash ? tasks.get(hash) : undefined;
  if (!pending) {
    pending = submit();
    if (hash) {
      tasks.set(hash, pending);
      const forget = () => { if (tasks.get(hash) === pending) tasks.delete(hash); };
      setTimeout(forget, 2 * 3600_000).unref();
      void pending.catch(forget);
    }
  }
  const id = await pending;
  let failures = 0;
  try {
    for (;;) {
      let task: ApiResult;
      try {
        task = await request('/v1/skills/task-status?task_id=' + id, key, signal);
        failures = 0;
      } catch (error) {
        if (signal.aborted || ++failures > 3 || (error instanceof LingkeError && !error.retryable)) throw error;
        await delay(5000 * failures, undefined, { signal });
        continue;
      }
      if (task.task_id != null && String(task.task_id) !== id) throw new Error('Mismatched Media service task ID.');
      if (task.is_final === true) {
        if (task.state !== 'success' || !task.result_url || (task.result_type && task.result_type !== 'video')) {
          const error = new LingkeError(422, task.error_code);
          req.onTerminalError?.(error);
          throw error;
        }
        return { predictionId: id, outputs: [await download(task.result_url, signal)] };
      }
      if (task.is_final !== false) throw new Error('Invalid Media service task status.');
      const progress = parseInt(String(task.progress), 10);
      if (Number.isFinite(progress)) req.onProgressUpdate?.(Math.min(99, Math.max(1, progress)), id);
      else await req.onProgress?.(id);
      await delay(5000, undefined, { signal });
    }
  } catch (error) {
    signal.throwIfAborted();
    const detail = error instanceof LingkeError ? error.message : 'Check task history before retrying.';
    throw new Error('Media service task ' + id + ': ' + detail, { cause: error });
  }
}

export async function generateLingkeAudio(
  req: AudioGenerationRequest,
  key: string,
  modelName: string,
) {
  const timeout = AbortSignal.timeout(20 * 60_000);
  const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
  const params: Record<string, unknown> = modelName === LINGKE_AUDIO_SEPARATION_MODEL || modelName === LINGKE_AUDIO_GENERATION_MODEL
    ? {}
    : { ...req.extraParams };
  if (modelName === LINGKE_AUDIO_SEPARATION_MODEL) {
    if (req.audioInputs?.length !== 1) {
      throw new Error('Media service audio separation requires exactly one attached or connected audio file.');
    }
    const audioUrl = await toAtlasMediaInput(req.audioInputs[0]);
    if (!/^data:audio\/(?:mpeg|mp3|wav|x-wav);base64,/i.test(audioUrl) && !/^https?:\/\//i.test(audioUrl)) {
      throw new Error('Media service audio separation accepts WAV or MP3 input.');
    }
    params.audio_url = audioUrl;
    for (const name of ['output_format', 'sample_rate', 'merge_video'] as const) {
      if (req.extraParams?.[name] !== undefined) params[name] = req.extraParams[name];
    }
    // This model accepts only its declared audio separation fields; generic
    // duration and voice_id fields cause an upstream 400.
  } else if (modelName === LINGKE_AUDIO_GENERATION_MODEL) {
    params.output_format = req.extraParams?.output_format ?? 'wav';
    for (const name of ['speech_rate', 'loudness_rate', 'pitch_rate', 'sample_rate'] as const) {
      if (req.extraParams?.[name] !== undefined) params[name] = req.extraParams[name];
    }
  } else {
    if (req.voice?.trim()) params.voice_id = req.voice.trim();
    if (req.duration !== undefined) params.duration = req.duration;
  }
  const body = JSON.stringify({ model: modelName, prompt: req.prompt.trim(), params });
  if (!req.prompt.trim()) throw new Error('Media service audio generation requires a prompt.');
  await checkLingkeModel(key, modelName, signal, 'audio');
  await req.beforeDispatch?.();
  const created = await request('/v1/media/generate', key, signal, body);
  const id = String(created.data?.task_id ?? '');
  if (!/^\d{1,30}$/.test(id)) throw new Error('Media service did not return an audio task ID.');
  let failures = 0;
  for (;;) {
    let task: ApiResult;
    try {
      task = await request('/v1/skills/task-status?task_id=' + id, key, signal);
      failures = 0;
    } catch (error) {
      if (signal.aborted || ++failures > 3 || (error instanceof LingkeError && !error.retryable)) throw error;
      await delay(5000 * failures, undefined, { signal });
      continue;
    }
    if (task.task_id != null && String(task.task_id) !== id) throw new Error('Mismatched Media service audio task ID.');
    if (task.is_final === true) {
      const resultUrls = (task.result_urls?.length ? task.result_urls : task.result_url ? [task.result_url] : []);
      if (task.state !== 'success' || !resultUrls.length || (task.result_type && task.result_type !== 'audio')) {
        const error = new LingkeError(422, task.error_code);
        throw new Error('Media service audio task ' + id + ': ' + error.message, { cause: error });
      }
      const outputs = await Promise.all(resultUrls.map(async raw => {
        const { url } = await resolvePublicUrl(raw);
        const output = await downloadMediaOutput(url.href, { signal });
        if (!output.mimeType.startsWith('audio/')) throw new Error('Media service returned a non-audio result.');
        return output;
      }));
      return { predictionId: id, outputs };
    }
    if (task.is_final !== false) throw new Error('Invalid Media service audio task status.');
    const progress = parseInt(String(task.progress), 10);
    if (Number.isFinite(progress)) await req.onProgress?.(`${Math.min(99, Math.max(1, progress))}%`);
    await delay(5000, undefined, { signal });
  }
}
