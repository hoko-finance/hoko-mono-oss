import { Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';
import { Info } from 'lucide-react';
import { t } from '@/i18n';

/**
 * Order form field label: required asterisk + optional Info hover tip.
 *
 * Extracted here from options-pro.tsx because `price-fields.tsx` needs it
 * too: the label copy and tip are themselves part of the field visibility
 * matrix (limit shows "委托价" (Order price); market degrades the whole cell
 * to a reference card with no label at all), so the price field component
 * should decide them itself rather than having the page assemble a label
 * outside and pass it in.
 */
export function FieldLabel({
  children,
  required,
  tip,
}: {
  children: React.ReactNode;
  required?: boolean;
  /**
   * ReactNode rather than string: the plan order's order-price field
   * prepends a "price taken at trigger" sentence to the original copy.
   * Merging both into one dictionary key would copy the shared half a second
   * time (change one, miss the other), and joining with `${}` loses the
   * inter-sentence space in English. Two separate nodes means neither side
   * has to compromise.
   */
  tip?: React.ReactNode;
}) {
  return (
    <div className='mb-1.5 flex items-center gap-1 text-muted-foreground text-xs'>
      {children}
      {required && <span className='text-destructive'>*</span>}
      {tip && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type='button'
              aria-label={t('order-about-field')}
              className='tap-area text-faint hover:text-foreground'
            >
              <Info size={12} />
            </button>
          </TooltipTrigger>
          <TooltipContent className='max-w-64'>{tip}</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
