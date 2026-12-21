import { studioRole } from '../../platform/studioSpace';
import RiUserLine from 'open-design-ui/icons/user-line';
import { PortalContainer } from '../../productRoot';
import { use, useEffect, useLayoutEffect, useRef } from 'react';
import RiKanbanView from 'open-design-ui/icons/kanban-view';
import RiAwardLine from 'open-design-ui/icons/award-line';
import RiBookOpenLine from 'open-design-ui/icons/book-open-line';
import RiEditBoxLine from 'open-design-ui/icons/edit-box-line';
import RiMultiImageLine from 'open-design-ui/icons/multi-image-line';
import RiPlugLine from 'open-design-ui/icons/plug-line';
import RiPuzzleLine from 'open-design-ui/icons/puzzle-line';
import RiQuestionLine from 'open-design-ui/icons/question-line';
import RiSettings3Line from 'open-design-ui/icons/settings-3-line';
import RiSparkling2Line from 'open-design-ui/icons/sparkling-2-line';
import RiStackLine from 'open-design-ui/icons/stack-line';
import RiFilmLine from 'open-design-ui/icons/film-line';
import RiGitBranchLine from 'open-design-ui/icons/git-branch-line';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { preloadHomeTab } from '../../router/lazyPages';
import { homeTabToPath, pathToHomeTab } from '../../router/paths';
import { useAppStore, type HomeTab } from '../../store/useAppStore';
import RiEqualizerLine from 'open-design-ui/icons/equalizer-line';
import { useI18n } from '../../store/useI18n';
import { trackUiClick } from '../../tracking/tracert';
import { isHostChromeMode } from '../../utils/hostChrome';
import { LazyBoundary } from '../common/RouteBoundary';
import { LazyStyle } from '../common/LazyStyle';
import homeToastCss from '@/components/home/homeToastStyles';
import homeMotionCss from '@/components/home/homeMotionStyles';


export function HomeShell({ hostChrome: hostChromeProp }: { hostChrome?: boolean } = {}) {
  const portalContainer = use(PortalContainer);
  const hostChrome = hostChromeProp ?? (!portalContainer && isHostChromeMode());
  const t = useI18n();
  const location = useLocation();
  const navigate = useNavigate();

  const syncHomeRoute = useAppStore((s) => s.syncHomeRoute);
  const openModal = useAppStore((s) => s.openModal);
  const matchedTab = pathToHomeTab(location.pathname);
  const mainRef = useRef<HTMLElement>(null);

  // The scroll container survives navigation. Reset it only when changing sections.
  useLayoutEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [matchedTab]);

  useEffect(() => {
    syncHomeRoute(matchedTab ?? 'home');
  }, [matchedTab, syncHomeRoute]);

  const mainNav: Array<{ id: HomeTab; label: string; icon: typeof RiEditBoxLine }> = [
    { id: 'home', label: t.app.home, icon: RiEditBoxLine },
    { id: 'remake', label: t.app.adaptDrama, icon: RiFilmLine },
    { id: 'interactive', label: t.app.interactiveFilm, icon: RiGitBranchLine },
    { id: 'projects', label: t.app.projects, icon: RiKanbanView },
    { id: 'assets', label: t.app.assets, icon: RiMultiImageLine },
    { id: 'mcp', label: t.app.mcp, icon: RiPlugLine },
    { id: 'plugins', label: t.app.plugins, icon: RiPuzzleLine },
  ];

  const communityNav: Array<{ id: HomeTab; label: string; icon: typeof RiBookOpenLine }> = [
    { id: 'featured', label: t.app.featured, icon: RiSparkling2Line },
    { id: 'skills', label: t.app.skills, icon: RiStackLine },
    { id: 'academy', label: t.app.academy, icon: RiBookOpenLine },
    { id: 'challenge', label: t.app.challenge, icon: RiAwardLine },
  ];

  return (
    <div className="otv-home-shell" data-testid="home-shell">
      {homeToastCss && <LazyStyle id="otv-home-toast" css={homeToastCss} />}
      {homeMotionCss && <LazyStyle id="otv-home-motion" css={homeMotionCss} />}
      {!hostChrome && (
      <aside className="otv-home-sidebar">
        <div className="otv-sidebar-scroll">
          {mainNav.filter(item => studioRole !== 'member' || !['mcp', 'plugins'].includes(item.id)).map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.id}
                to={homeTabToPath(item.id)}
                end={item.id === 'home'}
                className={({ isActive }) => `otv-nav-item ${isActive ? 'active' : ''}`}
                data-testid={`nav-${item.id}`}
                onMouseEnter={() => void preloadHomeTab(item.id)}
                onFocus={() => void preloadHomeTab(item.id)}
                onClick={() =>
                  trackUiClick('sidebar', 'nav_item', {
                    option_value: item.id,
                    nav_target: item.id,
                  })
                }
              >
                <Icon size={15} />
                <span>{item.label}</span>
              </NavLink>
            );
          })}

          <div className="otv-nav-section-label">{t.app.community}</div>
          {communityNav.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.id}
                to={homeTabToPath(item.id)}
                className={({ isActive }) => `otv-nav-item ${isActive ? 'active' : ''}`}
                data-testid={`nav-${item.id}`}
                onMouseEnter={() => void preloadHomeTab(item.id)}
                onFocus={() => void preloadHomeTab(item.id)}
                onClick={() =>
                  trackUiClick('sidebar', 'nav_item', {
                    option_value: item.id,
                    nav_target: item.id,
                  })
                }
              >
                <Icon size={15} />
                <span>{item.label}</span>
              </NavLink>
            );
          })}
        </div>

        <div className="otv-sidebar-footer" style={{ position: 'relative' }}>
          {studioRole && <a className="otv-nav-item" href="/studio/account" data-testid="studio-account">
            <RiUserLine size={15} aria-hidden="true" />
            <span>{studioRole === 'owner' ? t.settings.studioUsers : t.settings.studioAccount}</span>
          </a>}
          <Button type="button" variant="plain" className="otv-nav-item" data-testid="sidebar-providers-btn"
            onClick={() => openModal('settings', 'providers')}>
            <RiEqualizerLine size={15} aria-hidden="true" />
            <span>{t.settings.openProviders}</span>
          </Button>
          <Button type="button" variant="plain" className="otv-nav-item" data-testid="sidebar-settings-btn"
            onClick={() => openModal('settings', 'general')}>
            <RiSettings3Line size={15} aria-hidden="true" />
            <span>{t.app.settings}</span>
          </Button>
        </div>
      </aside>
      )}

      <main
        ref={mainRef}
        className="otv-home-main"
        style={hostChrome ? { padding: 'var(--od-space-16) var(--od-space-20)' } : undefined}
      >
        <div className="otv-home-container">
          {hostChrome && (matchedTab === 'academy' || matchedTab === 'featured' || matchedTab === 'challenge') && (
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 'var(--od-space-6)', marginBottom: 'var(--od-space-14)' }}>
              {communityNav.map((item) => {
                const Icon = item.icon;
                return (
                  <Button
                    key={item.id}
                    type="button"
                    variant={matchedTab === item.id ? 'primary' : 'secondary'}
                    size="md"
                    onMouseEnter={() => void preloadHomeTab(item.id)}
                    onFocus={() => void preloadHomeTab(item.id)}
                    onClick={() => {
                      trackUiClick('sidebar', 'nav_item', {
                        option_value: item.id,
                        nav_target: item.id,
                        trigger: 'host_pills',
                      });
                      void navigate(homeTabToPath(item.id));
                    }}
                  >
                    <Icon size={13} aria-hidden="true" />
                    <span>{item.label}</span>
                  </Button>
                );
              })}
            </div>
          )}
          <LazyBoundary
            variant="content"
            resetKey={location.pathname}
            onGoHome={() => void navigate('/')}
          >
            <Outlet />
          </LazyBoundary>
        </div>
      </main>

      <IconButton
        type="button"
        variant="plain"
        className="otv-home-help-fab"
        title={t.app.help}
        aria-label={t.app.help}
        icon={<RiQuestionLine size={16} aria-hidden="true" />}
        onClick={() => {
          trackUiClick('sidebar', 'open_help');
          openModal('help');
        }}
      />
    </div>
  );
}
