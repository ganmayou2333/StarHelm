import { Link, useParams } from 'react-router-dom';
import { useI18n } from '../i18n/I18nProvider';

function Placeholder({ title, body, testId }: { title: string; body: string; testId: string }) {
  const { t } = useI18n();
  return (
    <div className="sh-page-inner" data-testid={testId}>
      <span className="sh-placeholder-badge">{t('common.placeholderBadge')}</span>
      <h1 className="sh-center-title sh-page-title" tabIndex={-1}>{title}</h1>
      <p className="sh-reading">{body}</p>
    </div>
  );
}

export function TodosPage() {
  const { t } = useI18n();
  return <Placeholder title={t('page.todos.title')} body={t('page.todos.body')} testId="todos-page" />;
}

export function UsagePage() {
  const { t } = useI18n();
  return <Placeholder title={t('page.usage.title')} body={t('page.usage.body')} testId="usage-page" />;
}

export function SessionDetailPage() {
  const { t } = useI18n();
  const { sessionId } = useParams<{ sessionId: string }>();
  const id = sessionId ?? 'demo';
  return (
    <div className="sh-page-inner" data-testid="session-page">
      <span className="sh-placeholder-badge">{t('common.placeholderBadge')}</span>
      <h1 className="sh-center-title sh-page-title" tabIndex={-1}>{t('page.session.title')}</h1>
      <div className="sh-card">
        <p className="sh-meta-row">
          <span className="sh-meta-label">{t('page.session.paramLabel')}</span>
          <span className="sh-meta-value sh-mono" data-testid="session-id">
            {id}
          </span>
        </p>
      </div>
      <p className="sh-reading">{t('page.session.body', { id })}</p>
    </div>
  );
}

export function NotFoundPage() {
  const { t } = useI18n();
  return (
    <div className="sh-page-inner" data-testid="not-found-page">
      <span className="sh-placeholder-badge">404</span>
      <h1 className="sh-center-title sh-page-title" tabIndex={-1}>{t('page.notFound.title')}</h1>
      <p className="sh-reading">{t('page.notFound.body')}</p>
      <Link to="/" className="sh-nav-link" style={{ alignSelf: 'flex-start' }}>
        {t('page.notFound.home')}
      </Link>
    </div>
  );
}
