import { getTranslations } from '@/i18n';
import { Button } from 'open-design-ui/button';
import type { AgentTurnError } from '@shared/types';
import { useAppStore } from '@/store/useAppStore';

export function AgentErrorNotice({ error }: { error: AgentTurnError }) {
  const locale = useAppStore((s) => s.locale);
  const openSettings = useAppStore((s) => s.openSettings);
  const copy = getTranslations(locale).agentFeedback;
  if (error.code === 'dsh_missing_provider' || error.code === 'dsh_config_error') {
    return (
      <div role="alert">
        {error.code === 'dsh_missing_provider' ? copy.dshMissingProvider : copy.dshConfigError}
        {error.message && (
          <details>
            <summary>{locale === 'zh-CN' ? '技术详情' : 'Technical details'}</summary>
            {error.message}
          </details>
        )}
      </div>
    );
  }
  if (error.code === 'aborted') {
    return <div className="otv-muted">{copy.stopped}</div>;
  }
  if (['not_signed_in', 'tier_limit_exceeded', 'insufficient_balance', 'workspace_unavailable'].includes(error.code ?? '')) {
    const settings = getTranslations(locale).settings;
    return (
      <div role="alert">
        <p>{error.message || settings.configureModel}</p>
        <Button variant="secondary" size="sm" onClick={() => openSettings('providers')}>
          {settings.openProviders}
        </Button>
      </div>
    );
  }
  if (error.code === 'rate_limited') {
    return <div role="alert">{copy.slow}</div>;
  }
  if (error.code === 'model_unavailable') {
    return <div role="alert">{copy.model}</div>;
  }
  return <div role="alert">{error.message || copy.failed}</div>;
}
