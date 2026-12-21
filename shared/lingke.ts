import type { ModelDescriptor } from './types.ts';

export const LINGKE_URL = 'https://api.lk888.ai';
export const LINGKE_H3 = 'lingke:minimax-h3';
export const LINGKE_MODEL_PREFIX = 'lingke:';
export const LINGKE_AUDIO_SEPARATION_MODEL = 'doubao-seed-audio-1-5-fengui';
export const LINGKE_AUDIO_GENERATION_MODEL = 'doubao-seed-audio-1-5-261128';
export const lingkeModes = ['text-to-video', 'image-to-video', 'first-last-frame', 'reference-to-video'];
export const lingkeResolutions = ['768p', '1080p', '2K', '4K'];
export const lingkeRatios = ['auto', '16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];

function cleanLabel(value: string) {
  return value.replace(/(?:lingke|灵客)\s*(?:ai)?\s*(?:[·•|:：-]\s*)?/gi, '').trim();
}

export function lingkeModel(
  modelName = 'minimax-h3',
  options: { displayName?: string; description?: string; tags?: string[]; available?: boolean; modality?: 'video' | 'audio' } = {},
): ModelDescriptor {
  const id = `${LINGKE_MODEL_PREFIX}${modelName}`;
  const modality = options.modality ?? 'video';
  options = {
    ...options, description: options.description && cleanLabel(options.description),
    tags: options.tags?.map(cleanLabel).filter(Boolean),
  };
  const displayName = modelName === 'minimax-h3'
    ? 'MiniMax H3'
    : cleanLabel(options.displayName ?? '') || cleanLabel(modelName);
  if (modality === 'audio') {
    const normalized = (options.tags ?? []).join(' ').toLowerCase();
    if (modelName === LINGKE_AUDIO_GENERATION_MODEL) {
      return {
        id, name: displayName, displayName, providerKind: 'lingke', providerId: 'lingke', modality,
        categories: [...(options.tags ?? []), 'TEXT-TO-SPEECH', 'TEXT-TO-MUSIC', 'TEXT-TO-SFX'],
        supportedModes: ['text-to-speech', 'text-to-music', 'text-to-sfx'],
        description: options.description || 'Generate speech, dialogue, sound effects, and ambience from a text prompt.',
        available: options.available,
        ...(options.available === false ? {
          disabledReason: 'This model is not enabled for the configured API key.',
          unavailableReason: 'This model is not enabled for the configured API key.',
        } : {}),
        costTier: 'standard', priceLabel: 'BYOK', priceUnit: 'request',
        defaultParams: { output_format: 'wav' }, capabilities: { maxInputImages: 0 },
      };
    }
    const isSeparation = modelName === LINGKE_AUDIO_SEPARATION_MODEL || /\u5206\u8f68|\u5206\u79bb/.test(normalized);
    if (isSeparation) {
      return {
        id, name: displayName, displayName, providerKind: 'lingke', providerId: 'lingke', modality,
        categories: [...(options.tags ?? []), 'AUDIO-SEPARATION'],
        supportedModes: ['text-to-sfx'],
        description: options.description || 'Split an input audio file into voice, music, and sound-effect tracks.',
        available: options.available,
        ...(options.available === false ? {
          disabledReason: 'This model is not enabled for the configured API key.',
          unavailableReason: 'This model is not enabled for the configured API key.',
        } : {}),
        costTier: 'standard', priceLabel: 'BYOK', priceUnit: 'request',
        capabilities: { maxInputImages: 0 },
      };
    }
    const modes = (['text-to-speech', 'text-to-music', 'text-to-sfx'] as const).filter(mode => {
      if (!normalized) return true;
      const matcher: Record<typeof mode, RegExp> = {
        'text-to-speech': /text.?to.?speech|tts|speech|voice|\u8bed\u97f3|\u914d\u97f3/,
        'text-to-music': /text.?to.?music|music|\u97f3\u4e50|\u4f5c\u66f2/,
        'text-to-sfx': /text.?to.?sfx|sound.?effect|sfx|\u97f3\u6548|\u97f3\u6e90/,
      };
      return matcher[mode].test(normalized);
    });
    return {
      id, name: displayName, displayName, providerKind: 'lingke', providerId: 'lingke', modality,
      categories: options.tags?.length ? [...options.tags] : ['AUDIO'],
      supportedModes: modes.length ? [...modes] : ['text-to-speech', 'text-to-music', 'text-to-sfx'],
      description: options.description, available: options.available,
      ...(options.available === false ? {
        disabledReason: 'This model is not enabled for the configured API key.',
        unavailableReason: 'This model is not enabled for the configured API key.',
      } : {}),
      costTier: 'standard', priceLabel: 'BYOK', priceUnit: 'request',
      capabilities: { maxInputImages: 0 },
    };
  }
  const modes = lingkeModes.filter((mode) => {
    if (!options.tags?.length) return true;
    const normalized = options.tags.join(' ').toLowerCase();
    const matcher: Record<string, RegExp> = {
      'text-to-video': /text.?to.?video|\u6587\u751f\u89c6\u9891/,
      'image-to-video': /image.?to.?video|\u56fe\u751f\u89c6\u9891/,
      'first-last-frame': /first.?last.?frame|\u9996\u5c3e\u5e27|\u9996\u5e27.*\u5c3e\u5e27/,
      'reference-to-video': /reference.?to.?video|\u53c2\u8003\u56fe|\u53c2\u8003\u89c6\u9891|\u53c2\u8003\u751f\u89c6\u9891/,
    };
    return matcher[mode].test(normalized);
  });
  return {
    id, name: displayName, displayName,
    providerKind: 'lingke', providerId: 'lingke', modality,
    categories: options.tags?.length ? [...options.tags] : modes.map(mode => mode.toUpperCase()),
    supportedModes: modes.length ? modes : ['text-to-video'],
    description: options.description,
    available: options.available,
    ...(options.available === false ? {
      disabledReason: 'This model is not enabled for the configured API key.',
      unavailableReason: 'This model is not enabled for the configured API key.',
    } : {}),
    supportsFirstLastFrame: modes.includes('first-last-frame'),
    supportsReferenceImages: modes.includes('reference-to-video'),
    supportsAudioOutput: modelName === 'minimax-h3',
    costTier: 'standard', priceLabel: 'BYOK', priceUnit: 'second',
    defaultParams: { duration: 5, resolution: '768p' },
    capabilities: {
      durations: Array.from({ length: 12 }, (_, i) => i + 4), defaultDuration: 5,
      resolutions: [...lingkeResolutions], defaultResolution: '768p',
      aspectRatios: [...lingkeRatios], defaultAspectRatio: 'auto', maxInputImages: 9,
    },
  };
}
