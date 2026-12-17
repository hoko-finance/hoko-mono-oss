import {
  type ConditionalSpec,
  type ConditionalState,
  legActivationPrice,
  legBreakevenFloor,
  legEffectiveTriggerPrice,
} from '@hoko/schemas';

/**
 * The lines smoke scripts read off a stored leg row, through the shared
 * readers in @hoko/schemas (#1487), so a script reads legacy- and new-shape
 * rows alike and never touches `state.effectiveTriggerPrice` /
 * `trigger.price` on its own.
 *
 * Before #1487 the scripts read `state.effectiveTriggerPrice ??
 * spec.trigger.price`; `legShownLine` gives exactly that on every row shape:
 * a fixed leg's effective line, a trailing leg's breakeven floor once
 * ratcheted, otherwise its activation price.
 */
type LegRow = { spec: ConditionalSpec; state: unknown } | null | undefined;

const tpsl = (r: LegRow) =>
  r && (r.spec.kind === 'tp' || r.spec.kind === 'sl') ? r.spec : undefined;
const stateOf = (r: LegRow) => (r?.state ?? null) as ConditionalState | null;

/** Fixed leg: user price combined with the breakeven floor */
export function legEffectiveLine(r: LegRow): string | undefined {
  const spec = tpsl(r);
  return spec ? legEffectiveTriggerPrice(spec, stateOf(r)) : undefined;
}

/** The breakeven ratchet's floor (fixed or trailing), if ratcheted */
export function legFloor(r: LegRow): string | undefined {
  const spec = tpsl(r);
  return spec ? legBreakevenFloor(stateOf(r)) : undefined;
}

/** Trailing leg: activation price */
export function legActivation(r: LegRow): string | undefined {
  const spec = tpsl(r);
  return spec ? legActivationPrice(spec) : undefined;
}

/** The pre-#1487 `effectiveTriggerPrice ?? trigger.price`, on any shape */
export function legShownLine(r: LegRow): string | undefined {
  const spec = tpsl(r);
  if (!spec) return undefined;
  return spec.trailing
    ? (legBreakevenFloor(stateOf(r)) ?? legActivationPrice(spec))
    : legEffectiveTriggerPrice(spec, stateOf(r));
}
