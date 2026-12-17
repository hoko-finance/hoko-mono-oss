import type { ExchangeId } from '@hoko/schemas';
import {
  PRICE_ALERT_FIXED_EXTEND,
  PRICE_ALERT_LINE_TOOLS,
  type PriceAlert,
  type PriceAlertEnv,
  type PriceAlertLineTarget,
  type PriceAlertLineTool,
  positiveDecimal,
  priceAlertLineTarget,
} from '@hoko/schemas';
import { truncPriceToTick } from '@/lib/vela/order-lines';
import type { DrawingScope } from './store';

/**
 * The chart side of price alerts (#2023): turning a Vela drawing into an
 * alert's line target, the price a right-click offers, and the create /
 * edit dialog's checks. Pure, so the rules are tested without a chart.
 */

/** The chart an alert is created from: exchange + env + contract */
export interface AlertChartScope extends DrawingScope {
  exchange: ExchangeId;
}

const LINE_TOOLS: ReadonlySet<string> = new Set(PRICE_ALERT_LINE_TOOLS);

/**
 * Whether a drawing tool can carry an alert: the five lines whose level
 * Vela reports (`drawings.valueAt`). The drawing action's `when`, the
 * drawing menu row and the edited / removed handlers all ask this.
 */
export function isAlertTool(type: string): type is PriceAlertLineTool {
  return LINE_TOOLS.has(type);
}

/**
 * A price as the schema's decimal string. Drawing anchors are raw floats
 * (a dragged point lands anywhere), and `String(1e-7)` is `"1e-7"`, which
 * the decimal regex rejects. Fifteen significant digits: all a double
 * holds exactly — a fixed count of decimals prints the binary noise
 * (`42707.7` → `42707.699999999997`) into the dialog. Undefined for a
 * price that isn't positive or rounds to zero.
 */
export function decimalOf(n: number): string | undefined {
  if (!Number.isFinite(n) || n <= 0 || n >= 1e21) return undefined;
  const places = Math.min(20, Math.max(0, 14 - Math.floor(Math.log10(n))));
  const s = n.toFixed(places).replace(/\.?0+$/, '');
  return positiveDecimal.safeParse(s).success && Number(s) > 0 ? s : undefined;
}

/** The part of Vela's serialized drawing an alert reads */
export interface AlertDrawing {
  id: string;
  type: string;
  anchors: readonly { time: number; price: number }[];
  style?: { extendLeft?: boolean; extendRight?: boolean } | object;
}

/**
 * The alert target for a drawing as it is now, or undefined when it can't
 * carry one: a tool without a level, or a geometry the schema refuses (a
 * two-point line with both points at one time — vertical, no level).
 *
 * `extend`: fixed per tool where Vela fixes it; a trend line's is the
 * user's `extendLeft` / `extendRight` style. `scale` is the price scale the
 * line is seen on, because Vela draws it straight on screen (see the
 * schema).
 */
export function lineTargetOf(
  d: AlertDrawing,
  scale: 'linear' | 'log',
  drawingId: string = d.id,
): PriceAlertLineTarget | undefined {
  if (!isAlertTool(d.type)) return undefined;
  const anchors: { time: number; price: string }[] = [];
  for (const a of d.anchors) {
    const price = decimalOf(a.price);
    if (price === undefined || !Number.isFinite(a.time)) return undefined;
    anchors.push({ time: Math.round(a.time), price });
  }
  const style = (d.style ?? {}) as {
    extendLeft?: boolean;
    extendRight?: boolean;
  };
  const extend = PRICE_ALERT_FIXED_EXTEND[d.type] ?? {
    left: style.extendLeft === true,
    right: style.extendRight === true,
  };
  const parsed = priceAlertLineTarget.safeParse({
    kind: 'line',
    drawingId,
    tool: d.type,
    anchors,
    extend: { ...extend },
    scale,
  });
  return parsed.success ? parsed.data : undefined;
}

/**
 * This chart's alerts on one drawing, oldest first. Per exchange: alerts
 * are evaluated on one exchange's feed, and the chart shows (and edits) the
 * ones of the exchange it is showing, though the line itself is shared.
 */
export function alertsOnDrawing(
  alerts: readonly PriceAlert[],
  scope: AlertChartScope,
  drawingId: string,
): PriceAlert[] {
  return alerts.filter(
    (a) =>
      a.target.kind === 'line' &&
      a.target.drawingId === drawingId &&
      a.exchange === scope.exchange &&
      a.env === scope.env &&
      a.symbol === scope.symbol,
  );
}

/** Alerts of this chart (exchange + env + contract), both kinds */
export function alertsOfChart(
  alerts: readonly PriceAlert[],
  scope: AlertChartScope,
): PriceAlert[] {
  return alerts.filter(
    (a) =>
      a.exchange === scope.exchange &&
      a.env === scope.env &&
      a.symbol === scope.symbol,
  );
}

/**
 * "Add alert at X" from a right-click or the ⊕ menu: the clicked price
 * truncated to the tick, the same way "Draw horizontal line at X" and the
 * order rows place theirs (truncPriceToTick), so the menu row, the dialog
 * and the line on the chart all show one number.
 */
export function alertPriceAt(
  raw: number,
  tick: string | undefined,
): string | undefined {
  const p = truncPriceToTick(raw, tick);
  // With a tick it is already the tick's decimals; without, a raw float
  return p === undefined ? undefined : tick ? p : decimalOf(Number(p));
}

/** Choices of the "every time" frequency's minimum gap, in seconds */
export const ALERT_COOLDOWNS = [60, 300, 900, 3600] as const;
export type AlertCooldown = (typeof ALERT_COOLDOWNS)[number];
export const DEFAULT_ALERT_COOLDOWN: AlertCooldown = 60;

/** A typed price as a decimal string, or undefined */
export function normalizePrice(text: string): string | undefined {
  const s = text.trim().replace(/,/g, '.');
  if (!/^\d+(\.\d+)?$/.test(s)) return undefined;
  const n = Number(s);
  return n > 0 && Number.isFinite(n) ? decimalOf(n) : undefined;
}

/** The env an alert listens to for a chart's environment */
export function alertEnvOf(simulated: boolean): PriceAlertEnv {
  return simulated ? 'demo' : 'live';
}
