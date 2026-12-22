import { studioRole } from '../../platform/studioSpace';
import { lazyWithRetry } from '../../utils/lazyWithRetry';
import { Suspense, useEffect, useRef, useState } from 'react';
import RiDeleteBinLine from 'open-design-ui/icons/delete-bin-line';
import RiPlayLine from 'open-design-ui/icons/play-line';
import RiRefreshLine from 'open-design-ui/icons/refresh-line';
import RiSparkling2Line from 'open-design-ui/icons/sparkling-2-line';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useNavigate } from 'react-router';
import type { WorkflowTemplate } from '@shared/types';
import { buildWorkspacePath } from '../../router/paths';
import { getTranslations } from '../../i18n';
import { useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { markCanvasPendingTemplateLayout } from '../canvas/useTemplateAutoLayout';
import { FeaturedTemplateWall } from './FeaturedTemplateWall';

const LibraryManager = lazyWithRetry(() => import('./LibraryManager'), { name: 'LibraryManager' });

export function CommunityView() {
  const [managing, setManaging] = useState(false);
  const t = useI18n();
  const navigate = useNavigate();
  const locale = useAppStore((s) => s.locale);
  const templates = useAppStore((s) => s.templates);
  const refreshTemplates = useAppStore((s) => s.refreshTemplates);
  const createProjectFromTemplate = useAppStore((s) => s.createProjectFromTemplate);
  const deleteTemplate = useAppStore((s) => s.deleteTemplate);
  const pushToast = useAppStore((s) => s.pushToast);

  const projectsLoaded = useAppStore((s) => s.projectsLoaded);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const refreshAttemptRef = useRef(0);
  const mountedRef = useRef(true);
  const lastRefreshToastRef = useRef<{ kind: 'success' | 'error'; message: string } | null>(null);

  const busy = openingId !== null || !projectsLoaded;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshAttemptRef.current += 1;
      refreshingRef.current = false;
    };
  }, []);

  useEffect(() => {
    void refreshTemplates();
  }, [refreshTemplates]);

  const dismissLastRefreshToast = () => {
    const previous = lastRefreshToastRef.current;
    if (!previous) return;
    const { toasts, dismissToast } = useAppStore.getState();
    for (const item of toasts) {
      if (item.kind === previous.kind && item.message === previous.message) {
        dismissToast(item.id);
      }
    }
    lastRefreshToastRef.current = null;
  };

  const handleRefreshTemplates = async () => {
    if (refreshingRef.current) return;
    const attempt = ++refreshAttemptRef.current;
    refreshingRef.current = true;
    setRefreshing(true);
    dismissLastRefreshToast();
    try {
      const result = await refreshTemplates();
      if (!mountedRef.current || attempt !== refreshAttemptRef.current) {
        return;
      }
      if (result.stale || result.aborted) {
        return;
      }
      dismissLastRefreshToast();
      const liveCopy = getTranslations(useAppStore.getState().locale).community;
      if (result.ok) {
        lastRefreshToastRef.current = { kind: 'success', message: liveCopy.refreshSuccess };
        pushToast(liveCopy.refreshSuccess, 'success');
      } else {
        const errorMsg = result.syncError
          ? liveCopy.refreshSyncFailed
          : liveCopy.refreshFailed;
        lastRefreshToastRef.current = { kind: 'error', message: errorMsg };
        pushToast(errorMsg, 'error');
      }
    } finally {
      if (attempt === refreshAttemptRef.current) {
        refreshingRef.current = false;
        if (mountedRef.current) {
          setRefreshing(false);
        }
      }
    }
  };

  const handleRemixServerTemplate = async (tpl: WorkflowTemplate) => {
    if (busy) return;
    setOpeningId(tpl.id);
    try {
      const created = await createProjectFromTemplate(tpl.id, tpl.name);
      const cid =
        useAppStore.getState().activeCanvasId ?? created.activeCanvasId ?? created.canvases?.[0]?.id;
      markCanvasPendingTemplateLayout(created.id, cid);
      void navigate(buildWorkspacePath(created.id, 'canvas', cid));
      pushToast(
        locale === 'zh-CN' ? `已复用模板「${tpl.name}」并创建本地项目` : `Created project from template "${tpl.name}"`,
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to instantiate template', 'error');
    } finally {
      setOpeningId(null);
    }
  };

  const customTemplates = templates.filter((tpl) => !tpl.builtin);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-24)' }} data-testid="featured-view">
      <FeaturedTemplateWall
        variant="page"
        busy={busy}
        openingCaseId={openingId}
        onOpeningChange={setOpeningId}
        headerRight={
          <div className="otv-form-row">
            {studioRole === 'owner' && (
              <Button type="button" variant="primary" size="lg" onClick={() => setManaging(true)} data-testid="manage-templates">
                {t.library.manage}
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              size="lg"
              disabled={refreshing}
              loading={refreshing}
              icon={refreshing ? undefined : <RiRefreshLine size={14} aria-hidden="true" />}
              onClick={() => void handleRefreshTemplates()}
              data-testid="featured-refresh-btn"
            >
              <span>{refreshing ? t.community.refreshing : t.app.refresh}</span>
            </Button>
          </div>
        }
      />

      {managing && <Suspense fallback={null}><LibraryManager close={() => setManaging(false)} /></Suspense>}
      {customTemplates.length > 0 && (
        <section className="otv-featured-section">
          <div className="otv-form-row" style={{ flexWrap: 'wrap' }}>
            <h2 className="otv-featured-home-heading">
              {locale === 'zh-CN' ? '我的自定义模板' : 'My Custom Templates'}
            </h2>
          </div>

          <div className="otv-grid-2">
            {customTemplates.map((tpl) => (
              <div key={tpl.id} className="otv-card otv-card-pad" style={{ gap: 'var(--od-space-12)' }}>
                <div className="otv-form-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-8)', minWidth: 0 }}>
                    <RiSparkling2Line size={16} style={{ color: 'var(--otv-accent-text)', flexShrink: 0 }} />
                    <strong
                      style={{
                        fontSize: 'var(--od-text-body)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {tpl.name}
                    </strong>
                  </div>
                  <span className="otv-badge otv-badge-cyan">
                    {tpl.nodeCount ?? tpl.nodes.length} {locale === 'zh-CN' ? '节点' : 'nodes'}
                  </span>
                </div>

                <p className="otv-muted" style={{ margin: 0, fontSize: 'var(--od-text-sm)' }}>
                  {tpl.description}
                </p>

                <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-6)', flexWrap: 'wrap' }}>
                  <span className="otv-badge">{tpl.aspectRatio}</span>
                  {tpl.tags
                    .filter((tag) => tag !== tpl.aspectRatio)
                    .map((tag) => (
                      <span key={tag} className="otv-badge">{tag}</span>
                    ))}
                  <span className="otv-badge otv-badge-accent">
                    {locale === 'zh-CN' ? '我的模板' : 'Custom'}
                  </span>
                </div>

                <div className="otv-form-row" style={{ marginTop: 'var(--od-space-4)' }}>
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    disabled={busy}
                    loading={openingId === tpl.id}
                    icon={openingId === tpl.id ? undefined : <RiPlayLine size={13} aria-hidden="true" />}
                    onClick={() => void handleRemixServerTemplate(tpl)}
                    data-testid={`remix-template-${tpl.id}`}
                  >
                    <span>{locale === 'zh-CN' ? '一键复用 / Remix' : 'Remix in Canvas'}</span>
                  </Button>
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="md"
                    onClick={() => void deleteTemplate(tpl.id)}
                    title={t.app.delete}
                    aria-label={t.app.delete}
                    icon={<RiDeleteBinLine size={14} aria-hidden="true" />}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
