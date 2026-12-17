import { alertSessionSpec } from '@hoko/price-alerts';
import {
  CHANNEL_CONDITIONS,
  PRICE_ALERT_MAX_END_COUNT,
  PRICE_ALERT_NAME_MAX_CHARS,
  PRICE_ALERT_NOTE_MAX_CHARS,
  type PriceAlert,
  type PriceAlertActiveWindow,
  type PriceAlertChannels,
  type PriceAlertCondition,
  type PriceAlertEnd,
  type PriceAlertFrequency,
  type PriceAlertTarget,
  priceAlertChannelsOf,
} from '@hoko/schemas';
import { type MessageKey, t } from '@/i18n';
import { fmtPrice } from '@/lib/price-format';
import { DEFAULT_ALERT_COOLDOWN, normalizePrice } from './chart';

/**
 * The create / edit dialog's form (#2052, Discussion #2049): TradingView's
 * fields, as plain values, and the record they make. Pure, so the rules —
 * which choices show, what the defaults are, what is refused — are tested
 * without rendering the dialog.
 */

/**
 * Where a **new** alert is sent besides the in-app list: nowhere until the
 * user ticks a channel (user decision 2026-12-10: only 站内 / in-app is on by
 * default). Deliberately not `PRICE_ALERT_DEFAULT_CHANNELS`: that is how an
 * alert stored **without** `channels` reads (made before #2025, both on),
 * and engine sends by it — changing it would silence those old alerts
 */
export const NEW_ALERT_CHANNELS: PriceAlertChannels = {
  push: false,
  telegram: false,
};

export type FrequencyChoice = 'once' | 'perBar' | 'minute' | 'every';
export type WindowChoice = PriceAlertActiveWindow['kind'];
export type EndChoice = PriceAlertEnd['kind'];

/** "Once per minute" is a 1-minute bar: at most one ring each minute */
const MINUTE_TF = '1m';
/** Weekdays a new custom window starts with: Monday to Friday */
export const DEFAULT_DAYS: readonly number[] = [1, 2, 3, 4, 5];
/** 09:30–16:00, the hours people mean by "the session" */
const DEFAULT_START_MIN = 9 * 60 + 30;
const DEFAULT_END_MIN = 16 * 60;
/** A new end time: a week out, on the minute */
const DEFAULT_END_IN_MS = 7 * 86_400_000;

export interface AlertForm {
  condition: PriceAlertCondition;
  /** A price alert's level */
  price: string;
  /** A channel's bounds */
  lower: string;
  upper: string;
  /** The name as typed; '' with `nameEdited` false = the generated one */
  name: string;
  nameEdited: boolean;
  frequency: FrequencyChoice;
  cooldownSec: number;
  window: WindowChoice;
  days: number[];
  startMin: number;
  endMin: number;
  timeZone: string;
  end: EndChoice;
  /** Epoch ms; undefined until picked */
  endAt: number | undefined;
  endCount: string;
  note: string;
  /** Where firings go besides the page (#2025): per alert */
  channels: PriceAlertChannels;
}

export type AlertFormError =
  | 'price'
  | 'lower'
  | 'upper'
  | 'order'
  | 'name'
  | 'note'
  | 'days'
  | 'endAt'
  | 'endCount';

/** Which form choices this alert / chart offers */
export interface AlertFormContext {
  /** The alert's target kind as it opened: a line stays a line */
  kind: PriceAlertTarget['kind'];
  symbol: string;
  /** The chart's interval: "once per bar" counts its bars (none = not offered) */
  timeframe: string | undefined;
  /** The display time zone (IANA): a new custom window's and the end time's */
  timeZone: string;
}

/** Conditions on offer: a line can't be a channel */
export function conditionChoices(
  kind: PriceAlertTarget['kind'],
): PriceAlertCondition[] {
  const level: PriceAlertCondition[] = [
    'cross',
    'crossUp',
    'crossDown',
    'above',
    'below',
  ];
  return kind === 'line' ? level : [...level, ...CHANNEL_CONDITIONS];
}

/**
 * Frequencies on offer: "once per bar" needs an interval (the chart's, or
 * the alert's own); "every time" keeps its minimum gap (user, 2026-12-07)
 */
export function frequencyChoices(
  timeframe: string | undefined,
): FrequencyChoice[] {
  return timeframe
    ? ['once', 'perBar', 'minute', 'every']
    : ['once', 'minute', 'every'];
}

/** Active windows on offer: trading hours only where there is a table */
export function windowChoices(symbol: string): WindowChoice[] {
  return alertSessionSpec(symbol)
    ? ['always', 'session', 'custom']
    : ['always', 'custom'];
}

/** Ends on offer: a count makes no sense for an alert that rings once */
export function endChoices(frequency: FrequencyChoice): EndChoice[] {
  return frequency === 'once' ? ['never', 'at'] : ['never', 'at', 'count'];
}

/** `BTC-USDT-PERP` → `BTCUSDT`: how the name and the subtitle write it */
export function shortSymbol(symbol: string): string {
  return symbol.replace(/-(PERP|SWAP)$/, '').replaceAll('-', '');
}

const CONDITION_NAME: Record<PriceAlertCondition, MessageKey> = {
  cross: 'price-alert-condition-cross',
  crossUp: 'price-alert-condition-cross-up',
  crossDown: 'price-alert-condition-cross-down',
  above: 'price-alert-condition-above',
  below: 'price-alert-condition-below',
  enterChannel: 'price-alert-condition-enter-channel',
  exitChannel: 'price-alert-condition-exit-channel',
  insideChannel: 'price-alert-condition-inside-channel',
  outsideChannel: 'price-alert-condition-outside-channel',
};

/**
 * The generated name (TradingView's `BTCUSDT.P 上穿 48312`): contract,
 * condition, level — a channel's two bounds, a line's word "line"
 */
export function generatedAlertName(
  symbol: string,
  condition: PriceAlertCondition,
  target: PriceAlertTarget,
  tick: string | undefined,
): string {
  const what = t(CONDITION_NAME[condition]);
  const level =
    target.kind === 'price'
      ? fmtPrice(Number(target.price), tick)
      : target.kind === 'channel'
        ? `${fmtPrice(Number(target.lower), tick)} – ${fmtPrice(Number(target.upper), tick)}`
        : t('price-alert-name-line');
  return `${shortSymbol(symbol)} ${what} ${level}`;
}

/** An alert's title wherever it shows: its name, else the generated one */
export function alertDisplayName(
  a: Pick<PriceAlert, 'name' | 'symbol' | 'condition' | 'target'>,
  tick?: string,
): string {
  return a.name ?? generatedAlertName(a.symbol, a.condition, a.target, tick);
}

/** The form an alert opens with: its own values, or the defaults */
export function initialAlertForm(
  target: PriceAlertTarget,
  ctx: AlertFormContext,
  alert?: PriceAlert,
  now: number = Date.now(),
): AlertForm {
  const f = alert?.frequency;
  const w = alert?.activeWindow;
  const e = alert?.end;
  const price =
    target.kind === 'price'
      ? target.price
      : target.kind === 'channel'
        ? target.lower
        : '';
  return {
    condition: alert?.condition ?? 'cross',
    price,
    lower: target.kind === 'channel' ? target.lower : price,
    // Same as the lower bound until edited (withLower): the user raises it
    // from there rather than typing both from scratch (2026-12-08)
    upper: target.kind === 'channel' ? target.upper : price,
    name: alert?.name ?? '',
    nameEdited: alert?.name !== undefined,
    frequency:
      f?.kind === 'perBar'
        ? f.timeframe === MINUTE_TF
          ? 'minute'
          : 'perBar'
        : (f?.kind ?? 'once'),
    cooldownSec: f?.kind === 'every' ? f.cooldownSec : DEFAULT_ALERT_COOLDOWN,
    window: w?.kind ?? 'always',
    days: w?.kind === 'custom' ? [...w.days] : [...DEFAULT_DAYS],
    startMin: w?.kind === 'custom' ? w.startMin : DEFAULT_START_MIN,
    endMin: w?.kind === 'custom' ? w.endMin : DEFAULT_END_MIN,
    timeZone: w?.kind === 'custom' ? w.timeZone : ctx.timeZone,
    end: e?.kind ?? 'never',
    endAt:
      e?.kind === 'at'
        ? e.at
        : Math.ceil((now + DEFAULT_END_IN_MS) / 60_000) * 60_000,
    endCount: e?.kind === 'count' ? String(e.count) : '3',
    note: alert?.note ?? '',
    channels: alert ? priceAlertChannelsOf(alert) : { ...NEW_ALERT_CHANNELS },
  };
}

const isChannel = (c: PriceAlertCondition) => CHANNEL_CONDITIONS.has(c);

/**
 * A new lower bound, and the upper bound following it while the user hasn't
 * set one of its own (empty, or still equal to the old lower bound): the
 * form asks for the lower bound first and the upper starts from it
 */
export function withLower(
  form: Pick<AlertForm, 'lower' | 'upper'>,
  lower: string,
): Pick<AlertForm, 'lower' | 'upper'> {
  const follows = form.upper === '' || form.upper === form.lower;
  return { lower, upper: follows ? lower : form.upper };
}

/** The target the form makes: a line stays as it is */
export function formTarget(
  form: AlertForm,
  base: PriceAlertTarget,
): PriceAlertTarget | undefined {
  if (base.kind === 'line') return base;
  if (isChannel(form.condition)) {
    const lower = normalizePrice(form.lower);
    const upper = normalizePrice(form.upper);
    if (!lower || !upper || !(Number(lower) < Number(upper))) return undefined;
    return { kind: 'channel', lower, upper };
  }
  const price = normalizePrice(form.price);
  return price ? { kind: 'price', price } : undefined;
}

/**
 * The dialog's checks, by field. Empty = submittable. `now` for the end
 * time, which must still be ahead
 */
export function alertFormErrors(
  form: AlertForm,
  base: PriceAlertTarget,
  now: number = Date.now(),
): AlertFormError[] {
  const out: AlertFormError[] = [];
  if (base.kind !== 'line') {
    if (isChannel(form.condition)) {
      const lo = normalizePrice(form.lower);
      const hi = normalizePrice(form.upper);
      if (!lo) out.push('lower');
      if (!hi) out.push('upper');
      if (lo && hi && !(Number(lo) < Number(hi))) out.push('order');
    } else if (!normalizePrice(form.price)) out.push('price');
  }
  if (form.nameEdited && form.name.trim().length > PRICE_ALERT_NAME_MAX_CHARS)
    out.push('name');
  if (form.note.trim().length > PRICE_ALERT_NOTE_MAX_CHARS) out.push('note');
  if (form.window === 'custom' && form.days.length === 0) out.push('days');
  if (form.end === 'at' && !(form.endAt !== undefined && form.endAt > now))
    out.push('endAt');
  if (form.end === 'count' && form.frequency !== 'once') {
    const n = Number(form.endCount);
    if (!(Number.isInteger(n) && n >= 1 && n <= PRICE_ALERT_MAX_END_COUNT))
      out.push('endCount');
  }
  return out;
}

export function formFrequency(
  form: AlertForm,
  timeframe: string | undefined,
): PriceAlertFrequency {
  switch (form.frequency) {
    case 'once':
      return { kind: 'once' };
    case 'minute':
      return { kind: 'perBar', timeframe: MINUTE_TF };
    case 'perBar':
      return timeframe
        ? { kind: 'perBar', timeframe }
        : { kind: 'perBar', timeframe: MINUTE_TF };
    case 'every':
      return { kind: 'every', cooldownSec: form.cooldownSec };
  }
}

/**
 * The fields the form writes, for create and edit alike. Optional ones at
 * their default are `undefined` (an edit clears them, a create leaves them
 * out). Undefined when the form doesn't pass `alertFormErrors`
 */
export function formRecord(
  form: AlertForm,
  base: PriceAlertTarget,
  timeframe: string | undefined,
  now: number = Date.now(),
):
  | (Pick<PriceAlert, 'target' | 'condition' | 'frequency' | 'channels'> & {
      name: string | undefined;
      note: string | undefined;
      activeWindow: PriceAlertActiveWindow | undefined;
      end: PriceAlertEnd | undefined;
    })
  | undefined {
  if (alertFormErrors(form, base, now).length > 0) return undefined;
  const target = formTarget(form, base);
  if (!target) return undefined;
  // A line alert can't take a channel condition (the select doesn't offer
  // one); a price ↔ channel switch is the target following the condition
  const name = form.nameEdited ? form.name.trim() : '';
  const note = form.note.trim();
  const frequency = formFrequency(form, timeframe);
  return {
    target,
    condition: form.condition,
    frequency,
    name: name || undefined,
    note: note || undefined,
    channels: { ...form.channels },
    activeWindow:
      form.window === 'always'
        ? undefined
        : form.window === 'session'
          ? { kind: 'session' }
          : {
              kind: 'custom',
              days: [...form.days].sort((a, b) => a - b),
              startMin: form.startMin,
              endMin: form.endMin,
              timeZone: form.timeZone,
            },
    end:
      form.end === 'at' && form.endAt !== undefined
        ? { kind: 'at', at: form.endAt }
        : form.end === 'count' && frequency.kind !== 'once'
          ? { kind: 'count', count: Number(form.endCount) }
          : undefined,
  };
}

/** `09:30` */
export function fmtDayMinute(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}
