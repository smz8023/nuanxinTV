import { PortalContainer } from '../productRoot';
import { Suspense, lazy, use, useCallback, useEffect, useRef, useState } from 'react';
import { useCanvasLeaveGuard } from './useCanvasLeaveGuard';
import RiArchiveLine from 'open-design-ui/icons/archive-line';
import { isZipArchiveFile } from '@shared/asset-drop';
import { Alert } from 'open-design-ui/alert';
import { Outlet, useLocation, useNavigate } from 'react-router';
import { abortJobRequests } from '../api/job-poll';
import { subscribeEvents } from '../api/sse';
import { ProjectActionsProvider } from '../components/chrome/ProjectActions';
import { ProjectTabBar } from '../components/chrome/ProjectTabBar';
import { VoiceEntry } from '../components/voice/VoiceEntry';
import { LazyBoundary } from '../components/common/RouteBoundary';
import { ConfirmDialog } from '../components/common/ConfirmDialog';
import { CanvasDraftRecovery } from '../components/chrome/CanvasDraftRecovery';
import { LazyStyle } from '../components/common/LazyStyle';
import focusStyles from '../components/modals/modal-dialog.css?inline';
import { LazyModalHost } from '../components/modals/LazyModalHost';
import { useUpdateReady } from '../components/updates/updateReady';
import { registerAppNavigate } from '../router/navigation';
import { buildWorkspacePath, homeTabToPath, pathToHomeTab } from '../router/paths';
import { useDocumentMeta } from '../seo/useDocumentMeta';
import { markCanvasPendingTemplateLayout } from '../components/canvas/useTemplateAutoLayout';
import { confirmCanvasLeave, isCanvasDraftChecking, useAppStore, type HomeTab } from '../store/useAppStore';
import { useRuntimeConfig } from '../store/useRuntimeConfig';
import { useI18n } from '../store/useI18n';
import { templateMediaMessage } from '../i18n/template-media';
import { registerTemplateMediaMessage } from '../utils/errorDisplay';
import { isHostChromeMode } from '../utils/hostChrome';
const LazyUpdateReadyNotice = lazy(() => import('../components/updates/UpdateReadyNotice'));

registerTemplateMediaMessage(templateMediaMessage);

declare const __OPENTV_MOUNTED__: boolean;
const mountedBuild = typeof __OPENTV_MOUNTED__ !== 'undefined' && __OPENTV_MOUNTED__;

const HOST_HOME_VIEWS = new Set<HomeTab>([
  'home',
  'projects',
  'assets',
  'mcp',
  'plugins',
  'academy',
  'featured',
  'challenge',
  'usage',
]);

export function RootLayout() {
  useDocumentMeta();
  useCanvasLeaveGuard();
  const location = useLocation();
  const navigate = useNavigate();

  const route = useAppStore((s) => s.route);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const locale = useAppStore((s) => s.locale);
  const modal = useAppStore((s) => s.modal);
  const confirmation = useAppStore(s => s.confirmation);
  const toasts = useAppStore((s) => s.toasts);
  const checkingDraft = useAppStore(s => s.route === 'workspace' && isCanvasDraftChecking(s));
  const [showDraftNotice, setShowDraftNotice] = useState(false);
  useEffect(() => {
    if (!checkingDraft) return setShowDraftNotice(false);
    const timer = window.setTimeout(() => setShowDraftNotice(true), 300);
    return () => window.clearTimeout(timer);
  }, [checkingDraft]);
  const draftNotice = checkingDraft && showDraftNotice;
  const t = useI18n();
  const bootstrap = useAppStore((s) => s.bootstrap);
  const openProject = useAppStore((s) => s.openProject);
  const createProject = useAppStore((s) => s.createProject);
  const createProjectFromTemplate = useAppStore((s) => s.createProjectFromTemplate);
  const openModal = useAppStore((s) => s.openModal);
  const setTheme = useAppStore((s) => s.setTheme);
  const handleAppEvent = useAppStore((s) => s.handleAppEvent);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const openSettings = useAppStore((s) => s.openSettings);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const closeModal = useAppStore((s) => s.closeModal);
  const undo = useAppStore((s) => s.undo);
  const redo = useAppStore((s) => s.redo);
  const importProjectZip = useAppStore((s) => s.importProjectZip);
  const pushToast = useAppStore((s) => s.pushToast);
  const updateReady = useUpdateReady();

  const [isBundleDragOver, setIsBundleDragOver] = useState(false);
  const bundleDragDepthRef = useRef(0);

  const hosted = Boolean(use(PortalContainer));
  const voiceEnabled = useAppStore(s => s.runtimeConfig.killSwitches?.openSkydive !== false);
  useRuntimeConfig(hosted);
  const hostChrome = !hosted && isHostChromeMode();

  useEffect(() => abortJobRequests, []);
  const openOrCreateDefaultCanvas = useCallback(async (targetProjectId?: string, targetCanvasId?: string) => {
    if (targetProjectId) {
      const res = await openProject(targetProjectId).catch(() => null);
      if (res?.stale) return;
      void navigate(
        buildWorkspacePath(targetProjectId, 'canvas', targetCanvasId || res?.canvasId),
        { replace: true },
      );
      return;
    }
    const state = useAppStore.getState();
    if (state.activeProjectId) {
      void navigate(
        buildWorkspacePath(state.activeProjectId, 'canvas', state.activeCanvasId ?? undefined),
        { replace: true },
      );
    } else if (state.projects.length > 0) {
      const first = state.projects[0];
      void navigate(buildWorkspacePath(first.id, 'canvas', first.activeCanvasId), { replace: true });
    } else {
      const created = await createProject({
        name: state.locale === 'zh-CN' ? '短剧创作画布' : 'Drama Canvas',
        kind: 'short-drama',
        aspectRatio: '9:16',
      }).catch(() => null);
      if (created) {
        void navigate(buildWorkspacePath(created.id, 'canvas', created.activeCanvasId), {
          replace: true,
        });
      }
    }
  }, [openProject, navigate, createProject]);

  // The remake studio polls its own workflow, including on background tabs.
  const pauseWhenHidden = !hosted && !hostChrome && pathToHomeTab(location.pathname) === 'remake';
  useEffect(() => subscribeEvents((evt) => {
      handleAppEvent(evt);
      if (evt.type === 'studio:open') {
        const targetView =
          typeof evt.payload?.view === 'string' ? evt.payload.view : evt.projectId ? 'canvas' : undefined;
        if (evt.projectId) {
          void openOrCreateDefaultCanvas(evt.projectId, evt.canvasId);
        } else if (targetView === 'settings') {
          openSettings('providers');
        } else if (targetView && HOST_HOME_VIEWS.has(targetView as HomeTab)) {
          void navigate(homeTabToPath(targetView as HomeTab));
        }
      }
    }, activeProjectId, { pauseWhenHidden }), [handleAppEvent, activeProjectId, openOrCreateDefaultCanvas, navigate, openSettings, pauseWhenHidden]);

  useEffect(() => {
    registerAppNavigate(navigate);
    return () => registerAppNavigate(null);
  }, [navigate]);

  useEffect(() => {
    let disposed = false;
    const initialParams =
      !hosted && typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const initialTheme = initialParams?.get('theme');
    if (initialTheme === 'dark' || initialTheme === 'light') {
      setTheme(initialTheme, { persist: false });
    }

    void bootstrap(initialParams?.get('projectId') ? 'local' : undefined).then(async () => {
      if (disposed) return;
      const pid = initialParams?.get('projectId');
      const cid = initialParams?.get('canvasId') ?? undefined;
      const tplId = initialParams?.get('templateId');
      const initialView = initialParams?.get('view');
      if (pid) {
        await openOrCreateDefaultCanvas(pid, cid);
      } else if (tplId && initialParams?.get('clone') === '1') {
        const cloned = await createProjectFromTemplate(tplId).catch(() => null);
        if (cloned) {
          markCanvasPendingTemplateLayout(cloned.id, cloned.activeCanvasId ?? cloned.canvases?.[0]?.id);
          void navigate(buildWorkspacePath(cloned.id, 'canvas', cloned.activeCanvasId), {
            replace: true,
          });
        }
      } else if (hostChrome) {
        if (initialView && HOST_HOME_VIEWS.has(initialView as HomeTab)) {
          void navigate(homeTabToPath(initialView as HomeTab), { replace: true });
        } else if (initialView === 'settings') {
          openSettings('providers');
        } else if (location.pathname === '/') {
          await openOrCreateDefaultCanvas();
        }
      }
    });

    const onHostMessage = async (event: MessageEvent) => {
      const data = event.data as {
        type?: string;
        theme?: string;
        source?: string;
        view?: string;
        projectId?: string;
        canvasId?: string;
      } | null;
      if (!data || data.source !== 'opentv-dsh') return;
      if (data.type === 'opentv:theme' && (data.theme === 'dark' || data.theme === 'light')) {
        setTheme(data.theme, { persist: false });
        return;
      }
      if (data.type === 'opentv:navigate') {
        const nextView = data.view;
        if (nextView === 'canvas') {
          void openOrCreateDefaultCanvas(data.projectId, data.canvasId);
        } else if (nextView === 'new-project') {
          if (!await confirmCanvasLeave()) return;
          const state = useAppStore.getState();
          void createProject({
            name:
              state.locale === 'zh-CN'
                ? `短剧画布 ${state.projects.length + 1}`
                : `Drama Canvas ${state.projects.length + 1}`,
            kind: 'short-drama',
            aspectRatio: '9:16',
          }).then((created) => {
            if (created) {
              void navigate(buildWorkspacePath(created.id, 'canvas', created.activeCanvasId));
            }
          }).catch(() => undefined);
        } else if (nextView === 'settings') {
          openSettings('providers');
        } else if (nextView && HOST_HOME_VIEWS.has(nextView as HomeTab)) {
          void navigate(homeTabToPath(nextView as HomeTab));
        }
      }
    };
    if (!hosted) window.addEventListener('message', onHostMessage);
    return () => {
      disposed = true;
      window.removeEventListener('message', onHostMessage);
    };
  }, [
    openOrCreateDefaultCanvas,
    bootstrap,
    createProject,
    createProjectFromTemplate,
    hostChrome,
    hosted,
    navigate,
    openModal,
    openProject,
    openSettings,
    setTheme,
  ]);

  useEffect(() => {
    if (!hostChrome || typeof window === 'undefined' || window.parent === window) return;
    const currentView = location.pathname.startsWith('/projects/')
      ? 'canvas'
      : location.pathname.startsWith('/settings')
        ? 'settings'
        : (pathToHomeTab(location.pathname) ?? 'home');
    try {
      window.parent.postMessage(
        {
          source: 'opentv-studio',
          type: 'opentv:state',
          view: currentView,
          projectId: activeProjectId,
        },
        '*',
      );
    } catch {
      // ignore cross-frame postMessage errors
    }
  }, [activeProjectId, hostChrome, location.pathname]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[role="alertdialog"]')) return;
      const isEditable = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable),
      );

      const isMod = e.metaKey || e.ctrlKey;
      if (isMod && e.key === ',') {
        e.preventDefault();
        openSettings();
        return;
      }

      if (e.key === 'Escape' && !isEditable) {
        if (modal) {
          e.preventDefault();
          closeModal();
          return;
        }
        if (route === 'settings') {
          e.preventDefault();
          closeSettings();
          return;
        }
      }

      if (route !== 'workspace' || isEditable || !isMod || isCanvasDraftChecking(useAppStore.getState())) return;
      if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((e.key.toLowerCase() === 'z' && e.shiftKey) || e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [route, modal, openSettings, closeSettings, closeModal, undo, redo]);


  const isZipFileDrag = (dt: DataTransfer | null): boolean => {
    if (!dt) return false;
    const types = Array.from(dt.types ?? []);
    if (!types.includes('Files')) return false;
    const items = Array.from(dt.items ?? []);
    if (items.length === 0) return false;
    return items.some(
      (item) =>
        item.kind === 'file' &&
        (item.type === 'application/zip' ||
          item.type === 'application/x-zip-compressed' ||
          item.type === 'application/x-zip'),
    );
  };

  return (
    <div
      className="otv-app"
      onDragEnter={(e) => {
        if (e.defaultPrevented) return;
        if (!isZipFileDrag(e.dataTransfer)) return;
        e.preventDefault();
        bundleDragDepthRef.current += 1;
        setIsBundleDragOver(true);
      }}
      onDragOver={(e) => {
        if (e.defaultPrevented) return;
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
        e.preventDefault();
        if (isZipFileDrag(e.dataTransfer)) {
          e.dataTransfer.dropEffect = 'copy';
          if (!isBundleDragOver) setIsBundleDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!isBundleDragOver) return;
        if (bundleDragDepthRef.current > 0) {
          bundleDragDepthRef.current -= 1;
        }
        if (bundleDragDepthRef.current === 0 || !e.currentTarget.contains(e.relatedTarget as globalThis.Node | null)) {
          bundleDragDepthRef.current = 0;
          setIsBundleDragOver(false);
        }
      }}
      onDrop={(e) => {
        bundleDragDepthRef.current = 0;
        setIsBundleDragOver(false);
        if (e.defaultPrevented) return;
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (files.length === 1 && isZipArchiveFile(files[0].name)) {
          e.preventDefault();
          void (async () => {
            try {
              if (route === 'workspace' && !await confirmCanvasLeave()) return;
              const imported = await importProjectZip(files[0]);
              const cid =
                useAppStore.getState().activeCanvasId ??
                imported.activeCanvasId ??
                imported.canvases?.[0]?.id;
              void navigate(buildWorkspacePath(imported.id, 'canvas', cid));
            } catch (err) {
              pushToast(
                err instanceof Error
                  ? err.message
                  : locale === 'zh-CN'
                    ? '项目包导入失败'
                    : 'Bundle import failed',
                'error',
              );
            }
          })();
        }
      }}
    >
      {isBundleDragOver && (
        <div className="otv-bundle-drop-overlay" aria-hidden="true">
          <div className="otv-bundle-drop-pill">
            <RiArchiveLine size={16} aria-hidden="true" />
            <span>{t.home.dropBundle}</span>
          </div>
        </div>
      )}
      <ProjectActionsProvider>
          {!hostChrome && <ProjectTabBar />}

          <LazyBoundary
            variant={location.pathname.startsWith('/projects/') ? 'workspace' : 'page'}
            stageMode={location.pathname.includes('/storyboard') ? 'storyboard' : 'canvas'}
            resetKey={location.pathname}
            onGoHome={() => void navigate('/')}
          >
            <Outlet />
          </LazyBoundary>
      </ProjectActionsProvider>

      <LazyStyle id="desktop-focus" css={focusStyles} />
      <LazyModalHost />
      {confirmation && (
        <ConfirmDialog
          open disablePointerDismissal title={t.app.confirm} description={<span className="otv-confirm-message">{confirmation.message}</span>}
          confirmLabel={t.app.confirm} cancelLabel={t.app.cancel} closeLabel={t.app.close}
          confirmVariant="primary" testId="app-confirmation" finalFocusRef={{ current: confirmation.trigger }}
          onConfirm={() => confirmation.finish(true)} onCancel={() => confirmation.finish(false)}
        />
      )}
      {!mountedBuild && !hosted && <CanvasDraftRecovery />}
      {!hosted && updateReady && (!updateReady.dismissed || updateReady.exhausted) && (
        <Suspense fallback={null}>
          <LazyUpdateReadyNotice key={updateReady.version} update={updateReady} />
        </Suspense>
      )}
      {!hosted && voiceEnabled && <VoiceEntry />}

      {(draftNotice || toasts.length > 0) && (
        <div
          className="otv-toast-stack"
          role="region"
          aria-label={locale === 'zh-CN' ? '通知消息' : 'Notifications'}
        >
          {draftNotice && (
            <Alert className="otv-toast" compact variant="info" role="status" data-testid="canvas-draft-checking"
              description={t.canvasDraft.checking} />
          )}
          {toasts.map((toast) => (
            <Alert
              key={toast.id}
              className="otv-toast"
              compact
              variant={toast.kind}
              description={toast.message}
              closable
              closeLabel={locale === 'zh-CN' ? '关闭提示' : 'Dismiss notification'}
              onClose={() => dismissToast(toast.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default RootLayout;
