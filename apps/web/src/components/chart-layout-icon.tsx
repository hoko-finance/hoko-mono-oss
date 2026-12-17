import {
  type ChartGrid,
  chartGridDef,
  layoutIconRects,
} from '@/lib/vela/chart-grids';

/** Icon units: a 16-square drawn inside an 18-square view box (stroke room) */
const SIZE = 16;

/**
 * A split layout's icon (#1698), drawn from the layout's own areas and
 * weights: one outlined rectangle per cell, tiled, so shared edges read as
 * the splitters. Sized by `className` (`size-*`), coloured by `currentColor`
 */
export function ChartLayoutIcon({
  grid,
  className,
}: {
  grid: ChartGrid;
  className?: string;
}) {
  const rects = layoutIconRects(chartGridDef(grid), SIZE, 0);
  return (
    <svg
      viewBox={`-1 -1 ${SIZE + 2} ${SIZE + 2}`}
      className={className}
      fill='none'
      stroke='currentColor'
      strokeWidth={1.25}
      strokeLinejoin='round'
      aria-hidden='true'
    >
      {rects.map((r) => (
        <rect key={`${r.x},${r.y}`} x={r.x} y={r.y} width={r.w} height={r.h} />
      ))}
    </svg>
  );
}
