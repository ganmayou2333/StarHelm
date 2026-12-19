import { forwardRef, type ReactNode } from 'react';
import { Button, type ButtonProps } from '@chakra-ui/react';

export interface IconActionProps extends Omit<ButtonProps, 'children'> {
  readonly label: string;
  readonly children: ReactNode;
}

function cx(...parts: Array<string | undefined | false>): string {
  return parts.filter(Boolean).join(' ');
}

export const IconAction = forwardRef<HTMLButtonElement, IconActionProps>(function IconAction(
  { label, children, className, ...rest },
  ref,
) {
  return (
    <Button
      ref={ref}
      type="button"
      aria-label={label}
      title={label}
      variant="ghost"
      size="sm"
      className={cx('sh-icon-action', className)}
      {...rest}
    >
      {children}
    </Button>
  );
});
