import { DEFAULT_MODEL_BY_MODALITY } from '../../shared/model-defaults.ts';
import type { AgentSession } from '../../shared/types.ts';
import type { SendAgentMessageInput } from './runtime.ts';
import { resolveAgentIdAlias } from './discovery.ts';
import { AgentSettingsConflict } from './turn-decisions.ts';
import { agentModelRequest } from '../../shared/agent-model-id.ts';

export type StudioRole = 'owner' | 'member';

// Empty sessions are allowed for a new canvas. A turn requires a concrete
// model. Members can use only a provider bound to their own workspace.
export function checkChatModel(role: StudioRole | undefined, agent: string, model?: string, sending = false) {
  if (!role) return;
  if (role === 'member' && agent !== NATIVE_AGENT_ID) {
    throw new AgentSettingsConflict('Local agents are unavailable.');
  }
  if (!model?.trim() || model.trim() === 'default' || (agent === NATIVE_AGENT_ID && model === DEFAULT_MODEL_BY_MODALITY.text)) {
    if (sending || model?.trim()) throw new AgentSettingsConflict('Select a model before sending.');
    return;
  }
  if (role === 'member') {
    const { providerId } = agentModelRequest(model);
    if (!providerId || providerId === 'local-agent' || providerId === 'opendesign-account') {
      throw new AgentSettingsConflict('Select a configured model provider.');
    }
  }
}

export const NATIVE_AGENT_ID = 'opentv-native';

export class SessionProviderMismatchError extends Error {
  constructor() {
    super('Select the new model and open a blank conversation before sending.');
  }
}

// The composer persists explicit selections with PATCH. A turn must not
// silently hand the saved conversation to another endpoint. Legacy bare IDs
// carry no provider identity, so only an exact match is safe for those.
export function textProviderId(modelId: string) {
  return modelId.startsWith('opendesign:') ? 'opendesign-account' : agentModelRequest(modelId).providerId;
}

export function checkSessionProvider(session: AgentSession, input: SendAgentMessageInput) {
  const agent = input.agentId ? resolveAgentIdAlias(input.agentId) : session.agentId;
  if (session.agentId !== NATIVE_AGENT_ID && agent !== NATIVE_AGENT_ID) return input;
  if (agent !== session.agentId) throw new SessionProviderMismatchError();
  const saved = session.modelId;
  if (!saved || saved === 'default') return input;
  if (input.modelId === undefined) return { ...input, modelId: saved };
  const requested = input.modelId;
  if (saved === requested) return input;
  if (typeof requested === 'string') {
    if (saved.startsWith('opendesign:') && requested.startsWith('opendesign:')) return input;
    const provider = /^byok:([^:]+):.+$/.exec(saved)?.[1];
    if (provider && /^byok:([^:]+):.+$/.exec(requested)?.[1] === provider) return input;
  }
  throw new SessionProviderMismatchError();
}
