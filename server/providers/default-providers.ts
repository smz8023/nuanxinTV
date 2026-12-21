import type { ProviderConfig } from '../../shared/types.ts';
import { LINGKE_URL, LINGKE_H3 } from '../../shared/lingke.ts';
import { DEFAULT_MODEL_BY_MODALITY } from '../../shared/model-defaults.ts';
import { DEFAULT_ATLASCLOUD_BASE_URL } from './atlascloud.ts';
import { DEFAULT_FAL_QUEUE_URL } from './fal.ts';
import { DEFAULT_WAVESPEED_BASE_URL } from './wavespeed.ts';

export function defaultProviders(env: NodeJS.ProcessEnv): ProviderConfig[] {
  const atlasKey = env.ATLASCLOUD_API_KEY?.trim() || '';
  const falKey = env.FAL_API_KEY?.trim() || '';
  const waveKey = env.WAVESPEED_API_KEY?.trim() || '';
  const openRouterKey = env.OPENROUTER_API_KEY?.trim() || '';
  const openAiKey = env.OPENAI_API_KEY?.trim() || '';
  const geminiKey = env.GEMINI_API_KEY?.trim() || '';
  const deepSeekKey = env.DEEPSEEK_API_KEY?.trim() || '';
  const compatUrl = env.OPENAI_COMPATIBLE_BASE_URL?.trim() || '';
  const compatKey = env.OPENAI_COMPATIBLE_API_KEY?.trim() || '';

  const now = new Date().toISOString();
  const list: ProviderConfig[] = [
    {
      id: 'lingke',
      kind: 'lingke',
      name: 'MiniMax H3',
      baseUrl: LINGKE_URL,
      enabled: true,
      defaultVideoModel: LINGKE_H3,
      updatedAt: now,
    },
    {
      id: 'atlascloud',
      kind: 'atlascloud',
      name: 'AtlasCloud',
      enabled: true,
      baseUrl: DEFAULT_ATLASCLOUD_BASE_URL,
      ...(atlasKey ? { apiKey: atlasKey } : {}),
      defaultTextModel: DEFAULT_MODEL_BY_MODALITY.text,
      defaultImageModel: DEFAULT_MODEL_BY_MODALITY.image,
      defaultVideoModel: DEFAULT_MODEL_BY_MODALITY.video,
      defaultAudioModel: DEFAULT_MODEL_BY_MODALITY.audio,
      notes: 'Video and image generation (MiniMax H3, HappyWan, Kling, Magi-2, Seedance, Nano Banana).',
      updatedAt: now,
    },
    {
      id: 'fal',
      kind: 'fal',
      name: 'fal.ai',
      enabled: Boolean(falKey),
      baseUrl: DEFAULT_FAL_QUEUE_URL,
      ...(falKey ? { apiKey: falKey } : {}),
      notes: 'Serverless image & video generation queue (FLUX, Kling, Wan, Veo).',
      updatedAt: now,
    },
    {
      id: 'wavespeed',
      kind: 'wavespeed',
      name: 'WaveSpeedAI',
      enabled: Boolean(waveKey),
      baseUrl: DEFAULT_WAVESPEED_BASE_URL,
      ...(waveKey ? { apiKey: waveKey } : {}),
      notes: 'Ultra-fast Wan, Flux, and Seedance video/image inference.',
      updatedAt: now,
    },
    {
      id: 'openrouter',
      kind: 'openai-compatible',
      name: 'OpenRouter',
      enabled: Boolean(openRouterKey),
      baseUrl: 'https://openrouter.ai/api/v1',
      ...(openRouterKey ? { apiKey: openRouterKey } : {}),
      notes: 'Unified OpenAI-compatible gateway for Claude, GPT, Gemini, and DeepSeek.',
      updatedAt: now,
    },
    {
      id: 'new-api',
      kind: 'openai-compatible',
      name: 'New API',
      enabled: false,
      baseUrl: 'https://api.openai.com/v1',
      notes: 'Self-hosted New API / One API relay endpoint.',
      updatedAt: now,
    },
    {
      id: 'openai',
      kind: 'openai-compatible',
      name: 'OpenAI',
      enabled: Boolean(openAiKey),
      baseUrl: 'https://api.openai.com/v1',
      ...(openAiKey ? { apiKey: openAiKey } : {}),
      notes: 'GPT-5, GPT-4.1, gpt-image-1, and TTS models.',
      updatedAt: now,
    },
    {
      id: 'gemini',
      kind: 'openai-compatible',
      name: 'Gemini',
      enabled: Boolean(geminiKey),
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      ...(geminiKey ? { apiKey: geminiKey } : {}),
      notes: 'Google Gemini multimodal language models via OpenAI-compatible endpoint.',
      updatedAt: now,
    },
    {
      id: 'deepseek',
      kind: 'openai-compatible',
      name: 'DeepSeek',
      enabled: Boolean(deepSeekKey),
      baseUrl: 'https://api.deepseek.com/v1',
      ...(deepSeekKey ? { apiKey: deepSeekKey } : {}),
      notes: 'DeepSeek Chat & Reasoner for low-cost scriptwriting and storyboarding.',
      updatedAt: now,
    },
    {
      id: 'comfyui',
      kind: 'openai-compatible',
      name: 'ComfyUI',
      enabled: false,
      baseUrl: 'http://127.0.0.1:8188',
      notes: 'Local ComfyUI workflow server for custom checkpoints and LoRAs.',
      updatedAt: now,
    },
  ];

  if (compatUrl) {
    list.push({
      id: 'openai-compatible',
      kind: 'openai-compatible',
      name: 'Custom OpenAI-Compatible',
      enabled: true,
      baseUrl: compatUrl,
      ...(compatKey ? { apiKey: compatKey } : {}),
      updatedAt: now,
    });
  }
  return list;
}
