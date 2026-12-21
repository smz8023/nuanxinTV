import { currentGeneration } from '../generation-tracking.ts';
import { dispatcher, initializeCompatibleProxy, proxyOptions } from './compatible-proxy.ts';
import type { CatalogQuery } from './catalog-query.ts';
import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { appendTextPath } from './text-url.ts';
import { resolveMediaBinaries, validateMp4Buffer } from '../media/ffmpeg.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import { readErrorBody } from './error-body.ts';
import { isArkProvider, isArkVideoModel } from '../../shared/compatible-provider.ts';
import { arkImageFeatures, compatibleImageSpec } from '../../shared/ark-image.ts';
import type { ModelDescriptor, ProviderTestResult } from '../../shared/types.ts';
import { buildProviderConnectionFailure } from '../../shared/provider-errors.ts';
import { normalizeVideoMode } from '../../shared/node-validation.ts';
import type { AtlasTextResponse, ChatMessage, ChatToolCall, ChatToolDefinition } from './atlascloud.ts';
import { downloadMediaOutput, toAtlasMediaInput } from './atlascloud.ts';
import type { ImageGenerationRequest, VideoGenerationRequest } from './store.ts';
export { configureCompatibleProxy } from './compatible-proxy.ts';

function cleanBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('OpenAI-compatible baseUrl is required');
  return trimmed;
}

function compatHeaders(apiKey?: string, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'OpenTV/1.0',
    ...extra,
  };
  if (apiKey?.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

export async function compatibleFetch(url: string | URL, init: RequestInit): Promise<Response> {
  if (!proxyOptions) return fetch(url, init);
  if (!dispatcher) initializeCompatibleProxy((await import('undici')).default);
  const options = dispatcher ? { ...init, dispatcher } : init;
  return fetch(url, options);
}

function requestCompatibleApi(
  opts: { baseUrl: string; apiKey?: string; signal?: AbortSignal },
  endpoint: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  const timeout = AbortSignal.timeout(endpoint === '/models' ? 10_000 : 60_000);
  return compatibleFetch(`${cleanBaseUrl(opts.baseUrl)}${endpoint}`, {
    method: body ? 'POST' : 'GET',
    headers: compatHeaders(opts.apiKey, body ? { 'Content-Type': 'application/json' } : { Accept: 'application/json' }),
    body: body ? JSON.stringify(body) : undefined,
    redirect: endpoint === '/models' ? 'follow' : 'error',
    signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
  });
}

type CatalogRequest = {
  providerId?: string;
  baseUrl: string;
  apiKey?: string;
  signal?: AbortSignal;
  retry?: CatalogQuery['retry'];
  forceRefresh?: boolean;
  preview?: boolean;
};

const retryDelays = [5000, 10_000, 20_000, 40_000, 80_000];

type CatalogResponse = { status: number; ok: boolean; data?: Array<{ id?: string }> };
type CatalogFlight = { waiters: number; request: Promise<CatalogResponse>; controller: AbortController; previewOnly: boolean; manual: boolean };
const pending = new Map<string, CatalogFlight>();
const failures = new Map<string, { count: number; retryAt: number }>();

function catalogKey(opts: CatalogRequest) {
  const hash = createHash('sha256').update(JSON.stringify([cleanBaseUrl(opts.baseUrl), opts.apiKey])).digest('hex');
  return (opts.providerId ?? '') + ':' + hash;
}

function readCatalog(key: string, opts: CatalogRequest): CatalogFlight | undefined {
  const active = pending.get(key);
  const manual = opts.forceRefresh === true && opts.retry === 'manual';
  // No timer: only a new foreground lookup can spend a retry.
  const failure = failures.get(key);
  if (failure && !opts.preview && (!active || active.previewOnly) &&
    (opts.retry === 'background' || (!manual && Date.now() < failure.retryAt))) {
    return undefined;
  }
  if (active) {
    active.previewOnly &&= !!opts.preview;
    active.manual ||= manual;
    return active;
  }
  // The shared fetch owns its timeout. Cancelling a waiter cannot abort
  // the request for another caller or count as a provider outage.
  let success = false;
  const controller = new AbortController();
  const request = requestCompatibleApi({ ...opts, signal: controller.signal }, '/models').then(async res => {
    const json = res.ok ? await res.json().catch(() => null) : null;
    const data = Array.isArray(json?.data) ? json.data : undefined;
    controller.signal.throwIfAborted();
    success = !!data;
    return { status: res.status, ok: res.ok, data };
  }).finally(() => {
    // A configuration save may already have replaced this request.
    if (pending.get(key) !== flight) return;
    pending.delete(key);
    if (success) failures.delete(key);
    else if (!flight.previewOnly) {
      // A later successful probe clears backoff without supplying a cached list.
      for (const cached of compatibleModelsCache.keys()) {
        if (cached.startsWith(key + ':')) compatibleModelsCache.delete(cached);
      }
      const count = flight.manual ? 1 : (failure?.count ?? 0) + 1;
      failures.set(key, { count, retryAt: Date.now() + (retryDelays[count - 1] ?? Infinity) });
    }
  });
  const flight: CatalogFlight = { waiters: 0, request, controller, previewOnly: !!opts.preview, manual };
  pending.set(key, flight);
  return flight;
}

async function catalogResponse(opts: CatalogRequest): Promise<CatalogResponse> {
  const { signal } = opts;
  signal?.throwIfAborted();
  const key = catalogKey(opts);
  const flight = readCatalog(key, opts);
  if (!flight) return { status: 0, ok: false };
  flight.waiters++;
  if (!signal) return flight.request;
  const cancelled = Promise.withResolvers<never>();
  const abort = () => {
    if (--flight.waiters === 0 && pending.get(key) === flight) {
      pending.delete(key);
      flight.controller.abort();
    }
    cancelled.reject(signal.reason);
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([flight.request, cancelled.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function testCompatibleConnection(opts: CatalogRequest): Promise<ProviderTestResult> {
  const startedAt = Date.now();
  try {
    const res = await catalogResponse({ ...opts, preview: true });
    if (!res.ok) {
      return {
        ok: false,
        message: `Endpoint returned HTTP ${res.status}`,
        latencyMs: Date.now() - startedAt,
      };
    }
    const count = res.data?.length;
    return {
      ok: true,
      message: count !== undefined ? `Connected (${count} models listed)` : 'Connected to OpenAI-compatible endpoint',
      ...(count !== undefined ? { modelCount: count } : {}),
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return buildProviderConnectionFailure(error, {
      providerKind: 'openai-compatible',
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      latencyMs: Date.now() - startedAt,
    });
  }
}

const COMPATIBLE_MODELS_TTL_MS = 60_000;
const compatibleModelsCache = new Map<string, { fetchedAt: number; models: ModelDescriptor[] }>();

export function resetCompatibleFailures(providerId: string): void {
  const matches = (key: string) => key.slice(0, key.lastIndexOf(':')) === providerId;
  for (const key of failures.keys()) if (matches(key)) failures.delete(key);
  for (const [key, flight] of pending) {
    if (!matches(key)) continue;
    pending.delete(key);
    flight.controller.abort();
  }
}

export function clearCompatibleModelsCache(providerId?: string): void {
  if (!providerId) {
    compatibleModelsCache.clear();
    return;
  }
  for (const key of compatibleModelsCache.keys()) {
    if (key.startsWith(`${providerId}:`)) compatibleModelsCache.delete(key);
  }
}

function arkVideoModes(model: string): string[] {
  if (/-t2v-/i.test(model)) return ['text-to-video'];
  const modes = ['image-to-video'];
  if (!/-i2v-/i.test(model)) modes.push('text-to-video');
  if (!/-1-0-pro/i.test(model)) modes.push('first-last-frame');
  if (!/-1-[05]-/.test(model) || /-1-0-lite-i2v-/i.test(model)) modes.push('reference-to-video');
  return modes;
}

function arkVideoFeatures(model: string, custom?: ModelDescriptor) {
  const modes = custom?.supportedModes?.length ? custom.supportedModes : arkVideoModes(model);
  return {
    supportedModes: modes,
    supportsFirstLastFrame: custom?.supportsFirstLastFrame ?? modes.includes('first-last-frame'),
    supportsReferenceImages: custom?.supportsReferenceImages ?? modes.includes('reference-to-video'),
    supportsAudioOutput: custom?.supportsAudioOutput ?? !model.includes('-1-0-'),
    capabilities: {
      aspectRatios: ['adaptive', '16:9', '9:16', '1:1', '4:3', '3:4'],
      ...(/-(flash|fast|mini)-/i.test(model) && { resolutions: ['480p', '720p'] }),
      ...custom?.capabilities,
    },
  };
}

const standardVoices = ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer'];
const miniVoices = [...standardVoices, 'ballad', 'verse', 'marin', 'cedar'];
const nonSpeech = /whisper|transcrib|transcription|recognition|(?:^|[-_/])(?:asr|stt|realtime)(?:[-_/]|$)|seed-audio|gpt-(?:4o-)?audio/i;

export function flow2ApiModality(model: string): 'image' | 'video' | undefined {
  const id = model.trim().toLowerCase();
  if (/^(?:veo[-_]3[._]1(?:[-_]|$)|omni[-_]1[._]2[-_]flash(?:[-_]|$))/.test(id)) return 'video';
  if (/^(?:nano[-_/]?banana|gemini.*(?:image|imagen)|(?:image|imagen).*gemini|imagen(?:[-_.]|$)|gemini-flow-(?:svg|layers|segments)(?:$|[-_.]))/.test(id)) return 'image';
  return undefined;
}

export function isFlow2ApiVideoModel(model: string): boolean {
  return flow2ApiModality(model) === 'video';
}

function isOpenAiGptImageModel(model: string): boolean {
  return /^gpt-(?:image|img)-\d/i.test(model.trim());
}

function openAiGptImageFeatures() {
  const supportedModes = ['text-to-image', 'image-to-image'];
  return {
    supportedModes,
    categories: supportedModes.map((mode) => mode.toUpperCase()),
    supportsReferenceImages: true,
  };
}

function flow2ApiVideoFeatures(id: string) {
  const lower = id.toLowerCase();
  const modes = /(?:^|[-_])extend(?:$|[-_])/.test(lower) ? ['video-extend']
    : /(?:^|[-_])r2v(?:$|[-_])/.test(lower) ? ['reference-to-video']
      : /(?:^|[-_])i2v(?:$|[-_])/.test(lower) ? ['image-to-video', 'first-last-frame']
        : lower.startsWith('omni-') ? ['text-to-video', 'image-to-video', 'reference-to-video']
          : ['text-to-video'];
  return {
    supportedModes: modes,
    supportsFirstLastFrame: modes.includes('first-last-frame'),
    supportsReferenceImages: modes.includes('reference-to-video'),
    supportsAudioOutput: true,
  };
}

function flow2ApiImageFeatures(id: string) {
  const lower = id.toLowerCase();
  const modes = /gemini-flow-(?:layers|segments)/.test(lower) ? ['image-to-image']
    : /gemini-flow-svg/.test(lower) ? ['text-to-image']
      : ['text-to-image', 'image-to-image'];
  return {
    supportedModes: modes,
    categories: modes.map((mode) => mode.toUpperCase()),
    supportsReferenceImages: modes.includes('image-to-image'),
  };
}

function speechFeatures(id: string, ark: boolean, custom?: ModelDescriptor): Partial<ModelDescriptor> {
  const voices = /^tts-1(?:-hd)?$/.test(id) ? standardVoices
    : /^gpt-4o-mini-tts(?:-2025-12-15)?$/.test(id) ? miniVoices : undefined;
  const declared = custom?.categories.includes('TEXT-TO-SPEECH') || custom?.supportedModes?.includes('text-to-speech');
  if (ark || nonSpeech.test(id) || (!voices && !declared)) {
    const reason = 'No compatible TTS endpoint. 此模型不支持当前渠道的语音合成（TTS），请选择可用模型。';
    return { available: false, categories: [], supportedModes: [], disabledReason: reason, unavailableReason: reason };
  }
  return {
    categories: ['TEXT-TO-SPEECH'], supportedModes: ['text-to-speech'],
    ...(voices && !custom?.capabilities?.voices?.length && !custom?.capabilities?.defaultVoice && {
      capabilities: { ...custom?.capabilities, voices: [...voices], defaultVoice: 'alloy' },
    }),
  };
}

export async function listCompatibleModels(opts: CatalogRequest & {
  providerId: string;
  customModels?: ModelDescriptor[];
  onCatalogFailure?: (error?: unknown, retryAt?: () => number) => void;
}): Promise<ModelDescriptor[]> {
  const customSig = (opts.customModels ?? []).map((m) => m.id).join(',');
  const key = catalogKey(opts);
  // A probe can restore discovery before an aggregate cache entry expires.
  const retryAt = () => failures.get(key)?.retryAt ?? 0;
  const cacheKey = key + ':' + customSig;
  const now = Date.now();
  const useCache = !opts.preview && !opts.forceRefresh && !opts.signal;
  const cached = compatibleModelsCache.get(cacheKey);
  if (useCache && cached && !failures.has(key) && now - cached.fetchedAt < COMPATIBLE_MODELS_TTL_MS) {
    return cached.models;
  }
  const results = new Map<string, ModelDescriptor>();
  const ark = isArkProvider(opts.providerId, opts.baseUrl);
  for (const custom of opts.customModels ?? []) {
    results.set(custom.id, {
      ...custom,
      ...(ark && custom.modality === 'image' && arkImageFeatures(custom.id, custom)),
      ...(custom.modality === 'audio' && speechFeatures(custom.id, ark, custom)),
      ...(custom.modality === 'video' && isArkVideoModel(opts.providerId, opts.baseUrl, custom.id) &&
        arkVideoFeatures(custom.id, custom)),
      providerId: opts.providerId,
      providerKind: 'openai-compatible',
    });
  }

  try {
    const { data } = await catalogResponse(opts);
    if (!data) {
      opts.onCatalogFailure?.(undefined, retryAt);
      return [...results.values()];
    }
    for (const row of data) {
      const id = typeof row?.id === 'string' ? row.id.trim() : '';
      if (!id || results.has(id)) continue;
      const lower = id.toLowerCase();
      const arkVideo = isArkVideoModel(opts.providerId, opts.baseUrl, id);
      const flowModality = flow2ApiModality(id);
      const gptImage = isOpenAiGptImageModel(id);
      const video = arkVideo ? arkVideoFeatures(id) : flowModality === 'video' ? flow2ApiVideoFeatures(id) : undefined;
      const image = flowModality === 'image' || gptImage || /dall-e|flux|sdxl|(?:^|\/)seedream(?:[-.]|$)/.test(lower);
      const modality = video ? 'video' : image || /dall-e|flux|sdxl|gpt-image|(?:^|\/)seedream(?:[-.]|$)/.test(lower)
        ? 'image'
        : /tts|speech|audio/.test(lower) || nonSpeech.test(id)
        ? 'audio'
          : 'text';
      const imageFeatures = flowModality === 'image' ? flow2ApiImageFeatures(id)
        : gptImage ? openAiGptImageFeatures() : undefined;
      results.set(id, {
        id,
        name: id,
        displayName: id,
        providerId: opts.providerId,
        providerKind: 'openai-compatible',
        modality,
        categories: video?.supportedModes.map((mode) => mode.toUpperCase()) ?? imageFeatures?.categories ??
          [modality === 'image' ? 'TEXT-TO-IMAGE' : 'LLM'],
        ...(modality === 'audio' && speechFeatures(id, ark)),
        ...(ark && modality === 'image' && arkImageFeatures(id)),
        ...imageFeatures,
        ...video,
        costTier: 'standard',
      });
    }
    const list = [...results.values()];
    if (!opts.preview) compatibleModelsCache.set(cacheKey, { fetchedAt: Date.now(), models: list });
    return list;
  } catch (error) {
    opts.onCatalogFailure?.(error, retryAt);
    return [...results.values()];
  }
}

export interface CompatibleTextOptions {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  conversationKey?: string;
  model: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  responseFormat?: { type: 'json_object' | 'text' };
  onDelta?: (delta: string) => void | Promise<void>;
  onReasoningDelta?: (delta: string) => void | Promise<void>;
  signal?: AbortSignal;
  redirect?: RequestRedirect;
  httpError?: (status: number | undefined, body: unknown) => Error;
}

function parseCompatibleUsage(raw: unknown): AtlasTextResponse['usage'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown): number | undefined => {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
    if (typeof v === 'string' && v.trim()) {
      const n = Number(v.trim());
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return undefined;
  };
  const promptTokens = num(u.prompt_tokens) ?? num(u.input_tokens);
  const completionTokens = num(u.completion_tokens) ?? num(u.output_tokens);
  const totalTokens =
    num(u.total_tokens) ??
    (promptTokens !== undefined || completionTokens !== undefined
      ? (promptTokens ?? 0) + (completionTokens ?? 0)
      : undefined);
  const costUsd = num(u.cost_usd) ?? num(u.costUsd) ?? num(u.total_cost) ?? num(u.cost);
  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

export function applyOpenCodeSession(url: URL, headers: Headers, conversationKey?: string) {
  const isOpenCodeGo = url.href === 'https://opencode.ai/inference/go/openai/v1/chat/completions';
  if (isOpenCodeGo) {
    const sessionId = conversationKey
      ? createHash('sha256').update(conversationKey).digest('hex')
      : randomUUID();
    headers.set('x-opencode-session', sessionId);
  } else {
    headers.delete('x-opencode-session');
  }
  return isOpenCodeGo;
}

export function generateByokText(opts: CompatibleTextOptions) {
  return generateCompatibleText(opts, compatibleFetch);
}

// Official Link shares the wire format, but keeps the native fetch transport.
export async function generateCompatibleText(opts: CompatibleTextOptions, request: typeof compatibleFetch = fetch): Promise<AtlasTextResponse> {
  const useStream = Boolean(opts.stream || opts.onDelta);
  const url = appendTextPath(new URL(opts.baseUrl), 'chat/completions');
  const headers = new Headers(compatHeaders(opts.apiKey, {
    'Content-Type': 'application/json',
    ...opts.headers,
  }));
  const isOpenCodeGo = applyOpenCodeSession(url, headers, opts.conversationKey);

  const response = await request(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: opts.model,
      messages: opts.messages,
      stream: useStream,
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
      ...(opts.responseFormat ? { response_format: opts.responseFormat } : {}),
      ...(opts.tools?.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
    }),
    redirect: isOpenCodeGo ? 'error' : opts.redirect,
    signal: opts.signal ?? AbortSignal.timeout(120_000),
  });

  currentGeneration()?.textResponse(response.status);
  if (!response.ok) {
    if (opts.httpError) throw opts.httpError(response.status, await readErrorBody(response));
    const errText = await response.text().catch(() => '');
    throw new Error(`Compatible chat failed (HTTP ${response.status}): ${errText.slice(0, 400)}`);
  }

  if (!useStream) {
    const json = (await response.json()) as any;
    if (json?.error != null && opts.httpError) throw opts.httpError(undefined, json);
    const choice = json?.choices?.[0];
    const reasoning = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? undefined;
    const usage = parseCompatibleUsage(json?.usage);
    return {
      content: choice?.message?.content ?? '',
      ...(reasoning ? { reasoning } : {}),
      toolCalls: Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [],
      finishReason: choice?.finish_reason,
      ...(usage ? { usage } : {}),
    };
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error('Compatible chat stream has no body');
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let finishReason: string | undefined;
  let usage: AtlasTextResponse['usage'] | undefined;
  const toolMap = new Map<number, ChatToolCall>();

  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    if (done && buffer) buffer += '\n';
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line || !line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (raw === '[DONE]') continue;
      let chunk: any;
      try {
        chunk = JSON.parse(raw);
      } catch {
        continue;
      }
      if (chunk?.error != null && opts.httpError) {
        void reader.cancel().catch(() => {});
        throw opts.httpError(undefined, chunk);
      }
      const chunkUsage = parseCompatibleUsage(chunk?.usage);
      if (chunkUsage) usage = chunkUsage;
      const choice = chunk?.choices?.[0];
      if (!choice) continue;
      if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
      const delta = choice.delta;
      if (!delta) continue;
      const reasoningPiece =
        typeof delta.reasoning_content === 'string' && delta.reasoning_content
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string' && delta.reasoning
            ? delta.reasoning
            : '';
      if (reasoningPiece) {
        reasoning += reasoningPiece;
        await opts.onReasoningDelta?.(reasoningPiece);
      }
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        await opts.onDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          let idx: number;
          if (typeof tc.index === 'number') {
            idx = tc.index;
          } else if (typeof tc.id === 'string' && tc.id) {
            const matched = [...toolMap.entries()].find(([, v]) => v.id === tc.id);
            idx = matched ? matched[0] : toolMap.size;
          } else {
            idx = Math.max(0, toolMap.size - 1);
          }
          const existing = toolMap.get(idx) ?? {
            id: tc.id || `call_${idx}`,
            type: 'function' as const,
            function: { name: '', arguments: '' },
          };
          if (typeof tc.id === 'string' && tc.id) existing.id = tc.id;
          if (typeof tc.function?.name === 'string' && tc.function.name) {
            if (existing.function.name !== tc.function.name) {
              existing.function.name += tc.function.name;
            }
          }
          if (typeof tc.function?.arguments === 'string') existing.function.arguments += tc.function.arguments;
          toolMap.set(idx, existing);
        }
      }
    }
    if (done) break;
  }

  return {
    content,
    ...(reasoning ? { reasoning } : {}),
    toolCalls: [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
    finishReason,
    ...(usage ? { usage } : {}),
  };
}

function compatibleErrorDetail(body: unknown, apiKey?: string) {
  const error = (body as ArkTask | null)?.error ?? body as ArkTask['error'];
  const message = typeof error === 'string' ? error :
    [error?.code, error?.message].filter(value => typeof value === 'string').join(' ');
  const safe = apiKey?.trim() ? message.replaceAll(apiKey.trim(), '***') : message;
  return safe.replace(/Bearer\s+\S+|https?:\/\/\S+|data:image\/\S+/gi, '***').slice(0, 400);
}

const maxImageBytes = 30 * 1024 * 1024;

function flow2ApiImageModelId(model: string, aspectRatio?: string, resolution?: string): string {
  const toolModel = /^gemini-flow-(?:svg|layers|segments)$/i.test(model);
  if (toolModel) return model;
  let id = /^nano[-_/]?banana-?3$/i.test(model) ? 'gemini-3.1-flash-image' : model;
  const ratios: Record<string, string> = {
    '1:1': 'square', '9:16': 'portrait', '16:9': 'landscape', '3:4': 'three-four', '4:3': 'four-three',
    '2:3': 'two-three', '3:2': 'three-two', '4:5': 'four-five', '5:4': 'five-four', '21:9': 'ultrawide',
    '1:4': 'one-four', '4:1': 'four-one', '1:8': 'one-eight', '8:1': 'eight-one',
  };
  const ratio = aspectRatio?.trim();
  if (ratio && ratios[ratio] && !/(?:^|-)(?:square|landscape|portrait|three-four|four-three|two-three|three-two|four-five|five-four|ultrawide|one-four|four-one|one-eight|eight-one)(?:-|$)/i.test(id)) {
    id += `-${ratios[ratio]}`;
  }
  const size = resolution?.trim().toLowerCase();
  if (size && ['2k', '4k', '8k'].includes(size) && !/(?:^|-)\d+k(?:-|$)/i.test(id)) id += `-${size}`;
  return id;
}

function flow2ApiVideoModelId(model: string, opts: Pick<VideoGenerationRequest, 'duration' | 'aspectRatio'>): string {
  if (/(?:^|-)\d+s-(?:landscape|portrait)(?:-360p)?$/i.test(model)) return model;
  const orientation = /^(?:9:16|portrait)$/i.test(opts.aspectRatio?.trim() ?? '') ? 'portrait' : 'landscape';
  const lower = model.toLowerCase();
  const extend = /(?:^|-)extend$/.test(lower);
  const omni = lower.startsWith('omni-');
  let seconds = Number.isFinite(opts.duration) ? Math.round(opts.duration!) : undefined;
  if (omni) {
    seconds = extend ? Math.max(3, Math.min(10, seconds ?? 8)) : Math.max(3, Math.min(15, seconds ?? 8));
  } else {
    const requested = seconds ?? 8;
    seconds = requested <= 4 ? 4 : requested <= 6 ? 6 : 8;
    if (extend) seconds = 8;
  }
  return `${model}-${seconds}s-${orientation}`;
}

async function flow2ApiCompletion(opts: {
  baseUrl: string;
  apiKey?: string;
  model: string;
  messages: Array<{ role: 'user'; content: string | Array<Record<string, unknown>> }>;
  video?: string;
  signal?: AbortSignal;
  timeoutMs: number;
}): Promise<string> {
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const response = await compatibleFetch(`${cleanBaseUrl(opts.baseUrl)}/chat/completions`, {
    method: 'POST',
    redirect: 'error',
    headers: compatHeaders(opts.apiKey, { 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
    body: JSON.stringify({
      model: opts.model,
      messages: opts.messages,
      ...(opts.video ? { video: opts.video } : {}),
      stream: true,
    }),
    signal,
  });
  if (!response.ok) {
    const body = response.headers.get('content-type')?.includes('json')
      ? await readErrorBody(response)
      : await response.text().catch(() => '');
    throw new Error(`Flow2API generation failed (HTTP ${response.status}): ${compatibleErrorDetail(body, opts.apiKey)}`);
  }
  if (!response.body) throw new Error('Flow2API returned an empty generation stream.');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let output = '';
  const consume = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let chunk: any;
    try { chunk = JSON.parse(data); } catch { return; }
    if (chunk?.error) {
      const message = typeof chunk.error === 'string' ? chunk.error : chunk.error.message ?? chunk.error.detail ?? 'Generation failed';
      const key = opts.apiKey?.trim();
      const safeMessage = key ? String(message).replaceAll(key, '***') : String(message);
      throw new Error(`Flow2API generation failed: ${safeMessage.slice(0, 400)}`);
    }
    const choice = chunk?.choices?.[0];
    const content = choice?.delta?.content ?? choice?.message?.content ?? chunk?.result ?? chunk?.url;
    if (typeof content === 'string') output += content;
    else if (Array.isArray(content)) {
      for (const part of content) if (typeof part?.text === 'string') output += part.text;
    }
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (done && buffer) buffer += '\n';
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        consume(line);
      }
      if (done) break;
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
  if (!output.trim()) throw new Error('Flow2API returned no generated media.');
  return output;
}

function flow2ApiMediaUrls(content: string, modality: 'image' | 'video'): string[] {
  const matches = modality === 'image'
    ? [...content.matchAll(/!\[[^\]]*\]\((https?:\/\/[^\s)]+|data:image\/[^\s)]+)\)/gi)]
    : [...content.matchAll(/<video\b[^>]*\bsrc=["']([^"']+)["']/gi)];
  const urls = matches.map((match) => match[1].trim()).filter(Boolean);
  if (urls.length) return [...new Set(urls)];
  const direct = /(?:^|\s)(https?:\/\/[^\s<>"']+|data:(?:image|video)\/[^\s<>"']+)/gi;
  const candidates = [...content.matchAll(direct)].map((match) => match[1].replace(/[),.;]+$/, ''));
  return [...new Set(candidates.filter((url) => modality === 'image'
    ? /^data:image\//i.test(url) || /\.(?:png|jpe?g|webp|gif|avif)(?:[?#]|$)/i.test(url)
    : /^data:video\//i.test(url) || /\.(?:mp4|webm|mov)(?:[?#]|$)/i.test(url)))];
}

async function generateFlow2ApiImage(opts: ImageGenerationRequest & {
  baseUrl: string; apiKey?: string; model: string;
}): Promise<Array<{ buffer: Buffer; mimeType: string }>> {
  const refs = opts.referenceImages ?? [];
  const mode = opts.mode === 'image-to-image' || refs.length ? 'image-to-image' : 'text-to-image';
  if (!flow2ApiImageFeatures(opts.model).supportedModes.includes(mode)) {
    throw new Error(`Flow2API image model ${opts.model} does not support ${mode}.`);
  }
  const prompt = [opts.prompt.trim(), opts.negativePrompt?.trim() ? `Avoid: ${opts.negativePrompt.trim()}` : ''].filter(Boolean).join('\n\n');
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }];
  for (const input of refs) {
    const url = await arkImageInput(input);
    content.push({ type: 'image_url', image_url: { url } });
  }
  const response = await flow2ApiCompletion({
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    model: flow2ApiImageModelId(opts.model, opts.aspectRatio, opts.resolution),
    messages: [{ role: 'user', content }],
    signal: opts.signal,
    timeoutMs: 3 * 60_000,
  });
  const urls = flow2ApiMediaUrls(response, 'image');
  if (!urls.length && /^gemini-flow-svg$/i.test(opts.model)) {
    const svg = response.match(/<svg\b[\s\S]*?<\/svg>/i)?.[0];
    if (svg) return [{ buffer: Buffer.from(svg), mimeType: 'image/svg+xml' }];
  }
  if (!urls.length) throw new Error('Flow2API response did not contain an image URL.');
  const outputs: Array<{ buffer: Buffer; mimeType: string }> = [];
  for (const url of urls.slice(0, 4)) {
    const output = await downloadMediaOutput(url, { signal: opts.signal });
    if (!output.mimeType.startsWith('image/')) throw new Error('Flow2API returned a non-image output.');
    outputs.push({ buffer: output.buffer, mimeType: output.mimeType });
  }
  return outputs;
}

async function generateOpenAiGptImageEdit(opts: ImageGenerationRequest & {
  baseUrl: string; apiKey?: string; model: string; size?: string; n?: number; referenceImages: Array<string | Buffer>;
}): Promise<Array<{ buffer: Buffer; mimeType: string }>> {
  if (!opts.referenceImages.length) throw new Error('GPT Image editing requires at least one reference image.');
  if (opts.referenceImages.length > 16) throw new Error('GPT Image editing accepts up to 16 reference images.');
  const form = new FormData();
  form.set('model', opts.model);
  form.set('prompt', opts.prompt);
  if (opts.n) form.set('n', String(opts.n));
  if (opts.size) form.set('size', opts.size);
  for (let index = 0; index < opts.referenceImages.length; index += 1) {
    const input = await arkImageInput(opts.referenceImages[index]);
    const image = input.startsWith('data:')
      ? (() => {
          const match = /^data:(image\/(?:png|jpeg|webp));base64,([a-z0-9+/]+=*)$/i.exec(input);
          if (!match) throw new Error('GPT Image edits accept PNG, JPEG, or WebP reference images.');
          return { mimeType: match[1].toLowerCase(), buffer: Buffer.from(match[2], 'base64') };
        })()
      : await downloadMediaOutput(input, { signal: opts.signal });
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType)) {
      throw new Error('GPT Image edits accept PNG, JPEG, or WebP reference images.');
    }
    const extension = image.mimeType === 'image/jpeg' ? 'jpg' : image.mimeType.slice('image/'.length);
    const blob = new Blob([new Uint8Array(image.buffer)], { type: image.mimeType });
    form.append('image[]', blob, `reference-${index + 1}.${extension}`);
  }
  const response = await compatibleFetch(`${cleanBaseUrl(opts.baseUrl)}/images/edits`, {
    method: 'POST',
    redirect: 'error',
    headers: compatHeaders(opts.apiKey, { Accept: 'application/json' }),
    body: form,
    signal: opts.signal ?? AbortSignal.timeout(180_000),
  });
  if (!response.ok) {
    const body = response.headers.get('content-type')?.includes('json')
      ? await readErrorBody(response)
      : await response.text().catch(() => '');
    throw new Error(`GPT Image edit failed (HTTP ${response.status}): ${compatibleErrorDetail(body, opts.apiKey)}`);
  }
  const json = await response.json() as { data?: Array<{ b64_json?: string; url?: string }> };
  const items = Array.isArray(json?.data) ? json.data : [];
  if (!items.length) throw new Error('GPT Image edit returned no images.');
  const outputs: Array<{ buffer: Buffer; mimeType: string }> = [];
  for (const item of items.slice(0, 4)) {
    if (typeof item.b64_json === 'string') {
      const buffer = Buffer.from(item.b64_json, 'base64');
      outputs.push({ buffer, mimeType: buffer[0] === 0xff && buffer[1] === 0xd8 ? 'image/jpeg' : 'image/png' });
    } else if (typeof item.url === 'string') {
      const downloaded = await downloadMediaOutput(item.url, { signal: opts.signal });
      outputs.push({ buffer: downloaded.buffer, mimeType: downloaded.mimeType });
    }
  }
  if (!outputs.length) throw new Error('GPT Image edit returned no downloadable images.');
  return outputs;
}

export async function arkImageInput(input: string | Buffer, validateOnly = false) {
  let bytes: Buffer;
  if (typeof input === 'string') {
    const value = input.trim();
    if (/^https?:\/\//i.test(value) && URL.canParse(value)) return value;
    if (/^data:/i.test(value)) {
      if (!/^data:image\/(?:png|jpeg|webp|gif|bmp|tiff|heic|heif);base64,[a-z0-9+/]+=*$/i.test(value)) {
        throw new Error('Invalid Ark source image data URL.');
      }
      bytes = Buffer.from(value.slice(value.indexOf(',') + 1), 'base64');
    } else {
      const file = await open(value, 'r').catch(() => { throw new Error('Cannot read Ark source image. 请检查原图文件。'); });
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > maxImageBytes) throw new Error('Invalid Ark source image. 请选择不超过 30 MB 的图片。');
        bytes = validateOnly ? (await file.read(Buffer.alloc(Math.min(info.size, 12)))).buffer : await file.readFile();
      } finally {
        await file.close();
      }
    }
  } else {
    bytes = input;
  }
  const header = bytes.subarray(0, 12).toString('latin1');
  const format = header.startsWith('\xff\xd8\xff') ? 'jpeg' : header.startsWith('\x89PNG') ? 'png'
    : header.startsWith('RIFF') && header.endsWith('WEBP') ? 'webp' : header.startsWith('GIF8') ? 'gif'
    : header.startsWith('BM') ? 'bmp' : /^(II\x2a\x00|MM\x00\x2a)/.test(header) ? 'tiff'
    : /ftyp(heic|heix)/.test(header) ? 'heic' : /ftyp(mif1|heif)/.test(header) ? 'heif' : undefined;
  if (!format || bytes.length > maxImageBytes) throw new Error('Invalid or oversized Ark source image. 请选择不超过 30 MB 的有效图片。');
  return validateOnly ? format : toAtlasMediaInput(bytes, `image/${format}`);
}

export async function generateCompatibleImage(opts: ImageGenerationRequest & {
  baseUrl: string;
  apiKey?: string;
  model: string;
  descriptor?: ModelDescriptor;
  size?: string;
  n?: number;
}): Promise<Array<{ buffer: Buffer; mimeType: string }>> {
  const baseUrl = cleanBaseUrl(opts.baseUrl);
  const refs = opts.referenceImages ?? [];
  const { size = opts.size, error } = compatibleImageSpec(opts.providerId ?? '', baseUrl, opts.descriptor ?? opts.model, opts, refs.length);
  if (error) throw new Error(error);
  for (const input of refs) {
    await validateProviderMediaInput(input, 'image', { signal: opts.signal });
  }
  if (flow2ApiModality(opts.model) === 'image') {
    return generateFlow2ApiImage({ ...opts, baseUrl, referenceImages: refs });
  }
  if (isOpenAiGptImageModel(opts.model) && refs.length) {
    return generateOpenAiGptImageEdit({ ...opts, baseUrl, referenceImages: refs });
  }
  const images = await Promise.all(refs.map(input => arkImageInput(input)));
  const prompt = images.length && !opts.prompt.trim() ? 'Enhance details while preserving the original subject and composition.' : opts.prompt;
  const res = await compatibleFetch(`${baseUrl}/images/generations`, {
    method: 'POST',
    redirect: images.length ? 'error' : 'follow',
    headers: compatHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      model: opts.model,
      prompt,
      ...(images.length && { image: images.length === 1 ? images[0] : images }),
      ...(size ? { size } : {}),
      ...(opts.n ? { n: opts.n } : {}),
    }),
    signal: opts.signal ?? AbortSignal.timeout(180_000),
  });
  if (!res.ok) {
    const body = res.headers.get('content-type')?.includes('json') ? await readErrorBody(res) : await res.text().catch(() => '');
    throw new Error(`Compatible image failed (HTTP ${res.status}): ${compatibleErrorDetail(body, opts.apiKey)}`);
  }
  const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
  const items = Array.isArray(json?.data) ? json.data : [];
  if (!items.length) throw new Error('Compatible endpoint returned no images');

  const out: Array<{ buffer: Buffer; mimeType: string }> = [];
  for (const item of items.slice(0, 4)) {
    if (typeof item.b64_json === 'string') {
      const buffer = Buffer.from(item.b64_json, 'base64');
      out.push({ buffer, mimeType: buffer[0] === 0xff && buffer[1] === 0xd8 ? 'image/jpeg' : 'image/png' });
    } else if (typeof item.url === 'string') {
      const downloaded = await downloadMediaOutput(item.url, { signal: opts.signal });
      out.push({ buffer: downloaded.buffer, mimeType: downloaded.mimeType });
    }
  }
  return out;
}

interface ArkTask {
  id?: string;
  status?: string;
  content?: { video_url?: string };
  error?: { code?: string; message?: string };
}

type ArkVideoOptions = VideoGenerationRequest & { baseUrl: string; apiKey: string; model: string };

async function arkVideoContent(opts: ArkVideoOptions) {
  const mode = opts.mode ? normalizeVideoMode(opts.mode)
    : opts.lastImage ? 'first-last-frame' : opts.image ? 'image-to-video'
      : opts.referenceImages?.length ? 'reference-to-video' : 'text-to-video';
  if (!arkVideoModes(opts.model).includes(mode) || opts.video || opts.audio) {
    throw new Error(`Ark model ${opts.model} does not support this video input mode (${mode}).`);
  }
  const refs = opts.referenceImages?.filter(ref => ref !== opts.image && ref !== opts.lastImage) ?? [];
  if (mode !== 'reference-to-video' && refs.length) {
    throw new Error('Ark reference images require reference-to-video mode without first or last frames.');
  }
  if ((mode === 'image-to-video' || mode === 'first-last-frame') !== Boolean(opts.image) ||
      (mode === 'first-last-frame') !== Boolean(opts.lastImage) ||
      (mode === 'reference-to-video' && !refs.length)) {
    throw new Error(`Check first frame, last frame and reference images for Ark ${mode}.`);
  }
  const photo = async (input: string | Buffer, role: string) => {
    await validateProviderMediaInput(input, 'image', { signal: opts.signal });
    return {
      type: 'image_url', role, image_url: { url: await toAtlasMediaInput(input) },
    };
  };
  return [
    ...(opts.prompt.trim() ? [{ type: 'text', text: opts.prompt }] : []),
    ...(opts.image ? [await photo(opts.image, 'first_frame')] : []),
    ...(opts.lastImage ? [await photo(opts.lastImage, 'last_frame')] : []),
    ...await Promise.all(refs.map(ref => photo(ref, 'reference_image'))),
  ];
}

function rememberArkTask(accepted: Map<string, Promise<string>>, key: string, pending: Promise<string>) {
  accepted.set(key, pending);
  const forget = () => accepted.delete(key);
  void pending.then(() => setTimeout(forget, 60 * 60_000).unref(), forget);
}

export async function generateArkVideo(opts: ArkVideoOptions, accepted: Map<string, Promise<string>>) {
  const tasks = '/contents/generations/tasks';
  const timeout = AbortSignal.timeout(20 * 60_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg before generating Ark videos.');
  const taskRequest = async (endpoint: string, body?: Record<string, unknown>): Promise<ArkTask> => {
    const response = await requestCompatibleApi({ ...opts, signal }, endpoint, body);
    const task = (response.ok ? await response.json().catch(() => {
      throw new Error('Ark returned invalid video task JSON.');
    }) : await readErrorBody(response)) as ArkTask | undefined;
    if (!response.ok || task?.error) {
      const reason = response.ok ? '' : ` (HTTP ${response.status})`;
      throw new Error(`Ark video ${body ? 'submission' : 'generation'} failed${reason} ${compatibleErrorDetail(task, opts.apiKey)}`);
    }
    if (!task) throw new Error('Ark returned an empty video task response.');
    return task;
  };
  const payload = {
    model: opts.model,
    content: await arkVideoContent(opts),
    duration: opts.duration,
    resolution: opts.resolution,
    ratio: opts.image || opts.aspectRatio === 'auto' ? 'adaptive' : opts.aspectRatio,
    generate_audio: opts.model.includes('-1-0-') ? undefined : opts.generateAudio,
    seed: opts.extraParams?.seed,
  };
  const submit = async () => {
    const { id } = await taskRequest(tasks, payload);
    if (typeof id !== 'string' || !id.trim()) throw new Error('Ark did not return a video task ID.');
    return id;
  };
  const key = opts.idempotencyKey && createHash('sha256')
    .update(JSON.stringify([opts.baseUrl, opts.apiKey, opts.idempotencyKey, payload])).digest('hex');
  signal.throwIfAborted();
  await opts.beforeDispatch?.();
  if (key && !accepted.has(key)) rememberArkTask(accepted, key, submit());
  const id = await (key ? accepted.get(key)! : submit());
  for (;;) {
    const task = await taskRequest(`${tasks}/${encodeURIComponent(id)}`);
    if (task.status === 'succeeded') {
      const url = URL.parse(task.content?.video_url ?? '');
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Ark task succeeded without a valid video_url.');
      }
      const response = await fetch(url.href, { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
      if (!response.ok) throw new Error(`Ark video download failed (HTTP ${response.status}).`);
      const buffer = Buffer.from(await response.arrayBuffer());
      await validateMp4Buffer(buffer, ffmpeg, signal);
      return { predictionId: id, outputs: [{ buffer, mimeType: 'video/mp4' }] };
    }
    if (task.status !== 'queued' && task.status !== 'running') {
      const status = ['failed', 'expired', 'cancelled'].find(value => value === task.status);
      throw new Error(`Ark video task did not complete (${status ?? 'unknown status'}).`);
    }
    await opts.onProgress?.(task.status);
    await delay(3000, undefined, { signal });
  }
}

export async function generateFlow2ApiVideo(opts: VideoGenerationRequest & {
  baseUrl: string; apiKey?: string; model: string;
}) {
  const timeout = AbortSignal.timeout(20 * 60_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  if (flow2ApiModality(opts.model) !== 'video') {
    throw new Error(`OpenAI-compatible model ${opts.model} is not a supported Flow2API video model.`);
  }
  const mode = normalizeVideoMode(opts.mode ?? (opts.lastImage ? 'first-last-frame'
    : opts.video ? 'video-extend' : opts.referenceImages?.length ? 'reference-to-video'
      : opts.image ? 'image-to-video' : 'text-to-video'), opts.model, Boolean(opts.image));
  const features = flow2ApiVideoFeatures(opts.model);
  if (!features.supportedModes.includes(mode)) {
    throw new Error(`Flow2API model ${opts.model} does not support ${mode}.`);
  }
  if (opts.audio) throw new Error('Flow2API does not accept an audio input for this video model.');
  if (mode === 'video-extend' && !opts.video) throw new Error('Flow2API video extension requires a source video.');
  if (mode !== 'video-extend' && opts.video) throw new Error('Flow2API only accepts a video input for video extension.');

  const imageInputs: Array<string | Buffer> = mode === 'first-last-frame'
    ? [opts.image, opts.lastImage].filter((item): item is string | Buffer => Boolean(item))
    : mode === 'image-to-video' ? [opts.image ?? opts.referenceImages?.[0]].filter((item): item is string | Buffer => Boolean(item))
      : mode === 'reference-to-video' ? (opts.referenceImages?.length ? opts.referenceImages : opts.image ? [opts.image] : [])
        : [];
  if (mode === 'first-last-frame' && (!opts.image || !opts.lastImage)) {
    throw new Error('Flow2API first-last-frame video requires both a first and last image.');
  }
  if ((mode === 'image-to-video' || mode === 'reference-to-video') && !imageInputs.length) {
    throw new Error(`Flow2API ${mode} requires at least one reference image.`);
  }
  if (mode === 'text-to-video' && (opts.image || opts.lastImage || opts.referenceImages?.length)) {
    throw new Error('Remove source images or choose an image-to-video model.');
  }
  if (mode === 'first-last-frame' && imageInputs.length !== 2) {
    throw new Error('Flow2API first-last-frame video accepts exactly two images.');
  }
  if (mode === 'reference-to-video' && imageInputs.length > 3) {
    throw new Error('Flow2API reference-to-video accepts up to three images.');
  }

  const parts: Array<Record<string, unknown>> = [{ type: 'text', text: opts.prompt }];
  for (const input of imageInputs) {
    await validateProviderMediaInput(input, 'image', { signal });
    parts.push({ type: 'image_url', image_url: { url: await arkImageInput(input) } });
  }
  const video = opts.video ? await toAtlasMediaInput(opts.video, 'video/mp4') : undefined;
  const started = Date.now();
  await opts.beforeDispatch?.();
  await opts.onProgress?.('generating');
  opts.onProgressUpdate?.(35, 'Generating video…');
  const content = await flow2ApiCompletion({
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    model: flow2ApiVideoModelId(opts.model, opts),
    messages: [{ role: 'user', content: imageInputs.length ? parts : opts.prompt }],
    video,
    signal,
    timeoutMs: 20 * 60_000,
  });
  const urls = flow2ApiMediaUrls(content, 'video');
  if (!urls.length) throw new Error('Flow2API response did not contain a video URL.');
  await opts.onProgress?.('downloading');
  opts.onProgressUpdate?.(85, 'Downloading generated video…');
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('Install FFmpeg before using Flow2API video models.');
  const outputs: Array<{ buffer: Buffer; mimeType: string }> = [];
  for (const url of urls.slice(0, 4)) {
    const output = await downloadMediaOutput(url, { signal });
    if (!output.mimeType.startsWith('video/')) throw new Error('Flow2API returned a non-video output.');
    await validateMp4Buffer(output.buffer, ffmpeg, signal);
    outputs.push({ buffer: output.buffer, mimeType: 'video/mp4' });
  }
  opts.onProgressUpdate?.(100, `Video ready (${Math.max(0, Math.round((Date.now() - started) / 1000))}s).`);
  return { outputs };
}

export async function generateCompatibleSpeech(opts: {
  baseUrl: string;
  apiKey?: string;
  model: ModelDescriptor;
  input: string;
  voice?: string;
  responseFormat?: string;
  signal?: AbortSignal;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const baseUrl = cleanBaseUrl(opts.baseUrl);
  const { model } = opts;
  if (isArkProvider(model.providerId, baseUrl) || model.available === false || !model.categories.includes('TEXT-TO-SPEECH')) {
    throw new Error(`Provider "${model.providerId}" does not support compatible TTS for "${model.id}".`);
  }
  const voice = opts.voice?.trim();
  const format = opts.responseFormat?.trim() || 'mp3';
  const res = await compatibleFetch(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: compatHeaders(opts.apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      model: model.id,
      input: opts.input,
      voice,
      response_format: format,
    }),
    signal: opts.signal ?? AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Compatible TTS failed (HTTP ${res.status}): ${errText.slice(0, 400)}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || (format === 'wav' ? 'audio/wav' : 'audio/mpeg');
  return { buffer, mimeType };
}
