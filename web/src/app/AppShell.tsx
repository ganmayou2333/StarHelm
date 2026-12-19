import { useEffect, useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { IconAction } from '../components/ui/icon-action';
import { AppDrawer } from '../components/ui/app-drawer';
import { MenuIcon, PanelRightIcon, StarMark } from '../components/ui/icons';
import { useI18n } from '../i18n/I18nProvider';
import { PreferencesPanel } from './PreferencesPanel';

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    try {
      return window.matchMedia(query).matches;
    } catch {
      return false;
    }
  });
  useEffect(() => {
    let media: MediaQueryList;
    try {
      media = window.matchMedia(query);
    } catch {
      return;
    }
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

function SidebarContent() {
  const { t } = useI18n();
  return (
    <>
      <div className="sh-brand">
        <StarMark size={21} />
        <span className="sh-brand-name">{t('brand.name')}</span>
        <span className="sh-brand-latin">{t('brand.latin')}</span>
      </div>
      <span className="sh-placeholder-badge">{t('app.placeholderBadge')}</span>
      <nav className="sh-nav" aria-label={t('nav.sessions')}>
        <NavLink to="/" end className="sh-nav-link">
          {t('nav.sessions')}
        </NavLink>
        <NavLink to="/todos" className="sh-nav-link">
          {t('nav.todos')}
        </NavLink>
        <NavLink to="/usage" className="sh-nav-link">
          {t('nav.usage')}
        </NavLink>
      </nav>
      <p className="sh-section-label">{t('nav.projects')}</p>
      <div className="sh-sidebar-card">
        <div>{t('shell.projectPlaceholder')}</div>
        <div className="sh-sidebar-card-note">{t('shell.sessionPlaceholder')}</div>
      </div>
      <div className="sh-sidebar-foot">
        <PreferencesPanel />
      </div>
    </>
  );
}

function WorkspaceContent() {
  const { t } = useI18n();
  return (
    <>
      <h2 className="sh-prefs-title">{t('nav.workspace')}</h2>
      <div className="sh-placeholder-item">{t('shell.workspacePlaceholder')}</div>
      <p className="sh-prefs-hint">{t('shell.workspaceNote')}</p>
    </>
  );
}

export function AppShell() {
  const { t } = useI18n();
  const narrow = useMediaQuery('(max-width: 960px)');
  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);

  useEffect(() => {
    if (!narrow) {
      setLeftOpen(false);
      setRightOpen(false);
    }
  }, [narrow]);

  return (
    <div className="sh-app" data-testid="app-shell">
      {!narrow ? (
        <>
          <aside className="sh-sidebar" aria-label={t('nav.projects')} data-testid="sidebar">
            <SidebarContent />
          </aside>
          <div className="sh-center">
            <header className="sh-glass sh-toolbar">
              <div className="sh-toolbar-lead">
                <StarMark size={17} />
                <span className="sh-toolbar-title">{t('shell.centerTitle')}</span>
              </div>
              <div className="sh-toolbar-actions">
                <span className="sh-toolbar-note">{t('brand.latin')}</span>
              </div>
            </header>
            <main className="sh-center-body" id="main-content">
              <Outlet />
            </main>
          </div>
          <aside className="sh-panel" aria-label={t('nav.workspace')} data-testid="workspace-panel">
            <WorkspaceContent />
          </aside>
        </>
      ) : (
        <div className="sh-center">
          <header className="sh-glass sh-toolbar">
            <div className="sh-toolbar-lead">
              <IconAction
                label={t('nav.openProjects')}
                data-testid="open-left-drawer"
                onClick={() => {
                  setRightOpen(false);
                  setLeftOpen(true);
                }}
              >
                <MenuIcon size={17} />
              </IconAction>
              <span className="sh-toolbar-title">{t('shell.centerTitle')}</span>
            </div>
            <div className="sh-toolbar-actions">
              <IconAction
                label={t('nav.openWorkspace')}
                data-testid="open-right-drawer"
                onClick={() => {
                  setLeftOpen(false);
                  setRightOpen(true);
                }}
              >
                <PanelRightIcon size={17} />
              </IconAction>
            </div>
          </header>
          <main className="sh-center-body" id="main-content">
            <Outlet />
          </main>
          <AppDrawer
            open={leftOpen}
            onOpenChange={setLeftOpen}
            placement="start"
            title={t('nav.projects')}
            closeLabel={t('nav.close')}
            testId="left-drawer"
          >
            <SidebarContent />
          </AppDrawer>
          <AppDrawer
            open={rightOpen}
            onOpenChange={setRightOpen}
            placement="end"
            title={t('nav.workspace')}
            closeLabel={t('nav.close')}
            testId="right-drawer"
          >
            <WorkspaceContent />
          </AppDrawer>
        </div>
      )}
    </div>
  );
}
