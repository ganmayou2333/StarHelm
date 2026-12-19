import { forwardRef, useState } from 'react';
import { Menu, Portal } from '@chakra-ui/react';
import { IconAction } from './icon-action';
import { MoreIcon } from './icons';

export interface ActionMenuItem {
  readonly value: string;
  readonly label: string;
  readonly note?: string;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

export interface ActionMenuProps {
  readonly triggerLabel: string;
  readonly menuLabel: string;
  readonly triggerTestId?: string;
  readonly items: readonly ActionMenuItem[];
}

export const ActionMenu = forwardRef<HTMLButtonElement, ActionMenuProps>(function ActionMenu(
  { triggerLabel, menuLabel, triggerTestId, items },
  ref,
) {
  const [open, setOpen] = useState(false);
  return (
    <Menu.Root open={open} onOpenChange={(details) => setOpen(details.open)}>
      <Menu.Trigger asChild>
        <IconAction
          ref={ref}
          label={triggerLabel}
          data-testid={triggerTestId}
          aria-haspopup="menu"
          aria-expanded={open}
        >
          <MoreIcon size={16} />
        </IconAction>
      </Menu.Trigger>
      <Portal>
        <Menu.Positioner>
          <Menu.Content
            aria-label={menuLabel}
            className="sh-glass-strong sh-menu-content"
            data-testid={triggerTestId ? triggerTestId + '-menu' : undefined}
          >
            {items.map((item) => (
              <Menu.Item
                key={item.value}
                value={item.value}
                disabled={item.disabled}
                className={'sh-menu-item' + (item.danger ? ' sh-menu-item-danger' : '')}
                data-testid={triggerTestId ? triggerTestId + '-' + item.value : undefined}
                onSelect={() => {
                  setOpen(false);
                  item.onSelect();
                }}
              >
                <span>
                  <span>{item.label}</span>
                  {item.note ? <span className="sh-menu-item-note">{item.note}</span> : null}
                </span>
              </Menu.Item>
            ))}
          </Menu.Content>
        </Menu.Positioner>
      </Portal>
    </Menu.Root>
  );
});
