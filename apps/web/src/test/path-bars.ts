import type { Bar } from '@/lib/vela/study-math';

/**
 * Candles that walk straight between waypoints `[bar, price]` (the close),
 * each bar opening at the previous close with a small even wick: a chart
 * whose only swing points are the waypoints, for pattern tests. Bars are a
 * minute apart from `t0`.
 */
export function pathBars(
  waypoints: readonly (readonly [number, number])[],
  { t0 = 0, wick = 0.3 }: { t0?: number; wick?: number } = {},
): Bar[] {
  const out: Bar[] = [];
  const last = waypoints[waypoints.length - 1];
  if (!last) return out;
  let prev = (waypoints[0] as readonly [number, number])[1];
  for (let i = 0; i <= last[0]; i++) {
    let k = 0;
    while (k + 1 < waypoints.length && (waypoints[k + 1]?.[0] ?? 0) < i) k++;
    const [x0, y0] = waypoints[k] as readonly [number, number];
    const [x1, y1] = (waypoints[k + 1] ?? waypoints[k]) as readonly [
      number,
      number,
    ];
    const close = x1 === x0 ? y0 : y0 + ((y1 - y0) * (i - x0)) / (x1 - x0);
    const open = i === 0 ? close : prev;
    out.push({
      time: t0 + i * 60_000,
      open,
      high: Math.max(open, close) + wick,
      low: Math.min(open, close) - wick,
      close,
    });
    prev = close;
  }
  return out;
}

/** The same path upside down (around `axis`): a top becomes a bottom */
export function mirror(
  waypoints: readonly (readonly [number, number])[],
  axis = 100,
): [number, number][] {
  return waypoints.map(([x, y]) => [x, 2 * axis - y]);
}
