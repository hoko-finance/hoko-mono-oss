/**
 * What the big stock markets are doing right now, and until when: the desktop
 * app's menu bar menu. The sessions of trading-sessions.ts follow the perps
 * (an underlying's chart); these are the exchanges' own clocks, bell to bell,
 * so Korea closes at 15:30 here and not at TradingView's 15:35.
 */

import {
  HKEX_CALENDAR,
  KRX_CLOCK_CALENDAR,
  LSE_CALENDAR,
  SSE_CALENDAR,
  TSE_CALENDAR,
} from './trading-calendars';
import {
  ethWindows,
  NYSE_SESSION,
  overnightWindows,
  rthWindows,
  type SessionHours,
  type TradFiSession,
} from './trading-sessions';
import { civilDay, DAY_MS } from './zones';

export type MarketId = 'us' | 'kr' | 'jp' | 'cn' | 'hk' | 'uk';

/** `break`: the lunch break, between two regular sessions of one day */
export type MarketPhase =
  | 'overnight'
  | 'pre'
  | 'regular'
  | 'break'
  | 'post'
  | 'closed';

export interface MarketClock {
  phase: MarketPhase;
  /** When it ends (ms) */
  until: number;
  /** What it is followed by */
  next: MarketPhase;
}

/** A market with regular hours only */
const plain = (
  spec: Pick<TradFiSession, 'id' | 'tv' | 'zone' | 'calendar'>,
  hours: string,
): TradFiSession => {
  const regular: readonly SessionHours[] = [{ hours }];
  return { ...spec, regular, extended: regular };
};

export const MARKET_SPECS: Readonly<Record<MarketId, TradFiSession>> = {
  us: NYSE_SESSION,
  // After-market to 20:00 since 2026-09-14 (a pre-market is planned for the
  // end of 2027). Nextrade's own hours are another venue's
  kr: {
    id: 'krx-clock',
    tv: 'KRX:005930',
    zone: 'Asia/Seoul',
    regular: [{ hours: '0900-1530' }],
    extended: [
      { hours: '0900-1530' },
      { since: '2026-09-14', hours: '0900-1530,1600-2000' },
    ],
    calendar: KRX_CLOCK_CALENDAR,
  },
  jp: plain(
    {
      id: 'tse',
      tv: 'TSE:7203',
      zone: 'Asia/Tokyo',
      calendar: TSE_CALENDAR,
    },
    '0900-1130,1230-1530',
  ),
  cn: plain(
    {
      id: 'sse',
      tv: 'SSE:600519',
      zone: 'Asia/Shanghai',
      calendar: SSE_CALENDAR,
    },
    '0930-1130,1300-1500',
  ),
  hk: plain(
    {
      id: 'hkex',
      tv: 'HKEX:700',
      zone: 'Asia/Hong_Kong',
      calendar: HKEX_CALENDAR,
    },
    '0930-1200,1300-1600',
  ),
  uk: plain(
    {
      id: 'lse',
      tv: 'LSE:SHEL',
      zone: 'Europe/London',
      calendar: LSE_CALENDAR,
    },
    '0800-1630',
  ),
};

/** Longer than any closure: Shanghai's Lunar New Year takes eleven days */
const AHEAD_MS = 20 * DAY_MS;

interface Span {
  phase: MarketPhase;
  start: number;
  end: number;
}

function spansOf(spec: TradFiSession, from: number, to: number): Span[] {
  const regular = rthWindows(spec, from, to);
  const out: Span[] = regular.map(([start, end]) => ({
    phase: 'regular',
    start,
    end,
  }));
  // The whole trading day less its regular hours: before them or after
  const outside = (start: number, end: number) => {
    if (end <= start) return;
    const before = regular.some(([open]) => open === end);
    out.push({ phase: before ? 'pre' : 'post', start, end });
  };
  for (const [start, end] of ethWindows(spec, from, to)) {
    let at = start;
    for (const [open, close] of regular) {
      if (close <= start || open >= end) continue;
      outside(at, open);
      at = close;
    }
    outside(at, end);
  }
  for (const [start, end] of overnightWindows(spec, from, to))
    out.push({ phase: 'overnight', start, end });
  return out.sort((a, b) => a.start - b.start);
}

/** The market at instant `t`; null when nothing is known to come */
export function marketClockAt(
  spec: TradFiSession,
  t: number,
): MarketClock | null {
  // From a day back: what was open last tells a lunch break from a night
  const spans = spansOf(spec, t - DAY_MS, t + AHEAD_MS);
  const i = spans.findIndex((s) => s.end > t);
  const span = spans[i];
  if (!span) return null;
  if (span.start <= t) {
    const after = spans[i + 1];
    const next =
      after === undefined
        ? 'closed'
        : after.start === span.end
          ? after.phase
          : gapPhase(spec, span, after);
    return { phase: span.phase, until: span.end, next };
  }
  return {
    phase: gapPhase(spec, spans[i - 1], span),
    until: span.start,
    next: span.phase,
  };
}

function gapPhase(
  spec: TradFiSession,
  before: Span | undefined,
  after: Span,
): 'break' | 'closed' {
  const zone = { kind: 'iana', name: spec.zone } as const;
  return before?.phase === 'regular' &&
    after.phase === 'regular' &&
    civilDay(zone, before.start) === civilDay(zone, after.start)
    ? 'break'
    : 'closed';
}
