import type { ReactNode } from 'react';
import { Drawer, Portal } from '@chakra-ui/react';
import { IconAction } from './icon-action';
import { CloseIcon } from './icons';

export interface AppDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly placement: 'start' | 'end';
  readonly title: string;
  readonly closeLabel: string;
  readonly children: ReactNode;
  readonly testId?: string;
  readonly finalFocusEl?: () => HTMLElement | null;
}

export function AppDrawer({
  open,
  onOpenChange,
  placement,
  title,
  closeLabel,
  children,
  testId,
  finalFocusEl,
}: AppDrawerProps) {
  const sideClass = placement === 'start' ? 'sh-drawer-start' : 'sh-drawer-end';
  return (
    <Drawer.Root
      open={open}
      onOpenChange={(details) => onOpenChange(details.open)}
      placement={placement}
      size="xs"
      finalFocusEl={finalFocusEl}
    >
      <Portal>
        <Drawer.Backdrop bg="bg.scrim" />
        <Drawer.Positioner>
          <Drawer.Content className={'sh-drawer-content ' + sideClass} data-testid={testId}>
            <Drawer.Header
              className="sh-drawer-header"
              borderBottomWidth="1px"
              borderColor="border"
              position="relative"
            >
              <Drawer.Title fontSize="ui.control" lineHeight="ui.snug" fontWeight="600">
                {title}
              </Drawer.Title>
              <Drawer.CloseTrigger asChild>
                <IconAction label={closeLabel} data-testid={testId ? testId + '-close' : undefined}>
                  <CloseIcon size={16} />
                </IconAction>
              </Drawer.CloseTrigger>
            </Drawer.Header>
            <Drawer.Body className="sh-drawer-body sh-drawer-body-pad">{children}</Drawer.Body>
          </Drawer.Content>
        </Drawer.Positioner>
      </Portal>
    </Drawer.Root>
  );
}
