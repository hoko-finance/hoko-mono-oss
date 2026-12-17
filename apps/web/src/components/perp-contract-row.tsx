/**
 * One contract row of the contract picker (components/perp-symbol-picker.tsx)
 * and its watchlist groups (components/watchlist-groups.tsx): name +
 * readable name · turnover, price and change, the favorite star.
 */
import { displaySymbol, type PerpContract } from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { Star } from 'lucide-react';
import type { ReactNode } from 'react';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { coinName } from '@/lib/coin-names';
import { fmtCompactUsd, fmtPct } from '@/lib/perp-format';
import { fmtPrice } from '@/lib/price-format';

/**
 * The favorite star at the right end of an entry.
 *
 * At the end of the row rather than before the coin ticker: favoriting is a
 * secondary action and shouldn't take the primary spot at the row start;
 * placing it first would also push every row's text start right by one slot,
 * breaking the line of sight when "scanning contract names vertically".
 *
 * `self-stretch` + horizontal padding stretch the hit area to the full row
 * height (~36px) instead of tap-area: that 44px pseudo-element would overflow
 * onto adjacent rows and steal "select contract" from the rows above and
 * below.
 *
 * Tapping the star must stop **both** pointerdown and click: cmdk entries are
 * selected via pointer events and fire onSelect via click; stopping only one
 * means favoriting also switches the contract.
 */
export function StarButton({
  symbol,
  starred,
  onToggle,
}: {
  symbol: string;
  starred: boolean;
  onToggle: () => void;
}) {
  const name = displaySymbol(symbol);
  return (
    <button
      type='button'
      aria-pressed={starred}
      aria-label={
        starred
          ? t('perp-remove-v0-from-watchlist', { v0: name })
          : t('perp-add-v0-watchlist', { v0: name })
      }
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        e.preventDefault();
        onToggle();
      }}
      className={cn(
        '-my-1.5 flex shrink-0 items-center self-stretch px-1.5 transition-colors',
        starred ? 'text-warning' : 'text-faint hover:text-muted-foreground',
      )}
    >
      <Star size={14} className={starred ? 'fill-current' : undefined} />
    </button>
  );
}

/**
 * One contract row: contract name + readable name · turnover on the left,
 * price and change on the right, favorite star at the far right
 */
export function ContractRowBody({
  row,
  starred,
  onToggle,
  menu,
  starSlot,
  showMenu = false,
}: {
  row: PerpContract;
  starred: boolean;
  onToggle: () => void;
  /**
   * Row menu before the star (#2276, "移到分组"). Shown on row hover
   * (`group/row` on the row), or always when `showMenu` (touch: no hover)
   */
  menu?: ReactNode;
  /** Replaces the star (the 全部合约 tab's "加入自选到…" menu) */
  starSlot?: ReactNode;
  showMenu?: boolean;
}) {
  const up = Number(row.change24hPct) >= 0;
  return (
    <>
      <span className='flex min-w-0 flex-col leading-tight'>
        <span className='truncate'>
          {tNodes('perp-v0-perp', { v0: displaySymbol(row.symbol) })}
        </span>
        {/* Readable name · turnover. The name is for the moment "the search
            returned a bunch of unfamiliar tickers" (is SNDK the company I
            think it is); turnover is the list's sort key and the only clue to
            "does this contract have liquidity" — obscure coins found via
            search mostly shouldn't be touched. If the name can't be found the
            whole segment is omitted, no guessing (see lib/coin-names) */}
        <span className='truncate font-normal text-[10px] text-faint'>
          {[coinName(row.base), fmtCompactUsd(row.turnover24h)]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </span>
      <span className='ml-auto flex shrink-0 flex-col items-end text-[11px] leading-tight'>
        <span className='text-muted-foreground'>
          {fmtPrice(row.last, row.tickSize)}
        </span>
        <span className={up ? 'text-up' : 'text-down'}>
          {fmtPct(row.change24hPct)}
        </span>
      </span>
      {menu ? (
        <span
          className={cn(
            '-my-1.5 flex self-stretch',
            !showMenu &&
              'opacity-0 focus-within:opacity-100 group-hover/row:opacity-100 has-data-[state=open]:opacity-100',
          )}
        >
          {menu}
        </span>
      ) : null}
      {starSlot ?? (
        <StarButton symbol={row.symbol} starred={starred} onToggle={onToggle} />
      )}
    </>
  );
}
