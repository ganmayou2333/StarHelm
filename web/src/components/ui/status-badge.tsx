import { Badge } from '@chakra-ui/react';

export type StatusKind = 'done' | 'running' | 'waiting' | 'failed' | 'stopped';

const STATUS_COLOR: Record<StatusKind, string> = {
  done: 'status.done',
  running: 'status.running',
  waiting: 'status.waiting',
  failed: 'status.failed',
  stopped: 'status.stopped',
};

export interface StatusBadgeProps {
  readonly status: StatusKind;
  readonly label: string;
  readonly testId?: string;
}

export function StatusBadge({ status, label, testId }: StatusBadgeProps) {
  return (
    <Badge className="sh-status-badge" color={STATUS_COLOR[status]} data-status={status} data-testid={testId}>
      <span className="sh-status-dot" aria-hidden="true" />
      <span>{label}</span>
    </Badge>
  );
}
