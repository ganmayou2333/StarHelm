import { useRef, useState } from 'react';
import { Button } from '@chakra-ui/react';
import { ActionMenu } from '../components/ui/action-menu';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { GlassStateCard } from '../components/ui/glass-state-card';
import { StatusBadge, type StatusKind } from '../components/ui/status-badge';
import { useI18n } from '../i18n/I18nProvider';
import type { MessageKey } from '../i18n/translate';

const STATUS_ORDER: readonly StatusKind[] = ['done', 'running', 'waiting', 'failed', 'stopped'];
const STATUS_LABEL_KEYS: Record<StatusKind, MessageKey> = {
  done: 'status.done',
  running: 'status.running',
  waiting: 'status.waiting',
  failed: 'status.failed',
  stopped: 'status.stopped',
};

export function WorkbenchPage() {
  const { t } = useI18n();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  return (
    <div className="sh-page-inner" data-testid="workbench-page">
      <div className="sh-meta-row sh-top-row">
        <span className="sh-placeholder-badge">{t('app.placeholderBadge')}</span>
        <ActionMenu
          ref={menuTriggerRef}
          triggerLabel={t('menu.trigger')}
          menuLabel={t('menu.label')}
          triggerTestId="more-trigger"
          items={[
            {
              value: 'workspace',
              label: t('menu.workspace'),
              note: t('menu.workspaceNote'),
              onSelect: () => setNotice(t('menu.workspaceNotice')),
            },
            {
              value: 'delete',
              label: t('menu.delete'),
              note: t('menu.deleteNote'),
              danger: true,
              onSelect: () => setConfirmOpen(true),
            },
          ]}
        />
      </div>
      <div>
        <p className="sh-kicker">{t('shell.centerKicker')}</p>
        <h1 className="sh-center-title sh-page-title" tabIndex={-1}>{t('shell.centerTitle')}</h1>
        <p className="sh-reading sh-center-lead">{t('shell.centerLead')}</p>
      </div>

      <section className="sh-card" aria-label={t('status.sample.title')}>
        <div>
          <h2 className="sh-center-title">{t('status.sample.title')}</h2>
          <p className="sh-prefs-hint">{t('status.sample.note')}</p>
        </div>
        <div className="sh-state-samples" data-testid="status-samples">
          {STATUS_ORDER.map((status) => (
            <StatusBadge key={status} status={status} label={t(STATUS_LABEL_KEYS[status])} testId={'status-' + status} />
          ))}
        </div>
        <div className="sh-state-samples">
          <Button
            type="button"
            variant="ghost"
            className="sh-control-button sh-primary-button"
            data-testid="solid-primary-sample"
          >
            {t('common.primarySample')}
          </Button>
          <span className="sh-prefs-hint">{t('common.primarySampleHint')}</span>
        </div>
      </section>

      <div className="sh-state-grid">
        <GlassStateCard
          status="running"
          statusLabel={t('status.running')}
          title={t('glassCard.running.title')}
          note={t('glassCard.running.note')}
          testId="glass-card-running"
        >
          <Button
            type="button"
            variant="ghost"
            className="sh-control-button sh-primary-button"
            data-testid="glass-primary-sample"
          >
            {t('common.primarySample')}
          </Button>
          <p className="sh-prefs-hint">{t('common.primarySampleHint')}</p>
          <div className="sh-edge-sample" data-testid="glass-edge-sample">
            {t('common.edgeSample')}
          </div>
        </GlassStateCard>
        <GlassStateCard
          status="done"
          statusLabel={t('status.done')}
          title={t('glassCard.done.title')}
          note={t('glassCard.done.note')}
          testId="glass-card-done"
        />
      </div>

      <section className="sh-card" aria-label={t('copy.title')} data-testid="long-copy-section">
        <h2 className="sh-center-title">{t('copy.title')}</h2>
        <p className="sh-prefs-hint">{t('copy.note')}</p>

        <h3 className="sh-center-title-long" data-testid="long-title">
          {t('copy.longTitle')}
        </h3>
        <p className="sh-reading" data-testid="long-body">
          {t('copy.longBody')}
        </p>

        <div className="sh-card sh-card-inset">
          <div className="sh-meta-row">
            <span className="sh-meta-label">{t('copy.pathLabel')}</span>
            <span className="sh-meta-value sh-mono" data-testid="long-path">
              {t('copy.pathValue')}
            </span>
          </div>
          <div className="sh-meta-row">
            <span className="sh-meta-label">{t('copy.urlLabel')}</span>
            <span className="sh-meta-value sh-mono" data-testid="long-url">
              {t('copy.urlValue')}
            </span>
          </div>
          <div className="sh-meta-row">
            <span className="sh-meta-label">{t('copy.errorLabel')}</span>
            <span className="sh-meta-value" data-testid="long-error">
              {t('copy.errorValue')}
            </span>
          </div>
        </div>

        <div>
          <p className="sh-prefs-label sh-label-gap">{t('copy.codeLabel')}</p>
          <pre className="sh-code" data-testid="solid-code">
            <code>{t('copy.codeLine')}</code>
          </pre>
        </div>

        <div>
          <p className="sh-prefs-label sh-label-gap">{t('copy.diffLabel')}</p>
          <div className="sh-diff" data-testid="solid-diff">
            <div className="sh-diff-del">- placeholder line removed for solid surface check</div>
            <div className="sh-diff-add">+ {t('copy.diffNote')}</div>
          </div>
        </div>
      </section>

      {notice !== '' ? (
        <p className="sh-notice" role="status" data-testid="workbench-notice">
          {notice}
        </p>
      ) : null}

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('confirm.title')}
        description={t('confirm.description')}
        cancelLabel={t('confirm.cancel')}
        confirmLabel={t('confirm.confirm')}
        onConfirm={() => setNotice(t('confirm.doneNotice'))}
        returnFocusRef={menuTriggerRef}
        testId="confirm-dialog"
      />
    </div>
  );
}
