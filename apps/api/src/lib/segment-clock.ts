/**
 * Segment timing (used by the perp position read endpoint since #357, and by
 * the activity-sync per-account doSync since #834).
 * `lap` records sequential segments (time since the previous one); `time`
 * wraps parallel segments, each recorded separately — the wall clock of a
 * parallel stage is recorded by the outer `lap`; comparing the two shows
 * which call held up the whole stage.
 *
 * A separate module because both the option and perp sides use it, and
 * perp-activity already imports option-activity (runPool); putting it on
 * either side and importing back would create a cycle (biome noImportCycles).
 */
export function segmentClock() {
  const start = performance.now();
  let last = start;
  const segs: string[] = [];
  const ms = (from: number) => Math.round(performance.now() - from);
  return {
    lap(name: string, note?: string): void {
      segs.push(`${name}=${ms(last)}${note ? `(${note})` : ''}`);
      last = performance.now();
    },
    async time<T>(name: string, p: Promise<T>): Promise<T> {
      const from = performance.now();
      try {
        return await p;
      } finally {
        segs.push(`${name}=${ms(from)}`);
      }
    },
    total: () => ms(start),
    summary: () => segs.join(' '),
  };
}

export type SegmentClock = ReturnType<typeof segmentClock>;
