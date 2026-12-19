import { useRef, type RefObject } from 'react';
import { Button, Dialog, Portal } from '@chakra-ui/react';

export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description: string;
  readonly cancelLabel: string;
  readonly confirmLabel: string;
  readonly onConfirm: () => void;
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
  readonly testId?: string;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  cancelLabel,
  confirmLabel,
  onConfirm,
  returnFocusRef,
  testId,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(details) => onOpenChange(details.open)}
      role="alertdialog"
      initialFocusEl={() => cancelRef.current}
      finalFocusEl={returnFocusRef ? () => returnFocusRef.current : undefined}
      closeOnInteractOutside={false}
      restoreFocus
    >
      <Portal>
        <Dialog.Backdrop bg="bg.scrim" />
        <Dialog.Positioner>
          <Dialog.Content className="sh-glass-strong sh-dialog-content" data-testid={testId}>
            <Dialog.Header>
              <Dialog.Title fontSize="ui.title" lineHeight="ui.snug" fontWeight="650">
                {title}
              </Dialog.Title>
            </Dialog.Header>
            <Dialog.Body>
              <Dialog.Description className="sh-reading" fontSize="ui.body" lineHeight="ui.relaxed" color="fg.muted">
                {description}
              </Dialog.Description>
            </Dialog.Body>
            <Dialog.Footer className="sh-dialog-footer">
              <Button
                ref={cancelRef}
                type="button"
                variant="ghost"
                className="sh-control-button sh-quiet-button"
                data-testid={testId ? testId + '-cancel' : 'confirm-cancel'}
                onClick={() => onOpenChange(false)}
              >
                {cancelLabel}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="sh-control-button"
                color="status.failed"
                borderWidth="1px"
                borderColor="status.failed"
                bg="bg.raised"
                data-testid={testId ? testId + '-confirm' : 'confirm-confirm'}
                onClick={() => {
                  onConfirm();
                  onOpenChange(false);
                }}
              >
                {confirmLabel}
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
