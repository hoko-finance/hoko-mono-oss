import { cn, Popover, PopoverContent, PopoverTrigger } from '@hoko/ui';
import {
  ArrowDownUp,
  ChevronDown,
  Clock,
  CornerDownLeft,
  House,
  Pin,
} from 'lucide-react';
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ActionHint } from '@/components/hint';
import { type MessageKey, t } from '@/i18n';
import {
  approxTimeframeMs,
  type ChartTimeframe,
  parseTimeframeInput,
  TIMEFRAME_REJECTION_MESSAGE,
  type TimeframeSpec,
  type TimeframeUnit,
  timeframeSpec,
} from '@/lib/vela/timeframes';
import {
  usePerpDefaultTimeframe,
  usePinnedTimeframes,
  useUiStore,
} from '@/stores/ui';

/**
 * Timeframe picker for the basic chart (#964): the toolbar holds the pinned
 * chips, with a dropdown on the right. In the dropdown you can type any
 * timeframe (`22m`, `3h`, `2D`) or tap a preset; `↵` switches, `⇧↵` switches
 * and pins, `↑↓` moves.
 *
 * Timeframes beyond the six native ones are aggregated by the provider on the
 * frontend (lib/vela/timeframes.ts); ones that can't be aggregated get a
 * reason while typing and never reach the chart.
 */

/**
 * Presets in the dropdown (modeled on the official Vela shell's set); pinned
 * derived timeframes are merged into their respective groups separately
 */
const PRESETS: readonly ChartTimeframe[] = [
  '1m',
  '5m',
  '15m',
  '30m',
  '1H',
  '4H',
  '1D',
  '1W',
  '1M',
];

const UNIT_LABEL: Record<TimeframeUnit, MessageKey> = {
  m: 'perp-chart-tf-v0m',
  H: 'perp-chart-tf-v0h',
  D: 'perp-chart-tf-v0d',
  W: 'perp-chart-tf-v0w',
  M: 'perp-chart-tf-v0mo',
};

const GROUPS: { title: MessageKey; units: readonly TimeframeUnit[] }[] = [
  { title: 'perp-chart-timeframe-minutes', units: ['m'] },
  { title: 'perp-chart-timeframe-hours', units: ['H'] },
  { title: 'perp-chart-timeframe-days-and-up', units: ['D', 'W', 'M'] },
];

export function timeframeLabel(tf: ChartTimeframe): string {
  const spec = timeframeSpec(tf);
  return spec ? specLabel(spec) : tf;
}

function specLabel(spec: TimeframeSpec): string {
  return t(UNIT_LABEL[spec.unit], { v0: spec.count });
}

/** One timeframe chip on the toolbar */
function Chip({
  tf,
  current,
  onChange,
}: {
  tf: ChartTimeframe;
  current: ChartTimeframe;
  onChange: (tf: ChartTimeframe) => void;
}) {
  return (
    <button
      type='button'
      onClick={() => onChange(tf)}
      className={cn(
        'shrink-0 rounded px-1.5 py-0.5 text-[11px]',
        tf === current
          ? 'bg-secondary font-semibold text-foreground'
          : 'text-muted-foreground hover:bg-secondary/50',
      )}
      data-current={tf === current ? '' : undefined}
    >
      {timeframeLabel(tf)}
    </button>
  );
}

const byDuration = (a: TimeframeSpec, b: TimeframeSpec) =>
  approxTimeframeMs(a) - approxTimeframeMs(b);

export function TimeframePicker({
  value,
  onChange,
  dropdown = true,
  defaultControl = true,
}: {
  value: ChartTimeframe;
  onChange: (tf: ChartTimeframe) => void;
  /**
   * No dropdown, pinned chips only (the fake landscape of the small-screen
   * chart page): the dropdown is a Radix Popover portaled to body and
   * positioned against the unrotated viewport, so in a UI rotated -90° by CSS
   * it would appear in portrait orientation next to the sideways trigger (same
   * handling as the contract dropdown in perp-chart-sheet)
   */
  dropdown?: boolean;
  /**
   * The ⌂ on each cell sets the **perps page's** opening interval (#1027).
   * Off on charts that aren't the perps page (the hosted multi-chart page,
   * whose windows each keep their own interval): there it would silently
   * change another page's default. The pins stay — they're the user's
   * shortlist wherever an interval is picked
   */
  defaultControl?: boolean;
}) {
  const pinned = usePinnedTimeframes();
  const togglePin = useUiStore((s) => s.togglePinnedTimeframe);
  // The default timeframe (#1027) is set explicitly only here: tapping a cell
  // to switch doesn't change it, so a quick look at another timeframe doesn't
  // affect the next open
  const defaultTf = usePerpDefaultTimeframe();
  const setDefault = useUiStore((s) => s.setPerpDefaultTimeframe);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  /**
   * The chips cell: when narrow enough to scroll horizontally, scroll the
   * current timeframe into view, otherwise you can't tell which one is active
   */
  const chipsRef = useRef<HTMLDivElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: value / pinned signal "scroll again"; the current chip is found in the DOM
  useEffect(() => {
    chipsRef.current
      ?.querySelector<HTMLElement>('[data-current]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [value, pinned]);

  const parsed = text.trim() === '' ? undefined : parseTimeframeInput(text);
  const typed = parsed?.ok ? parsed.spec : undefined;

  /**
   * Cells in the dropdown: presets ∪ pinned ∪ current, grouped by unit and
   * ordered by duration within a group
   */
  const groups = useMemo(() => {
    const all = new Map<string, TimeframeSpec>();
    for (const tf of [
      ...PRESETS,
      ...pinned,
      ...(defaultControl ? [defaultTf] : []),
      value,
    ]) {
      const spec = timeframeSpec(tf);
      if (spec) all.set(spec.tf, spec);
    }
    return GROUPS.map((g) => ({
      title: g.title,
      items: [...all.values()]
        .filter((s) => g.units.includes(s.unit))
        .sort(byDuration),
    })).filter((g) => g.items.length > 0);
  }, [pinned, defaultTf, value, defaultControl]);
  /**
   * Arrow-key order: the item parsed from the input (if any) first, then
   * group by group, cell by cell
   */
  const flat = useMemo(
    () => [...(typed ? [typed] : []), ...groups.flatMap((g) => g.items)],
    [typed, groups],
  );

  const reset = (next: boolean) => {
    setOpen(next);
    setText('');
    // On open, land on the current timeframe: a bare ↵ is a no-op, ↑↓ move
    // from the current position
    setActive(
      Math.max(
        0,
        flat.findIndex((s) => s.tf === value),
      ),
    );
  };
  const choose = (spec: TimeframeSpec, pin: boolean) => {
    if (pin) togglePin(spec.tf, true);
    onChange(spec.tf);
    reset(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (flat.length === 0) return;
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (i + d + flat.length) % flat.length);
      return;
    }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    // Typed but unrecognized: stay in the input; the hint is already below
    if (parsed && !parsed.ok) return;
    const spec = flat[Math.min(active, flat.length - 1)];
    if (spec) choose(spec, e.shiftKey);
  };

  const currentPinned = pinned.includes(value);
  // The root can shrink (no shrink-0): when mounted at the very front of the
  // Vela top bar (perp-chart-panel via topbarStart), if the panel is too narrow
  // for the full row of chips, the chips cell scrolls horizontally instead of
  // overlapping the chart-type button after it (at 1024 wide it was verified
  // to overlap); the dropdown button sits outside the scroll area and is
  // always visible
  if (!dropdown) {
    const chips = currentPinned ? pinned : [...pinned, value];
    return (
      <div
        ref={chipsRef}
        className='flex min-w-0 items-center gap-1 overflow-x-auto'
      >
        {chips.map((tf) => (
          <Chip key={tf} tf={tf} current={value} onChange={onChange} />
        ))}
      </div>
    );
  }
  return (
    <div className='flex min-w-0 items-center gap-1'>
      <div
        ref={chipsRef}
        className='flex min-w-0 items-center gap-1 overflow-x-auto'
      >
        {pinned.map((tf) => (
          <Chip key={tf} tf={tf} current={value} onChange={onChange} />
        ))}
      </div>
      <Popover open={open} onOpenChange={reset}>
        <ActionHint text={t('perp-chart-timeframe')}>
          <PopoverTrigger asChild>
            <button
              type='button'
              aria-label={t('perp-chart-timeframe')}
              className={cn(
                'flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[11px]',
                // When the current timeframe isn't pinned it shows on the
                // dropdown button (otherwise the toolbar wouldn't show which
                // timeframe is active)
                !currentPinned
                  ? 'bg-secondary font-semibold text-foreground'
                  : 'text-muted-foreground hover:bg-secondary/50',
              )}
            >
              {currentPinned ? null : timeframeLabel(value)}
              <ChevronDown size={12} />
            </button>
          </PopoverTrigger>
        </ActionHint>
        <PopoverContent align='start' className='w-72 p-0'>
          <div className='flex items-center gap-2 border-border border-b px-3 py-2'>
            <Clock size={14} className='shrink-0 text-muted-foreground' />
            <input
              // biome-ignore lint/a11y/noAutofocus: the dropdown is opened to type a timeframe, so focus belongs in the input
              autoFocus
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
              spellCheck={false}
              placeholder={t('perp-chart-timeframe-type-any-interval')}
              aria-label={t('perp-chart-timeframe-type-any-interval')}
              className='min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-faint'
            />
          </div>
          {parsed ? (
            parsed.ok ? (
              <button
                type='button'
                onClick={(e) => choose(parsed.spec, e.shiftKey)}
                onMouseEnter={() => setActive(0)}
                className={cn(
                  'flex w-full items-center justify-between px-3 py-2 text-left text-xs',
                  active === 0 && 'bg-secondary',
                )}
              >
                <span className='font-semibold'>{specLabel(parsed.spec)}</span>
                {parsed.spec.native ? null : (
                  <span className='text-[10px] text-muted-foreground'>
                    {t('perp-chart-timeframe-built-from-v0', {
                      v0: timeframeLabel(parsed.spec.base),
                    })}
                  </span>
                )}
              </button>
            ) : (
              <div className='px-3 py-2 text-[11px] text-destructive'>
                {t(TIMEFRAME_REJECTION_MESSAGE[parsed.reason])}
              </div>
            )
          ) : null}
          <div className='flex flex-col gap-2 px-3 py-2'>
            {groups.map((g) => (
              <div key={g.title}>
                <div className='mb-1 font-semibold text-[10px] text-muted-foreground uppercase tracking-wide'>
                  {t(g.title)}
                </div>
                <div className='grid grid-cols-4 gap-1.5'>
                  {g.items.map((spec) => {
                    const idx = flat.indexOf(spec);
                    const isPinned = pinned.includes(spec.tf);
                    const isDefault = spec.tf === defaultTf;
                    const label = specLabel(spec);
                    const pinHint = t(
                      isPinned
                        ? 'perp-chart-timeframe-unpin-v0'
                        : 'perp-chart-timeframe-pin-v0',
                      { v0: label },
                    );
                    const defaultHint = t(
                      isDefault
                        ? 'perp-chart-timeframe-is-default-v0'
                        : 'perp-chart-timeframe-set-default-v0',
                      { v0: label },
                    );
                    return (
                      <div key={spec.tf} className='group relative'>
                        <ActionHint
                          text={
                            spec.native
                              ? undefined
                              : t('perp-chart-timeframe-built-from-v0', {
                                  v0: timeframeLabel(spec.base),
                                })
                          }
                        >
                          <button
                            type='button'
                            onClick={(e) => choose(spec, e.shiftKey)}
                            onMouseEnter={() => setActive(idx)}
                            className={cn(
                              'w-full rounded border border-border py-1.5 text-xs',
                              spec.tf === value && 'bg-secondary font-semibold',
                              idx === active && 'border-foreground/40',
                            )}
                          >
                            {label}
                          </button>
                        </ActionHint>
                        <ActionHint text={pinHint}>
                          <button
                            type='button'
                            onClick={() => togglePin(spec.tf)}
                            aria-label={pinHint}
                            className={cn(
                              'absolute top-0.5 right-0.5 rounded p-0.5 text-muted-foreground hover:text-foreground',
                              // Pinned: always lit; unpinned: shown on hover
                              // only (on touch, tapping the cell itself
                              // switches, and pinning via ⇧↵ isn't
                              // realistic, so it's also always lit on touch)
                              isPinned
                                ? 'text-foreground'
                                : 'opacity-0 pointer-coarse:opacity-60 group-hover:opacity-100',
                            )}
                          >
                            <Pin
                              size={9}
                              className={cn(isPinned && 'fill-current')}
                            />
                          </button>
                        </ActionHint>
                        {defaultControl ? (
                          <ActionHint text={defaultHint}>
                            <button
                              type='button'
                              // Tapping again when already default does
                              // nothing: there must always be a default
                              // timeframe; there's no "unset default"
                              onClick={() => {
                                if (!isDefault) setDefault(spec.tf);
                              }}
                              aria-label={defaultHint}
                              aria-pressed={isDefault}
                              data-default={isDefault ? '' : undefined}
                              className={cn(
                                'absolute top-0.5 left-0.5 rounded p-0.5 text-muted-foreground hover:text-foreground',
                                // Same as the pin: lit when default, others
                                // shown on hover only, always lit on touch
                                isDefault
                                  ? 'text-foreground'
                                  : 'opacity-0 pointer-coarse:opacity-60 group-hover:opacity-100',
                              )}
                            >
                              {/* Not filled: a solid 9px house blurs into a
                                dot and is unrecognizable */}
                              <House size={9} />
                            </button>
                          </ActionHint>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
          <div className='flex items-center gap-3 border-border border-t px-3 py-1.5 text-[10px] text-muted-foreground'>
            <span className='flex items-center gap-1'>
              <CornerDownLeft size={10} />
              {t('perp-chart-timeframe-chart-it')}
            </span>
            <span className='flex items-center gap-1'>
              ⇧<CornerDownLeft size={10} />
              {t('perp-chart-timeframe-chart-and-pin')}
            </span>
            <span className='flex items-center gap-1'>
              <ArrowDownUp size={10} />
              {t('perp-chart-timeframe-move')}
            </span>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
