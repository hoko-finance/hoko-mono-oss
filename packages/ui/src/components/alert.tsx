import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from '../lib/utils';

/**
 * Persistent banner (shadcn alert structure + Hoko semantic color tokens).
 * For problems that need user action and shouldn't flash by in a toast (e.g.
 * exchange connection failure).
 */
const alertVariants = cva(
  'relative w-full rounded-lg border px-4 py-3 text-[13px]',
  {
    variants: {
      variant: {
        default: 'border-input bg-card text-card-foreground',
        warning: 'border-warning/40 bg-warning/10 text-foreground',
        destructive:
          'border-destructive/30 bg-destructive-muted text-foreground',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export function Alert({
  className,
  variant,
  ...props
}: ComponentProps<'div'> & VariantProps<typeof alertVariants>) {
  return (
    <div
      role='alert'
      className={cn(alertVariants({ variant, className }))}
      {...props}
    />
  );
}

export function AlertTitle({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('font-semibold', className)} {...props} />;
}

export function AlertDescription({
  className,
  ...props
}: ComponentProps<'div'>) {
  return (
    <div
      className={cn('mt-1 text-[12px] text-muted-foreground', className)}
      {...props}
    />
  );
}

export { alertVariants };
