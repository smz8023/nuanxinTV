import { BRAND } from '@shared/brand';
import { API_ENV } from '@shared/api-environment';
import { Badge } from 'open-design-ui/badge';
import { useWindowInsets } from './useWindowInsets';
import RiArrowDownSLine from 'open-design-ui/icons/arrow-down-s-line';
import RiCloseLine from 'open-design-ui/icons/close-line';
import RiKanbanView from 'open-design-ui/icons/kanban-view';
import RiHome4Line from 'open-design-ui/icons/home-4-line';
import { Button } from 'open-design-ui/button';
import { ProjectSwitcher } from '@/components/chrome/ProjectSwitcherEntry';
import { IconButton } from 'open-design-ui/icon-button';
import { Link, useLocation, useNavigate } from 'react-router';
import { buildWorkspacePath, parseWorkspacePath, pathToHomeTab } from '../../router/paths';
import { confirmCanvasLeave, useAppStore } from '../../store/useAppStore';
import { useI18n } from '../../store/useI18n';
import { trackUiClick } from '../../tracking/tracert';
import { OpenTvMark } from '../common/OpenTvMark';
import RiSettings3Line from 'open-design-ui/icons/settings-3-line';
import { useProjectActions } from './ProjectActions';

// Wrapped notices can take more than one title row. Keep the sibling toast stack
// aligned across window resizing, language changes and live config updates.
function observeNoticeHeight(banner: HTMLElement | null) {
  const app = banner?.parentElement;
  if (!banner || !app) return;
  const measure = () => app.style.setProperty('--otv-notice-height', banner.getBoundingClientRect().height + 'px');
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(banner, { box: 'border-box' });
  return () => {
    observer.disconnect();
    app.style.removeProperty('--otv-notice-height');
  };
}

export function ProjectTabBar() {
  const t = useI18n();
  const location = useLocation();
  const navigate = useNavigate();

  const notices = useAppStore(s => s.runtimeConfig.notices);
  const hasBanner = notices.length > 0;
  const homeTab = pathToHomeTab(location.pathname);

  const { projects, navigateToProject, busy, handleQuickNew } = useProjectActions();
  const openProjectIds = useAppStore((s) => s.openProjectIds);
  const updateProject = useAppStore((s) => s.updateProject);
  const locale = useAppStore((s) => s.locale);
  const closeProjectTab = useAppStore((s) => s.closeProjectTab);
  const openModal = useAppStore((s) => s.openModal);
  const parsedWorkspace = parseWorkspacePath(location.pathname);
  const windowInsets = useWindowInsets();
  const handleCloseTab = async (pid: string) => {
    if (useAppStore.getState().activeProjectId === pid && !await confirmCanvasLeave()) return;
    const result = closeProjectTab(pid);
    if (!result.wasActive) return;
    if (result.nextProjectId) {
      void navigate(buildWorkspacePath(result.nextProjectId, 'canvas', result.nextCanvasId));
    } else {
      void navigate('/');
    }
  };

  // Keep space for window controls when the desktop title bar has no announcement.
  const sidebarOnly = homeTab && (!windowInsets || hasBanner)
    && !projects.some(project => openProjectIds.includes(project.id));

  const tabBar = (
    <header
      className={homeTab ? 'otv-row1 otv-row1-with-sidebar' : 'otv-row1'}
      data-sidebar-only={(sidebarOnly && API_ENV !== 'test') || undefined}
      style={hasBanner ? undefined : { paddingRight: windowInsets?.paddingRight, minHeight: windowInsets?.minHeight }}
      data-testid="project-tab-bar"
    >
      <div className="otv-row1-left">
        <div
          className="otv-row1-start"
          style={hasBanner ? undefined : { paddingLeft: windowInsets?.paddingLeft }}
          // Window controls share this row when the announcement is closed; the full
          // product wordmark no longer fits, so only the mark is shown.
          data-window-inset={(!hasBanner && Boolean(windowInsets?.paddingLeft)) || undefined}
        >
          {homeTab ? (
            <Link
              to="/"
              className="otv-brand-lockup"
              aria-label={BRAND.displayName}
              data-testid="sidebar-brand-link"
              onClick={() => trackUiClick('sidebar', 'brand_logo')}
            >
              <OpenTvMark size={20} className="otv-brand-lockup-mark" />
              <span className="otv-wordmark">{BRAND.displayName}</span>
            </Link>
          ) : (
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                trackUiClick('project_tab_bar', 'back_home');
                void navigate('/');
              }}
              title={t.app.backToCreate}
              aria-label={t.app.backToCreate}
              icon={<RiHome4Line size={14} aria-hidden="true" />}
              data-testid="tab-home-btn"
            />
          )}
        </div>
        {API_ENV === 'test' && <Badge variant="warning" size="sm" data-testid="api-environment-badge">
          {locale === 'zh-CN' ? 'TEST 环境' : 'TEST'}
        </Badge>}

        <div className="otv-row1-tabs" role="tablist" aria-label={t.desktopControls.projects}>
          {openProjectIds.map((pid) => {
            const proj = projects.find((p) => p.id === pid);
            if (!proj) return null;
            const isActive = parsedWorkspace?.projectId === pid;
            return (
              <div
                key={pid}
                role="tab"
                aria-selected={isActive}
                aria-label={proj.name}
                tabIndex={0}
                onKeyDown={event => {
                  if (event.currentTarget !== event.target) return;
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    event.stopPropagation();
                    event.currentTarget.click();
                  }
                }}
                className={`otv-tab-pill ${isActive ? 'active' : ''}`}
                onClick={() => {
                  trackUiClick('project_tab_bar', 'switch_project_tab', {
                    work_id: pid,
                    trigger: 'tab',
                  });
                  navigateToProject(pid);
                }}
                style={{ cursor: 'pointer' }}
                title={proj.name}
              >
                <RiKanbanView size={12} aria-hidden="true" />
                {isActive ? (
                  <input
                    key={proj.name}
                    className="otv-tab-label otv-project-title"
                    defaultValue={proj.name}
                    aria-label={locale === 'zh-CN' ? '项目名称' : 'Project title'}
                    data-testid="project-title-input"
                    onClick={(event) => event.stopPropagation()}
                    onBlur={(event) => {
                      const name = event.currentTarget.value.trim() || proj.name;
                      event.currentTarget.value = name;
                      if (name !== proj.name) {
                        trackUiClick('canvas_header', 'rename_project', { work_id: pid });
                        void updateProject(pid, { name });
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === 'Escape') event.currentTarget.value = proj.name;
                      if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur();
                    }}
                  />
                ) : (
                  <span className="otv-tab-label">{proj.name}</span>
                )}
                <Button
                  type="button"
                  variant="plain"
                  className="otv-tab-close"
                  aria-label={`${t.app.close} ${proj.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    trackUiClick('project_tab_bar', 'close_project_tab', { work_id: pid });
                    handleCloseTab(pid);
                  }}
                >
                  <RiCloseLine size={11} aria-hidden="true" />
                </Button>
              </div>
            );
          })}
        </div>

        {!homeTab && (
          <ProjectSwitcher
            creating={busy}
            handleQuickNew={handleQuickNew}
            navigateToProject={navigateToProject}
            trigger={
              <IconButton
                type="button"
                variant="ghost"
                size="xs"
                title={t.app.projectSwitcher}
                aria-label={t.app.projectSwitcher}
                icon={<RiArrowDownSLine size={14} aria-hidden="true" />}
                data-testid="tab-switcher-btn"
              />
            }
          />
        )}
      </div>

      {parsedWorkspace && (
        <div className="otv-row1-right">
          <IconButton type="button" variant="ghost" size="xs" title={t.app.settings} aria-label={t.app.settings}
            icon={<RiSettings3Line size={15} aria-hidden="true" />} onClick={() => openModal('settings', 'providers')} />
        </div>
      )}
    </header>
  );

  return (
    <>
      {notices.length > 0 && (
        <aside ref={observeNoticeHeight} className="otv-announcement" style={windowInsets} data-testid="runtime-notices">
          <div className="otv-announcement-content" role="status" style={{ flexDirection: 'column', overflowWrap: 'anywhere' }}>
            {notices.map((notice, index) => (
              <span key={index}>{locale === 'zh-CN' && notice.zh ? notice.zh : notice.en}</span>
            ))}
          </div>
        </aside>
      )}
      {tabBar}
    </>
  );
}
