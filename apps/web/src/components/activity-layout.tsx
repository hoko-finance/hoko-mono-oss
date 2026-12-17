import { cn, Popover, PopoverContent, PopoverTrigger } from '@hoko/ui';
import { ChevronLeft, ChevronRight, MoreHorizontal } from 'lucide-react';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { DisabledHint, Hint } from '@/components/hint';
import { t } from '@/i18n';
import { exchangeName } from '@/lib/exchanges';
import { useScrollEdges } from '@/lib/scroll-edges';

/**
 * Skeleton parts of the "当前委托 / 当前仓位" (Open orders / Positions) lists
 * shared by **both the perp and option panels**: the wide-screen
 * horizontally scrolling table's scroll hints and the "操作" (Actions)
 * header stuck to the right edge, the source-exchange tag on rows, and all
 * the building blocks of the small-screen card (title row / chip row /
 * field area / bottom button row).
 *
 * These parts used to live in `perp-positions-panel.tsx` as the perp
 * panel's private implementation; the option panel's two tables were still
 * "one overflow-x-auto wide table that scrolls sideways on small screens
 * too". For the two panels' columns and phone layouts to align, they can't
 * each write their own — two implementations of one part means fixing one
 * and forgetting the other, and users switching tabs see two layouts.
 *
 * Only **product-agnostic** shapes go here. Anything that must read
 * perp/option-specific fields to draw (side chip, leverage chip, protection
 * leg summary…) stays in its own panel, assembled from pieces like
 * `CardChip` here.
 */

/**
 * The two direction hints for horizontal scrolling: by default a
 * right-pointing arrow is printed left of the actions column (the overlay
 * stuck to the right edge), saying the right side isn't reached yet; it
 * disappears at the far right. Once scrolled right, a left-pointing arrow
 * appears at the left edge — by then the contract name on the left has slid
 * out, and users need to know they can swipe back.
 *
 * Why not rely on the scrollbar alone: the always-visible thin bar after
 * `scrollbar-styled` reskinning only applies to mouse devices (see the note
 * in index.css); without scrolling it's invisible, and users never know
 * there are more columns to the right.
 *
 * **Only shown at md and up** (see ScrollArrow's `hidden md:flex`): on small
 * screens these tables render cards, one card per row, with no columns
 * hidden on the right — an arrow saying "more content to the right" there
 * would only point at a few extra pixels of the card itself, a false
 * statement.
 *
 * Arrows are `pointer-events-none`: they sit over the content and actions
 * column and could intercept cancel/amend/close beneath, while doing
 * nothing themselves (pure hint, not a paging button).
 */
export function ScrollXHints({
  actionWidth,
  empty,
  className,
  children,
}: {
  /**
   * Actual width of the actions column (`sticky right-0`): the outer grid
   * track width + the 12px row padding offset by `-mr-3`. The right arrow
   * sits just left of this width, not over the action buttons.
   */
  actionWidth: number;
  /**
   * The list has no rows (loading / empty state): only the header and a
   * "当前没有…" (Nothing yet…) row remain, the columns on the right are all
   * empty, and swiping there shows nothing — hinting "more content to the
   * right" would be false, so hide it. The same criterion also stops the
   * header's "操作" (Actions) cell from sticking (see `ActionHeader`).
   */
  empty?: boolean;
  className?: string;
  children: ReactNode;
}) {
  // Criterion shared with the market page's stat strip (StatStrip); see
  // useScrollEdges
  const { setEl, edge, page } = useScrollEdges();
  // Arrows are vertically centered in the part **below the header** (the
  // list area), not the whole table: the header is one row and the list
  // area often only one or two, so centering on the whole table would press
  // the arrow onto the header/first-row boundary. The header height can't be
  // hardcoded — switching language wraps it, and on small screens the header
  // isn't rendered at all (hidden).
  const { setRoot, arrowTop } = useListCenter();
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      setEl(node);
      setRoot(node);
    },
    [setEl, setRoot],
  );

  return (
    <div className='relative'>
      <div
        ref={ref}
        className={cn('scrollbar-styled overflow-x-auto', className)}
      >
        {children}
      </div>
      {edge.left && !empty ? (
        <ScrollArrow
          dir='left'
          offset={{ left: 4 }}
          top={arrowTop}
          onClick={() => page(-1)}
        />
      ) : null}
      {edge.right && !empty ? (
        <ScrollArrow
          dir='right'
          offset={{ right: actionWidth + 4 }}
          top={arrowTop}
          onClick={() => page(1)}
        />
      ) : null}
    </div>
  );
}

/**
 * Vertical position of the arrows: the midpoint between the bottom of
 * `[data-scroll-header]` in the scroll container and the bottom of the
 * container's **visible area**.
 *
 * clientHeight rather than offsetHeight/50%: the container's box height
 * includes the horizontal scrollbar at the bottom (~11px, always visible
 * after reskinning), and centering on box height would shift the arrow
 * down by half the scrollbar height. If the header isn't found (hidden on
 * small screens, still in the DOM with height 0), fall back to centering
 * in the whole visible area.
 *
 * A callback ref rather than useRef, for the same reason as useScrollEdges:
 * listeners must be reattached when switching tabs replaces the whole
 * table. Both container and header are observed: loading more rows changes
 * the container height, wrapping/switching language changes the header
 * height.
 */
function useListCenter() {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [arrowTop, setArrowTop] = useState<number | null>(null);

  useEffect(() => {
    if (!root) return;
    const header = root.querySelector<HTMLElement>('[data-scroll-header]');
    const sync = () => {
      const h = header?.offsetHeight ?? 0;
      setArrowTop(h + (root.clientHeight - h) / 2);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(root);
    if (header) ro.observe(header);
    return () => ro.disconnect();
  }, [root]);

  return { setRoot, arrowTop };
}

/**
 * See `ScrollXHints`: a small round arrow vertically centered in the list
 * area (below the header), `z-30` above the actions column's `z-20`.
 *
 * It's **clickable** (one click scrolls 80% of the viewport width), not
 * pure decoration: users will always click a round badge like this, and not
 * responding is worse than not drawing it; and on desktop the mouse wheel
 * can't move the horizontal scrollbar (needs a trackpad or shift+wheel), so
 * this is the only convenient way for wheel users to reach the rightmost
 * columns.
 *
 * Only 24px: it sits over the content, and larger would steal clicks from
 * the cell beneath (in the order table that area is exactly the order-id
 * copy button). Fingers can't hit 24px on touch, so `tap-area` enlarges the
 * **hit area** to 44px — via a pseudo-element, without changing layout or
 * affecting wide screens (see tap-area vs tap-h in index.css).
 */
function ScrollArrow({
  dir,
  offset,
  top,
  onClick,
}: {
  dir: 'left' | 'right';
  offset: { left: number } | { right: number };
  /**
   * Distance from the arrow center to the container's top edge (midpoint of
   * the list area, see useListCenter); 50% until measured
   */
  top: number | null;
  onClick: () => void;
}) {
  const Icon = dir === 'left' ? ChevronLeft : ChevronRight;
  return (
    <button
      type='button'
      onClick={onClick}
      aria-label={
        dir === 'left' ? t('perp-scroll-left') : t('perp-scroll-right')
      }
      style={{ ...offset, top: top ?? '50%' }}
      /* Wide screens only: on small screens these tables render cards (see
         OrderCard / position cards), with no horizontal columns to look at,
         and a card overflowing a bit shouldn't be explained as "more
         columns to the right" */
      className='tap-area absolute z-30 hidden size-6 -translate-y-1/2 items-center justify-center rounded-full border border-input bg-card text-muted-foreground shadow-sm transition-colors hover:border-primary/40 hover:text-foreground md:flex'
    >
      <Icon className='size-3.5' />
    </button>
  );
}

/**
 * The rightmost "操作" (Actions) header cell: same sticky positioning as
 * the actions column in rows (see the comment in ActiveOrderRow), staying
 * at the right edge when scrolling sideways, directly above each row's
 * buttons.
 *
 * **Not sticky** when the list has no rows: below there's only a "当前没有…"
 * (Nothing yet…) row with no buttons to align, and an "Actions" cell
 * floating at the right edge with a `bg-card` overlay is just a blob
 * smeared on an empty table. Same criterion as `ScrollXHints`'s `empty`;
 * both collapse together.
 */
export function ActionHeader({ sticky }: { sticky: boolean }) {
  return (
    <span
      className={cn(
        '-mr-3 flex items-center justify-end bg-card py-2 pr-3 pl-2',
        sticky && 'sticky right-0 z-20',
      )}
    >
      {t('order-actions')}
    </span>
  );
}

/**
 * Source-exchange tag on rows. The environment tag **sits on the row, not
 * the header** (same judgment as the option panel): one user may well bind
 * OKX demo and Bitget live, and one header badge can't represent two
 * environments. Demo orders being taken for real money is the worst
 * mistake this panel could make.
 *
 * `simulated` now comes from **the row itself** (sent per row by the
 * server, from the column frozen when the order was stored), no longer
 * looked up from the current account by exchange: rebinding flips
 * exchange_accounts.simulated, and rendering from it would retroactively
 * rewrite the environment of historical rows — a real fill would show as
 * demo after a rebind.
 */
export function ExchangeTag({
  exchange,
  simulated,
  className = 'ml-1.5',
}: {
  exchange: string;
  simulated: boolean | undefined;
  /**
   * Left margin by default (inline use right after the contract name); pass
   * '' inside a flex+gap row
   */
  className?: string;
}) {
  return (
    <span
      className={cn(
        /**
         * `w-fit`: this chip is sometimes placed directly in a `flex-col`
         * column (the option position table's "交易品种" (Instrument)
         * column: contract name on one line, the chip on its own), and
         * children of a flex column stretch on the cross axis by default,
         * which `inline-flex` / `shrink-0` can't stop — the chip gets
         * stretched into a full-width band. Sizing to content has no side
         * effect in flex rows, and is more reliable than requiring every
         * call site to remember a `flex items-center` wrapper.
         */
        'inline-flex w-fit shrink-0 items-center gap-1 rounded-sm bg-secondary px-1 py-px align-middle font-normal font-sans text-[10px] text-muted-foreground',
        className,
      )}
    >
      {exchangeName(exchange)}
      {simulated ? (
        <span className='text-warning'>{t('shell-demo')}</span>
      ) : null}
    </span>
  );
}

/**
 * The action row at the bottom of small-screen **position** cards (perp:
 * TP/SL / close-reduce / market close all / reverse; option: close / market
 * close all). The bottom row of order cards uses full-width buttons, via
 * `CardButton`.
 *
 * On phones this row is plain text with a line height of only 17px — most
 * of a finger press lands outside the text, the click never fires, and
 * users read it as "tapped and nothing happened". `min-h-10` stretches each
 * button's **touch target** to 40px tall (Apple HIG's minimum is 44; card
 * height also matters here).
 *
 * Height only, no horizontal padding: horizontally they're still separated
 * by `gap-x-4`'s 16px, so adjacent touch targets don't overlap. "市价全平"
 * (Market close all) sits right next to "反手" (Reverse), and mis-tapping
 * either costs real money. A negative margin gives back half the added
 * height so the card doesn't sprawl.
 *
 * The selector targets descendants rather than direct children: disabled
 * reasons need DisabledHint's span wrapper to show (Radix doesn't dispatch
 * pointer events to disabled elements), so buttons aren't necessarily
 * direct children here.
 */
export const CARD_ACTIONS =
  '-my-1.5 flex flex-wrap items-center gap-x-4 text-[12px] [&_button]:inline-flex [&_button]:min-h-10 [&_button]:items-center';

// ---------- "当前委托" (Open orders) small-screen card ----------

/**
 * Card skeleton shared by the four "当前委托" (Open orders) tabs on small
 * screens, modeled on the exchange Apps' order cards:
 *
 *   title row    contract name (one size up) ………………… order time
 *   chip row     [TP/SL] [Close long] [Isolated] [3x] [OKX demo]
 *   field area   small label above, value below; two or three columns
 *                (per-leg rows use three)
 *   button row   full-width buttons: [⋯] [Amend] [Cancel]
 *
 * Previously each tab's card had its own layout: contract name, leverage,
 * source exchange, side and type all crammed into the title row in tiny
 * 10px text, with the trigger price flung to the right — on phones one row
 * wrapped into three, and telling type from side meant checking each one;
 * the "限价|市价" (Limit|Market) tab had no card at all, and on phones was a
 * 1580px-wide horizontally scrolling table. Now "what it is" always goes in
 * the chip row, "how much money / quantity" always in the field area, "what
 * you can do" always as full-width bottom buttons — one shape for all four
 * tabs, so switching tabs doesn't mean relearning the layout.
 *
 * Small screens only (`md:hidden`): wide screens keep each tab's own
 * multi-column table, where the column headers are the field names.
 */
export function OrderCard({
  name,
  meta,
  chips,
  children,
  actions,
  nameOwnLine,
}: {
  /**
   * Instrument name on the left of the title row. **A node, not a string**:
   * the caller adds the product suffix itself — perps pass
   * `<SymbolName name={name} />` (pair followed by "永续" (Perp)), options
   * pass the full contract code (the product is already in the code). No
   * suffix is added here for either, or the other would have to strip it.
   */
  name: ReactNode;
  /** Small text on the right of the title row (order time) */
  meta?: ReactNode;
  /**
   * The instrument name **gets its own line**, and `meta` moves to the right
   * end of the chip row.
   *
   * For options: an option contract code (BTC-25SEP26-65000-C) is three
   * times the length of a perp pair, and next to the order time it gets
   * truncated to "BTC-25SEP26-650…" — eating exactly the strike and
   * call/put, the two most important fields. Perp pairs are short and stay
   * side by side.
   */
  nameOwnLine?: boolean;
  /** Chip row: type / side / mode / leverage / source exchange / alert chips */
  chips: ReactNode;
  /** Field area (CardFields) */
  children: ReactNode;
  /**
   * Bottom full-width button row (CardButton / CardMoreMenu); omitted when
   * there are no available actions.
   *
   * **No status/id row**: orders in these tabs are all open (limit/market are
   * "未成交" (Unfilled), the three trigger kinds are "待触发" (Pending
   * trigger)), so printing it on every card prints the same word on every
   * card; the states that actually fork, "已暂停" (Paused) and "已触发"
   * (Triggered), already have chips in the chip row. Same for the id — with
   * no hover on phones it can't be copied anywhere useful, it only makes the
   * card a row taller. The wide-screen table keeps both columns.
   */
  actions?: ReactNode;
}) {
  const metaNode = meta ? (
    <span className='shrink-0 pt-0.5 font-mono text-[11px] text-faint'>
      {meta}
    </span>
  ) : null;
  return (
    <div className='flex flex-col gap-2.5 p-3 md:hidden'>
      <div className='flex items-start justify-between gap-3'>
        <span className='min-w-0 truncate font-mono font-semibold text-[15px]'>
          {name}
        </span>
        {nameOwnLine ? null : metaNode}
      </div>
      <div className='flex flex-wrap items-center gap-1.5'>
        {chips}
        {/* When the instrument name has its own line, the order time sits at
            the right end of the chip row: the chip row can wrap, and it
            follows the last line without pushing chips onto two lines */}
        {nameOwnLine ? <span className='ml-auto'>{metaNode}</span> : null}
      </div>
      {children}
      {actions ? <CardActions>{actions}</CardActions> : null}
    </div>
  );
}

/**
 * Container for the card's bottom full-width button row (parent of
 * `CardButton` / `CardMoreMenu`).
 *
 * Exported separately for **cards that don't use `OrderCard`** — both
 * panels' position cards are hand-written (the title row shows PnL, plus a
 * protection-leg summary row), but the button row below must look exactly
 * like order cards': within one panel, the position and look of "what you
 * can do" shouldn't split by card kind.
 */
export function CardActions({ children }: { children: ReactNode }) {
  return <div className='flex items-stretch gap-2 pt-0.5'>{children}</div>;
}

/**
 * One available action at the card bottom (an item of `CardActionRow` /
 * `CardMoreMenu`)
 */
export interface CardAction {
  key: string;
  /**
   * A node, not just a string: some items carry a small badge like "已改"
   * (Amended)
   */
  label: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
}

/**
 * The **content** of the card's bottom action row (without the row's
 * container): at most three items.
 *
 * - Three or fewer: all side by side as full-width buttons, no "⋯" — hiding
 *   two or three things in a menu makes users tap once more every time to
 *   see what's inside;
 * - More than three: the last two stay outside as primary buttons, the
 *   rest go into the leftmost "⋯". So however many actions a card has, the
 *   row is always three equal-width items, and finger placement is stable.
 *
 * So `actions` must be **ordered "secondary first, primary last"**: overflow
 * takes the leading ones, and what stays outside is always the last two
 * (whole-order/whole-position actions like cancel and market close all).
 *
 * `hint` is the disabled reason for the whole row (e.g. "该委托的交易所状态
 * 未确认" (Exchange status of this order unconfirmed)); with it the whole row
 * is disabled; individual items use `disabled`.
 *
 * Rendered as a Fragment **without its own row container**: `OrderCard`'s
 * `actions` is already wrapped in `CardActions`, and a container here would
 * nest two flex layers. Hand-written cards (both panels' position cards)
 * wrap `CardActions` themselves.
 */
export function CardActionItems({
  actions,
  hint,
}: {
  actions: CardAction[];
  hint?: string | undefined;
}) {
  if (actions.length === 0) return null;
  const overflow = actions.length > 3 ? actions.slice(0, -2) : [];
  const main = actions.length > 3 ? actions.slice(-2) : actions;
  return (
    <>
      {overflow.length > 0 ? (
        <CardMoreMenu items={overflow} hint={hint} />
      ) : null}
      {main.map((a) => (
        <CardButton
          key={a.key}
          onClick={a.onSelect}
          disabled={a.disabled}
          hint={hint}
        >
          {a.label}
        </CardButton>
      ))}
    </>
  );
}

/**
 * Size of a chip in the chip row (ExchangeTag in the chip row uses it too,
 * to align with the other chips)
 */
export const CHIP_SIZE = 'rounded px-1.5 py-0.5 text-[11px] leading-4';

export type ChipTone =
  | 'neutral'
  | 'up'
  | 'down'
  | 'accent'
  | 'warning'
  | 'danger';

const CHIP_TONE: Record<ChipTone, string> = {
  neutral: 'bg-secondary text-muted-foreground',
  up: 'bg-up/12 text-up',
  down: 'bg-down/12 text-down',
  /**
   * Order type (TP/SL / plan order / limit): a third color distinct from the
   * side colors
   */
  accent: 'bg-primary/12 text-primary',
  warning: 'bg-warning/15 text-warning',
  danger: 'bg-destructive/15 text-destructive',
};

/**
 * One chip in the chip row. With `hint`, the whole chip can be tapped for
 * an explanation (touch has no hover; see hint.tsx).
 */
export function CardChip({
  tone = 'neutral',
  hint,
  className,
  children,
}: {
  tone?: ChipTone;
  hint?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const cls = cn(
    'inline-flex shrink-0 items-center font-sans font-normal',
    CHIP_SIZE,
    CHIP_TONE[tone],
    className,
  );
  if (hint) {
    return (
      <Hint text={hint} className={cls}>
        {children}
      </Hint>
    );
  }
  return <span className={cls}>{children}</span>;
}

/**
 * Field area: two columns (default) or three. Three columns are for TP/SL
 * rows laid out per leg (trigger price / order price / quantity, one leg
 * per row, like the exchange Apps). Right alignment of the last column is
 * set by CardField's `align`.
 */
export function CardFields({
  cols = 2,
  children,
}: {
  cols?: 2 | 3;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        'grid gap-x-3 gap-y-2.5',
        cols === 3 ? 'grid-cols-3' : 'grid-cols-2',
      )}
    >
      {children}
    </div>
  );
}

/**
 * One cell in the field area: small label above, value below. Values
 * default to bold monospace — this cell answers "how much money / how
 * much quantity", the numbers to see first on a card.
 */
export function CardField({
  label,
  value,
  align = 'start',
  span,
  tone,
  wrap,
}: {
  label: ReactNode;
  value: ReactNode;
  /**
   * Right-align the last column (like the exchange Apps: quantity on the
   * right)
   */
  align?: 'start' | 'end';
  /**
   * Columns spanned (long text like the trailing stop string, paired TP/SL
   * values)
   */
  span?: 2 | 3;
  tone?: string;
  /**
   * **Wrap** rather than truncate when it doesn't fit. For price values: a
   * trigger price truncated to "标的价 ≥ 126174.5…" (Underlying ≥ 126174.5…)
   * is more dangerous than taking two lines — users read a price that
   * doesn't exist. Default is still truncation (those cells hold short
   * values like quantity and status that stay recognizable when cut).
   */
  wrap?: boolean;
}) {
  return (
    <span
      className={cn(
        'flex min-w-0 flex-col gap-0.5',
        align === 'end' && 'items-end text-right',
        span === 2 && 'col-span-2',
        span === 3 && 'col-span-3',
      )}
    >
      <span className='text-[11px] text-faint'>{label}</span>
      <span
        className={cn(
          'min-w-0 max-w-full font-mono font-semibold text-[13px]',
          wrap ? 'break-words' : 'truncate',
          tone,
        )}
      >
        {value}
      </span>
    </span>
  );
}

/**
 * Bottom full-width button. All share one look (light background, dark
 * text); cancel isn't singled out in red: every button in this row should
 * be read before tapping, and color coding invites blind tapping by color;
 * the real guardrail is the confirm dialog behind cancel. `hint` is the
 * "why it won't respond" reason when disabled (DisabledHint); with it the
 * button is disabled.
 *
 * A fixed 32px (h-8) on every pointer, no tap-h: these are full-width
 * buttons (the width is the target), and tap-h's 40px floor made the card
 * rows read chunky on iPhone / iPad. The "⋯" beside it matches.
 */
export function CardButton({
  onClick,
  disabled,
  hint,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  hint?: string | undefined;
  children: ReactNode;
}) {
  const button = (
    <button
      type='button'
      onClick={onClick}
      disabled={disabled || Boolean(hint)}
      className='flex h-8 min-w-0 flex-1 items-center justify-center rounded-lg bg-secondary px-3 font-medium font-sans text-[13px] text-foreground transition-colors hover:bg-secondary/80 disabled:opacity-40'
    >
      {children}
    </button>
  );
  if (!hint) return button;
  // DisabledHint's wrapper is inline-flex: for the button inside to keep
  // filling the row, the wrapper itself must be flex-1 too
  return (
    <DisabledHint text={hint} className='flex flex-1'>
      {button}
    </DisabledHint>
  );
}

/**
 * The leftmost "⋯" in the button row: secondary actions that don't fit as
 * primary buttons (chase / TP/SL). Opens a small overlay menu that closes
 * on selection. With `hint`, the whole thing is disabled (same reason as
 * CardButton). Not drawn when there are no items — market orders have no
 * secondary actions, and a "⋯" that opens empty is worse than none.
 */
export function CardMoreMenu({
  items,
  hint,
}: {
  items: CardAction[];
  hint?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  const trigger = (
    <button
      type='button'
      aria-label={t('perp-more-actions')}
      disabled={Boolean(hint)}
      className='flex h-8 w-12 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground transition-colors hover:bg-secondary/80 disabled:opacity-40'
    >
      <MoreHorizontal className='size-4' />
    </button>
  );
  if (hint) {
    return (
      <DisabledHint text={hint} className='flex'>
        {trigger}
      </DisabledHint>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align='start' side='top' className='w-36 p-1'>
        {items.map((item) => (
          <button
            key={item.key}
            type='button'
            disabled={item.disabled}
            onClick={() => {
              setOpen(false);
              item.onSelect();
            }}
            className='tap-h flex w-full items-center rounded-md px-3 py-2 text-left font-sans text-[13px] hover:bg-secondary disabled:opacity-40'
          >
            {item.label}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** One cell in a card: small label + value */
export function Cell({
  label,
  value,
  tone,
  action,
  align = 'start',
  span,
}: {
  /**
   * A node, not just a string: the label itself may carry an explanation
   * (the perp position card's "已实现盈亏" (Realized PnL) is an underlined
   * `Hint` that opens a breakdown).
   */
  label: ReactNode;
  /**
   * A node, not just a string: small bracketed text like trigger-source
   * short names needs its own styling
   */
  value: ReactNode;
  tone?: string;
  /**
   * Small action entry right after the value (the "+" in the margin cell);
   * takes no space when absent
   */
  action?: ReactNode;
  /**
   * Columns spanned. For the widest values like "amount + currency": in a
   * three-column grid a cell is only 111px, and "200.5710 USDT" would break
   * between the number and currency, dragging the "+" after it onto the
   * second line too.
   */
  span?: 2 | 3;
  /**
   * Right-align the last column (same as `CardField`'s align): each of the
   * two columns hugs its edge, so scanning down shows two straight lines
   * rather than four numbers with different starting points.
   */
  align?: 'start' | 'end';
}) {
  return (
    <span
      className={cn(
        'flex min-w-0 flex-col gap-0.5',
        align === 'end' && 'items-end text-right',
        span === 2 && 'col-span-2',
        span === 3 && 'col-span-3',
      )}
    >
      <span className='text-[10px] text-faint'>{label}</span>
      <span
        className={cn(
          'flex min-w-0 items-center gap-1 font-mono text-xs',
          tone,
        )}
      >
        {value}
        {action}
      </span>
    </span>
  );
}

/**
 * Unified look for "the label itself opens an explanation": dotted
 * underline + `Hint` (both hover and tap work, see hint.tsx — phones have
 * no hover).
 *
 * The first case was the perp position card's "已实现盈亏" (Realized PnL),
 * which opens a breakdown Sheet; later the four labels "持仓均价 / 标记价格
 * / 预估强平价 / 保证金" (Avg entry / Mark price / Est. liquidation price /
 * Margin) also needed explanations, so this look was extracted — the dotted
 * line is the app-wide signal for **tap here for an explanation**, and if
 * each place wrote its own underline params, users would have to try each
 * to know which are tappable. Plain-text explanations go through here;
 * those popping up a whole block of content (the breakdown Sheet) write
 * their own button but copy the underline class names from here.
 *
 * Pass `nested` when the host is already a `<button>` (see Hint for why).
 */
export function LabelHint({
  text,
  side,
  nested,
  children,
}: {
  text: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  nested?: boolean;
  children: ReactNode;
}) {
  return (
    <Hint
      text={text}
      {...(side ? { side } : {})}
      {...(nested ? { nested } : {})}
      className='underline decoration-faint decoration-dotted underline-offset-4'
    >
      {children}
    </Hint>
  );
}

// ---------- Horizontal scrolling of tab bars ----------

/**
 * The horizontally scrolling tab rail + paging arrows at both ends (the
 * main tabs "当前委托 / 当前仓位 / 历史…" (Open orders / Positions /
 * History…) and the pill subtabs under "当前委托" (Open orders); shared by
 * the perp and option panels).
 *
 * When tabs don't fit it has always been "swipe to see" (see the note on
 * each panel's container: never shrink buttons or move them elsewhere), but
 * **the swiping itself had no visible handle** — the reskinned scrollbar
 * is only always visible on mouse devices (see index.css), and this rail
 * also has `scrollbar-none`, so whether touch or mouse, users saw "tabs end
 * here": the last two or three tabs (trade history, settled) effectively
 * didn't exist. The tables solved the same problem long ago with
 * `ScrollXHints`' round arrows; the tab bar was still missing it.
 *
 * Arrows are **buttons**, not decoration, same judgment as `ScrollArrow` /
 * StatStrip: users will always click things that look like this; and mouse
 * users have no horizontal swipe gesture (the wheel can't move a
 * horizontal rail), so the arrows are their only convenient way to reach
 * the last tab. One click scrolls 80% of the rail width (see
 * useScrollEdges).
 *
 * Unlike `ScrollArrow`: that round arrow is `hidden md:flex`, because small
 * screens render tables as cards with no columns hidden on the right; the
 * tab bar is **precisely what scrolls on small screens**, so the arrows
 * show at all widths, shown or hidden only by "is there more content in
 * that direction".
 *
 * The arrows sit on a solid plate (no fade): with a fade, tab labels showed
 * through its transparent half beside the arrow, and slid visibly through
 * that seam while the rail was dragged. Background is `card` — both panels'
 * shells are `bg-card`.
 *
 * Mouse users can also grab the rail and drag it (useDragScroll); a press
 * that doesn't move past the slop is still a plain click on the tab.
 */
export function TabScrollX({
  className,
  trackClassName,
  scrollRef,
  children,
}: {
  /**
   * Outer positioning container: takes the old rail's place in the flex row
   * (`min-w-0` / `flex-1`)
   */
  className?: string;
  /**
   * The rail itself: content-related styles like gap between tabs,
   * alignment, `-mb-px`
   */
  trackClassName?: string;
  /**
   * Hands the rail node back to the caller (the option panel scrolls the
   * selected tab into view on tab switch by setting its scrollLeft
   * directly). Listeners attach via a callback ref here, so only this
   * component can pass it on.
   */
  scrollRef?: { current: HTMLDivElement | null };
  children: ReactNode;
}) {
  const { setEl, edge, page, dragClass } = useScrollEdges({ drag: true });
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      setEl(node);
      if (scrollRef) scrollRef.current = node;
    },
    [setEl, scrollRef],
  );
  return (
    <div className={cn('relative', className)}>
      <div
        ref={ref}
        className={cn(
          'scroll-x-only scrollbar-none',
          trackClassName,
          dragClass,
        )}
      >
        {children}
      </div>
      {edge.left ? (
        <TabScrollArrow dir='left' onClick={() => page(-1)} />
      ) : null}
      {edge.right ? (
        <TabScrollArrow dir='right' onClick={() => page(1)} />
      ) : null}
    </div>
  );
}

/**
 * Paging arrow at either end of the tab bar. `inset-y-0` fills the rail
 * height (main tab bar ~39px, subtab bar ~28px); with padding beside the
 * icon, the hit area starts around 36×28 — enough for a finger, without
 * being wide enough to cover a whole tab. No `tap-area`: its 44px
 * pseudo-element would also cover part of the adjacent tab beneath, and
 * tabs are the only thing to tap on this rail; the arrow shouldn't eat
 * their edges.
 */
function TabScrollArrow({
  dir,
  onClick,
}: {
  dir: 'left' | 'right';
  onClick: () => void;
}) {
  const Icon = dir === 'left' ? ChevronLeft : ChevronRight;
  return (
    <button
      type='button'
      onClick={onClick}
      aria-label={
        dir === 'left' ? t('perp-scroll-left') : t('perp-scroll-right')
      }
      className={cn(
        'absolute inset-y-0 z-10 flex items-center text-muted-foreground transition-colors hover:text-foreground',
        dir === 'left'
          ? 'left-0 bg-card pr-1.5 pl-0.5'
          : 'right-0 bg-card pr-0.5 pl-1.5',
      )}
    >
      <Icon className='size-4' />
    </button>
  );
}
