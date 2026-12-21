import { ModalDialog, ModalTitle } from './ModalDialog';
import RiCloseLine from 'open-design-ui/icons/close-line';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import type {
  AgentExecutionMode,
  AgentPermissionMode,
  AspectRatio,
  MentionItem,
  NodeType,
} from '@shared/types';
import type { WorkflowScope } from '@shared/workflow-scope';
import { type SetupDraft } from '../../store/agentSend';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';

export type ProviderSetupPendingAction = ({ projectId: string; canvasId: string; revision?: string } & (
  | {
      kind: 'run-node';
      nodeId: string;
      overrides?: Record<string, unknown>;
      nodeType?: NodeType;
      nodeTitle?: string;
      providerName?: string;
      forceSetup?: boolean;
    }
  | {
      kind: 'run-workflow';
      scope: WorkflowScope;
      providerName?: string;
      forceSetup?: boolean;
    }))
  | {
      kind: 'home-launch';
      draftId?: string;
      draft: SetupDraft;
      files?: File[];
      agentId: string;
      modelId?: string;
      reasoning?: string;
      mode?: AgentExecutionMode;
      permissionMode?: AgentPermissionMode;
      aspectRatio?: AspectRatio;
      mentions?: MentionItem[];
      onAccepted?: () => void;
    }
  | {
      kind: 'agent-message';
      projectId: string;
      canvasId: string;
      revision?: string;
      delivery?: 'turn' | 'message';
      sessionId?: string;
      originSessionId?: string;
      originScope: string;
      rememberSession: (sessionId: string) => void;
      draft: SetupDraft;
      agentId: string;
      onAccepted?: () => void;
      modelId?: string;
    };

interface ProviderSetupModalProps {
  pendingAction?: ProviderSetupPendingAction;
}

export function ProviderSetupModal({ pendingAction }: ProviderSetupModalProps) {
  const t = useI18n();
  const close = useAppStore(s => s.closeModal);
  const open = useAppStore(s => s.openSettings);
  const configure = () => {
    close();
    open('providers');
  };
  const provider = pendingAction && 'providerName' in pendingAction ? pendingAction.providerName : undefined;
  return (
    <ModalDialog onDismiss={close} onSettingsShortcut={configure} testId="provider-setup-modal"
      className="otv-modal otv-setup-modal">
      <div className="otv-modal-header otv-setup-header">
        <div className="otv-setup-header-text">
          <ModalTitle className="otv-modal-title otv-setup-title">{t.settings.providerSetup}</ModalTitle>
          {provider && <strong>{provider}</strong>}
          <p className="otv-setup-subtitle">{t.settings.providerSetupHint}</p>
        </div>
        <IconButton type="button" variant="ghost" size="sm" aria-label={t.app.close}
          icon={<RiCloseLine size={15} />} onClick={close} />
      </div>
      <div className="otv-modal-footer">
        <Button type="button" variant="secondary" onClick={close}>{t.app.close}</Button>
        <Button type="button" variant="primary" data-testid="provider-setup-byok-btn" onClick={configure}>
          {t.settings.openProviders}
        </Button>
      </div>
    </ModalDialog>
  );
}
