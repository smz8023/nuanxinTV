import { BRAND } from '../../shared/brand.ts';
import { currentGeneration } from '../generation-tracking.ts';
import type { CatalogQuery } from './catalog-query.ts';
import { telemetryConsent } from '../../shared/telemetry-consent.ts';
import { API_ENV, desktopEnvironment } from '../../shared/api-environment.ts';
import {
  extractConfigUiPreferences,
  extractPersistedUiPreferences,
  sanitizeUiPreferenceSources,
  UI_PREFERENCE_KEYS,
  type BootstrappedUiPreferences,
  type PersistedUiPreferences,
  type UiPreferenceWriteSource,
  type UiPreferenceSources,
} from '../../shared/ui-preferences.ts';
import { videoChoices } from '../../shared/run-review.ts';
import { isArkMediaModel, isArkProvider, isArkVideoModel, missingArkKey, requiresCompatibleKey } from '../../shared/compatible-provider.ts';
import { compatibleImageSpec } from '../../shared/ark-image.ts';
import { accountModality, missingAccountModelMessage } from '../../shared/account-models.ts';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { appendTextPath } from './text-url.ts';
import { initializeLocale } from './initial-locale.ts';
import { readConfigBytes, writePrivateConfig } from './private-config.ts';
import {
  checkSavedKey, credentialWarnings, desktopSecrets, hasEncryptedKey, KeychainUnavailableError, lockedProvider,
  openProvider, sealProvider, unreadableKeyMessage, type SecretBox,
} from './desktop-secrets.ts';
import { withProviderConfigLock } from './config-lock.ts';
import { mergedOpenSkydivePosition, normalizeDefaultAgent, onlyOpenSkydivePosition, openSkydivePositionSetting, validPermissionMode, withOpenSkydivePosition } from './user-settings.ts';
import { readLocalEnvValues, resolveIsolatedDesktopHome, resolveOpenTvConfigPath } from '../config-path.ts';
import {
  atlasUpscalerForNode,
  computeEstimatedCostUsd,
  CURATED_MODELS,
  DEFAULT_MODEL_BY_MODALITY,
  estimateModelGenerationCostUsd,
  findCuratedModel,
  resolveModelAlias,
  validUpscaleSpec,
} from '../../shared/model-presets.ts';
import {
  canonicalizeAudioRequest,
  canonicalizeImageMode,
  canonicalizeVideoMode, isModelAvailable, modelMatchesMediaMode,
  openDesignModelSupportsRequest, reconcileNodeParamsForModel,
speechVoiceState
} from '../../shared/model-capabilities.ts';
import { imageReferenceModelError, NodeValidationError, normalizeVideoMode } from '../../shared/node-validation.ts';
import { buildProviderConnectionFailure, classifyProviderConnectionError } from '../../shared/provider-errors.ts';
import { validateProviderMediaInput } from '../media/validate-media.ts';
import type {
  AccountStatus,
  AspectRatio,
  CanvasNode,
  CanvasNodeData,
  ModelCatalogWarning,
  ModelDescriptor,
  ModelModality,
  NodeType,
  ProviderConfig,
  ProviderEndpointExpectation,
  ProviderKind,
  ProviderSaveInput,
  ProviderTestInput,
  ProviderTestResult,
  UserSettingsConfig,
} from '../../shared/types.ts';
import {
  DEFAULT_ATLASCLOUD_BASE_URL,
  downloadMediaOutput,
  fetchAtlasCloudModels,
  fetchAtlasModelSchemaProperties,
  generateAtlasAudio,
  generateAtlasImage,
  generateAtlasText,
  generateAtlasVideo,
  testAtlasCloudConnection,
  withUpscaleSchema,
  type AtlasTextResponse,
  type ChatMessage,
  type ChatToolDefinition,
} from './atlascloud.ts';
import {
  arkImageInput,
  clearCompatibleModelsCache,
  resetCompatibleFailures,
  configureCompatibleProxy,
  isFlow2ApiVideoModel,
  generateFlow2ApiVideo,
  generateArkVideo,
  generateCompatibleImage,
  generateCompatibleSpeech,
  generateByokText,
  listCompatibleModels,
  testCompatibleConnection,
} from './compatible.ts';
import { MissingProviderCredentialsError } from './errors.ts';
import type { FrameReviewRequest } from '../remake/keyframe-review.ts';
import { READER } from '../remake/episode-video.ts';
import type { TakeReviewer } from '../remake/take-observer.ts';
import { matchMedia, mediaRequest, missingMediaModel, type MediaRequest } from './media-model.ts';
import { falCatalogUrl, generateFalMedia, listFalModels } from './fal.ts';
import { LOCAL_CODING_AGENT_PROVIDER_ID, parseLocalCodingAgentId } from '../../shared/local-agent-models.ts';
import { generateLocalAgentText } from './local-agent-text.ts';
import {
  DEFAULT_LOCAL_H3_URL,
  detectLocalVideoEngine,
  generateLocalImage,
  generateLocalVideo,
  listLocalVideoModels,
  testLocalVideoConnection,
} from './local-video.ts';
import {
  generateOpenDesignText, recoverOpenDesignVideo,
  type BeforeVideoDispatch, type VideoQueueStateEvent, type VideoReceipt, getAgentLinkProfile as getOpenDesignAgentLinkProfile,
getAgentSessionIdentity, type StartLoginOptions
} from './opendesign.ts';
import { LINGKE_AUDIO_SEPARATION_MODEL, LINGKE_H3, LINGKE_MODEL_PREFIX, LINGKE_URL, lingkeModel } from '../../shared/lingke.ts';
import { defaultProviders } from './default-providers.ts';
import { generateLingkeAudio, generateLingkeVideo, listLingkeModels } from './lingke.ts';
import { generateWaveSpeedMedia, listWaveSpeedModels } from './wavespeed.ts';

export interface CustomAgentConfig {
  id: string;
  label: string;
  bin: string;
  argsTemplate?: string[];
  models?: string[];
  supportsMcp?: boolean;
  description?: string;
}

export interface OpenTvConfigFile {
  providers?: ProviderConfig[];
  customAgents?: CustomAgentConfig[];
  settings?: UserSettingsConfig;
  uiPreferenceSources?: UiPreferenceSources;
  openDesignWorkspaceByUser?: Record<string, string>;
  [key: string]: unknown;
}

export interface TextGenerationRequest {
  authorizeText?: (route: import('../agents/text-target.ts').TextRoute) => Promise<void>;
  beforeDispatch?: () => Promise<void>;
  requireExactProvider?: boolean;
  model?: string;
  providerId?: string;
  conversationKey?: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  responseFormat?: { type: 'json_object' | 'text' };
  onDelta?: (delta: string) => void | Promise<void>;
  onReasoningDelta?: (delta: string) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface TextGenerationResult extends AtlasTextResponse {
  modelId: string;
  providerId: string;
  estimatedCostUsd: number;
}

export interface ImageGenerationRequest {
  beforeDispatch?: () => Promise<void>;
  requiredProviderId?: string;
  model?: string;
  providerId?: string;
  prompt: string;
  negativePrompt?: string;
  aspectRatio?: string;
  resolution?: string;
  background?: 'auto' | 'opaque' | 'transparent';
  outscale?: number;
  mode?: string;
  referenceImages?: Array<string | Buffer>;
  consistencyImagePaths?: string[];
  extraParams?: Record<string, unknown>;
  saveToPath?: string;
  idempotencyKey?: string;
  onProgress?: (status: string) => void | Promise<void>;
  onProgressUpdate?: (progress: number, message?: string) => void;
  signal?: AbortSignal;
}

export interface VideoGenerationRequest {
  beforeDispatch?: BeforeVideoDispatch;
  onDispatchRejected?: () => void;
  onTerminalError?: (error: unknown) => void;
  onQueueState?: (state: VideoQueueStateEvent) => Promise<void> | void;
  requiredProviderId?: string;
  onReceipt?: (receipt: VideoReceipt) => Promise<void>;
  model?: string;
  mode?: string;
  nodeMode?: string;
  providerId?: string;
  prompt: string;
  image?: string | Buffer;
  lastImage?: string | Buffer;
  referenceImages?: Array<string | Buffer>;
  video?: string | Buffer;
  audio?: string | Buffer;
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
  generateAudio?: boolean;
  extraParams?: Record<string, unknown>;
  saveToPath?: string;
  idempotencyKey?: string;
  queueTicket?: number;
  queueMaxConcurrency?: number;
  queueAbortSignal?: AbortSignal;
  onQueueEntered?: () => void;
  onProgress?: (status: string) => void | Promise<void>;
  onProgressUpdate?: (progress: number, message?: string) => void;
  signal?: AbortSignal;
}

export interface AudioGenerationRequest {
  beforeDispatch?: () => Promise<void>;
  requiredProviderId?: string;
  model?: string;
  providerId?: string;
  prompt: string;
  audioInputs?: Array<string | Buffer>;
  voice?: string;
  mode?: string;
  audioTrackKind?: 'voiceover' | 'bgm' | 'sfx';
  duration?: number;
  extraParams?: Record<string, unknown>;
  saveToPath?: string;
  idempotencyKey?: string;
  onProgress?: (status: string) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface ResolveModelContext {
  requireTextModel?: boolean;
  requireProvider?: boolean;
  imagePaths?: string[];
  consistencyImagePaths?: string[];
  missingImageInput?: boolean;
  aspectRatio?: AspectRatio;
  mode?: string;
  audioTrackKind?: 'voiceover' | 'bgm' | 'sfx';
  hasFirstFrame?: boolean;
  hasLastFrame?: boolean;
  hasReferenceImages?: boolean;
  hasVideoInput?: boolean;
  hasAudioInput?: boolean;
}

export interface NodeModelBindingInput {
  imageInputCount?: number;
  generateAudio?: boolean;
  nodeType: NodeType;
  initializeVoice?: boolean;
  previousProviderId?: string;
  graphMedia?: (type: NodeType, request: MediaRequest) => ReturnType<typeof matchMedia>;
  model?: string;
  providerId?: string;
  mode?: string;
  audioTrackKind?: 'voiceover' | 'bgm' | 'sfx';
  hasFirstFrame?: boolean;
  hasLastFrame?: boolean;
  hasReferenceImages?: boolean;
  hasVideoInput?: boolean;
  aspectRatio?: AspectRatio;
  resolution?: string;
  durationSec?: number;
}

export interface NodeModelBindingResult {
  model?: string;
  providerId?: string;
  clearModel?: boolean;
  reconciledParams?: Partial<Pick<CanvasNodeData, 'aspectRatio' | 'resolution' | 'durationSec' | 'voiceId' | 'speakerVoice' | 'voiceSource'>>;
}

export interface MediaAssetBuffer {
  buffer: Buffer;
  mimeType: string;
  sourceUrl?: string;
  savedPath?: string;
}

export interface MediaGenerationResult {
  imageEdited?: boolean;
  voiceId?: string;
  modelId: string;
  providerId: string;
  predictionId?: string;
  estimatedCostUsd: number;
  outputs: MediaAssetBuffer[];
}

export { MissingProviderCredentialsError };

export class MissingArkCredentialsError extends MissingProviderCredentialsError {
  constructor(message = 'Volcengine Ark API key is missing. 请在模型供应商设置中启用火山方舟并配置 API Key。') {
    super(message);
  }
}

const MODALITY_ZH: Record<ModelModality, string> = {
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
};

export function providerNeedsApiKey(provider: ProviderConfig): boolean {
  if (provider.kind === 'atlascloud' || provider.kind === 'fal' || provider.kind === 'wavespeed' || provider.kind === 'lingke') {
    return !provider.apiKey?.trim();
  }
  if (provider.kind === 'openai-compatible' && requiresCompatibleKey(provider.id, provider.baseUrl)) {
    return !provider.apiKey?.trim();
  }
  return false;
}

export function isByokProviderReady(provider: ProviderConfig): boolean {
  if (!provider.enabled || provider.kind === 'opendesign-account') return false;
  if (provider.kind === 'local-video') return Boolean(provider.baseUrl?.trim());
  if (provider.kind === 'openai-compatible') {
    return Boolean(provider.baseUrl?.trim()) && !providerNeedsApiKey(provider);
  }
  return !providerNeedsApiKey(provider);
}

function getProviderMissingCredentialReason(provider: ProviderConfig): string | undefined {
  if (!providerNeedsApiKey(provider)) return undefined;
  return `${provider.name} API key is missing (未配置 ${provider.name} API Key)`;
}

function annotateProviderModels(provider: ProviderConfig, models: ModelDescriptor[]): ModelDescriptor[] {
  const missingReason = getProviderMissingCredentialReason(provider);
  return models.map((m) => {
    if (missingReason) {
      const reason = m.disabledReason ?? missingReason;
      return {
        ...m,
        available: false,
        disabledReason: reason,
        unavailableReason: m.unavailableReason ?? reason,
      };
    }
    if (m.available === false) {
      const reason = m.unavailableReason ?? m.disabledReason;
      return reason ? { ...m, unavailableReason: reason } : { ...m };
    }
    return { ...m };
  });
}

function resolveDefaultAtlasModel(modality: ModelModality, context?: ResolveModelContext): string {
  if (modality === 'image') {
    const imageMode = canonicalizeImageMode(context?.mode);
    if (imageMode === 'upscale') return 'atlascloud/image-upscaler';
    if (imageMode === 'image-to-image' && context?.hasReferenceImages) {
      return 'google/nano-banana-3/edit';
    }
    return DEFAULT_MODEL_BY_MODALITY.image;
  }
  if (modality === 'video') {
    const videoMode = canonicalizeVideoMode(context?.mode);
    if (videoMode === 'lipsync') return 'veed/lipsync';
    if (videoMode === 'upscale') return 'atlascloud/video-upscaler';
    if (
      videoMode === 'video-extend' ||
      videoMode === 'video-to-video' ||
      (!videoMode && context?.hasVideoInput)
    ) {
      return 'alibaba/happywan/video-extend';
    }
    if (videoMode === 'first-last-frame' || (!videoMode && context?.hasLastFrame)) {
      return 'black-forest-labs/flux-3/first-last-frame-to-video';
    }
    if (videoMode === 'reference-to-video') {
      return 'minimax/h3-fast/reference-to-video';
    }
    if (videoMode === 'text-to-video') {
      return 'minimax/h3-developer/text-to-video';
    }
    if (videoMode === 'image-to-video' || (!videoMode && context?.hasFirstFrame)) {
      return DEFAULT_MODEL_BY_MODALITY.video;
    }
    return context ? 'minimax/h3-developer/text-to-video' : DEFAULT_MODEL_BY_MODALITY.video;
  }
  if (modality === 'audio') {
    const audioMode = canonicalizeAudioRequest(context?.mode, context?.audioTrackKind);
    if (audioMode === 'text-to-music') {
      return 'minimax/music-3.0';
    }
    if (audioMode === 'text-to-sfx') {
      return 'elevenlabs/sfx-v3/text-to-sound-effects';
    }
    return DEFAULT_MODEL_BY_MODALITY.audio;
  }
  return DEFAULT_MODEL_BY_MODALITY.text;
}

function modalityForNodeType(nodeType: NodeType): ModelModality | null {
  if (nodeType === 'image') return 'image';
  if (nodeType === 'video') return 'video';
  if (nodeType === 'audio') return 'audio';
  if (nodeType === 'text' || nodeType === 'script' || nodeType === 'director') return 'text';
  return null;
}

export class NoAccountModelError extends Error {
  readonly modality: ModelModality;
  readonly providerId?: string;
  readonly providerName?: string;
  readonly providerDisabled?: boolean;

  constructor(modality: ModelModality, missingProvider?: { id: string; name: string; disabled?: boolean }) {
    super(
      `${missingAccountModelMessage(modality, false, missingProvider)} ${missingAccountModelMessage(modality, true, missingProvider)}`,
    );
    this.name = 'NoAccountModelError';
    this.modality = modality;
    this.providerId = missingProvider?.id;
    this.providerName = missingProvider?.name;
    this.providerDisabled = missingProvider?.disabled;
  }
}

export class ModelUnavailableError extends Error {
  readonly modelId: string;

  constructor(modelId: string, message: string) {
    super(message);
    this.name = 'ModelUnavailableError';
    this.modelId = modelId;
  }
}

class UnavailableSessionModelError extends ModelUnavailableError {
  readonly code = 'model_unavailable';

  constructor(id: string) {
    super(id, 'Select an available model and provider.');
  }
}

function withConsistencyImages<T extends string | Buffer>(
  model: ModelDescriptor, provider: ProviderConfig, direct: T[] | undefined, locked?: string[],
) {
  if (!locked?.length) return direct;
  const supported = provider.kind === 'openai-compatible'
    ? !compatibleImageSpec(provider.id, provider.baseUrl ?? '', model, {}, 1).error
    : modelMatchesMediaMode(model, 'image', 'image-to-image');
  return supported ? [...(direct ?? []), ...locked] : direct;
}

function assertImageReferenceSupport(model: ModelDescriptor, provider: ProviderConfig, mode?: string) {
  // Compatible endpoints have a stricter per-route check in compatibleImageSpec.
  if (provider.kind === 'openai-compatible') return;
  const error = imageReferenceModelError(model, mode);
  if (error) throw new NodeValidationError(error, 'image_reference_model_conflict');
}

function assertLipsyncAudioSupport(model: ModelDescriptor, provider: ProviderConfig) {
  if (provider.kind !== 'atlascloud') {
    throw new ModelUnavailableError(model.id, '当前视频通道无法提交唇形同步配音，请切换到支持音频输入的 AtlasCloud 模型。');
  }
  if (!modelMatchesMediaMode(model, 'video', 'lipsync')) {
    throw new ModelUnavailableError(model.id, '当前模型不支持唇形同步，请选择支持唇形同步的模型。');
  }
}

function buildUnavailableModelError(model: ModelDescriptor, suggestions?: string): ModelUnavailableError {
  const label = model.displayName && model.displayName !== model.id
    ? `${model.displayName} (${model.id})`
    : model.id;
  const reasonSuffix = model.disabledReason ? `（${model.disabledReason}）` : '';
  const hint = suggestions
    ? `请切换为其他可用模型（如 ${suggestions}）。`
    : '请切换为其他可用模型。';
  return new ModelUnavailableError(
    model.id,
    `Model "${model.id}" is currently unavailable. 模型「${label}」当前不可用${reasonSuffix}，${hint}`,
  );
}

export type { ProviderTestResult } from '../../shared/types.ts';

let envLoaded = false;
let workspaceMember = false;
let loadedEnvCwd: string | undefined;

export function loadLocalEnvOnce(cwd = process.cwd()): void {
  if (envLoaded) return;
  envLoaded = true;
  loadedEnvCwd = cwd;
  const env = process.env;
  workspaceMember = env.OPENTV_WORKSPACE_CHILD === '1';
  if (workspaceMember) return;
  configureCompatibleProxy(env);
  const values = readLocalEnvValues(cwd);
  for (const [key, val] of Object.entries(values)) {
    if (env[key] === undefined) {
      env[key] = val;
    }
  }
}

export function getOpenTvConfigPath(): string {
  loadLocalEnvOnce();
  return resolveOpenTvConfigPath({
    candidateHome: resolveIsolatedDesktopHome(desktopEnvironment),
    apiEnv: API_ENV,
    env: process.env,
    appRoot: loadedEnvCwd,
    cwd: process.cwd(),
  });
}

function isConfigured(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

function maskApiKey(key?: string): string | undefined {
  const trimmed = key?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}***`;
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}

function endpointChanged(provider: ProviderConfig | undefined, input: ProviderEndpointExpectation): boolean {
  return input.expectedKind !== undefined &&
    (input.expectedKind !== provider?.kind || (input.expectedBaseUrl !== provider?.baseUrl &&
      !(provider?.kind === 'lingke' && input.expectedBaseUrl === undefined && provider.baseUrl === LINGKE_URL)));
}

function withDefaultKey(provider: ProviderConfig, fallback?: ProviderConfig): ProviderConfig {
  if (provider.credentialError || provider.apiKey?.trim() || !fallback?.apiKey || provider.kind !== fallback.kind ||
    (provider.baseUrl && provider.baseUrl.trim() !== fallback.baseUrl)) return provider;
  return { ...provider, apiKey: fallback.apiKey };
}

function writableProviders(cfg: OpenTvConfigFile, defaults: ProviderConfig[]): ProviderConfig[] {
  return Array.isArray(cfg.providers) ? [...cfg.providers] : defaults.map(({ apiKey: _key, ...provider }) => provider);
}

function sanitizeProviderForClient(provider: ProviderConfig): ProviderConfig {
  const { apiKey, ...rest } = provider;
  if (rest.kind === 'lingke') {
    delete rest.baseUrl;
    delete rest.notes;
    rest.name = 'MiniMax H3';
  }
  const hasApiKey = Boolean(apiKey?.trim());
  const apiKeyPreview = maskApiKey(apiKey);
  return {
    ...rest,
    hasApiKey,
    ...(apiKeyPreview ? { apiKeyPreview } : {}),
  };
}

function buildDefaultProviders(): ProviderConfig[] {
  loadLocalEnvOnce();
  const providers = defaultProviders(process.env);
  return workspaceMember ? providers.filter(p => p.id !== 'comfyui') : providers;
}

async function saveOutputIfRequested(
  outputs: MediaAssetBuffer[],
  saveToPath?: string,
): Promise<MediaAssetBuffer[]> {
  if (!saveToPath || !outputs.length) return outputs;
  const dir = path.dirname(saveToPath);
  await mkdir(dir, { recursive: true });
  const ext = path.extname(saveToPath);
  const stem = ext ? saveToPath.slice(0, -ext.length) : saveToPath;
  const saved: MediaAssetBuffer[] = [];
  for (let i = 0; i < outputs.length; i++) {
    const target = i === 0 ? saveToPath : `${stem}-${i + 1}${ext}`;
    await writeFile(target, outputs[i].buffer);
    saved.push({ ...outputs[i], savedPath: target });
  }
  return saved;
}

const MODEL_CATALOG_CACHE_TTL_MS = 30_000;

// Known incompatibilities are preflight failures. Marking a request as dispatched
// before these checks would leave the node waiting for a job that never existed.
function checkProviderSupport(provider: ProviderConfig, modality: ModelModality, modelId = '') {
  const unsupported = provider.kind === 'local-video'
    ? modality === 'audio' || modality === 'text' || (modality === 'image' && detectLocalVideoEngine(provider) === 'h3c')
    : provider.kind === 'openai-compatible' && modality === 'video'
      && !isArkVideoModel(provider.id, provider.baseUrl ?? '', modelId) && !isFlow2ApiVideoModel(modelId);
  if (unsupported) {
    throw new MissingProviderCredentialsError(`Provider "${provider.id}" does not support ${modality} generation.`);
  }
  if (provider.kind === 'openai-compatible' && !provider.baseUrl) {
    throw new MissingProviderCredentialsError(`Provider "${provider.id}" is missing baseUrl.`);
  }
}

type ModelCatalog = { models: ModelDescriptor[]; warnings: ModelCatalogWarning[] };

export class ProviderService {
  readonly configPath: string;
  private readonly lingkeTasks = new Map<string, Promise<string>>();
  private readonly arkTasks = new Map<string, Promise<string>>();
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly modelCatalogCache = new Map<string, { fetchedAt: number; result: ModelCatalog; retries: Array<() => number>; request: number }>();
  private readonly modelCatalogInFlight = new Map<string, Promise<ModelCatalog>>();
  private modelCatalogEpoch = 0;
  private catalogRequest = 0;

  private readonly secrets?: SecretBox;

  constructor(configPath?: string, secrets = desktopSecrets) {
    this.secrets = secrets;
    loadLocalEnvOnce();
    this.configPath = configPath || getOpenTvConfigPath();
  }

  clearModelCatalogCache(): void {
    this.modelCatalogEpoch += 1;
    this.modelCatalogCache.clear();
    this.modelCatalogInFlight.clear();
    clearCompatibleModelsCache();
  }

  private async readConfigFileState(): Promise<{ config: OpenTvConfigFile; unreadable: boolean }> {
    try {
      const raw = await readConfigBytes(this.configPath);
      if (!raw) return { config: {}, unreadable: false };
      const parsed = JSON.parse(raw.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { config: {}, unreadable: true };
      }
      return { config: parsed as OpenTvConfigFile, unreadable: false };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { config: {}, unreadable: false };
      }
      return { config: {}, unreadable: true };
    }
  }

  private async readConfigFile(): Promise<OpenTvConfigFile> {
    const { config } = await this.readConfigFileState();
    return config;
  }

  drainWrites() { return this.writeQueue; }

  private async writeConfigFile(
    mutator: (current: OpenTvConfigFile, state: { unreadable: boolean }) => OpenTvConfigFile | null,
  ): Promise<OpenTvConfigFile> {
    const run = this.writeQueue.then(() => withProviderConfigLock(this.configPath, async (assertLocked) => {
      const { config: current, unreadable } = await this.readConfigFileState();
      const next = mutator(current, { unreadable });
      if (!next) return current;
      const box = this.secrets;
      if (box && unreadable) throw new Error('Cannot safely overwrite unreadable desktop settings.');
      // Settings-only updates preserve both pending legacy records and ciphertext verbatim.
      const persisted = box && next.providers !== current.providers && Array.isArray(next.providers)
        ? { ...next, providers: await Promise.all(next.providers.map(provider => sealProvider(provider, box))) }
        : next;
      await writePrivateConfig(this.configPath, JSON.stringify(persisted, null, 2), false, assertLocked);
      this.clearModelCatalogCache();
      return next;
    }));
    this.writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async loadInternalProviders(allowPartial = false): Promise<ProviderConfig[]> {
    loadLocalEnvOnce();
    let cfg = await this.readConfigFile();
    if (this.secrets && Array.isArray(cfg.providers) && cfg.providers.some(p => p?.apiKey)) {
      // Re-read inside the normal write queue so migration cannot restore a deleted key.
      try {
        cfg = await this.writeConfigFile(current =>
          Array.isArray(current.providers) && current.providers.some(p => p?.apiKey)
            ? { ...current, providers: [...current.providers] } : null);
      } catch (error) {
        if (!allowPartial || !(error instanceof KeychainUnavailableError)) throw error;
        cfg.providers = cfg.providers?.map(p => p?.apiKey ? lockedProvider(p) : p);
      }
    }
    const defaults = buildDefaultProviders();
    const stored = Array.isArray(cfg.providers)
      ? cfg.providers.filter(p => p?.kind !== 'opendesign-account' && p?.id !== 'opendesign-account') : [];
    if (!stored.length) return defaults;

    const opened = await Promise.all(stored.map(p => openProvider(p, this.secrets, allowPartial)));
    const byId = new Map(opened.filter(p => typeof p?.id === 'string').map(p => [p.id, p]));
    for (const def of defaults) {
      const existing = byId.get(def.id);
      byId.set(def.id, existing ? withDefaultKey(existing, def) : def);
    }
    return [...byId.values()].map(p => p.kind === 'lingke' ? { ...p, name: 'MiniMax H3' } : p);
  }

  async listProviders(): Promise<ProviderConfig[]> {
    return (await this.loadInternalProviders(true)).map(sanitizeProviderForClient);
  }

  // Server only. Re-check the full endpoint identity in case settings changed during discovery.
  async getAgentProviderApiKey(expected: Pick<ProviderConfig, 'id' | 'kind' | 'baseUrl'>): Promise<string | undefined> {
    if (expected.kind !== 'atlascloud' && expected.kind !== 'openai-compatible') return undefined;
    const providers = await this.loadInternalProviders();
    checkSavedKey(providers, expected.id);
    const provider = providers.find((p) => p.enabled && p.id === expected.id &&
      p.kind === expected.kind && p.baseUrl === expected.baseUrl);
    // Empty string is an enabled keyless endpoint. A missing match means settings changed.
    if (!provider || providerNeedsApiKey(provider)) return undefined;
    return provider.apiKey?.trim() || (provider.kind === 'openai-compatible' ? '' : undefined);
  }

  async listProviderDiagnostics() {
    return (await this.loadInternalProviders()).map(({ kind, enabled, apiKey, baseUrl }) => ({
      kind: ['opendesign-account', 'atlascloud', 'openai-compatible', 'fal', 'wavespeed', 'lingke', 'local-video'].includes(kind)
        ? kind : 'unknown',
      enabled: enabled === true,
      hasApiKey: isConfigured(apiKey),
      hasBaseUrl: isConfigured(baseUrl),
    }));
  }

  async getCustomAgents(): Promise<CustomAgentConfig[]> {
    const cfg = await this.readConfigFile();
    return Array.isArray(cfg.customAgents) ? cfg.customAgents : [];
  }

  async saveCustomAgent(agent: CustomAgentConfig): Promise<CustomAgentConfig[]> {
    const id = agent.id?.trim();
    const bin = agent.bin?.trim();
    if (!id || !bin) throw new Error('Custom agent id and bin are required');
    let nextList: CustomAgentConfig[] = [];
    await this.writeConfigFile((cfg) => {
      const existing = Array.isArray(cfg.customAgents) ? [...cfg.customAgents] : [];
      const idx = existing.findIndex((a) => a.id === id);
      const record: CustomAgentConfig = {
        id,
        label: agent.label?.trim() || id,
        bin,
        ...(agent.argsTemplate?.length ? { argsTemplate: agent.argsTemplate } : {}),
        ...(agent.models?.length ? { models: agent.models } : {}),
        supportsMcp: agent.supportsMcp ?? false,
        ...(agent.description ? { description: agent.description } : {}),
      };
      if (idx >= 0) existing[idx] = record;
      else existing.push(record);
      nextList = existing;
      return { ...cfg, customAgents: existing };
    });
    return nextList;
  }

  async deleteCustomAgent(id: string): Promise<boolean> {
    let removed = false;
    await this.writeConfigFile((cfg) => {
      const existing = Array.isArray(cfg.customAgents) ? cfg.customAgents : [];
      const filtered = existing.filter((a) => a.id !== id);
      removed = filtered.length !== existing.length;
      return { ...cfg, customAgents: filtered };
    });
    return removed;
  }

  private buildUserSettingsFromConfig(cfg: OpenTvConfigFile, unreadable: boolean): UserSettingsConfig {
    const s = cfg.settings ?? {};
    const uiPrefs = unreadable ? {} : extractConfigUiPreferences(cfg);
    return {
      defaultAgent: normalizeDefaultAgent(s.defaultAgent),
      defaultModels: {
        text: s.defaultModels?.text ?? DEFAULT_MODEL_BY_MODALITY.text,
        image: s.defaultModels?.image ?? DEFAULT_MODEL_BY_MODALITY.image,
        video: s.defaultModels?.video ?? DEFAULT_MODEL_BY_MODALITY.video,
        audio: s.defaultModels?.audio ?? DEFAULT_MODEL_BY_MODALITY.audio,
      },
      permissionMode: validPermissionMode(s.permissionMode) ?? 'auto',
      followUpBehavior: s.followUpBehavior ?? 'steer',
      autoGenerateMultimodal: s.autoGenerateMultimodal ?? true,
      ...telemetryConsent(cfg.settings, unreadable),
      defaultAspectRatio: s.defaultAspectRatio ?? '16:9',
      defaultResolution: s.defaultResolution ?? '720p',
      customAgentModels: s.customAgentModels ?? {},
      ...uiPrefs,
      ...openSkydivePositionSetting(unreadable ? undefined : s.openSkydivePosition),
    };
  }

  async getUserSettings(): Promise<UserSettingsConfig> {
    const { config: cfg, unreadable } = await this.readConfigFileState();
    return this.buildUserSettingsFromConfig(cfg, unreadable);
  }

  async getBootstrappedUiPreferences(): Promise<BootstrappedUiPreferences> {
    const { config: cfg, unreadable } = await this.readConfigFileState();
    if (unreadable) return { values: {}, sources: {} };
    const values = extractConfigUiPreferences(cfg);
    const sources = sanitizeUiPreferenceSources(cfg.uiPreferenceSources, values);
    if (values.locale && cfg.desktopLocaleDefault === values.locale) sources.locale = 'migrated';
    return { values, sources };
  }


  async updateUserSettings(
    patch: Partial<UserSettingsConfig> & { usageOnly?: boolean },
    options: { uiPreferenceSource?: UiPreferenceWriteSource } = {},
  ): Promise<UserSettingsConfig> {
    const uiPreferenceSource = options.uiPreferenceSource ?? 'explicit';
    const patchUiPrefs = extractPersistedUiPreferences(patch);
    if (uiPreferenceSource === 'initial-locale' || uiPreferenceSource === 'legacy-locale') {
      await this.writeConfigFile((cfg, { unreadable }) =>
        unreadable ? null : initializeLocale(cfg, patchUiPrefs.locale, uiPreferenceSource === 'initial-locale'));
      return this.getUserSettings();
    }
    const hasNonUiPatchFields = [
      patch.defaultAgent, patch.defaultModels, patch.permissionMode, patch.followUpBehavior,
      patch.autoGenerateMultimodal, patch.telemetryEnabled, patch.diagnosticsEnabled, patch.defaultAspectRatio,
      patch.defaultResolution, patch.customAgentModels,
    ].some(value => value !== undefined);
    let nextSettings: UserSettingsConfig | undefined;
    await this.writeConfigFile((cfg, { unreadable }) => {
      const prev = cfg.settings ?? {};
      const prevUiPrefs = unreadable ? {} : extractConfigUiPreferences(cfg);
      if (onlyOpenSkydivePosition(patch)) {
        // Orb moves touch only their own field and never rewrite an unreadable config.
        const next = unreadable ? null : withOpenSkydivePosition(cfg, patch.openSkydivePosition, uiPreferenceSource === 'migrated');
        nextSettings = this.buildUserSettingsFromConfig(next ?? cfg, unreadable);
        return next;
      }
      if (uiPreferenceSource === 'migrated' && !hasNonUiPatchFields) {
        if (unreadable) {
          nextSettings = this.buildUserSettingsFromConfig(cfg, unreadable);
          return null;
        }
        const hasMissing = UI_PREFERENCE_KEYS.some(
          (key) => patchUiPrefs[key] !== undefined && prevUiPrefs[key] === undefined,
        );
        if (!hasMissing) {
          nextSettings = this.buildUserSettingsFromConfig(cfg, unreadable);
          return null;
        }
      }
      const nextSources = unreadable ? {} : { ...sanitizeUiPreferenceSources(cfg.uiPreferenceSources, prevUiPrefs) };
      const nextUiPrefs: PersistedUiPreferences = { ...prevUiPrefs };
      for (const key of UI_PREFERENCE_KEYS) {
        const incoming = patchUiPrefs[key];
        if (incoming === undefined) continue;
        if (uiPreferenceSource === 'migrated' && prevUiPrefs[key] !== undefined) continue;
        (nextUiPrefs as Record<string, unknown>)[key] = incoming;
        nextSources[key] = uiPreferenceSource;
      }

      const prior = telemetryConsent(cfg.settings, unreadable);
      const merged: UserSettingsConfig = {
        defaultAgent: normalizeDefaultAgent(patch.defaultAgent ?? prev.defaultAgent),
        defaultModels: {
          text: patch.defaultModels?.text ?? prev.defaultModels?.text ?? DEFAULT_MODEL_BY_MODALITY.text,
          image: patch.defaultModels?.image ?? prev.defaultModels?.image ?? DEFAULT_MODEL_BY_MODALITY.image,
          video: patch.defaultModels?.video ?? prev.defaultModels?.video ?? DEFAULT_MODEL_BY_MODALITY.video,
          audio: patch.defaultModels?.audio ?? prev.defaultModels?.audio ?? DEFAULT_MODEL_BY_MODALITY.audio,
        },
        permissionMode: validPermissionMode(patch.permissionMode) ?? validPermissionMode(prev.permissionMode) ?? 'auto',
        followUpBehavior: patch.followUpBehavior ?? prev.followUpBehavior ?? 'steer',
        autoGenerateMultimodal:
          patch.autoGenerateMultimodal !== undefined
            ? patch.autoGenerateMultimodal
            : (prev.autoGenerateMultimodal ?? true),
        ...telemetryConsent({
          telemetryEnabled: patch.telemetryEnabled === undefined ? prior.telemetryEnabled : patch.telemetryEnabled,
          // A legacy client can still revoke both channels in a single PATCH.
          diagnosticsEnabled: patch.diagnosticsEnabled === undefined
            ? prior.diagnosticsEnabled && (patch.telemetryEnabled !== false || patch.usageOnly === true)
            : patch.diagnosticsEnabled,
        }),
        defaultAspectRatio: patch.defaultAspectRatio ?? prev.defaultAspectRatio ?? '16:9',
        defaultResolution: patch.defaultResolution ?? prev.defaultResolution ?? '720p',
        customAgentModels:
          patch.customAgentModels !== undefined
            ? { ...(prev.customAgentModels ?? {}), ...patch.customAgentModels }
            : (prev.customAgentModels ?? {}),
        ...nextUiPrefs,
        ...mergedOpenSkydivePosition(patch.openSkydivePosition, unreadable ? undefined : prev.openSkydivePosition,
          uiPreferenceSource === 'migrated'),
      };
      nextSettings = merged;
      const cleanedSources = sanitizeUiPreferenceSources(nextSources, nextUiPrefs);
      const nextConfig: OpenTvConfigFile = { ...cfg, settings: merged };
      // Let idle CLI/MCP processes detect an intervening opt-out even after a new grant.
      if (prior.telemetryEnabled && !merged.telemetryEnabled) {
        nextConfig.telemetryRevocation = (Number.isSafeInteger(cfg.telemetryRevocation) ? Number(cfg.telemetryRevocation) : 0) + 1;
      }
      if (patchUiPrefs.locale && uiPreferenceSource === 'explicit') delete nextConfig.desktopLocaleDefault;
      if (Object.keys(cleanedSources).length > 0) nextConfig.uiPreferenceSources = cleanedSources;
      else delete nextConfig.uiPreferenceSources;
      if (cfg.settings?.telemetryEnabled !== true || cfg.settings.diagnosticsEnabled !== true ||
          !merged.telemetryEnabled || !merged.diagnosticsEnabled) delete nextConfig.nativeCrashReportsEnabled;
      return nextConfig;
    });
    return nextSettings ?? this.getUserSettings();
  }

  async upsertProvider(input: ProviderSaveInput): Promise<ProviderConfig> {
    const id = input.id.trim();
    if (!id) throw new Error('Provider id is required');
    if (id === 'opendesign-account' || input.kind === 'opendesign-account') {
      throw new Error('This provider is not available in local mode.');
    }

    let updatedRecord: ProviderConfig | null = null;
    await this.writeConfigFile((cfg, { unreadable }) => {
      if (id === 'local-minimax-h3' && unreadable) throw new Error('Cannot register H3 in an unreadable configuration');
      const defaults = buildDefaultProviders();
      const fallback = defaults.find(provider => provider.id === id);
      const existingList = writableProviders(cfg, defaults);
      const idx = existingList.findIndex((p) => p.id === id);
      const stored = existingList[idx];
      if (hasEncryptedKey(stored) && !this.secrets) {
        throw new Error(`Edit protected API keys in ${BRAND.displayName} Desktop or use a separate CLI configuration.`);
      }
      const prev = stored ? withDefaultKey(stored, fallback) : fallback;
      if (input.createOnly && prev) {
        throw new Error('Cannot add a duplicate provider. Choose a different name. 供应商已存在，请换一个名称。');
      }
      if (endpointChanged(prev, input)) {
        throw new Error('Cannot save changed provider settings. Reload and retry. 供应商配置已变更，请刷新后重试。');
      }

      const kind: ProviderKind =
        input.kind ??
        prev?.kind ??
        (id === 'opendesign-account'
          ? 'opendesign-account'
          : id === 'atlascloud'
            ? 'atlascloud'
            : id === 'fal'
              ? 'fal'
              : id === 'wavespeed'
                ? 'wavespeed'
                : id === 'local-minimax-h3' || id.startsWith('local-')
                  ? 'local-video'
                  : 'openai-compatible');

      const nextBaseUrl = (input.baseUrl ?? prev?.baseUrl)?.trim() || undefined;
      if (workspaceMember && (kind === 'local-video' || (nextBaseUrl && URL.parse(nextBaseUrl)?.protocol !== 'https:'))) {
        throw new Error('Choose a cloud provider with a public HTTPS endpoint.');
      }
      if ((id === 'lingke' || kind === 'lingke') && (id !== 'lingke' || kind !== 'lingke' || nextBaseUrl !== LINGKE_URL)) {
        throw new Error('MiniMax H3 requires its built-in provider and fixed API endpoint.');
      }
      if ((prev?.apiKey?.trim() || hasEncryptedKey(stored)) && prev && input.apiKey === undefined &&
        (kind !== prev.kind || nextBaseUrl !== (prev.baseUrl?.trim() || undefined))) {
        throw new MissingProviderCredentialsError(
          'Re-enter the API Key for the new Base URL or provider type. 更改地址或供应商类型后，请重新填写 API Key。',
        );
      }

      const nextApiKey = input.apiKey !== undefined ? input.apiKey.trim() : stored?.apiKey;

      const next: ProviderConfig = {
        id,
        kind,
        name: input.name?.trim() || prev?.name || id,
        enabled: input.enabled ?? prev?.enabled ?? true,
        ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
        ...(nextApiKey ? { apiKey: nextApiKey } : {}),
        ...(input.defaultTextModel !== undefined ? { defaultTextModel: input.defaultTextModel } : prev?.defaultTextModel ? { defaultTextModel: prev.defaultTextModel } : {}),
        ...(input.defaultImageModel !== undefined ? { defaultImageModel: input.defaultImageModel } : prev?.defaultImageModel ? { defaultImageModel: prev.defaultImageModel } : {}),
        ...(input.defaultVideoModel !== undefined ? { defaultVideoModel: input.defaultVideoModel } : prev?.defaultVideoModel ? { defaultVideoModel: prev.defaultVideoModel } : {}),
        ...(input.defaultAudioModel !== undefined ? { defaultAudioModel: input.defaultAudioModel } : prev?.defaultAudioModel ? { defaultAudioModel: prev.defaultAudioModel } : {}),
        ...(input.customModels !== undefined ? { customModels: input.customModels } : prev?.customModels ? { customModels: prev.customModels } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : prev?.notes ? { notes: prev.notes } : {}),
        updatedAt: new Date().toISOString(),
      };

      if (hasEncryptedKey(stored) && input.apiKey === undefined) {
        existingList[idx] = { ...stored, ...next };
      } else if (idx >= 0) existingList[idx] = next;
      else existingList.push(next);

      updatedRecord = existingList[idx] ?? next;
      return { ...cfg, providers: existingList };
    });

    resetCompatibleFailures(id);
    return sanitizeProviderForClient(withDefaultKey(await openProvider(updatedRecord!, this.secrets),
      buildDefaultProviders().find(provider => provider.id === id)));
  }

  async deleteProvider(id: string): Promise<boolean> {
    let removed = false;
    await this.writeConfigFile((cfg) => {
      const existingList = writableProviders(cfg, buildDefaultProviders());
      if (!this.secrets && existingList.some(p => p.id === id && hasEncryptedKey(p))) {
        throw new Error(`Delete protected providers in ${BRAND.displayName} Desktop.`);
      }
      const filtered = existingList.filter((p) => p.id !== id);
      removed = filtered.length !== existingList.length;
      return { ...cfg, providers: filtered };
    });
    if (removed) resetCompatibleFailures(id);
    return removed;
  }

  async withWorkflowAccount<T>(expectedScope: string | undefined, run: () => Promise<T>) {
    if (expectedScope && expectedScope !== 'local') {
      throw new MissingProviderCredentialsError('Reload the local workspace before continuing.');
    }
    return run();
  }

  // Compatibility for the workflow and draft APIs. Never inspect an external login.
  async getAccountStatus(_refresh = false): Promise<AccountStatus> {
    return { mode: 'byok', signedIn: false, connectorInstalled: false, checkedAt: new Date().toISOString() };
  }

  async startAccountLogin(_options?: StartLoginOptions): Promise<AccountStatus> {
    throw new Error('Sign-in is unavailable in local mode.');
  }

  async logoutAccount(): Promise<AccountStatus> {
    return this.getAccountStatus();
  }

  async getCanvasDraftScope() {
    return 'local';
  }

  async getAgentSessionIdentity(): ReturnType<typeof getAgentSessionIdentity> {
    return undefined;
  }

  async getAgentLinkProfile(_usage: 'catalog' | 'turn' | 'dispatch' = 'catalog'): ReturnType<typeof getOpenDesignAgentLinkProfile> {
    return null;
  }

  async getAccountBalanceUsd(_expectedScope?: string): Promise<number | null> {
    return null;
  }

  async setActiveOpenDesignWorkspace(_workspaceId: string): Promise<AccountStatus> {
    throw new Error('This workspace is local.');
  }

  async testProvider(id: string, input: ProviderTestInput = {}): Promise<ProviderTestResult> {
    const providers = await this.loadInternalProviders();
    const provider = providers.find((p) => p.id === id);
    if (!provider) return { ok: false, message: `Provider "${id}" not found.` };
    if (provider.credentialError === 'API_KEY_UNREADABLE' && !input.apiKey?.trim()) {
      return { ok: false, message: unreadableKeyMessage(id) };
    }
    if (endpointChanged(provider, input)) {
      return { ok: false, message: 'Provider settings changed. Reload before testing. 供应商配置已变更，请刷新后重试。' };
    }
    const started = Date.now();
    try {
      const rawKey = (input.apiKey ?? provider.apiKey)?.trim();
      if (rawKey && (/[\x00-\x1f\x7f]/.test(rawKey) || /[^\x00-\xff]/.test(rawKey))) {
        return { ok: false, message: 'Invalid API key.' };
      }
      if (provider.kind === 'local-video') {
        const draftBaseUrl = input.baseUrl?.trim();
        const testBaseUrl = draftBaseUrl || provider.baseUrl;
        const changed = Boolean(draftBaseUrl) && draftBaseUrl !== provider.baseUrl;
        if (changed) {
          let parsed: URL | null = null;
          try {
            parsed = new URL(draftBaseUrl!);
          } catch {
            parsed = null;
          }
          if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
            return buildProviderConnectionFailure(new TypeError('Invalid URL'), {
              providerKind: 'local-video',
              baseUrl: draftBaseUrl,
              latencyMs: Date.now() - started,
            });
          }
          if (provider.apiKey && !input.apiKey?.trim()) {
            return { ok: false, message: 'Enter an API Key for the new Base URL.' };
          }
        }
        const testApiKey = changed ? input.apiKey?.trim() : rawKey;
        return testLocalVideoConnection({
          ...provider,
          ...(testBaseUrl ? { baseUrl: testBaseUrl } : {}),
          ...(testApiKey !== undefined ? { apiKey: testApiKey } : {}),
        });
      }
      const baseUrl = input.baseUrl?.trim() ?? provider.baseUrl;
      const changed = provider.kind === 'fal' ? falCatalogUrl(baseUrl) !== falCatalogUrl(provider.baseUrl) : baseUrl !== provider.baseUrl;
      if (changed && provider.apiKey && !input.apiKey?.trim()) {
        return { ok: false, message: 'Enter an API Key for the new Base URL.' };
      }
      const apiKey = rawKey;
      if (providerNeedsApiKey({ ...provider, baseUrl, apiKey })) {
        return { ok: false, message: `${provider.name} API key is required.` };
      }
      let models: ModelDescriptor[];
      let catalogError: unknown;
      if (provider.kind === 'atlascloud') {
        if (!input.catalogOnly && input.apiKey === undefined) return testAtlasCloudConnection({ baseUrl, apiKey });
        try {
          models = await fetchAtlasCloudModels({ baseUrl, apiKey, preview: true });
        } catch (error) {
          if (classifyProviderConnectionError(error)) {
            return buildProviderConnectionFailure(error, {
              providerKind: 'atlascloud',
              baseUrl,
              apiKey,
              latencyMs: Date.now() - started,
            });
          }
          models = [];
        }
      } else if (provider.kind === 'openai-compatible') {
        if (!baseUrl) return { ok: false, message: 'Base URL is required.' };
        if (!input.catalogOnly) return testCompatibleConnection({ providerId: id, baseUrl, apiKey });
        let failed = false;
        models = await listCompatibleModels({
          providerId: id, baseUrl, apiKey, customModels: provider.customModels, preview: true,
          onCatalogFailure: (error) => {
            failed = true;
            if (error !== undefined) catalogError = error;
          },
        });
        if (failed) {
          if (catalogError !== undefined && classifyProviderConnectionError(catalogError)) {
            return buildProviderConnectionFailure(catalogError, {
              providerKind: 'openai-compatible',
              baseUrl,
              apiKey,
              latencyMs: Date.now() - started,
            });
          }
          return { ok: false, message: 'Failed to fetch the model catalog.' };
        }
      } else if (provider.kind === 'fal') {
        models = await listFalModels({
          apiKey,
          baseUrl,
          preview: true,
          onCatalogError: (error) => { catalogError = error; },
        });
        if (!models.length && catalogError !== undefined && classifyProviderConnectionError(catalogError)) {
          return buildProviderConnectionFailure(catalogError, {
            providerKind: 'fal',
            baseUrl: falCatalogUrl(baseUrl),
            apiKey,
            latencyMs: Date.now() - started,
          });
        }
      } else if (provider.kind === 'lingke') {
        if (baseUrl !== LINGKE_URL || !apiKey) return { ok: false, message: 'Check the MiniMax H3 endpoint and key.' };
        models = await listLingkeModels(apiKey, AbortSignal.timeout(15_000), true);
      } else if (provider.kind === 'wavespeed') {
        models = await listWaveSpeedModels({
          apiKey,
          baseUrl,
          preview: true,
          onCatalogError: (error) => { catalogError = error; },
        });
        if (!models.length && catalogError !== undefined && classifyProviderConnectionError(catalogError)) {
          return buildProviderConnectionFailure(catalogError, {
            providerKind: 'wavespeed',
            baseUrl,
            apiKey,
            latencyMs: Date.now() - started,
          });
        }
      } else {
        return { ok: false, message: `Unsupported provider kind: ${provider.kind}` };
      }
      return {
        ok: models.length > 0,
        message: models.length > 0 ? `Connected (${models.length} models).` : 'Catalog request failed or returned 0 models.',
        models: models.map(model => ({ ...model, providerId: id })),
        modelCount: models.length,
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      return buildProviderConnectionFailure(error, {
        providerKind: provider.kind,
        baseUrl: provider.kind === 'lingke' ? undefined : input.baseUrl?.trim() || provider.baseUrl,
        apiKey: (input.apiKey ?? provider.apiKey)?.trim(),
        latencyMs: Date.now() - started,
      });
    }
  }

  async estimateMediaCostUsd(_body: unknown, _scope?: string): Promise<number | null> {
    return null;
  }

  async listModelsWithWarnings(opts: CatalogQuery = {}): Promise<ModelCatalog> {
    const cacheKey = `${opts.modality ?? ''}|${opts.providerId ?? ''}|${opts.query?.trim().toLowerCase() ?? ''}`;
    const flightKey = (opts.retry === 'background' ? 'hidden:' : 'active:') + cacheKey;
    const now = Date.now();
    const cached = this.modelCatalogCache.get(cacheKey);
    if (!opts.refresh && !opts.signal) {
      if (cached && now - cached.fetchedAt < MODEL_CATALOG_CACHE_TTL_MS &&
        (opts.retry === 'background' || cached.retries.every(deadline => now < deadline()))) {
        return cached.result;
      }
      const inFlight = this.modelCatalogInFlight.get(flightKey);
      if (inFlight) return inFlight;
    }

    const epoch = this.modelCatalogEpoch;
    const request = ++this.catalogRequest;
    const promise = (async () => {
      const providers = (await this.loadInternalProviders(true)).filter(p => !opts.providerId || p.id === opts.providerId);
      const retries: Array<() => number> = [];
      const result = await this.collectModelsWithWarnings(providers.filter(p => p.enabled), opts,
        deadline => { if (deadline) retries.push(deadline); });
      result.warnings.push(...credentialWarnings(providers));
      // A slower partial lookup must not overwrite a recovered catalog.
      if ((this.modelCatalogCache.get(cacheKey)?.request ?? 0) > request) return result;
      if (this.modelCatalogEpoch === epoch && !result.warnings.some(w => w.code === 'KEYCHAIN_UNAVAILABLE' || w.code === 'API_KEY_UNREADABLE')) {
        this.modelCatalogCache.set(cacheKey, { request, fetchedAt: Date.now(), result, retries });
      }
      return result;
    })();

    if (!opts.refresh && !opts.signal) this.modelCatalogInFlight.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      if (this.modelCatalogInFlight.get(flightKey) === promise) this.modelCatalogInFlight.delete(flightKey);
    }
  }

  async listModels(opts: CatalogQuery = {}): Promise<ModelDescriptor[]> {
    opts.signal?.throwIfAborted();
    const { models } = await this.listModelsWithWarnings(opts);
    opts.signal?.throwIfAborted();
    return models;
  }

  /**
   * Non-blocking catalog lookup for latency-sensitive paths (e.g. system prompt construction).
   * Returns cached catalog immediately (refreshing in background if stale) and caps cold
   * remote fetches so slow/unreachable providers never stall Agent turn startup.
   */
  async listModelsFast(timeoutMs = 250): Promise<ModelDescriptor[]> {
    const cacheKey = '||';
    const cached = this.modelCatalogCache.get(cacheKey);
    if (cached) {
      if (cached.retries.some(deadline => Date.now() >= deadline()) || Date.now() - cached.fetchedAt >= MODEL_CATALOG_CACHE_TTL_MS) {
        void this.listModelsWithWarnings({}).catch(() => {});
      }
      return cached.result.models;
    }
    const fetchPromise = this.listModels({}).catch(() => CURATED_MODELS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fetchPromise,
        new Promise<ModelDescriptor[]>((resolve) => {
          timer = setTimeout(() => resolve(CURATED_MODELS), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async collectModelsWithWarnings(
    enabledProviders: ProviderConfig[],
    opts: CatalogQuery,
    onCatalogFailure?: (retryAt?: () => number) => void,
  ): Promise<ModelCatalog> {
    const warnings: ModelCatalogWarning[] = [];
    const lists = await Promise.all(
      enabledProviders.map(async (p): Promise<ModelDescriptor[]> => {
        const reportFailure = (_error?: unknown, retryAt?: () => number) => {
          onCatalogFailure?.(retryAt);
          if (opts.refresh) warnings.push({
            providerId: p.id, code: 'provider_catalog_failed', message: 'Failed to fetch the provider catalog.',
          });
        };
        if (p.kind === 'atlascloud') {
          const models = await fetchAtlasCloudModels({
            onCatalogFailure: reportFailure,
            baseUrl: p.baseUrl,
            apiKey: p.apiKey,
            forceRefresh: opts.refresh,
            signal: opts.signal && AbortSignal.any([opts.signal, AbortSignal.timeout(15_000)]),
          }).catch(() => { opts.signal?.throwIfAborted(); return CURATED_MODELS; });
          return annotateProviderModels(p, models);
        }
        if (p.kind === 'openai-compatible' && p.baseUrl) {
          const models = await listCompatibleModels({
            onCatalogFailure: reportFailure,
            providerId: p.id,
            baseUrl: p.baseUrl,
            apiKey: p.apiKey,
            customModels: p.customModels,
            retry: opts.retry === 'manual' && opts.retryProvider && opts.retryProvider !== p.id ? 'automatic' : opts.retry,
            forceRefresh: opts.refresh,
            signal: opts.signal,
          });
          return annotateProviderModels(p, models);
        }
        if (p.kind === 'lingke') {
          if (p.apiKey) {
            try {
              const models = await listLingkeModels(p.apiKey, opts.signal, opts.refresh, opts.modality === 'audio' ? 'audio' : opts.modality === 'video' ? 'video' : undefined);
              return annotateProviderModels(p, models);
            } catch (error) {
              opts.signal?.throwIfAborted();
              reportFailure(error);
              return [];
            }
          }
          return annotateProviderModels(p, opts.modality === 'audio' ? [] : [lingkeModel()]);
        }
        if ((p.kind === 'fal' || p.kind === 'wavespeed') && p.apiKey?.trim()) {
          if (opts.modality === 'text') return [];
          const list = p.kind === 'fal' ? listFalModels : listWaveSpeedModels;
          const models = await list({ apiKey: p.apiKey, baseUrl: p.baseUrl, forceRefresh: opts.refresh });
          return models.map(model => ({ ...model, providerId: p.id }));
        }
        if (p.kind === 'local-video') {
          if (opts.modality === 'text' || opts.modality === 'audio') return [];
          return listLocalVideoModels(p);
        }
        return [];
      }),
    );

    opts.signal?.throwIfAborted();
    const seen = new Set<string>();
    let combined: ModelDescriptor[] = [];
    for (const group of lists) {
      for (const m of group) {
        const key = `${m.providerId}::${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        combined.push(m);
      }
    }

    if (opts.modality) {
      combined = combined.filter((m) => m.modality === opts.modality);
    }
    if (opts.query?.trim()) {
      const q = opts.query.trim().toLowerCase();
      combined = combined.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          m.displayName.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          m.categories.some((c) => c.toLowerCase().includes(q)) ||
          m.aliases?.some((a) => a.toLowerCase().includes(q)) ||
          (m.description?.toLowerCase().includes(q) ?? false),
      );
    }
    return { models: combined, warnings };
  }

  private async collectModels(
    enabledProviders: ProviderConfig[],
    opts: { modality?: ModelModality; query?: string; refresh?: boolean },
  ): Promise<ModelDescriptor[]> {
    const { models } = await this.collectModelsWithWarnings(enabledProviders, opts);
    return models;
  }

  async mediaCatalog(requests: MediaRequest[], providers?: ProviderConfig[], accountModels?: ModelDescriptor[]) {
    const all = providers ?? (requests.length ? await this.loadInternalProviders() : []);
    const channels = all.filter(p => (p.kind === 'openai-compatible' || p.kind === 'atlascloud') &&
      isByokProviderReady(p) && requests.some(req => !req.providerId || p.id === req.providerId));
    let incomplete = false;
    const { models } = await this.collectModelsWithWarnings(channels, {}, () => { incomplete = true; });
    const atlas = channels.some(p => p.kind === 'atlascloud');
    const useAccount = (req: MediaRequest) => !req.prefix && (req.providerId === 'opendesign-account' ||
      (!atlas && (!req.providerId || req.providerId === 'atlascloud')));
    const account = requests.some(useAccount) ? accountModels ?? await this.collectModels(
      all.filter(p => p.enabled && p.kind === 'opendesign-account'), {},
    ) : [];
    const ark = channels.filter(channel => isArkProvider(channel.id, channel.baseUrl ?? ''));
    return (type: string, request: MediaRequest) => {
      const knownArk = ark.length === 1 && isArkMediaModel(type, request.model) &&
        models.some(entry => entry.providerId === ark[0].id && entry.modality === type && entry.id === request.model);
      return matchMedia(models, type, request, incomplete && channels.length > 1 && !knownArk, useAccount(request) ? account : []);
    };
  }

  async resolveModel(
    modelIdOrAlias?: string,
    fallbackModality: ModelModality = 'text',
    explicitProviderId?: string,
    signal?: AbortSignal,
    options?: ResolveModelContext | boolean,
  ): Promise<{ model: ModelDescriptor; provider: ProviderConfig }> {
    const context = typeof options === 'boolean' ? { requireProvider: options } : options;
    const requireProvider = context?.requireProvider;
    const providers = await this.loadInternalProviders();
    checkSavedKey(providers, explicitProviderId);
    let rawId = modelIdOrAlias?.trim() || '';
    const defaultLingkeModel = !rawId && !explicitProviderId && (fallbackModality === 'video' || fallbackModality === 'audio')
      ? (await this.getUserSettings()).defaultModels?.[fallbackModality] ?? ''
      : '';
    if (explicitProviderId === 'opendesign-account' || (rawId.startsWith('opendesign:') &&
        !(context?.requireTextModel && explicitProviderId))) {
      throw new ModelUnavailableError(rawId, 'This provider was removed. Choose a configured model for this node.');
    }
    if (explicitProviderId === 'lingke' || rawId.startsWith(LINGKE_MODEL_PREFIX) ||
        defaultLingkeModel.startsWith(LINGKE_MODEL_PREFIX)) {
      if ((fallbackModality !== 'video' && fallbackModality !== 'audio') ||
          (explicitProviderId && explicitProviderId !== 'lingke')) {
        throw new ModelUnavailableError(rawId, 'MiniMax H3 media models require video or audio modality and the built-in media provider.');
      }
      const provider = providers.find(p => p.id === 'lingke' && p.kind === 'lingke');
      if (!provider?.enabled || !provider.apiKey?.trim() || provider.baseUrl !== LINGKE_URL) {
        throw new MissingProviderCredentialsError('Enable MiniMax H3 and save its API key in Settings. No fallback is authorized.');
      }
      let modelName = rawId.startsWith(LINGKE_MODEL_PREFIX)
        ? rawId.slice(LINGKE_MODEL_PREFIX.length)
        : rawId || (defaultLingkeModel.startsWith(LINGKE_MODEL_PREFIX) ? defaultLingkeModel.slice(LINGKE_MODEL_PREFIX.length) : '');
      if (!modelName && fallbackModality === 'video') modelName = LINGKE_H3.slice(LINGKE_MODEL_PREFIX.length);
      if (!modelName && fallbackModality === 'audio') {
        const available = await listLingkeModels(provider.apiKey, signal, false, 'audio');
        const matching = context?.mode ? available.find(item => item.available !== false && modelMatchesMediaMode(item, 'audio', context.mode!)) : undefined;
        modelName = (matching ?? available.find(item => item.available !== false))?.id.slice(LINGKE_MODEL_PREFIX.length) ?? '';
      }
      if (!modelName) throw new ModelUnavailableError(rawId, 'MiniMax H3 model ID is missing.');
      return { model: lingkeModel(modelName, { modality: fallbackModality }), provider };
    }
    if (!rawId && (fallbackModality === 'image' || fallbackModality === 'video')) {
      const selected = providers.find(p => p.enabled && p.id === explicitProviderId);
      if (selected?.kind === 'openai-compatible') {
        const defaults = { image: selected.defaultImageModel, video: selected.defaultVideoModel };
        rawId = defaults[fallbackModality]?.trim() ?? '';
        if (!rawId) {
          if (missingArkKey(providers, fallbackModality, rawId, selected.id)) throw new MissingArkCredentialsError();
          throw new MissingProviderCredentialsError(missingMediaModel(selected.id, fallbackModality, rawId));
        }
      }
    }
    const defaultAtlasId = resolveDefaultAtlasModel(fallbackModality, context);
    let resolvedId = rawId ? resolveModelAlias(rawId) : defaultAtlasId;

    // local/ is an explicit route even without a separate GUI provider choice.
    const localOnly = resolvedId.startsWith('local/');
    // A confirmed billing choice is stronger than a stale provider hint on an old node.
    // Constrain discovery as well as dispatch, including explicit model prefix routes.
    const enabled = providers.filter(p => p.enabled && (!requireProvider || p.id === explicitProviderId)
      && (!localOnly || p.kind === 'local-video'));
    if (localOnly && !enabled.length) {
      throw new MissingProviderCredentialsError('Local model requires an enabled local-video provider. No fallback is authorized.');
    }
    if (context?.requireTextModel && explicitProviderId &&
        !enabled.some(p => p.id === explicitProviderId && !providerNeedsApiKey(p))) {
      throw new UnavailableSessionModelError(rawId);
    }
    if (!enabled.length) {
      if (missingArkKey(providers, fallbackModality, rawId, explicitProviderId)) throw new MissingArkCredentialsError();
      if (requireProvider) throw new MissingProviderCredentialsError(`Required provider "${explicitProviderId}" is unavailable. No fallback is authorized.`);
      throw new MissingProviderCredentialsError('No provider is enabled. Enable a provider in Settings.');
    }

    const pickProvider = (providerId?: string, kind?: ProviderKind): ProviderConfig | undefined => {
      if (providerId) {
        const found = enabled.find((p) => p.id === providerId);
        if (found) return found;
      }
      if (kind) {
        const found = enabled.find((p) => p.kind === kind);
        if (found) return found;
      }
      return undefined;
    };

    let pinned = pickProvider(explicitProviderId);
    if (requireProvider && pinned) {
      const barePinnedId = rawId.startsWith(`${pinned.id}/`) ? rawId.slice(pinned.id.length + 1) : rawId;
      // Before catalog discovery, a pinned Ark model may still be a local alias or provider-prefixed ID.
      const alias = pinned.kind === 'openai-compatible'
        ? pinned.customModels?.find(m => m.modality === fallbackModality
          && m.aliases?.some(a => a.toLowerCase() === barePinnedId.toLowerCase()))
        : undefined;
      checkProviderSupport(pinned, fallbackModality, alias?.id ?? (barePinnedId === rawId ? resolvedId : resolveModelAlias(barePinnedId)));
      const prefixKind = resolvedId.startsWith('opendesign:') ? 'opendesign-account'
        : resolvedId.startsWith('fal:') ? 'fal'
        : resolvedId.startsWith('wavespeed:') ? 'wavespeed'
        : undefined;
      if (providerNeedsApiKey(pinned) || (prefixKind && prefixKind !== pinned.kind)) {
        if (missingArkKey(providers, fallbackModality, rawId, pinned.id)) throw new MissingArkCredentialsError();
        throw new MissingProviderCredentialsError(`Required provider "${pinned.id}" has no credentials or conflicts with the requested model. No fallback is authorized.`);
      }
    }
    const media = !localOnly && fallbackModality !== 'text' && mediaRequest(providers, fallbackModality, rawId, explicitProviderId);
    if (media) {
      const select = await this.mediaCatalog([media], enabled);
      const { entry: model, providerId, conflict, model: bare } = select(fallbackModality, media);
      if (!conflict) checkSavedKey(providers, providerId);
      const provider = pickProvider(providerId);
      if (!model && !conflict && missingArkKey(providers, fallbackModality, bare, providerId ?? media.prefix)) {
        const disabled = providers.find(item => !item.enabled && (!providerId || providerId === item.id) &&
          isArkProvider(item.id, item.baseUrl ?? '') && item.apiKey?.trim());
        if (disabled) throw new MissingArkCredentialsError(`Provider "${disabled.id}" is disabled. 请启用火山方舟（Volcengine Ark）。`);
        throw new MissingArkCredentialsError();
      }
      if (!conflict && providerId && !provider) {
        throw new MissingProviderCredentialsError(`Provider "${providerId}" is missing or disabled.`);
      }
      const reason = missingMediaModel(media.providerId ?? providerId, fallbackModality, rawId);
      if (provider && (providerNeedsApiKey(provider) || (!model && fallbackModality !== 'audio' && findCuratedModel(rawId)?.modality === fallbackModality))) {
        throw new MissingProviderCredentialsError([getProviderMissingCredentialReason(provider), reason].filter(Boolean).join('. '));
      }
      if (conflict || !model || !provider) throw new ModelUnavailableError(rawId, reason);
      if (!isModelAvailable(model)) throw buildUnavailableModelError(model);
      if (requireProvider) checkProviderSupport(provider, fallbackModality, model.id);
      return { model, provider };
    }

    const text = fallbackModality === 'text';
    const originalExplicitProviderId = explicitProviderId;
    const storedPinned = explicitProviderId
      ? providers.find((p) => p.id === explicitProviderId)
      : undefined;
    if (!localOnly && explicitProviderId && explicitProviderId !== 'atlascloud') {
      if (!pinned) {
        if (storedPinned && isArkProvider(storedPinned.id, storedPinned.baseUrl ?? '')) {
          if (storedPinned.apiKey?.trim()) {
            throw new MissingArkCredentialsError(`Provider "${storedPinned.id}" is disabled. 请启用火山方舟（Volcengine Ark）。`);
          }
          throw new MissingArkCredentialsError();
        }
        if (isArkProvider(explicitProviderId, '')) {
          throw new MissingArkCredentialsError();
        }
        throw new MissingProviderCredentialsError(`Provider "${explicitProviderId}" is missing or disabled.`);
      }
      if (providerNeedsApiKey(pinned)) {
        if (isArkProvider(pinned.id, pinned.baseUrl ?? '')) {
          throw new MissingArkCredentialsError();
        }
        throw new MissingProviderCredentialsError(
          `${pinned.name} API key is missing. 请在模型供应商设置中配置 ${pinned.name} API Key。`,
        );
      }
    }
    if (
      (localOnly && explicitProviderId && !pinned) ||
      (explicitProviderId === 'atlascloud' && ((pinned && providerNeedsApiKey(pinned)) || !pinned))
    ) {
      explicitProviderId = undefined;
    }
    const candidates = enabled.filter(p => (!explicitProviderId || p.id === explicitProviderId) && !providerNeedsApiKey(p));
    const allModels = await this.collectModels(candidates, { modality: fallbackModality });

    const matchesExplicitScope = (m: ModelDescriptor): boolean => {
      if (explicitProviderId) return m.providerId === explicitProviderId;
      if (!localOnly && originalExplicitProviderId === 'atlascloud') {
        return m.providerId === 'atlascloud' || m.providerKind === 'opendesign-account';
      }
      return true;
    };
    const matches = allModels.filter(m => matchesExplicitScope(m) && (
      m.id === resolvedId || m.id === rawId || m.aliases?.some(a => a.toLowerCase() === rawId.toLowerCase())
    ));
    if (context?.requireTextModel && !explicitProviderId && new Set(matches.map(m => m.providerId)).size > 1) {
      throw new UnavailableSessionModelError(rawId);
    }
    const exact = matches.find(m => m.id === resolvedId) ?? matches.find(m => m.id === rawId) ?? matches[0];

    if (exact) {
      if (!isModelAvailable(exact)) {
        if (rawId) {
          throw buildUnavailableModelError(exact);
        }
      } else if (
        exact.providerKind !== 'opendesign-account' ||
        openDesignModelSupportsRequest(exact, fallbackModality, {
          ...context,
          allowUnadvertisedImageModes: resolvedId.startsWith('opendesign:'),
        })
      ) {
        const provider = pickProvider(exact.providerId, exact.providerKind);
        if (provider && !providerNeedsApiKey(provider)) return { model: exact, provider };
      }
    }

    // Session history must never follow a synthetic model or a provider default
    // after a catalog miss. Account IDs have their own catalog check below.
    if (context?.requireTextModel && pinned?.defaultTextModel !== rawId) {
      throw new UnavailableSessionModelError(rawId);
    }

    if (requireProvider && pinned?.kind === 'local-video') {
      if (!rawId) {
        const preferred = fallbackModality === 'video' ? pinned.defaultVideoModel : pinned.defaultImageModel;
        const model = allModels.find(m => m.id === preferred && isModelAvailable(m)) ?? allModels.find(isModelAvailable);
        if (model) return { model, provider: pinned };
      }
      throw new Error(`Model "${resolvedId}" is not available for ${fallbackModality} on "${pinned.id}". Select a local model.`);
    }

    if (resolvedId.startsWith('fal:')) {
      if (pinned?.kind !== 'fal') checkSavedKey(providers, 'fal');
      const provider = pinned?.kind === 'fal' ? pinned : pickProvider('fal', 'fal');
      if (!provider?.apiKey?.trim()) throw new MissingProviderCredentialsError('fal.ai API key is missing.');
      if (provider) {
        return {
          model: {
            id: resolvedId,
            name: resolvedId,
            displayName: resolvedId,
            providerId: provider.id,
            providerKind: 'fal',
            modality: fallbackModality,
            categories: [],
            costTier: 'standard',
          },
          provider,
        };
      }
    }
    if (resolvedId.startsWith('wavespeed:')) {
      if (pinned?.kind !== 'wavespeed') checkSavedKey(providers, 'wavespeed');
      const provider = pinned?.kind === 'wavespeed' ? pinned : pickProvider('wavespeed', 'wavespeed');
      if (!provider?.apiKey?.trim()) throw new MissingProviderCredentialsError('WaveSpeed API key is missing.');
      if (provider) {
        return {
          model: {
            id: resolvedId,
            name: resolvedId,
            displayName: resolvedId,
            providerId: provider.id,
            providerKind: 'wavespeed',
            modality: fallbackModality,
            categories: [],
            costTier: 'standard',
          },
          provider,
        };
      }
    }

    if (localOnly) {
      const provider = pickProvider('local-minimax-h3', 'local-video');
      if (provider) {
        return {
          model: {
            id: resolvedId,
            name: resolvedId,
            displayName: `${resolvedId} (Local · Free)`,
            providerId: provider.id,
            providerKind: 'local-video',
            modality: fallbackModality,
            categories: ['local', 'free'],
            costTier: 'budget-10x',
            priceUsd: 0,
            priceLabel: 'Local · Free',
          },
          provider,
        };
      }
    }

    // Explicit provider fallback if requested (but never force a keyless AtlasCloud provider ahead of OpenDesign fallback,
    // and never route an incompatible modality to a text-only or media-only explicit BYOK provider).
    if (explicitProviderId) {
      const customProvider = pickProvider(explicitProviderId);
      if (
        customProvider &&
        customProvider.kind !== 'opendesign-account' &&
        (customProvider.kind !== 'atlascloud' || !providerNeedsApiKey(customProvider))
      ) {
        const supportsModality = (() => {
          if (customProvider.kind === 'atlascloud') return true;
          if (customProvider.kind === 'fal' || customProvider.kind === 'wavespeed') {
            return fallbackModality !== 'text';
          }
          if (customProvider.kind === 'local-video') {
            return fallbackModality === 'video' || fallbackModality === 'image';
          }
          if (customProvider.kind === 'openai-compatible') {
            const baseUrl = customProvider.baseUrl?.trim() ?? '';
            if (!baseUrl) return false;
            if (fallbackModality === 'text') return true;
            if (fallbackModality === 'video') {
              return (
                Boolean(customProvider.apiKey?.trim()) &&
                isArkVideoModel(customProvider.id, baseUrl, resolvedId)
              );
            }
            const hasExplicitModalityDefault =
              fallbackModality === 'image'
                ? Boolean(customProvider.defaultImageModel?.trim())
                : Boolean(customProvider.defaultAudioModel?.trim());
            if (hasExplicitModalityDefault) return true;
            if (
              allModels.some(
                (m) =>
                  m.providerId === customProvider.id &&
                  m.modality === fallbackModality &&
                  isModelAvailable(m),
              )
            ) {
              return true;
            }
            return Boolean(rawId) && !findCuratedModel(rawId);
          }
          return false;
        })();

        if (!supportsModality) {
          throw new MissingProviderCredentialsError(
            `Provider "${customProvider.id}" does not support ${fallbackModality} generation. 请前往「设置 → 模型供应商」配置支持该模态的渠道或登录 OpenDesign。`,
          );
        }

        const fallbackModelId =
          customProvider.kind === 'openai-compatible'
            ? rawId ||
              (fallbackModality === 'text'
                ? customProvider.defaultTextModel?.trim() || resolvedId
                : fallbackModality === 'image'
                  ? customProvider.defaultImageModel?.trim() || resolvedId
                  : fallbackModality === 'audio'
                    ? customProvider.defaultAudioModel?.trim() || resolvedId
                    : resolvedId)
            : resolvedId;

        return {
          model: {
            id: fallbackModelId,
            name: fallbackModelId,
            displayName: fallbackModelId,
            providerId: customProvider.id,
            providerKind: customProvider.kind,
            modality: fallbackModality,
            categories: [],
            costTier: 'standard',
          },
          provider: customProvider,
        };
      }
    }

    const curated = findCuratedModel(resolvedId) ?? CURATED_MODELS.find((m) => m.modality === fallbackModality);
    const atlas = pickProvider('atlascloud', 'atlascloud');
    if (atlas?.apiKey?.trim() && (!explicitProviderId || explicitProviderId === atlas.id)) {
      const model = curated && rawId === '' ? curated : curated && curated.id === resolvedId ? curated : {
        id: resolvedId,
        name: resolvedId,
        displayName: resolvedId,
        providerId: atlas.id,
        providerKind: 'atlascloud' as const,
        modality: fallbackModality,
        categories: [],
        costTier: 'standard' as const,
      };
      return { model, provider: atlas };
    }

    // Only configured compatible providers are eligible for fallback.
    let compat: ProviderConfig | undefined;
    const allowCompatFallback =
      !originalExplicitProviderId ||
      (originalExplicitProviderId === 'atlascloud' && (!rawId || text));
    compat ??=
      allowCompatFallback && fallbackModality !== 'video'
        ? enabled.find((p) => {
            if (p.kind !== 'openai-compatible' || !p.baseUrl?.trim() || providerNeedsApiKey(p)) {
              return false;
            }
            if (fallbackModality === 'text') return true;
            if (fallbackModality === 'audio' && isArkProvider(p.id, p.baseUrl)) return false;
            const hasExplicitModalityDefault =
              fallbackModality === 'image'
                ? Boolean(p.defaultImageModel?.trim())
                : Boolean(p.defaultAudioModel?.trim());
            if (hasExplicitModalityDefault) return true;
            return allModels.some(
              (m) => m.providerId === p.id && m.modality === fallbackModality && isModelAvailable(m),
            );
          })
        : undefined;
    if (compat) {
      const compatDefault =
        fallbackModality === 'text'
          ? compat.defaultTextModel || resolvedId
          : fallbackModality === 'image'
            ? compat.defaultImageModel || resolvedId
            : compat.defaultAudioModel || resolvedId;
      if (!text) {
        const { entry: model } = matchMedia(allModels, fallbackModality, { providerId: compat.id, model: compatDefault });
        if (!model) throw new ModelUnavailableError(compatDefault, missingMediaModel(compat.id, fallbackModality, compatDefault));
        if (!isModelAvailable(model)) throw buildUnavailableModelError(model);
        return { model, provider: compat };
      }
      return {
        model: {
          id: compatDefault,
          name: compatDefault,
          displayName: compatDefault,
          providerId: compat.id,
          providerKind: 'openai-compatible',
          modality: fallbackModality,
          categories: [],
          costTier: 'standard',
        },
        provider: compat,
      };
    }

    if (originalExplicitProviderId === 'atlascloud' && storedPinned && !storedPinned.enabled) {
      throw new MissingProviderCredentialsError(
        storedPinned.apiKey?.trim()
          ? 'AtlasCloud is disabled. 请在「设置 → 模型供应商」启用 AtlasCloud。'
          : 'AtlasCloud is disabled and API key is missing. 请在「设置 → 模型供应商」启用 AtlasCloud 并配置 API Key。',
      );
    }

    if (atlas && (!originalExplicitProviderId || originalExplicitProviderId === atlas.id)) {
      const modalityZh = MODALITY_ZH[fallbackModality];
      throw new MissingProviderCredentialsError(
        `AtlasCloud API key is missing. 缺少${modalityZh}模型供应商密钥（如 AtlasCloud / Fal / WaveSpeed）。`,
      );
    }

    const modalityZh = MODALITY_ZH[fallbackModality];
    throw new MissingProviderCredentialsError(
      `No enabled provider available for model "${rawId || fallbackModality}". 缺少${modalityZh}模型供应商密钥（如 AtlasCloud / Fal / WaveSpeed）。`,
    );
  }

  /**
   * Normalizes a node's `model` / `providerId` binding before persisting canvas nodes from
   * Agent sessions, MCP tools, Director auto-wiring, or entity extraction.
   *
   * - Preserves explicit configured BYOK models/providers (including AtlasCloud when its API key is set).
   * - When signed into OpenDesign without an AtlasCloud BYOK key, automatically binds empty or
   *   keyless AtlasCloud model IDs to an available `opendesign:*` model matching modality & mode
   *   so created nodes display and run directly on OpenDesign without manual per-node switching.
   */
  async resolveNodeModelBinding(input: NodeModelBindingInput): Promise<NodeModelBindingResult> {
    const modality = modalityForNodeType(input.nodeType);
    if (!modality) return {};

    let rawModel = input.model?.trim() || '';
    const rawProviderId = input.providerId?.trim() || '';
    if (rawModel.startsWith('opendesign:') || rawProviderId === 'opendesign-account') {
      // Retain the saved selection for old projects. Running it requires a new model.
      return { model: rawModel || undefined, providerId: rawProviderId || undefined };
    }
    const modeLower = (input.mode ?? '').trim().toLowerCase();
    if ((rawModel || rawProviderId === 'atlascloud') && atlasUpscalerForNode(input.nodeType, input)) {
      return { model: rawModel || undefined, providerId: 'atlascloud' };
    }

    // Plain text nodes without an explicit model or mode='llm' are static prompt passthrough nodes.
    if (input.nodeType === 'text' && !rawModel && modeLower !== 'llm') {
      return {};
    }

    const providers = await this.loadInternalProviders();
    checkSavedKey(providers, rawProviderId);
    const enabled = providers.filter((p) => p.enabled);

    const reconcileForPicked = (
      picked: ModelDescriptor,
      effectiveMode?: string,
    ): NodeModelBindingResult['reconciledParams'] => {
      // Only new shots opt in. A model change must never replace a user's voice.
      if (input.initializeVoice && input.nodeType === 'audio' && effectiveMode === 'text-to-speech') {
        const patch = reconcileNodeParamsForModel('audio', { mode: effectiveMode }, picked);
        return Object.keys(patch).length ? patch : undefined;
      }
      if (input.nodeType !== 'image' && input.nodeType !== 'video') return undefined;
      const { aspectRatio, resolution, durationSec } = input;
      const fullPatch = reconcileNodeParamsForModel(
        input.nodeType, { aspectRatio, resolution, durationSec, mode: effectiveMode }, picked,
      );
      const filtered: Partial<Pick<CanvasNodeData, 'aspectRatio' | 'resolution' | 'durationSec'>> = {};
      if (fullPatch.aspectRatio !== undefined && input.aspectRatio !== undefined) {
        filtered.aspectRatio = fullPatch.aspectRatio;
      }
      if (fullPatch.resolution !== undefined && input.resolution !== undefined) {
        filtered.resolution = fullPatch.resolution;
      }
      if (fullPatch.durationSec !== undefined && input.durationSec !== undefined) {
        filtered.durationSec = fullPatch.durationSec;
      }
      return Object.keys(filtered).length > 0 ? filtered : undefined;
    };

    const defaultLingkeModel = (modality === 'video' || modality === 'audio') && !rawModel && !rawProviderId
      ? (await this.getUserSettings()).defaultModels?.[modality] ?? ''
      : '';
    if ((modality === 'video' || modality === 'audio') && (rawModel === LINGKE_H3 || rawProviderId === 'lingke' ||
        rawModel.startsWith(LINGKE_MODEL_PREFIX) ||
        defaultLingkeModel.startsWith(LINGKE_MODEL_PREFIX))) {
      if (rawProviderId && rawProviderId !== 'lingke') {
        throw new ModelUnavailableError(rawModel, 'Conflicting MiniMax H3 provider and model.');
      }
      let modelName = rawModel.startsWith(LINGKE_MODEL_PREFIX)
        ? rawModel.slice(LINGKE_MODEL_PREFIX.length)
        : rawModel || (defaultLingkeModel.startsWith(LINGKE_MODEL_PREFIX) ? defaultLingkeModel.slice(LINGKE_MODEL_PREFIX.length) : '');
      if (!modelName && modality === 'video') modelName = LINGKE_H3.slice(LINGKE_MODEL_PREFIX.length);
      if (!modelName && modality === 'audio') {
        const selectedProvider = enabled.find(provider => provider.id === 'lingke' && provider.kind === 'lingke');
        if (selectedProvider?.apiKey) {
          const available = await listLingkeModels(selectedProvider.apiKey, undefined, false, 'audio');
          modelName = available.find(item => item.available !== false && modelMatchesMediaMode(item, 'audio', input.mode ?? 'text-to-speech'))?.id.slice(LINGKE_MODEL_PREFIX.length)
            ?? available.find(item => item.available !== false)?.id.slice(LINGKE_MODEL_PREFIX.length)
            ?? '';
        }
      }
      if (!modelName) return { providerId: 'lingke' };
      const model = lingkeModel(modelName, { modality });
      return { model: model.id, providerId: 'lingke', reconciledParams: reconcileForPicked(model, input.mode) };
    }
    const media = modality !== 'text' && mediaRequest(providers, modality, rawModel, rawProviderId || undefined);
    if (media && input.graphMedia) {
      if (!media.model && modality === 'audio') {
        media.model = enabled.find(provider => provider.id === media.providerId)?.defaultAudioModel?.trim() ?? '';
      }
      const match = input.graphMedia(input.nodeType, media);
      if (match.conflict) throw new ModelUnavailableError(rawModel, missingMediaModel(rawProviderId, modality, rawModel));
      if (modality === 'audio' && !match.providerId && /^doubao-seed-audio-/i.test(rawModel)) {
        return { providerId: 'volcengine-ark', model: rawModel };
      }
      return { model: match.model, providerId: match.providerId };
    } else if (media) {
      const previous = providers.find(p => p.id === input.previousProviderId && p.kind === 'openai-compatible');
      const target = media.providerId ?? (media.prefix ? undefined : previous?.id);
      const { model, provider } = await this.resolveModel(rawModel, modality, target, undefined, input);
      return { model: model.id, providerId: provider.id };
    }

    if (rawModel.startsWith('local/')) {
      const localProviderId = enabled.find((p) => p.kind === 'local-video')?.id || 'local-minimax-h3';
      return { model: rawModel, providerId: localProviderId };
    }
    if (rawModel.startsWith('fal:') || rawModel.startsWith('wavespeed:')) {
      const kind = rawModel.startsWith('fal:') ? 'fal' : 'wavespeed';
      const selected = providers.find(provider => provider.id === rawProviderId && provider.kind === kind);
      return { model: rawModel, providerId: selected?.id ?? kind };
    }

    const atlas = enabled.find((p) => p.kind === 'atlascloud');
    const atlasHasKey = Boolean(atlas?.apiKey?.trim());

    // Preserve explicit pinning to any enabled, credential-ready non-OpenDesign BYOK provider.
    if (rawProviderId) {
      const explicit = enabled.find((p) => p.id === rawProviderId);
      if (modality === 'audio' && rawProviderId !== 'atlascloud' && rawProviderId !== 'opendesign-account') {
        return { ...(rawModel ? { model: rawModel } : {}), providerId: rawProviderId };
      }
      if (explicit && isByokProviderReady(explicit)) {
        return { ...(rawModel ? { model: rawModel } : {}), providerId: explicit.id };
      }
    }

    // When AtlasCloud BYOK key is configured, preserve any explicit model/provider untouched
    // (dropping stale opendesign-account providerId when switching back to a non-opendesign model).
    if (atlasHasKey) {
      const safeProviderId =
        rawProviderId && rawProviderId !== 'opendesign-account'
          ? rawProviderId
          : rawModel
            ? atlas?.id
            : undefined;
      return {
        ...(rawModel ? { model: rawModel } : {}),
        ...(safeProviderId ? { providerId: safeProviderId } : {}),
      };
    }

    // Preserve models explicitly served by another ready BYOK provider (e.g. OpenAI-compatible or local-video).
    if (rawModel) {
      const readyByok = enabled.filter(
        (p) =>
          isByokProviderReady(p) &&
          (modality !== 'video' ||
            p.kind !== 'openai-compatible' ||
            Boolean(p.baseUrl?.trim() && isArkVideoModel(p.id, p.baseUrl, rawModel))),
      );
      if (readyByok.length > 0) {
        const resolvedAlias = resolveModelAlias(rawModel);
        const byokModels = await this.collectModels(readyByok, { modality }).catch(() => []);
        const matchedByok = byokModels.find(
          (m) =>
            isModelAvailable(m) &&
            (m.id === rawModel ||
              m.id === resolvedAlias ||
              m.aliases?.some((a) => a.toLowerCase() === rawModel.toLowerCase())),
        );
        if (matchedByok) {
          return { model: matchedByok.id, providerId: matchedByok.providerId };
        }
      }
    }

    return {
      ...(rawModel ? { model: rawModel } : {}),
      ...(rawProviderId ? { providerId: rawProviderId } : {}),
    };
  }

  async generateAdaptationText(opts: Pick<Parameters<typeof generateOpenDesignText>[0],
    'model' | 'messages' | 'temperature' | 'maxTokens' | 'signal'>) {
    const model = (await this.getUserSettings()).defaultModels?.text;
    if (!model || model.startsWith('opendesign:')) {
      throw new MissingProviderCredentialsError('Choose a text model in Settings before adapting a script.');
    }
    const messages = opts.messages.map(message => {
      if (Array.isArray(message.content)) {
        throw new Error('This workflow requires an explicitly configured vision provider.');
      }
      return { ...message, content: message.content };
    });
    return this.generateText({ ...opts, messages, model });
  }

  async reviewOpenDesignFrames(_input: FrameReviewRequest): Promise<string> {
    throw new Error('Remote frame review is unavailable in local mode.');
  }

  async generateText(req: TextGenerationRequest): Promise<TextGenerationResult> {
    return this.dispatchText(req);
  }

  private async dispatchText(req: TextGenerationRequest): Promise<TextGenerationResult> {
    const requested = req.model || (await this.getUserSettings()).defaultModels?.text;
    const localAgentId =
      !req.providerId || req.providerId === LOCAL_CODING_AGENT_PROVIDER_ID
        ? parseLocalCodingAgentId(requested, req.providerId)
        : undefined;
    if (localAgentId) {
      if (workspaceMember) throw new MissingProviderCredentialsError('Local agents are unavailable.');
      currentGeneration()?.resolved(LOCAL_CODING_AGENT_PROVIDER_ID, LOCAL_CODING_AGENT_PROVIDER_ID);
      await req.beforeDispatch?.();
      return generateLocalAgentText({
        agentId: localAgentId,
        messages: req.messages,
        responseFormat: req.responseFormat,
        onDelta: req.onDelta,
        onReasoningDelta: req.onReasoningDelta,
        signal: req.signal,
      });
    }
    currentGeneration()?.move('prepare');
    let resolved: { model: ModelDescriptor; provider: ProviderConfig };
    try {
      resolved = await this.resolveModel(requested, 'text', req.providerId, req.signal, {
        requireTextModel: req.requireExactProvider && !!req.model &&
          (!!req.providerId || req.model !== DEFAULT_MODEL_BY_MODALITY.text),
      });
    } catch (error) {
      if (!req.model && requested && error instanceof ModelUnavailableError) {
        resolved = await this.resolveModel(undefined, 'text', req.providerId, req.signal);
      } else {
        throw error;
      }
    }
    const { model, provider } = resolved;
    if (req.requireExactProvider && req.providerId && provider.id !== req.providerId) {
      throw new MissingProviderCredentialsError('The selected provider is unavailable.');
    }
    currentGeneration()?.resolved(model.id, provider.id, provider.kind);
    checkProviderSupport(provider, 'text');
    if (req.authorizeText && provider.kind !== 'opendesign-account') {
      const baseUrl = provider.kind === 'atlascloud'
        ? appendTextPath(new URL(provider.baseUrl || DEFAULT_ATLASCLOUD_BASE_URL), 'v1').href
        : provider.baseUrl;
      if (!baseUrl) throw new MissingProviderCredentialsError('Missing text endpoint.');
      await req.authorizeText({ providerId: provider.id, baseUrl, apiKey: provider.apiKey?.trim() ?? '' });
    }
    await req.beforeDispatch?.();

    if (provider.kind === 'atlascloud') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('AtlasCloud API key is missing. Set ATLASCLOUD_API_KEY or configure it in Settings.');
      const res = await generateAtlasText({
        redirect: req.authorizeText ? 'error' : undefined,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: model.id,
        messages: req.messages,
        tools: req.tools,
        temperature: req.temperature,
        maxTokens: req.maxTokens,
        stream: req.stream,
        responseFormat: req.responseFormat,
        onDelta: req.onDelta,
        onReasoningDelta: req.onReasoningDelta,
        signal: req.signal,
      });
      return {
        ...res,
        modelId: model.id,
        providerId: provider.id,
        estimatedCostUsd: computeEstimatedCostUsd(model.id),
      };
    }

    if (provider.kind === 'openai-compatible') {
      if (!provider.baseUrl) throw new Error(`Provider "${provider.id}" is missing baseUrl.`);
      const res = await generateByokText({
        redirect: req.authorizeText ? 'error' : undefined,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        conversationKey: req.conversationKey,
        model: model.id,
        messages: req.messages,
        tools: req.tools,
        temperature: req.temperature,
        maxTokens: req.maxTokens,
        stream: req.stream,
        responseFormat: req.responseFormat,
        onDelta: req.onDelta,
        onReasoningDelta: req.onReasoningDelta,
        signal: req.signal,
      });
      return {
        ...res,
        modelId: model.id,
        providerId: provider.id,
        estimatedCostUsd: 0,
      };
    }

    throw new Error(`Provider "${provider.id}" (${provider.kind}) does not support text generation.`);
  }

  async generateImage(req: ImageGenerationRequest): Promise<MediaGenerationResult> {
    currentGeneration()?.move('prepare');
    const { model, provider } = await this.resolveModel(req.model, 'image', req.requiredProviderId ?? req.providerId, req.signal, {
      requireProvider: req.requiredProviderId !== undefined,
      mode: req.mode,
      hasReferenceImages: Boolean(req.referenceImages?.length),
    });
    currentGeneration()?.resolved(model.id, provider.id, provider.kind);
    checkProviderSupport(provider, 'image');
    req = { ...req, referenceImages: withConsistencyImages(model, provider, req.referenceImages, req.consistencyImagePaths) };
    if (req.referenceImages?.length) assertImageReferenceSupport(model, provider, req.mode);
    // OpenDesign validates the catalog and uploads references before submitting a task.
    if (provider.kind !== 'opendesign-account') await req.beforeDispatch?.();

    if (req.referenceImages?.length && provider.kind !== 'openai-compatible') {
      for (const ref of req.referenceImages) {
        await validateProviderMediaInput(ref, 'image', { signal: req.signal });
      }
    }

    if (provider.kind === 'atlascloud') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('AtlasCloud API key is missing.');
      let atlasPolls = 0;
      const atlasStarted = Date.now();
      const res = await generateAtlasImage({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: model.id,
        prompt: req.prompt,
        negativePrompt: req.negativePrompt,
        aspectRatio: req.aspectRatio,
        resolution: req.resolution,
        outscale: req.outscale,
        referenceImages: req.referenceImages,
        extraParams: req.extraParams,
        onProgress: async (status) => {
          atlasPolls += 1;
          await req.onProgress?.(status);
          const elapsedSec = Math.max(0, Math.round((Date.now() - atlasStarted) / 1000));
          const pct = Math.min(88, 15 + Math.round((1 - Math.exp(-elapsedSec / 30)) * 73) + Math.min(4, atlasPolls));
          req.onProgressUpdate?.(pct, `生成图片中 (${status} · ${elapsedSec}s)...`);
        },
        signal: req.signal,
      });
      const downloaded = await Promise.all(res.urls.map((u) => downloadMediaOutput(u, { signal: req.signal })));
      const outputs = await saveOutputIfRequested(downloaded, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        predictionId: res.predictionId,
        estimatedCostUsd: computeEstimatedCostUsd(model.id, { count: outputs.length }),
        outputs,
      };
    }

    if (provider.kind === 'openai-compatible') {
      if (!provider.baseUrl) throw new Error(`Provider "${provider.id}" is missing baseUrl.`);
      const imgs = await generateCompatibleImage({
        ...req,
        descriptor: model,
        providerId: provider.id,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: model.id,
      });
      const outputs = await saveOutputIfRequested(imgs, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        estimatedCostUsd: 0,
        outputs,
      };
    }

    if (provider.kind === 'fal') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('fal API key is missing.');
      const res = await generateFalMedia({
        apiKey: provider.apiKey,
        model: model.id,
        modality: 'image',
        prompt: req.prompt,
        image: req.referenceImages?.[0],
        extraParams: req.extraParams,
        baseUrl: provider.baseUrl,
        signal: req.signal,
      });
      const downloaded = await Promise.all(res.urls.map((u) => downloadMediaOutput(u, { signal: req.signal })));
      const outputs = await saveOutputIfRequested(downloaded, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        predictionId: res.requestId,
        estimatedCostUsd: 0,
        outputs,
      };
    }

    if (provider.kind === 'wavespeed') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('WaveSpeed API key is missing.');
      const res = await generateWaveSpeedMedia({
        apiKey: provider.apiKey,
        model: model.id,
        modality: 'image',
        prompt: req.prompt,
        image: req.referenceImages?.[0],
        extraParams: req.extraParams,
        baseUrl: provider.baseUrl,
        signal: req.signal,
      });
      const downloaded = await Promise.all(res.urls.map((u) => downloadMediaOutput(u, { signal: req.signal })));
      const outputs = await saveOutputIfRequested(downloaded, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        predictionId: res.predictionId,
        estimatedCostUsd: 0,
        outputs,
      };
    }

    if (provider.kind === 'local-video') {
      const res = await generateLocalImage({
        baseUrl: provider.baseUrl || DEFAULT_LOCAL_H3_URL,
        apiKey: provider.apiKey,
        notes: provider.notes,
        model: model.id,
        prompt: req.prompt,
        aspectRatio: req.aspectRatio,
        resolution: req.resolution,
        signal: req.signal,
        onProgress: req.onProgress,
      });
      const outputs = await saveOutputIfRequested(res.outputs, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        predictionId: res.predictionId,
        estimatedCostUsd: 0,
        outputs,
      };
    }

    throw new Error(`Provider "${provider.id}" does not support image generation.`);
  }

  async recoverVideo(_order: Parameters<typeof recoverOpenDesignVideo>[0], _update: Parameters<typeof recoverOpenDesignVideo>[2]): ReturnType<typeof recoverOpenDesignVideo> {
    throw new Error('This order belongs to a removed provider. Select a configured video model to create a new take.');
  }

  async generateVideo(req: VideoGenerationRequest): Promise<MediaGenerationResult> {
    currentGeneration()?.move('prepare');
    const { model, provider } = await this.resolveModel(req.model, 'video', req.requiredProviderId ?? req.providerId, req.signal, {
      requireProvider: req.requiredProviderId !== undefined,
      mode: req.mode,
      hasFirstFrame: Boolean(req.image),
      hasLastFrame: Boolean(req.lastImage),
      hasReferenceImages: Boolean(req.referenceImages?.length),
      hasVideoInput: Boolean(req.video),
      hasAudioInput: Boolean(req.audio),
    });
    currentGeneration()?.resolved(model.id, provider.id, provider.kind);
    checkProviderSupport(provider, 'video', model.id);
    const videoMode = normalizeVideoMode(req.mode, model.id);
    if (req.audio && videoMode === 'lipsync') assertLipsyncAudioSupport(model, provider);
    const referenceOnly = videoMode === 'reference-to-video';
    const engine = provider.kind === 'local-video' ? detectLocalVideoEngine(provider) : undefined;
    const singleInput = provider.kind === 'fal' || provider.kind === 'wavespeed' || engine === 'sglang';
    if (referenceOnly && (singleInput || engine === 'comfyui' || engine === 'freevideo') && (req.referenceImages?.length ?? 0) > 1) {
      throw new Error('当前视频通道仅支持一张参考图，请移除多余图片或切换到支持多参考图的通道。');
    }
    const image = referenceOnly && singleInput ? req.referenceImages?.[0] : req.image;

    if (req.image) await validateProviderMediaInput(req.image, 'image', { signal: req.signal });
    if (req.lastImage) await validateProviderMediaInput(req.lastImage, 'image', { signal: req.signal });
    if (req.referenceImages?.length) {
      for (const ref of req.referenceImages) {
        await validateProviderMediaInput(ref, 'image', { signal: req.signal });
      }
    }
    if (req.video) await validateProviderMediaInput(req.video, 'video', { signal: req.signal });
    if (req.audio) await validateProviderMediaInput(req.audio, 'audio', { signal: req.signal });
    if (provider.kind === 'lingke') {
      const modelName = model.id.startsWith(LINGKE_MODEL_PREFIX)
        ? model.id.slice(LINGKE_MODEL_PREFIX.length)
        : LINGKE_H3.slice(LINGKE_MODEL_PREFIX.length);
      const result = await generateLingkeVideo(req, provider.apiKey!, this.lingkeTasks, modelName);
      return {
        modelId: model.id, providerId: provider.id, predictionId: result.predictionId,
        estimatedCostUsd: 0, // Lingke reports platform credits, not USD.
        outputs: await saveOutputIfRequested(result.outputs, req.saveToPath),
      };
    }

    if (provider.kind === 'openai-compatible' && provider.baseUrl) {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError(`Provider "${provider.id}" API key is missing.`);
      await req.onQueueState?.({ status: 'running', reason: 'direct' });
      if (isArkVideoModel(provider.id, provider.baseUrl, model.id)) {
        const result = await generateArkVideo({ ...req, baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: model.id }, this.arkTasks);
        return {
          modelId: model.id,
          providerId: provider.id,
          predictionId: result.predictionId,
          estimatedCostUsd: 0,
          outputs: await saveOutputIfRequested(result.outputs, req.saveToPath),
        };
      }
      const result = await generateFlow2ApiVideo({ ...req, baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: model.id });
      return {
        modelId: model.id,
        providerId: provider.id,
        estimatedCostUsd: 0,
        outputs: await saveOutputIfRequested(result.outputs, req.saveToPath),
      };
    }

    if (provider.kind !== 'opendesign-account') {
      await req.beforeDispatch?.();
      await req.onQueueState?.({ status: 'running', reason: 'direct' });
    }
    if (provider.kind === 'atlascloud') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('AtlasCloud API key is missing.');
      let atlasPolls = 0;
      const atlasStarted = Date.now();
      const res = await generateAtlasVideo({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: model.id,
        referenceOnly,
        prompt: req.prompt,
        image: req.image,
        lastImage: req.lastImage,
        referenceImages: req.referenceImages,
        video: req.video,
        audio: req.audio,
        duration: req.duration,
        resolution: req.resolution,
        aspectRatio: req.aspectRatio,
        generateAudio: req.generateAudio,
        extraParams: req.extraParams,
        onProgress: async (status) => {
          atlasPolls += 1;
          await req.onProgress?.(status);
          const elapsedSec = Math.max(0, Math.round((Date.now() - atlasStarted) / 1000));
          const pct = Math.min(88, 15 + Math.round((1 - Math.exp(-elapsedSec / 90)) * 73) + Math.min(3, atlasPolls));
          req.onProgressUpdate?.(pct, `生成视频中 (${status} · ${elapsedSec}s)...`);
        },
        signal: req.signal,
      });
      const downloaded = await Promise.all(res.urls.map((u) => downloadMediaOutput(u, { signal: req.signal })));
      const outputs = await saveOutputIfRequested(downloaded, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        predictionId: res.predictionId,
        estimatedCostUsd: computeEstimatedCostUsd(model.id, { durationSec: req.duration ?? 5 }),
        outputs,
      };
    }

    if (provider.kind === 'fal') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('fal API key is missing.');
      const res = await generateFalMedia({
        apiKey: provider.apiKey,
        model: model.id,
        modality: 'video',
        prompt: req.prompt,
        image,
        extraParams: req.extraParams,
        baseUrl: provider.baseUrl,
        signal: req.signal,
      });
      const downloaded = await Promise.all(res.urls.map((u) => downloadMediaOutput(u, { signal: req.signal })));
      const outputs = await saveOutputIfRequested(downloaded, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        predictionId: res.requestId,
        estimatedCostUsd: 0,
        outputs,
      };
    }

    if (provider.kind === 'wavespeed') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('WaveSpeed API key is missing.');
      const res = await generateWaveSpeedMedia({
        apiKey: provider.apiKey,
        model: model.id,
        modality: 'video',
        prompt: req.prompt,
        image,
        extraParams: req.extraParams,
        baseUrl: provider.baseUrl,
        signal: req.signal,
      });
      const downloaded = await Promise.all(res.urls.map((u) => downloadMediaOutput(u, { signal: req.signal })));
      const outputs = await saveOutputIfRequested(downloaded, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        predictionId: res.predictionId,
        estimatedCostUsd: 0,
        outputs,
      };
    }

    if (provider.kind === 'local-video') {
      const res = await generateLocalVideo({
        baseUrl: provider.baseUrl || DEFAULT_LOCAL_H3_URL,
        apiKey: provider.apiKey,
        notes: provider.notes,
        model: model.id,
        prompt: req.prompt,
        image,
        lastImage: req.lastImage,
        referenceImages: req.referenceImages,
        duration: req.duration,
        resolution: req.resolution,
        aspectRatio: req.aspectRatio,
        seed: typeof req.extraParams?.seed === 'number' ? req.extraParams.seed : undefined,
        signal: req.signal,
        onProgress: req.onProgress,
      });
      const outputs = await saveOutputIfRequested(res.outputs, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        predictionId: res.predictionId,
        estimatedCostUsd: 0,
        outputs,
      };
    }

    throw new Error(`Provider "${provider.id}" does not support video generation.`);
  }

  async validateSpeechVoice(model: ModelDescriptor, requested?: string, signal?: AbortSignal) {
    if (model.providerKind === 'opendesign-account') throw new ModelUnavailableError(model.id, 'Choose a configured audio model.');
    signal?.throwIfAborted();
  }

  async generateAudio(req: AudioGenerationRequest): Promise<MediaGenerationResult> {
    currentGeneration()?.move('prepare');
    const { model, provider } = await this.resolveModel(req.model, 'audio', req.requiredProviderId ?? req.providerId, req.signal, {
      requireProvider: req.requiredProviderId !== undefined,
      mode: req.mode,
      audioTrackKind: req.audioTrackKind,
    });
    currentGeneration()?.resolved(model.id, provider.id, provider.kind);
    checkProviderSupport(provider, 'audio');
    if (provider.kind === 'lingke') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('MiniMax H3 API key is missing.');
      const modelName = model.id.startsWith(LINGKE_MODEL_PREFIX)
        ? model.id.slice(LINGKE_MODEL_PREFIX.length)
        : '';
      if (!modelName) throw new ModelUnavailableError(model.id, 'MiniMax H3 audio model ID is missing.');
      if (modelName === LINGKE_AUDIO_SEPARATION_MODEL && req.audioInputs?.length !== 1) {
        throw new ModelUnavailableError(model.id, 'This model separates audio tracks. Attach or connect exactly one audio file first.');
      }
      const result = await generateLingkeAudio(req, provider.apiKey, modelName);
      return {
        modelId: model.id, providerId: provider.id, predictionId: result.predictionId,
        estimatedCostUsd: 0, outputs: await saveOutputIfRequested(result.outputs, req.saveToPath),
      };
    }
    if (provider.kind === 'fal' || provider.kind === 'wavespeed') {
      if (req.voice?.trim() || model.capabilities?.voiceRequired) {
        throw new ModelUnavailableError(model.id, 'Cannot verify the selected voice. 无法核实当前音色，请更换模型。');
      }
      await req.beforeDispatch?.();
    }

    if (provider.kind === 'atlascloud') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('AtlasCloud API key is missing.');
      const res = await generateAtlasAudio({
        beforeDispatch: req.beforeDispatch,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: model.id,
        prompt: req.prompt,
        voice: req.voice,
        duration: req.duration,
        categories: model.categories,
        extraParams: req.extraParams,
        onProgress: req.onProgress,
        signal: req.signal,
      });
      const downloaded = await Promise.all(res.urls.map((u) => downloadMediaOutput(u, { signal: req.signal })));
      const outputs = await saveOutputIfRequested(downloaded, req.saveToPath);
      return {
        modelId: model.id,
        voiceId: res.voiceId,
        providerId: provider.id,
        predictionId: res.predictionId,
        estimatedCostUsd: estimateModelGenerationCostUsd(model, {
          durationSec: req.duration,
          charCount: Array.from(req.prompt.trim()).length,
          count: outputs.length,
        }),
        outputs,
      };
    }

    if (provider.kind === 'openai-compatible') {
      if (!provider.baseUrl) throw new Error(`Provider "${provider.id}" is missing baseUrl.`);
      const mode = canonicalizeAudioRequest(req.mode, req.audioTrackKind);
      if (mode && mode !== 'text-to-speech') throw new ModelUnavailableError(model.id, `TTS cannot generate ${mode}.`);
      const { voice, blocked } = speechVoiceState(model, { voiceId: req.voice });
      if (blocked) throw new ModelUnavailableError(model.id, `Invalid TTS voice for ${model.id}. 请选择该模型支持的音色。`);
      if (!req.prompt.trim()) throw new Error('Speech text is empty. 请先填写台词。');
      await req.beforeDispatch?.();
      const speech = await generateCompatibleSpeech({
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model,
        input: req.prompt,
        voice,
        signal: req.signal,
      });
      const outputs = await saveOutputIfRequested([speech], req.saveToPath);
      return {
        modelId: model.id,
        voiceId: voice,
        providerId: provider.id,
        estimatedCostUsd: 0,
        outputs,
      };
    }

    if (provider.kind === 'fal') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('fal API key is missing.');
      const res = await generateFalMedia({
        apiKey: provider.apiKey,
        model: model.id,
        modality: 'audio',
        prompt: req.prompt,
        extraParams: req.extraParams,
        baseUrl: provider.baseUrl,
        signal: req.signal,
      });
      const downloaded = await Promise.all(res.urls.map((u) => downloadMediaOutput(u, { signal: req.signal })));
      const outputs = await saveOutputIfRequested(downloaded, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        predictionId: res.requestId,
        estimatedCostUsd: 0,
        outputs,
      };
    }

    if (provider.kind === 'wavespeed') {
      if (!provider.apiKey?.trim()) throw new MissingProviderCredentialsError('WaveSpeed API key is missing.');
      const res = await generateWaveSpeedMedia({
        apiKey: provider.apiKey,
        model: model.id,
        modality: 'audio',
        prompt: req.prompt,
        extraParams: req.extraParams,
        baseUrl: provider.baseUrl,
        signal: req.signal,
      });
      const downloaded = await Promise.all(res.urls.map((u) => downloadMediaOutput(u, { signal: req.signal })));
      const outputs = await saveOutputIfRequested(downloaded, req.saveToPath);
      return {
        modelId: model.id,
        providerId: provider.id,
        predictionId: res.predictionId,
        estimatedCostUsd: 0,
        outputs,
      };
    }

    throw new Error(`Provider "${provider.id}" does not support audio generation.`);
  }
}

let defaultProviderService: ProviderService | null = null;

export function getProviderService(): ProviderService {
  if (!defaultProviderService) {
    defaultProviderService = new ProviderService();
  }
  return defaultProviderService;
}

/**
 * Adapts `ProviderService` to `WorkflowExecutor`'s `ProviderGatewayLike` interface.
 */
export function createWorkflowProviderAdapter(service: ProviderService = getProviderService()) {
  // A production take includes voices. Only send it to the current account's
  // video reader, never to the default text model or another provider.
  const reviewVideo: TakeReviewer = async ({ system, prompt, video, signal, checkAccount }) => {
    signal.throwIfAborted();
    const catalogSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const models = await service.listModels({
      modality: 'text', providerId: 'opendesign-account', signal: catalogSignal,
    });
    catalogSignal.throwIfAborted();
    if (!models.some(m => m.id === 'opendesign:' + READER && isModelAvailable(m))) return '';
    await checkAccount?.();
    signal.throwIfAborted();
    const result = await service.generateAdaptationText({
      model: READER, signal, temperature: 0.1, maxTokens: 8192,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: video } },
        ] },
      ],
    });
    signal.throwIfAborted();
    return result.finishReason === 'length' ? '' : result.content?.trim() ?? '';
  };
  return {
    checksDispatch: true,
    withWorkflowAccount: <T>(run: () => Promise<T>) => service.withWorkflowAccount(undefined, run),
    listModels: service.listModels.bind(service),
    async preflightAdaptationMedia(nodes: CanvasNode[], signal?: AbortSignal) {
      const labels = { image: '图片', video: '视频', audio: '配音' };
      const requests = new Map<string, { type: keyof typeof labels; model: string }>();
      for (const { type, data } of nodes) {
        if (type !== 'image' && type !== 'video' && type !== 'audio') continue;
        const model = data.model?.trim();
        if (!model?.startsWith('opendesign:') || (data.providerId && data.providerId !== 'opendesign-account')) continue;
        requests.set(type + ':' + model, { type, model });
      }
      if (!requests.size) return;
      signal?.throwIfAborted();
      const account = await service.getAccountStatus();
      if (!account.signedIn) {
        if (account.error) throw new Error('暂时无法核实 OpenDesign 账号，请稍后重试。');
        throw new MissingProviderCredentialsError('请配置模型供应商，再继续开拍。');
      }
      const { models, warnings } = await service.listModelsWithWarnings({
        providerId: 'opendesign-account', refresh: true, signal,
      });
      signal?.throwIfAborted();
      // A catalog outage may return stale rows. It is not evidence of removal.
      if (warnings.some(w => w.code === 'media_catalog_failed')) return;
      for (const { type, model } of requests.values()) {
        const current = models.find(m => m.modality === type &&
          (m.id === model || m.aliases?.some(a => a.toLowerCase() === model.toLowerCase())));
        if (!isModelAvailable(current)) {
          const name = current?.displayName || model.slice('opendesign:'.length);
          throw new ModelUnavailableError(model,
            `当前工作区无法使用${labels[type]}模型「${name}」。请在「模型与声音设置」更换${labels[type]}模型后继续，已完成的素材会保留。`);
        }
      }
    },
    async validateMediaBindings(
      nodes: CanvasNode[],
      signal?: AbortSignal,
      contexts?: ReadonlyMap<string, ResolveModelContext>,
    ) {
      const providers = await service.listProviders();
      const atlasHasKey = providers.some(
        (p) => p.kind === 'atlascloud' && p.enabled && Boolean(p.hasApiKey),
      );
      const odEnabled = providers.some((p) => p.kind === 'opendesign-account' && p.enabled);
      let accountRouted: boolean | undefined;
      const isAccountRouted = async () => {
        if (accountRouted !== undefined) return accountRouted;
        accountRouted = !atlasHasKey && odEnabled && (await service.getAccountStatus()).signedIn;
        return accountRouted;
      };
      const checked = new Set<string>();
      const imageBindings = new Map<string, { model: ModelDescriptor; provider: ProviderConfig }>();
      const imageProviders = providers.filter(provider => provider.kind === 'openai-compatible' && provider.enabled);
      for (const { id, type, data } of nodes) {
        const modality = modalityForNodeType(type);
        if (!modality) continue;
        const modeLower = (data.mode ?? '').trim().toLowerCase();
        if (type === 'text' && !data.model?.trim() && modeLower !== 'llm') continue;
        if (type === 'script' && modeLower === 'manual' && data.scriptShots?.length) continue;

        const context: ResolveModelContext = contexts?.get(id) ?? {
          mode: data.mode,
          audioTrackKind: data.audioTrackKind,
        };
        const rawModel = data.model?.trim() || '';
        if (type === 'audio' && canonicalizeAudioRequest(context.mode, context.audioTrackKind) === 'text-to-speech') {
          const { model } = await service.resolveModel(rawModel || undefined, type, data.providerId, signal, context);
          const state = speechVoiceState(model, data);
          if (state.blocked) {
            throw new ModelUnavailableError(model.id, `${data.label || id}: choose a supported voice for this shot. 请为本镜选择可用音色。`);
          }
          if (state.pendingVerification) await service.validateSpeechVoice(model, state.requested, signal);
          continue;
        }
        if (type === 'video' && context.mode === 'lipsync' && context.hasAudioInput) {
          const binding = await service.resolveModel(rawModel || undefined, type, data.providerId, signal, context);
          assertLipsyncAudioSupport(binding.model, binding.provider);
          continue;
        }
        const upscaler = atlasUpscalerForNode(type, data);
        if (upscaler) {
          const { provider } = await service.resolveModel(rawModel, modality, data.providerId, signal, context);
          if (provider.kind !== 'atlascloud') {
            throw new ModelUnavailableError(upscaler.id, '请配置 AtlasCloud 密钥或明确选择其他渠道的高清放大模型。');
          }
          const schema = await fetchAtlasModelSchemaProperties(upscaler.id, provider.baseUrl);
          if (!validUpscaleSpec(withUpscaleSchema(upscaler, schema), data.resolution, data.outscale)) {
            throw new ModelUnavailableError(upscaler.id, '高清放大不支持当前规格，请重新选择放大倍率或输出分辨率。');
          }
          continue;
        }
        // Dynamic account models and aliases are only known after resolution.
        // Reuse the binding, including planned upstream images, without loading the full catalog.
        const resolveBinding = async () => {
          const binding = await service.resolveModel(rawModel || undefined, modality, data.providerId, signal, context);
          if (type === 'image' && context.hasReferenceImages) {
            assertImageReferenceSupport(binding.model, binding.provider, context.mode);
          }
          return binding;
        };
        // Resolve every image with direct inputs before any upstream dispatch, including
        // AtlasCloud BYOK and bare media catalog IDs. Compatible routes also check sizes.
        const checkCompatibleImage = imageProviders.length && !rawModel.startsWith('opendesign:') &&
          (!data.providerId || (data.providerId === 'atlascloud' && !atlasHasKey) ||
            imageProviders.some(provider => provider.id === data.providerId));
        if (type === 'image' && (context.hasReferenceImages || context.consistencyImagePaths?.length || checkCompatibleImage)) {
          const key = JSON.stringify([data.providerId, rawModel, context.mode, context.hasReferenceImages, context.requireProvider]);
          const binding = imageBindings.get(key) ?? await resolveBinding();
          imageBindings.set(key, binding);
          if (binding.provider.kind === 'openai-compatible') {
            const paths = withConsistencyImages(binding.model, binding.provider, context.imagePaths, context.consistencyImagePaths);
            if (context.missingImageInput) throw new ModelUnavailableError(binding.model.id, 'Missing source image. 请检查原图文件或先生成上游图片。');
            const { error } = compatibleImageSpec(binding.provider.id, binding.provider.baseUrl ?? '', binding.model,
              { ...data, aspectRatio: context.aspectRatio ?? data.aspectRatio }, paths?.length);
            if (error) throw new ModelUnavailableError(binding.model.id, error);
            for (const path of paths ?? []) {
              if (!path.startsWith('__planned_image__:')) await arkImageInput(path, true);
            }
          }
          continue;
        }
        if (type === 'video' && rawModel && modeLower !== 'upscale' &&
            (data.durationSec !== undefined || data.resolution)) {
          const { model, provider } = await service.resolveModel(rawModel, type, data.providerId, signal, context);
          // Account requests validate the confirmed settings against the final gateway payload.
          if (provider.kind !== 'opendesign-account' && videoChoices(data, model).length) {
            throw new ModelUnavailableError(model.id, '当前镜头的时长或分辨率不受支持，请先选择兼容规格。 Choose a supported duration and resolution.');
          }
          continue;
        }
        if (context.requireProvider || rawModel.startsWith('opendesign:') || data.providerId === 'opendesign-account') {
          const key = JSON.stringify([modality, data.providerId ?? 'opendesign-account', rawModel, context]);
          if (!checked.has(key)) {
            await resolveBinding();
            checked.add(key);
          }
          continue;
        }

        if (type === 'audio' || type === 'video' || type === 'image') {
          const request = mediaRequest(providers, type, data.model, data.providerId);
          if (request) {
            if (
              type === 'audio' ||
              missingArkKey(providers, type, request.model, request.providerId ?? request.prefix)
            ) {
              const key = JSON.stringify([type, request.providerId, request.model]);
              if (!checked.has(key)) {
                await service.resolveModel(request.model, type, request.providerId, signal, context);
                checked.add(key);
              }
            }
            continue;
          }
        }

        if (accountModality(type, data) && (await isAccountRouted())) {
          const key = JSON.stringify([modality, data.providerId ?? '', rawModel, context]);
          if (!checked.has(key)) {
            await resolveBinding();
            checked.add(key);
          }
        }
      }
    },
    resolveNodeModelBinding(input: NodeModelBindingInput) {
      return service.resolveNodeModelBinding(input);
    },

    reviewFrames: (input: FrameReviewRequest) => service.reviewOpenDesignFrames(input),
    reviewVideo,
    async generateText(input: {
      beforeDispatch?: () => Promise<void>;
      model?: string;
      providerId?: string;
      conversationKey?: string;
      prompt: string;
      systemPrompt?: string;
      temperature?: number;
      maxTokens?: number;
      responseFormatJson?: boolean;
      signal?: AbortSignal;
    }) {
      const messages: ChatMessage[] = [];
      if (input.systemPrompt?.trim()) {
        messages.push({ role: 'system', content: input.systemPrompt });
      }
      messages.push({ role: 'user', content: input.prompt });
      const res = await service.generateText({
        beforeDispatch: input.beforeDispatch,
        model: input.model,
        providerId: input.providerId,
        conversationKey: input.conversationKey,
        messages,
        temperature: input.temperature,
        maxTokens: input.maxTokens,
        signal: input.signal,
        ...(input.responseFormatJson ? { responseFormat: { type: 'json_object' } } : {}),
      });
      currentGeneration()?.recordCharge(res.usage?.costUsd);
      return {
        text: res.content,
        model: res.modelId,
        providerId: res.providerId,
        costUsd: res.estimatedCostUsd,
      };
    },

    async generateImage(input: {
      beforeDispatch?: () => Promise<void>;
      requiredProviderId?: string;
      model?: string;
      providerId?: string;
      prompt: string;
      negativePrompt?: string;
      aspectRatio?: string;
      resolution?: string;
      background?: 'auto' | 'opaque' | 'transparent';
      outscale?: number;
      imagePaths?: string[];
      consistencyImagePaths?: string[];
      seed?: number;
      mode?: string;
      idempotencyKey?: string;
      onProgress?: (progress: number, message?: string) => void;
      signal?: AbortSignal;
    }) {
      let imgStatusPolls = 0;
      let imgDirectProgress = false;
      const imgStartedAt = Date.now();
      const res = await service.generateImage({
        beforeDispatch: input.beforeDispatch,
        requiredProviderId: input.requiredProviderId,
        model: input.model,
        providerId: input.providerId,
        prompt: input.prompt,
        negativePrompt: input.negativePrompt,
        aspectRatio: input.aspectRatio,
        resolution: input.resolution,
        background: input.background,
        outscale: input.outscale,
        mode: input.mode,
        referenceImages: input.imagePaths,
        consistencyImagePaths: input.consistencyImagePaths,
        extraParams: input.seed !== undefined ? { seed: input.seed } : undefined,
        idempotencyKey: input.idempotencyKey,
        onProgressUpdate: input.onProgress
          ? (pct, message) => {
              imgDirectProgress = true;
              input.onProgress?.(pct, message);
            }
          : undefined,
        onProgress: input.onProgress
          ? (status) => {
              if (imgDirectProgress) return;
              imgStatusPolls += 1;
              const elapsedSec = Math.max(0, Math.round((Date.now() - imgStartedAt) / 1000));
              const pct = Math.min(88, 15 + Math.round((1 - Math.exp(-elapsedSec / 30)) * 70) + Math.min(4, imgStatusPolls));
              input.onProgress?.(pct, `生成图片中 (${status} · ${elapsedSec}s)...`);
            }
          : undefined,
        signal: input.signal,
      });
      return {
        outputs: res.outputs.map((o) => ({
          buffer: o.buffer,
          mimeType: o.mimeType,
          url: o.sourceUrl,
        })),
        model: res.modelId,
        providerId: res.providerId,
        imageEdited: res.imageEdited,
        costUsd: res.estimatedCostUsd,
      };
    },

    recoverVideo: service.recoverVideo.bind(service),
    async isOpenDesignVideo(node: CanvasNode, signal?: AbortSignal) {
      if (node.type !== 'video') return false;
      const rawModel = node.data.model?.trim() || '';
      if (rawModel.startsWith('opendesign:') || node.data.providerId === 'opendesign-account') {
        return true;
      }
      try {
        const { provider } = await service.resolveModel(rawModel || undefined, 'video', node.data.providerId, signal, {
          mode: node.data.mode,
        });
        return provider.kind === 'opendesign-account';
      } catch {
        return false;
      }
    },
    async generateVideo(input: {
      beforeDispatch?: BeforeVideoDispatch;
      onDispatchRejected?: () => void;
      onTerminalError?: (error: unknown) => void;
      onQueueState?: (state: VideoQueueStateEvent) => Promise<void> | void;
      requiredProviderId?: string;
      onReceipt?: VideoGenerationRequest['onReceipt'];
      onProgress?: (progress: number, message?: string) => void;
      model?: string;
      providerId?: string;
      prompt: string;
      negativePrompt?: string;
      aspectRatio?: string;
      resolution?: string;
      durationSec?: number;
      generateAudio?: boolean;
      firstFramePath?: string;
      lastFramePath?: string;
      referenceImagePaths?: string[];
      videoPath?: string;
      audioPath?: string;
      mode?: string;
      nodeMode?: string;
      seed?: number;
      idempotencyKey?: string;
      queueTicket?: number;
      queueMaxConcurrency?: number;
      queueAbortSignal?: AbortSignal;
      onQueueEntered?: () => void;
      signal?: AbortSignal;
    }) {
      let vidStatusPolls = 0;
      let vidDirectProgress = false;
      const vidStartedAt = Date.now();
      const res = await service.generateVideo({
        beforeDispatch: input.beforeDispatch,
        onDispatchRejected: input.onDispatchRejected,
        onTerminalError: input.onTerminalError,
        onQueueState: input.onQueueState,
        requiredProviderId: input.requiredProviderId,
        onReceipt: input.onReceipt,
        onProgressUpdate: input.onProgress
          ? (pct, message) => {
              vidDirectProgress = true;
              input.onProgress?.(pct, message);
            }
          : undefined,
        onProgress: input.onProgress
          ? (status) => {
              if (vidDirectProgress) return;
              vidStatusPolls += 1;
              const elapsedSec = Math.max(0, Math.round((Date.now() - vidStartedAt) / 1000));
              const pct = Math.min(88, 15 + Math.round((1 - Math.exp(-elapsedSec / 90)) * 70) + Math.min(4, vidStatusPolls));
              input.onProgress?.(pct, `生成视频中 (${status} · ${elapsedSec}s)...`);
            }
          : undefined,
        model: input.model,
        mode: input.mode,
        nodeMode: input.nodeMode,
        providerId: input.providerId,
        prompt: input.prompt,
        image: input.firstFramePath,
        lastImage: input.lastFramePath,
        referenceImages: input.referenceImagePaths,
        video: input.videoPath,
        audio: input.audioPath,
        duration: input.durationSec,
        resolution: input.resolution,
        aspectRatio: input.aspectRatio,
        generateAudio: input.generateAudio,
        extraParams: {
          ...(input.negativePrompt ? { negative_prompt: input.negativePrompt } : {}),
          ...(input.seed !== undefined ? { seed: input.seed } : {}),
        },
        idempotencyKey: input.idempotencyKey,
        queueTicket: input.queueTicket,
        queueMaxConcurrency: input.queueMaxConcurrency,
        queueAbortSignal: input.queueAbortSignal,
        onQueueEntered: input.onQueueEntered,
        signal: input.signal,
      });
      return {
        outputs: res.outputs.map((o) => ({
          buffer: o.buffer,
          mimeType: o.mimeType,
          url: o.sourceUrl,
        })),
        model: res.modelId,
        providerId: res.providerId,
        costUsd: res.estimatedCostUsd,
      };
    },

    async generateAudio(input: {
      beforeDispatch?: () => Promise<void>;
      requiredProviderId?: string;
      model?: string;
      providerId?: string;
      prompt?: string;
      text?: string;
      audioInputs?: Array<string | Buffer>;
      voiceId?: string;
      mode?: string;
      audioTrackKind?: 'voiceover' | 'bgm' | 'sfx';
      durationSec?: number;
      idempotencyKey?: string;
      signal?: AbortSignal;
    }) {
      const promptText = (input.text || input.prompt || '').trim();
      const res = await service.generateAudio({
        beforeDispatch: input.beforeDispatch,
        requiredProviderId: input.requiredProviderId,
        model: input.model,
        providerId: input.providerId,
        prompt: promptText,
        audioInputs: input.audioInputs,
        voice: input.voiceId,
        mode: input.mode,
        audioTrackKind: input.audioTrackKind,
        duration: input.durationSec,
        idempotencyKey: input.idempotencyKey,
        signal: input.signal,
      });
      return {
        outputs: res.outputs.map((o) => ({
          buffer: o.buffer,
          mimeType: o.mimeType,
          url: o.sourceUrl,
        })),
        model: res.modelId,
        voiceId: res.voiceId,
        providerId: res.providerId,
        costUsd: res.estimatedCostUsd,
      };
    },
  };
}
