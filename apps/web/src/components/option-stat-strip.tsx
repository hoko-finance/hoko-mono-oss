import { ChartCandlestick, ChevronLeft, ChevronRight } from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { t } from '@/i18n';
import { dragScrollCursor, useDragScroll } from '@/lib/drag-scroll';

export interface OptionStat {
  key: string;
  label: string;
  value: ReactNode;
}

/**
 * The sideways-scrolling row both variants share. overflow-x-auto alone makes
 * the y axis auto too, and the cells' inline tags (Delta's ATM / ITM / OTM)
 * overflow the row by a pixel or two — so a vertical swipe or trackpad scroll
 * on the row nudged it up and down. overflow-y-hidden pins it; touch-pan-x
 * makes the browser treat a touch on the row as horizontal-only (a vertical
 * drag there no longer scrolls), and overscroll-x-contain keeps a fling past
 * either end from turning into the browser's back / forward swipe.
 */
const SCROLL_ROW =
  'scrollbar-none flex min-w-0 flex-1 touch-pan-x items-stretch gap-4 overflow-x-auto overflow-y-hidden overscroll-x-contain';

/**
 * The label-over-value cells themselves, shared by the phone strip and the
 * desktop tab row so both read at the same size (10px label and value)
 */
function StatCells({ stats }: { stats: readonly OptionStat[] }) {
  return stats.map((s) => (
    <div key={s.key} className='shrink-0'>
      <dt className='whitespace-nowrap text-[10px] text-muted-foreground'>
        {s.label}
      </dt>
      {/* Same size as the label; inline tags inside a value (Delta's
          ATM / ITM / OTM) shrink with it */}
      <dd className='mt-0.5 whitespace-nowrap font-mono text-[10px] [&_*]:text-[10px]'>
        {s.value}
      </dd>
    </div>
  ));
}

/**
 * Small-screen market strip at the top of the book card on the pro options
 * form: one row of label-over-value cells that scrolls sideways, and a
 * candlestick button pinned at the row's end that opens the full-screen
 * chart sheet. It replaces the book / chart tabs and the folding market
 * summary on phones — the form page keeps the numbers a trader glances at
 * before ordering in one line, and the full summary lives in the chart
 * sheet. Desktop shows the same cells beside its tabs (OptionStatScroller).
 */
export function OptionStatStrip({
  stats,
  onOpenChart,
}: {
  stats: readonly OptionStat[];
  onOpenChart: () => void;
}) {
  return (
    <div className='flex items-stretch border-border border-b'>
      <dl className={`${SCROLL_ROW} px-3.5 py-2`}>
        <StatCells stats={stats} />
      </dl>
      <button
        type='button'
        aria-label={t('option-chart')}
        title={t('option-chart')}
        onClick={onOpenChart}
        // Pinned, with a left rule so it reads as a button, not a cell that
        // scrolled into view
        className='tap-h flex shrink-0 items-center border-border border-l px-3 text-muted-foreground hover:text-foreground'
      >
        <ChartCandlestick size={18} />
      </button>
    </div>
  );
}

/**
 * Desktop: the phone strip's cells on the right of the book / chart tab row,
 * scrolling sideways. A mouse has no horizontal swipe, so ‹ › buttons page
 * the row; each shows only while there is more in its direction (the row
 * usually overflows at 1440px — the card shares the width with the order
 * form)
 */
export function OptionStatScroller({
  stats,
  className = '',
}: {
  stats: readonly OptionStat[];
  className?: string;
}) {
  const ref = useRef<HTMLDListElement>(null);
  // State twin of `ref` for the drag hook: assigning a ref object doesn't
  // re-render, so the hook would never see the node
  const [node, setNode] = useState<HTMLDListElement | null>(null);
  const setRef = useCallback((el: HTMLDListElement | null) => {
    ref.current = el;
    setNode(el);
  }, []);
  // Mouse users can grab the row and drag it too (no horizontal wheel)
  const dragging = useDragScroll(node);
  const [edge, setEdge] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    // 1px slack: fractional widths leave scrollLeft a hair short of the end
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdge((p) =>
      p.left === left && p.right === right ? p : { left, right },
    );
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);
  // Cells change width as values arrive ("—" → a price), which resizes the
  // content but not the row: re-measure after every render (setEdge bails
  // when nothing changed)
  useEffect(measure);
  const page = (dir: -1 | 1) => {
    const el = ref.current;
    if (!el) return;
    el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: 'smooth' });
  };
  const arrow = (dir: -1 | 1, show: boolean) => (
    <button
      type='button'
      aria-label={t(
        dir < 0 ? 'option-stat-scroll-left' : 'option-stat-scroll-right',
      )}
      onClick={() => page(dir)}
      // Kept in the layout while hidden so the row doesn't shift as it
      // reaches either end
      className={`flex shrink-0 items-center self-stretch px-0.5 text-muted-foreground hover:text-foreground ${
        show ? '' : 'invisible'
      }`}
    >
      {dir < 0 ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
    </button>
  );
  return (
    <div className={`flex min-w-0 items-stretch ${className}`}>
      {arrow(-1, edge.left)}
      <dl
        ref={setRef}
        onScroll={measure}
        className={`${SCROLL_ROW} px-1 py-1.5 ${dragScrollCursor(edge.left || edge.right, dragging)}`}
      >
        <StatCells stats={stats} />
      </dl>
      {arrow(1, edge.right)}
    </div>
  );
}
