import { cn, Tooltip, TooltipContent, TooltipTrigger } from '@hoko/ui';

/**
 * A truncated amount that reveals its full value on hover (mouse) or tap
 * (touch; the touch path lives in @hoko/ui's Tooltip).
 *
 * Display truncates to cents (lib/truncate.ts), but the review's stats carry
 * 8 decimals: a few small option round trips total +$0.00315086, and showing
 * only "+$0.00" with no way to see the rest reads as "nothing happened". Only
 * when the two strings differ is there anything to reveal; otherwise this is
 * plain text, with no dotted underline promising more.
 */
export function ExactAmount({
  display,
  exact,
  className,
}: {
  display: string;
  exact: string;
  className?: string;
}) {
  if (display === exact) return <span className={className}>{display}</span>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type='button'
          className={cn(
            'cursor-help underline decoration-current/40 decoration-dotted underline-offset-4',
            className,
          )}
        >
          {display}
        </button>
      </TooltipTrigger>
      <TooltipContent side='top' className='font-mono'>
        {exact}
      </TooltipContent>
    </Tooltip>
  );
}
