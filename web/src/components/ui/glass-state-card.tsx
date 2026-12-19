import type { ReactNode } from 'react';
import { Box } from '@chakra-ui/react';
import { StatusBadge, type StatusKind } from './status-badge';

export interface GlassStateCardProps {
  readonly status: StatusKind;
  readonly statusLabel: string;
  readonly title: string;
  readonly note: string;
  readonly children?: ReactNode;
  readonly testId?: string;
}

export function GlassStateCard({ status, statusLabel, title, note, children, testId }: GlassStateCardProps) {
  return (
    <Box as="section" className="sh-glass sh-glass-card" data-testid={testId}>
      <div className="sh-state-samples">
        <StatusBadge status={status} label={statusLabel} />
      </div>
      <h3 className="sh-center-title">{title}</h3>
      <p className="sh-reading">{note}</p>
      {children}
    </Box>
  );
}
