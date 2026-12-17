/**
 * The leverage dialog labels round multiples people actually trade at,
 * picked by the cap's tier. These are **not a preset tier table** — every
 * integer from 1 to the cap is selectable, and ticks only let the finger
 * know where it is.
 *
 * Each tier lists the ticks below its ceiling; values at or above the cap
 * are dropped and the cap itself is always labelled last, so a 75x cap
 * reads 1 / 5 / 10 / 20 / 50 / 75 and a 10x cap 1 / 2 / 5 / 8 / 10.
 */
const TIERS: readonly {
  upTo: number;
  ticks: readonly number[];
  /** Dropped on small screens (see `hiddenOnSmallScreen`). */
  narrowHidden?: number;
}[] = [
  { upTo: 20, ticks: [1, 2, 5, 8, 10, 15] },
  { upTo: 50, ticks: [1, 5, 10, 15, 20, 30] },
  { upTo: 100, ticks: [1, 5, 10, 20, 50, 75], narrowHidden: 5 },
];

/** Above 100x: these, then every 25x after 100x up to the cap. */
const HIGH_CAP_TICKS = [1, 10, 20, 50, 75, 100] as const;
const HIGH_CAP_STEP = 25;

/**
 * Ticks sit linearly on the track, so the higher the cap, the closer the low
 * ones crowd. Measured on a 375px-wide phone (track 341px): at 100x the
 * 1x / 5x / 10x labels keep ~1px apart, and from 200x 1x and 10x overlap. So
 * small screens drop 5x in the up-to-100x tier and 10x above 150x.
 */
const HIGH_CAP_NARROW_HIDDEN = { above: 150, tick: 10 } as const;

/**
 * Whether tick `v` (one of `leverageTicks(max)`) is left out on small
 * screens (below Tailwind `md`, where the dialog is a bottom sheet). The cap
 * itself is never hidden.
 */
export function hiddenOnSmallScreen(max: number, v: number): boolean {
  if (v >= max) return false;
  if (max > HIGH_CAP_NARROW_HIDDEN.above) {
    return v === HIGH_CAP_NARROW_HIDDEN.tick;
  }
  return TIERS.find((t) => max <= t.upTo)?.narrowHidden === v;
}

/** The leverage values to label under the slider, ascending, 1x and the cap included. */
export function leverageTicks(max: number): number[] {
  const base = TIERS.find((t) => max <= t.upTo)?.ticks ?? [
    ...HIGH_CAP_TICKS,
    ...Array.from(
      { length: Math.floor((max - 100) / HIGH_CAP_STEP) },
      (_, i) => 100 + HIGH_CAP_STEP * (i + 1),
    ),
  ];
  return [...base.filter((v) => v < max), max];
}
