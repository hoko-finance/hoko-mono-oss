import type { ProTimeInForce } from '@hoko/schemas';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hoko/ui';
import { t } from '@/i18n';

/**
 * The three advanced-limit mechanisms. gtc doesn't appear here — that's just
 * the plain "限价" (Limit) tab.
 *
 * Semantic hints are spelled out for each, because the three fail in
 * completely different ways: postOnly may be rejected/canceled, ioc's
 * remainder is voided immediately, fok voids the whole order unless it fills
 * entirely.
 */
export const TIF_OPTIONS: {
  id: Exclude<ProTimeInForce, 'gtc'>;
  label: string;
  desc: string;
}[] = [
  {
    id: 'postOnly',
    label: t('order-post-only'),
    desc: t('order-adds-liquidity-only-if-would-fill'),
  },
  {
    id: 'ioc',
    label: t('order-ioc-immediate-cancel'),
    desc: t('order-fills-whatever-can-right-away-rest'),
  },
  {
    id: 'fok',
    label: t('order-fok-fill-kill'),
    desc: t('order-voided-full-unless-whole-order-fills'),
  },
];

export function TifSelect({
  value,
  onChange,
  className,
}: {
  value: Exclude<ProTimeInForce, 'gtc'>;
  onChange: (v: Exclude<ProTimeInForce, 'gtc'>) => void;
  className?: string;
}) {
  const active = TIF_OPTIONS.find((o) => o.id === value);
  return (
    <div className={className}>
      <Select
        value={value}
        onValueChange={(v) => onChange(v as Exclude<ProTimeInForce, 'gtc'>)}
      >
        {/* h-12 matches the timed close and order expiry in the same row:
            SelectTrigger's default height is only what its padding gives, so
            it would sit shorter in a mixed row */}
        <SelectTrigger className='h-12 w-full'>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {TIF_OPTIONS.map((o) => (
            <SelectItem key={o.id} value={o.id}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {active && (
        <div className='mt-1.5 text-[11px] text-faint leading-relaxed'>
          {active.desc}
        </div>
      )}
    </div>
  );
}
