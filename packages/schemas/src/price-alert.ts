import { z } from 'zod';
import { positiveDecimal, timestampMs } from './common';
import { exchangeId } from './exchange';

/**
 * Chart price alerts (epic #2019, Discussion #2018).
 *
 * Phase 1 keeps alerts in the browser and evaluates them there; phase 2
 * (#2025) moves the same records into a server table and has engine evaluate
 * them with the same `@hoko/price-alerts` functions. The shape is designed
 * once for both, so the move is a copy rather than a redesign — which is
 * why a drawing alert stores the drawing's anchors (a snapshot) and not just
 * its id: engine has no chart to ask `drawings.valueAt` from.
 *
 * Prices are decimal strings like everywhere else in this package; the
 * evaluation code converts them to numbers only for the comparison.
 */

/** Which market feed the alert listens to: real or the exchange's demo env */
export const priceAlertEnv = z.enum(['live', 'demo']);
export type PriceAlertEnv = z.infer<typeof priceAlertEnv>;

/**
 * Vela drawing tools that can carry an alert: exactly the built-in tools
 * whose `valueAt` reports a level (Vela's drawing tools guide,
 * "valueAt … the trend line, the ray, the extended line, the horizontal line
 * and the horizontal ray"). Ids are Vela's tool keys, so the chart entry
 * point can pass `drawing.type` straight through.
 */
export const PRICE_ALERT_LINE_TOOLS = [
  'hline',
  'hray',
  'trendline',
  'ray',
  'extendedline',
] as const;
export const priceAlertLineTool = z.enum(PRICE_ALERT_LINE_TOOLS);
export type PriceAlertLineTool = z.infer<typeof priceAlertLineTool>;

/** Tools placed with one point (a level); the rest need two */
const SINGLE_ANCHOR_TOOLS: ReadonlySet<PriceAlertLineTool> = new Set([
  'hline',
  'hray',
]);

export const priceAlertExtend = z.strictObject({
  left: z.boolean(),
  right: z.boolean(),
});
export type PriceAlertExtend = z.infer<typeof priceAlertExtend>;

/**
 * How far each tool runs past its points, where Vela fixes it rather than
 * leaving it to the user. Mirrors Vela 0.11.1's `valueAt` per tool:
 * - `hline` is full width;
 * - `hray` starts at its point and runs to the chart's right;
 * - `ray` runs to the chart's **right**, whichever order its two points were
 *   placed in (Vela passes `extend: 'right'`, not "past the second point");
 * - `extendedline` runs both ways.
 * `trendline` is absent: its extension is the user's `extendLeft` /
 * `extendRight` style, so the alert snapshots whatever the line had.
 *
 * The schema rejects a target that contradicts this table, so a stored alert
 * can never evaluate a different line from the one on screen.
 */
export const PRICE_ALERT_FIXED_EXTEND: Readonly<
  Partial<Record<PriceAlertLineTool, PriceAlertExtend>>
> = {
  hline: { left: true, right: true },
  hray: { left: false, right: true },
  ray: { left: false, right: true },
  extendedline: { left: true, right: true },
};

export const priceAlertAnchor = z.strictObject({
  time: timestampMs,
  // Positive: a log-scale line is interpolated in log(price)
  price: positiveDecimal,
});
export type PriceAlertAnchor = z.infer<typeof priceAlertAnchor>;

export const priceAlertPriceTarget = z.strictObject({
  kind: z.literal('price'),
  price: positiveDecimal,
});
export type PriceAlertPriceTarget = z.infer<typeof priceAlertPriceTarget>;

export const priceAlertLineTarget = z
  .strictObject({
    kind: z.literal('line'),
    /** The Vela drawing id: deleting the drawing deletes its alerts */
    drawingId: z.string().min(1).max(128),
    tool: priceAlertLineTool,
    /**
     * Snapshot of the drawing's points, rewritten whenever the drawing is
     * moved or edited (alerts follow the line, as on TradingView).
     */
    anchors: z.array(priceAlertAnchor).min(1).max(2),
    extend: priceAlertExtend,
    /**
     * The price scale the line was drawn on. Vela paints a straight line on
     * screen, so on a log scale its price moves geometrically between the
     * points; evaluating it linearly would put the alert somewhere the user
     * never drew.
     */
    scale: z.enum(['linear', 'log']),
  })
  .superRefine((t, ctx) => {
    const want = SINGLE_ANCHOR_TOOLS.has(t.tool) ? 1 : 2;
    if (t.anchors.length !== want) {
      ctx.addIssue({
        code: 'custom',
        path: ['anchors'],
        message: `${t.tool} needs ${want} anchor(s)`,
      });
      return;
    }
    const [a, b] = t.anchors;
    // Vela's lineValueAt has no value for a vertical line; neither do we
    if (a && b && a.time === b.time) {
      ctx.addIssue({
        code: 'custom',
        path: ['anchors'],
        message: 'two-point line needs two different times',
      });
    }
    const fixed = PRICE_ALERT_FIXED_EXTEND[t.tool];
    if (
      fixed &&
      (fixed.left !== t.extend.left || fixed.right !== t.extend.right)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['extend'],
        message: `${t.tool} extends ${JSON.stringify(fixed)}`,
      });
    }
  });
export type PriceAlertLineTarget = z.infer<typeof priceAlertLineTarget>;

/**
 * A price channel (#2051): two fixed levels, for the channel conditions.
 * Drawn lines as a channel (a parallel channel, two lines) are phase 2
 * (Discussion #2049)
 */
export const priceAlertChannelTarget = z
  .strictObject({
    kind: z.literal('channel'),
    lower: positiveDecimal,
    upper: positiveDecimal,
  })
  .refine((t) => Number(t.lower) < Number(t.upper), {
    path: ['upper'],
    message: 'upper must be above lower',
  });
export type PriceAlertChannelTarget = z.infer<typeof priceAlertChannelTarget>;

export const priceAlertTarget = z.discriminatedUnion('kind', [
  priceAlertPriceTarget,
  priceAlertLineTarget,
  priceAlertChannelTarget,
]);
export type PriceAlertTarget = z.infer<typeof priceAlertTarget>;

/**
 * `cross` fires on either direction. Touching the level counts as reaching
 * it (see `evaluate` in `@hoko/price-alerts`).
 */
export const PRICE_ALERT_CONDITIONS = [
  'cross',
  'crossUp',
  'crossDown',
  // #2051: a state, not a crossing — holds on every tick past the level
  'above',
  'below',
  // #2051: on a channel target only
  'enterChannel',
  'exitChannel',
  'insideChannel',
  'outsideChannel',
] as const;
export const priceAlertCondition = z.enum(PRICE_ALERT_CONDITIONS);
export type PriceAlertCondition = z.infer<typeof priceAlertCondition>;

/** The conditions a channel target takes (and only it) */
export const CHANNEL_CONDITIONS: ReadonlySet<PriceAlertCondition> = new Set([
  'enterChannel',
  'exitChannel',
  'insideChannel',
  'outsideChannel',
]);

/**
 * Conditions that are a state rather than an event: true on every tick
 * while the price stays there, so they fire on the first tick too (an
 * alert "above 100" made at 105 rings at once, as TradingView's does) and
 * never take a repeat with no floor
 */
export const STATE_CONDITIONS: ReadonlySet<PriceAlertCondition> = new Set([
  'above',
  'below',
  'insideChannel',
  'outsideChannel',
]);

/** Upper bound on the repeat cooldown: one day */
export const PRICE_ALERT_MAX_COOLDOWN_SEC = 86_400;

export const priceAlertFrequency = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once') }),
  z.strictObject({
    kind: z.literal('every'),
    /**
     * Minimum gap between two firings. Required (≥ 1 s): price hovering on a
     * line crosses it on every other tick, and without a floor each of those
     * would ring.
     */
    cooldownSec: z.number().int().min(1).max(PRICE_ALERT_MAX_COOLDOWN_SEC),
  }),
  /**
   * At most once per bar of `timeframe` (#2051): the chart's interval when
   * the alert was made, canonical (`15m`, `1H`, `22m`, `1D`, `1W`, `1M`).
   * Bars are bucketed as the chart buckets them (`@hoko/market-hours`
   * `barBucketStart`, the exchange's UTC+8 day)
   */
  z.strictObject({
    kind: z.literal('perBar'),
    timeframe: z.string().regex(/^[1-9]\d{0,3}[mHDWM]$/),
  }),
]);
export type PriceAlertFrequency = z.infer<typeof priceAlertFrequency>;

/**
 * `triggered`: done firing (a `once` alert, or the end's count reached);
 * `expired`: its end time passed (#2051). Both are off the chart
 */
export const priceAlertStatus = z.enum([
  'active',
  'paused',
  'triggered',
  'expired',
]);
export type PriceAlertStatus = z.infer<typeof priceAlertStatus>;

export const PRICE_ALERT_NOTE_MAX_CHARS = 200;
export const PRICE_ALERT_NAME_MAX_CHARS = 80;
export const PRICE_ALERT_MAX_END_COUNT = 1000;

/** Minute of the day, 0–1439 */
const dayMinute = z.number().int().min(0).max(1439);

/**
 * When an alert may fire (#2051). `session`: the contract's regular trading
 * hours, holidays included (`@hoko/market-hours`); only offered on a
 * contract that has a session table. `custom`: these weekdays (ISO, 1 =
 * Monday), from `startMin` to `endMin` on the wall clock of `timeZone`
 * (IANA); `endMin <= startMin` runs past midnight into the next day, the
 * weekday being the one it starts on
 */
export const priceAlertActiveWindow = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('always') }),
  z.strictObject({ kind: z.literal('session') }),
  z.strictObject({
    kind: z.literal('custom'),
    days: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .refine((d) => new Set(d).size === d.length, 'duplicate weekday'),
    startMin: dayMinute,
    endMin: dayMinute,
    timeZone: z.string().min(1).max(64),
  }),
]);
export type PriceAlertActiveWindow = z.infer<typeof priceAlertActiveWindow>;

/**
 * When an alert stops for good (#2051): at a moment (`expired`), or after
 * this many firings (`triggered`). Absent = never
 */
export const priceAlertEnd = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('never') }),
  z.strictObject({ kind: z.literal('at'), at: timestampMs }),
  z.strictObject({
    kind: z.literal('count'),
    count: z.number().int().min(1).max(PRICE_ALERT_MAX_END_COUNT),
  }),
]);
export type PriceAlertEnd = z.infer<typeof priceAlertEnd>;

/**
 * Where a firing is sent besides the in-app list, per alert (#2025, user
 * decision 2026-12-08: chosen per alert, as on TradingView). The in-app row
 * and an open page's toast / sound always happen and have no switch. Both
 * also pass the user's "price" category switch and quiet hours, like every
 * other notification. Absent = both on: an alert made before #2025 (imported
 * from the browser) asked to be told, and a channel the user never set up
 * (no push subscription, no Telegram binding) just has nobody to reach.
 */
export const priceAlertChannels = z.strictObject({
  push: z.boolean(),
  telegram: z.boolean(),
});
export type PriceAlertChannels = z.infer<typeof priceAlertChannels>;

export const PRICE_ALERT_DEFAULT_CHANNELS: PriceAlertChannels = {
  push: true,
  telegram: true,
};

/** An alert's channels, absent read as the default */
export function priceAlertChannelsOf(a: {
  channels?: PriceAlertChannels | undefined;
}): PriceAlertChannels {
  return a.channels ?? PRICE_ALERT_DEFAULT_CHANNELS;
}

/**
 * What the user chooses: everything but identity, status and history. One
 * definition, so the stored record and the create request (#2025) can't
 * disagree on a field
 */
const priceAlertSettings = {
  exchange: exchangeId,
  env: priceAlertEnv,
  symbol: z.string().min(1).max(64),
  target: priceAlertTarget,
  condition: priceAlertCondition,
  frequency: priceAlertFrequency,
  /**
   * The user's title (#2051): toasts, notifications and the panel lead with
   * it. Absent = generated from the condition each time it is shown
   */
  name: z.string().trim().min(1).max(PRICE_ALERT_NAME_MAX_CHARS).optional(),
  note: z.string().max(PRICE_ALERT_NOTE_MAX_CHARS).optional(),
  /** Absent = always */
  activeWindow: priceAlertActiveWindow.optional(),
  /** Absent = never */
  end: priceAlertEnd.optional(),
  /** Absent = every channel (#2025, see priceAlertChannels) */
  channels: priceAlertChannels.optional(),
};

/** The rules across fields, shared by the record and the create request */
function refineAlertSettings(
  a: {
    target: PriceAlertTarget;
    condition: PriceAlertCondition;
    frequency: PriceAlertFrequency;
    end?: PriceAlertEnd | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const channel = a.target.kind === 'channel';
  if (channel !== CHANNEL_CONDITIONS.has(a.condition)) {
    ctx.addIssue({
      code: 'custom',
      path: ['condition'],
      message: channel
        ? 'a channel takes a channel condition'
        : 'a channel condition needs a channel target',
    });
  }
  if (a.end?.kind === 'count' && a.frequency.kind === 'once') {
    ctx.addIssue({
      code: 'custom',
      path: ['end'],
      message: 'a once alert ends after its one firing',
    });
  }
}

export const priceAlert = z
  .strictObject({
    id: z.uuid(),
    ...priceAlertSettings,
    status: priceAlertStatus,
    createdAt: timestampMs,
    /** When a `once` alert fired and became `triggered` */
    triggeredAt: timestampMs.optional(),
    /** The latest firing of either frequency: what the cooldown counts from */
    lastTriggeredAt: timestampMs.optional(),
    /** How many times it has fired since made or re-armed (#2051) */
    triggerCount: z.number().int().min(0).optional(),
    /** `perBar`: the open time of the bar it last fired in */
    lastBarStart: timestampMs.optional(),
    /**
     * When its level or condition last changed (#2051, user ask: a moved
     * alert is judged on the new level from then on): firings before this
     * don't hold the cooldown back
     */
    armedAt: timestampMs.optional(),
  })
  .superRefine(refineAlertSettings);
export type PriceAlert = z.infer<typeof priceAlert>;

// —— Server API (#2025) ——

/**
 * Most alerts one user keeps, whatever their status. The server table is
 * evaluated tick by tick by engine; an uncapped list would let one account
 * (or a script) turn every tick into thousands of evaluations. Generous for
 * a person: TradingView's top plan allows 400 active.
 */
export const PRICE_ALERT_MAX_PER_USER = 500;

/**
 * Redis counter api bumps after every write to `price_alerts` (a
 * cross-process contract, hence here): engine polls it and reloads on a
 * change, so an alert made on the page is watched within a couple of
 * seconds without engine holding a subscriber connection. Losing a bump
 * (Redis down) only delays the change until engine's periodic full reload.
 */
export const PRICE_ALERTS_VERSION_KEY = 'price-alerts:version';

/**
 * `POST /price-alerts`. The id comes from the client (as in phase 1), so a
 * retried create is idempotent rather than a second alert
 */
export const priceAlertCreateRequest = z
  .strictObject({ id: z.uuid(), ...priceAlertSettings })
  .superRefine(refineAlertSettings);
export type PriceAlertCreateRequest = z.infer<typeof priceAlertCreateRequest>;

/**
 * `PATCH /price-alerts/{id}`: the settings an edit may change. `null` clears
 * an optional one (JSON has no `undefined`); absent leaves it. The merged
 * alert is checked against `priceAlert` as a whole
 */
export const priceAlertPatch = z.strictObject({
  target: priceAlertTarget.optional(),
  condition: priceAlertCondition.optional(),
  frequency: priceAlertFrequency.optional(),
  name: priceAlertSettings.name.unwrap().nullable().optional(),
  note: priceAlertSettings.note.unwrap().nullable().optional(),
  activeWindow: priceAlertActiveWindow.nullable().optional(),
  end: priceAlertEnd.nullable().optional(),
  channels: priceAlertChannels.optional(),
});
export type PriceAlertPatch = z.infer<typeof priceAlertPatch>;

/**
 * `POST /price-alerts/import`: the browser's phase-1 list, as it was (ids,
 * status and history kept). Idempotent by id — an id already there is left
 * alone — so a page that imports twice, or two tabs at once, change nothing
 * the second time. Also how an undo puts back the alerts a drawing deletion
 * took (same records, same ids)
 */
export const priceAlertImportRequest = z.strictObject({
  alerts: z.array(priceAlert).max(PRICE_ALERT_MAX_PER_USER),
});
export const priceAlertImportResult = z.object({
  /** Ids written by this call */
  added: z.array(z.uuid()),
  /** Ids that were already there (this user's): left as they were */
  existing: z.array(z.uuid()),
  /**
   * Not written: over the per-user cap, or the id belongs to another account
   * (never overwritten)
   */
  skipped: z.array(z.uuid()),
});
export type PriceAlertImportResult = z.infer<typeof priceAlertImportResult>;

/**
 * Where a drawing lives (see the web store's DrawingScope): drawing ids are
 * unique only within one environment + contract's drawings document
 */
const drawingScope = {
  env: priceAlertEnv,
  symbol: z.string().min(1).max(64),
  drawingId: z.string().min(1).max(128),
};

/** `POST /price-alerts/drawing/anchors`: the drawing moved, alerts follow */
export const priceAlertDrawingAnchorsRequest = z.strictObject({
  ...drawingScope,
  anchors: z.array(priceAlertAnchor).min(1).max(2),
  extend: priceAlertExtend.optional(),
  scale: z.enum(['linear', 'log']).optional(),
});
export type PriceAlertDrawingAnchorsRequest = z.infer<
  typeof priceAlertDrawingAnchorsRequest
>;

/** `POST /price-alerts/drawing/remove`: the drawing was deleted */
export const priceAlertDrawingRemoveRequest = z.strictObject(drawingScope);
export type PriceAlertDrawingRemoveRequest = z.infer<
  typeof priceAlertDrawingRemoveRequest
>;

/**
 * The statuses of an alert that is over: it fired its last or its end time
 * passed, and nothing rings until the user re-enables it. The panel lists
 * these apart from the ones still running, and only these can be cleared
 */
export const PRICE_ALERT_ENDED_STATUSES = [
  'triggered',
  'expired',
] as const satisfies readonly PriceAlertStatus[];

export function isPriceAlertEnded(a: Pick<PriceAlert, 'status'>): boolean {
  return (PRICE_ALERT_ENDED_STATUSES as readonly PriceAlertStatus[]).includes(
    a.status,
  );
}

/**
 * `POST /price-alerts/ended/clear`: the panel's "clear" on ended alerts, in
 * one request (one delete each would run into the write rate limit). The ids
 * are the ones the page showed: "delete everything that has ended" would
 * also take an alert that fired after the page last loaded, which the user
 * never saw
 */
export const priceAlertClearEndedRequest = z.strictObject({
  ids: z.array(z.uuid()).min(1).max(PRICE_ALERT_MAX_PER_USER),
});
export type PriceAlertClearEndedRequest = z.infer<
  typeof priceAlertClearEndedRequest
>;

/**
 * One firing (#2025): written by engine with the alert's update, so the
 * panel's "recent firings" (#2024) includes the ones that rang while no
 * page was open. Prices are numbers: shown, never compared
 */
export const priceAlertFiring = z.object({
  id: z.uuid(),
  alertId: z.uuid(),
  firedAt: timestampMs,
  exchange: exchangeId,
  env: priceAlertEnv,
  symbol: z.string(),
  /** The tick price that crossed */
  price: z.number(),
  /** The level it reached (see `evaluate`'s `level`) */
  level: z.number(),
  direction: z.enum(['up', 'down']),
  /** The ticks straddling the level were far apart: it may have rung late */
  late: z.boolean(),
});
export type PriceAlertFiring = z.infer<typeof priceAlertFiring>;

/** How many firings the list returns (the panel's log, newest first) */
export const PRICE_ALERT_FIRINGS_MAX = 50;

/** `GET /price-alerts` */
export const priceAlertListResult = z.object({
  alerts: z.array(priceAlert),
  firings: z.array(priceAlertFiring),
});
export type PriceAlertListResult = z.infer<typeof priceAlertListResult>;
