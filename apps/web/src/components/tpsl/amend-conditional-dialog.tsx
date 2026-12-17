import type { ConditionalExecution, ConditionalOrderView } from '@hoko/schemas';
import {
  absDistanceCeiling,
  absDistanceLineBelow,
  isPerpTriggerSource,
  perpLegTriggerSource,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { Info } from 'lucide-react';
import { useState } from 'react';
import { DisabledHint, Hint } from '@/components/hint';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import {
  breakevenFloorHint,
  breakevenFloorOf,
  userPriceUnderFloor,
} from '@/lib/breakeven-floor-hint';
import { parsePerpSymbol } from '@/lib/perp-format';
import {
  conditionalExecutionPatch,
  execAmendable,
  limitAbsBound,
  limitOffsetValid,
  type RuleExec,
} from '@/lib/position-tpsl-rules';
import { fmtPriceExact } from '@/lib/price-format';
import { useAmendConditional } from '@/lib/tpsl-orders';
import { LIMIT_EXEC_TTL_NOTE } from '@/lib/tpsl-templates';
import { BreakevenFloorNote } from './breakeven-floor-note';

const PRICE_RE = /^\d*(\.\d{0,8})?$/;

/**
 * Scrubs binary float noise: a trigger price the engine computed from a
 * percentage may be stored as `46887.300000000003`; filled into the input
 * as is, the user would think they mistyped.
 *
 * Used only for **display and comparison**, and seed values and drafts go
 * through the same function — with one source for both, untouched legs
 * still compare as "no change" and don't submit a pointless amend with
 * identical values.
 *
 * Scientific notation always falls back to the original string: low-priced
 * coins' trigger prices can reach 1e-9, `String(Number(...))` would print
 * `3e-9`, and that string would be rejected outright by decimal on submit.
 */
function trimFloatNoise(v: string): string {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return v;
  const s = String(Number(n.toPrecision(15)));
  return s.includes('e') || s.includes('E') ? v : s;
}

/**
 * One leg's draft: the amendable value (trigger price / pullback magnitude)
 * + execution mode
 */
interface LegDraft {
  v: string;
  exec: RuleExec;
  /**
   * Price concession (platform legs' limit stores a concession, not an
   * order price); unit determined by `limitAbs`
   */
  limit: string;
  /**
   * The concession is on the **absolute offset track** (`limitOffsetAbs`, in
   * quote currency), which is what standalone tracking orders place. The
   * track is an established fact, seeded with the leg and used to choose
   * fields on submit; **the form offers no switch** — silently switching
   * tracks would write "最大滑点 300 USDT" (Concession 300 USDT) as "300%"; see
   * executionOfDraft.
   */
  limitAbs: boolean;
  /**
   * Trigger price source. Last / mark / index price, meaningful only for
   * **perp** legs:
   * - all three are sources the engine's perp branch actually evaluates
   *   (index price was added later; see monitor's `perpIndexPrice`). The
   *   order-book source family isn't among them: landing in a spec, it'd be
   *   a dead leg that never fires;
   * - **option legs' sources aren't in this set at all** (premium /
   *   underlying / spot / perp); they aren't prices of the same underlying,
   *   so switching source must also switch the price = a different leg, via
   *   rebind.
   *
   * So on option legs `src` is a **placeholder value** and that UI row isn't
   * shown (see `canSrcOf`). The option panel uses this dialog too
   * (option-activity-panel); thinking only of perps would display an option
   * leg's premium source as "标记价" (Mark price) — a misreport, and
   * clicking would only get back a field_not_amendable.
   */
  src: 'last' | 'mark' | 'index';
}

/**
 * Seed snapshot: besides the draft it also freezes **the comparison
 * baseline and CAS precondition**. All three must share one source, "the
 * version the user saw when opening this form" — see the seed comment
 * below.
 */
interface LegSeed extends LegDraft {
  revision?: number | undefined;
  execution?: ConditionalExecution | undefined;
  /**
   * Activation price of a trailing leg: the upper-bound reference for an
   * absolute concession (not editable in the form, so freezing it suffices)
   */
  activationPrice?: string | undefined;
}

const draftOfLeg = (l: ConditionalOrderView): LegDraft => ({
  v: editableValueOf(l),
  exec: l.execution?.type ?? 'market',
  // Seed the value together with its track: seeding only the value would
  // print "最大滑点 300 USDT" (Concession 300 USDT) as "300%"
  limit: l.execution?.limitOffsetAbs ?? l.execution?.limitOffsetPct ?? '',
  limitAbs: l.execution?.limitOffsetAbs !== undefined,
  src: perpLegTriggerSource(l.trigger?.source),
});

/**
 * This leg's current amendable value (trailing amends the pullback
 * magnitude, others the trigger price)
 */
function editableValueOf(item: ConditionalOrderView): string {
  if (item.trailing) {
    const cb =
      (item.trailing.callbackAbs !== undefined
        ? item.trailing.callbackAbs
        : item.trailing.callbackPct) ?? '';
    return cb ? trimFloatNoise(cb) : '';
  }
  const px = item.trigger?.price ?? '';
  return px ? trimFloatNoise(px) : '';
}

/**
 * Amends managed conditional orders (trigger price / trailing pullback
 * magnitude).
 *
 * Idempotency relies on **expectedRevision CAS**: the panel polls every
 * 10s, and the revision the user saw is the submit precondition — if the
 * engine advanced this leg meanwhile (trigger/activation/breakeven
 * ratchet) it returns 409, prompting a refresh and retry, rather than
 * blindly writing the user's edit based on stale data.
 *
 * Fields not exposed have explicit reasons: changing the trigger source
 * means a different leg (via rebind); staged tier ratios' "tiers total =
 * 100" is a cross-row invariant that single-row CAS can't guarantee.
 *
 * **Can take a whole group of legs at once** (a row in the panel's "止盈止损"
 * (TP/SL) tab = all legs placed by one order; staged TP is 2 TP tiers + 1
 * SL). Each leg has its own revision; submit **sends only the changed
 * ones**, serially — CAS is per row, and one hitting 409 shouldn't roll back
 * the others (they're already written), so acks report per leg truthfully.
 */
export function AmendConditionalDialog({
  item,
  items,
  revision,
  onClose,
}: {
  /**
   * Single-leg entry point (positions page, trailing/tracking order tab);
   * mutually exclusive with `items`
   */
  item?: ConditionalOrderView;
  /**
   * Whole-group entry point (merged row of the "止盈止损" (TP/SL) tab);
   * mutually exclusive with `item`
   */
  items?: ConditionalOrderView[];
  /**
   * Revision for the single-leg entry point (submit isn't allowed when the
   * panel row lacks it: no CAS precondition)
   */
  revision?: number | undefined;
  onClose: () => void;
}) {
  const legs = items ?? (item ? [item] : []);
  const amend = useAmendConditional();
  /**
   * Drafts are stored by leg id. **The seed snapshot is frozen at mount**
   * (`useState`'s initial value is evaluated once): the panel keeps polling
   * every 10s while the dialog is open, and comparing against refreshed
   * values as the "original" would treat changes made elsewhere as untouched
   * by the user, so what should be submitted wouldn't be.
   */
  const [seed] = useState<Record<string, LegSeed>>(() =>
    Object.fromEntries(
      legs.map((l) => [
        l.id,
        {
          ...draftOfLeg(l),
          revision:
            legs.length === 1 && item ? (revision ?? l.revision) : l.revision,
          execution: l.execution,
          activationPrice: l.trailing?.activationPrice,
        },
      ]),
    ),
  );
  const [draft, setDraft] = useState<Record<string, LegDraft>>(() => ({
    ...seed,
  }));
  const [failed, setFailed] = useState<string | undefined>();

  const draftOf = (l: ConditionalOrderView): LegDraft =>
    draft[l.id] ?? draftOfLeg(l);
  /**
   * Whether the amendable value changed (empty string = cleared, not a
   * change)
   */
  const valueChangedOf = (l: ConditionalOrderView) => {
    const v = draftOf(l).v;
    return v !== (seed[l.id]?.v ?? '') && v !== '';
  };
  /**
   * Whether the execution mode changed (undefined = unchanged; not sent if
   * unchanged; see conditionalExecutionPatch for why).
   *
   * The baseline is the **seed**, not the current `l.execution`, same basis
   * as `valueChangedOf`: the panel keeps polling every 10s while the dialog
   * is open; if this leg was just changed to limit elsewhere, using the
   * refreshed value as baseline would conclude "the user changed it back to
   * market", so a submit meant only to amend the trigger price would
   * silently overwrite someone else's change. Amendability (whether the
   * execution mode is readable) is likewise judged from the snapshot, or
   * this cell would flip after a poll.
   */
  const execPatchOf = (l: ConditionalOrderView) => {
    const s = seed[l.id];
    return execAmendable(s?.execution)
      ? conditionalExecutionPatch(s?.execution, draftOf(l))
      : undefined;
  };
  /**
   * Whether this leg can switch source: **only perp legs whose current
   * source is one of the three perp sources**. Option legs (premium etc.)
   * and timed_close (no trigger) don't get this row — the former would be
   * bounced by the server's field_not_amendable, the latter would get back a
   * no_changes; both lead the user into a dead end.
   *
   * The check uses `isPerpTriggerSource` (the same function as the server's
   * `planLegAmend`) rather than enumerating here: hard-coding last/mark, a
   * leg switched to index price would **not render this row at all**, and
   * the user could never switch back — the same pitfall as the
   * same-named one on the server (see that function's comment).
   */
  const canSrcOf = (l: ConditionalOrderView) =>
    l.marketType === 'perp' && isPerpTriggerSource(l.trigger?.source);
  /**
   * Whether the source changed (baseline is also the seed; see execPatchOf
   * for why)
   */
  const srcChangedOf = (l: ConditionalOrderView) =>
    canSrcOf(l) && draftOf(l).src !== (seed[l.id]?.src ?? draftOfLeg(l).src);
  const changed = legs.filter(
    (l) => valueChangedOf(l) || execPatchOf(l) !== undefined || srcChangedOf(l),
  );
  /**
   * Bound of an absolute concession, **same source as the server's amend
   * check** (`absDistanceOk` in tpsl-domain): trailing legs measure from the
   * activation price (frozen in the seed, not editable in the form), fixed
   * legs from the trigger price **in the draft** — if the same submit amends
   * the trigger price, the server checks the bound against the amended
   * value, so following the draft keeps both sides from diverging. The
   * direction comes from the leg exactly as the server reads it
   * (`absDistanceLineBelow`): only a long / option exit has a ceiling.
   */
  const absBoundOf = (l: ConditionalOrderView) =>
    limitAbsBound(
      { kind: l.trailing ? 'trailing' : 'fixed', trigger: draftOf(l).v },
      absDistanceLineBelow(
        {
          positionSide: l.positionSide,
          triggerDirection: l.trigger?.direction,
        },
        'limitOffset',
      ),
      seed[l.id]?.activationPrice,
    );
  /**
   * Legs whose concession is out of bounds. **The copy follows the leg's
   * track**: on the percentage track a full 100% concession zeroes the order
   * price; on the absolute track conceding past the reference price makes
   * the order price negative — either way the whole leg fails at the moment
   * of firing, but pointing "回撤 300 USDT" (Pullback 300 USDT) at
   * "需小于 100%" (Must be under 100%) would teach the user to fix the wrong
   * thing.
   *
   * Judged only in the limit state: after switching back to market this
   * cell is hidden (rendered below only when `exec==='limit'`), and blocking
   * submit on it would mean red text pointing at an invisible field with the
   * confirm button stuck gray.
   */
  const offsetErrOf = (l: ConditionalOrderView): string | undefined => {
    const d = draftOf(l);
    if (!execAmendable(seed[l.id]?.execution) || d.exec !== 'limit') {
      return undefined;
    }
    const bound = absBoundOf(l);
    if (limitOffsetValid(d, bound)) return undefined;
    if (!d.limitAbs) return t('tpsl-max-slippage-must-under-100');
    const ceiling = absDistanceCeiling(bound);
    return ceiling !== undefined
      ? t('tpsl-max-slippage-must-between-0-v0-v1', {
          v0: trimFloatNoise(String(ceiling)),
          v1: parsePerpSymbol(l.symbol).quote,
        })
      : t('tpsl-max-slippage-must-greater-than-0');
  };
  const offsetErr = legs.map(offsetErrOf).find((x) => x !== undefined);
  const offsetBad = offsetErr !== undefined;
  /**
   * The CAS precondition is frozen in the snapshot too. Taking the revision
   * from the latest poll would defeat the optimistic lock: if the engine
   * advanced this leg meanwhile (e.g. a breakeven ratchet raising the price),
   * the revision rises with it and the submit still succeeds — blindly
   * writing a judgment the user made from a screen of **stale data**. Frozen,
   * this case honestly returns 409 and the user sees "已被改过，请关掉重开"
   * (Changed elsewhere; close and reopen).
   */
  const revisionOf = (l: ConditionalOrderView) => seed[l.id]?.revision;
  const missingRevision = changed.some((l) => revisionOf(l) === undefined);
  /**
   * Hover hint: `changed.length === 0` (nothing changed) previously had no
   * text explanation at all — the button was just gray with the copy always
   * "保存修改" (Save changes). `offsetErr` already shows a red line above the
   * button, but that line is some distance away, so including it here too
   * isn't redundant.
   */
  const disabledReason =
    changed.length === 0
      ? t('perp-nothing-changed')
      : missingRevision
        ? t('tpsl-close-reopen')
        : (offsetErr ?? undefined);

  const submit = () => {
    if (changed.length === 0 || missingRevision || offsetBad || amend.isPending)
      return;
    setFailed(undefined);
    /**
     * Submit serially, one by one: each leg's CAS is independent, and one 409
     * doesn't change the fact that the others were written. Close the dialog
     * only if all succeed; on failure keep the unsuccessful ones in the form
     * so the user can see which didn't go through (`useAmendConditional`
     * toasts the reason itself).
     */
    void (async () => {
      const stuck: string[] = [];
      for (const l of changed) {
        const rev = revisionOf(l);
        if (rev === undefined) continue;
        const next = draftOf(l).v;
        const execution = execPatchOf(l);
        // Send only fields actually changed this time: echoing back untouched
        // values would count as an explicit edit (execution is costlier — it
        // gets written into manualOverrideFields, blocking fill-driven
        // re-anchoring from then on)
        const valueChanged = valueChangedOf(l);
        try {
          await amend.mutateAsync({
            conditionalOrderId: l.id,
            patch: {
              expectedRevision: rev,
              ...(valueChanged
                ? l.trailing
                  ? {
                      // The track is an established fact (no switching);
                      // choose the field by the leg's current shape
                      trailing:
                        l.trailing.callbackAbs !== undefined
                          ? { callbackAbs: next }
                          : { callbackPct: next },
                    }
                  : { triggerPrice: next }
                : {}),
              ...(execution ? { execution } : {}),
              ...(srcChangedOf(l) ? { triggerSource: draftOf(l).src } : {}),
            },
          });
        } catch {
          stuck.push(l.id);
        }
      }
      if (stuck.length === 0) {
        onClose();
        return;
      }
      /**
       * The wording doesn't say "关掉重开" (close and reopen): the failure
       * isn't necessarily staleness (the most common one observed is
       * `trigger_price_crossed` — a TP moved to the other side of the current
       * price, which reopening gets rejected again too). Here we state only
       * two facts: which ones failed, and that the rest **are already
       * saved**. Specific reasons are reported one by one by
       * useAmendConditional's toast.
       */
      setFailed(
        t('tpsl-failed-leg-not-updated-see-message', {
          failed: stuck.length,
        }),
      );
    })();
  };

  const legLabel = (l: ConditionalOrderView) => {
    const kind =
      l.kind === 'tp'
        ? t('perp-take-profit')
        : l.kind === 'sl'
          ? t('perp-stop-loss')
          : l.kind;
    const sameKind = legs.filter((x) => x.kind === l.kind);
    // Tier numbers only when several of a kind (staged TP): with just one,
    // "止盈 #1" (TP #1) is noise
    if (sameKind.length < 2) return kind;
    return `${kind} #${sameKind.indexOf(l) + 1}`;
  };

  return (
    <ModalSheet
      onClose={onClose}
      closable={!amend.isPending}
      className='md:w-100'
    >
      <div className={MODAL_BODY}>
        <div className='mb-1 font-bold text-base'>
          {t('tpsl-amend-conditional-order')}
        </div>
        <div className='mb-3 font-mono text-[11px] text-muted-foreground'>
          {legs[0]?.symbol}
          {legs.length > 1 ? ` · ${t('tpsl-n-legs', { n: legs.length })}` : ''}
        </div>

        <div className='flex flex-col gap-2.5'>
          {legs.map((l) => {
            const isTrailing = Boolean(l.trailing);
            const abs = l.trailing?.callbackAbs !== undefined;
            const d = draftOf(l);
            const canExec = execAmendable(seed[l.id]?.execution);
            const badOffset = offsetErrOf(l) !== undefined;
            const patch = (next: Partial<LegDraft>) =>
              setDraft((prev) => ({
                ...prev,
                [l.id]: { ...(prev[l.id] ?? draftOfLeg(l)), ...next },
              }));
            return (
              <div key={l.id} className='flex flex-col gap-1.5'>
                <label className='block'>
                  <span className='text-[11px] text-muted-foreground'>
                    {legs.length > 1 ? `${legLabel(l)} · ` : ''}
                    {isTrailing
                      ? tNodes('tpsl-retracement-v0-v1', {
                          v0: abs ? t('tpsl-absolute-offset') : ' %',
                          v1: l.trailingExtreme
                            ? t('tpsl-already-active-activation-price-can-no')
                            : '',
                        })
                      : t('positions-trigger-price')}
                  </span>
                  <input
                    type='text'
                    inputMode='decimal'
                    value={d.v}
                    onChange={(e) => {
                      if (PRICE_RE.test(e.target.value)) {
                        patch({ v: e.target.value });
                      }
                    }}
                    className='mt-1 w-full rounded-md border border-input bg-card px-2 py-2 font-mono text-sm outline-none focus:border-primary'
                  />
                </label>
                {isTrailing ? null : <FloorNotes leg={l} target={d.v} />}
                {/*
                  The execution mode amends the spec "how to place the order
                  after firing"; the engine only places the order at the
                  moment of firing, so changing it touches no order already
                  placed. Only legacy rows whose execution mode can't be read
                  omit this row (see execAmendable) — absolute-offset-track
                  legs still show it, with the concession cell switched to
                  quote-currency units.
                */}
                {/*
                  Trigger price source: last / mark / index price; see
                  LegDraft.src for why. Switching source **doesn't move the
                  trigger price** — three lines of the same underlying; what
                  changes is "which price to judge by"; the server re-checks
                  "fires immediately once placed" against the new source's
                  current price.
                */}
                {canSrcOf(l) ? (
                  <div className='flex items-center gap-2'>
                    <span className='text-[11px] text-muted-foreground'>
                      {t('perp-trigger-price')}
                    </span>
                    <div className='flex gap-1'>
                      {(['last', 'mark', 'index'] as const).map((sv) => (
                        <button
                          key={sv}
                          type='button'
                          onClick={() => patch({ src: sv })}
                          className={cn(
                            'tap-area rounded px-2 py-1 text-[11px] leading-none',
                            d.src === sv
                              ? 'bg-primary/15 text-primary'
                              : 'bg-secondary text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {sv === 'last'
                            ? t('perp-last-price')
                            : sv === 'mark'
                              ? t('order-mark-price')
                              : t('perp-index-price')}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {canExec ? (
                  <div className='flex items-center gap-2'>
                    <span className='text-[11px] text-muted-foreground'>
                      {t('order-execution')}
                    </span>
                    <div className='flex gap-1'>
                      {(['market', 'limit'] as const).map((e) => (
                        <button
                          key={e}
                          type='button'
                          onClick={() => patch({ exec: e })}
                          className={cn(
                            'tap-area rounded px-2 py-1 text-[11px] leading-none',
                            d.exec === e
                              ? 'bg-primary/15 text-primary'
                              : 'bg-secondary text-muted-foreground hover:text-foreground',
                          )}
                        >
                          {e === 'market'
                            ? t('order-market')
                            : t('order-limit')}
                        </button>
                      ))}
                    </div>
                    {d.exec === 'limit' ? (
                      <label
                        className={cn(
                          'ml-auto flex h-7 min-w-0 items-center gap-1 rounded-md border bg-card px-2',
                          badOffset
                            ? 'border-destructive'
                            : 'border-input focus-within:border-primary',
                        )}
                      >
                        <span className='shrink-0 text-[11px] text-faint'>
                          {t('tpsl-max-slippage')}
                        </span>
                        <input
                          type='text'
                          inputMode='decimal'
                          value={d.limit}
                          // Empty = no concession; place at the book
                          // reference price at firing
                          placeholder='0'
                          onChange={(e) => {
                            if (PRICE_RE.test(e.target.value)) {
                              patch({ limit: e.target.value });
                            }
                          }}
                          className='w-14 min-w-0 bg-transparent text-right font-mono text-[12px] outline-none placeholder:text-faint'
                        />
                        {/* Unit follows the track: the absolute offset
                            track takes quote currency, not % */}
                        <span className='shrink-0 text-[10.5px] text-faint'>
                          {d.limitAbs ? parsePerpSymbol(l.symbol).quote : '%'}
                        </span>
                        {/* #1626: the same ⓘ as the rule card's slip cell —
                            "最大滑点" alone doesn't say it's the limit offset */}
                        <Hint
                          text={
                            d.limitAbs
                              ? t('tpsl-max-slippage-limit-offset-abs', {
                                  quote: parsePerpSymbol(l.symbol).quote,
                                })
                              : t('tpsl-max-slippage-limit-offset-pct')
                          }
                          side='top'
                          className='shrink-0 text-faint'
                        >
                          <Info className='size-3.5' />
                        </Hint>
                      </label>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {/* The cost of limit execution is stated where it's chosen (same as
            the template form, custom form and leg amend dialog) */}
        {legs.some(
          (l) =>
            execAmendable(seed[l.id]?.execution) && draftOf(l).exec === 'limit',
        ) ? (
          <div className='mt-2 text-[11px] text-warning leading-relaxed'>
            {LIMIT_EXEC_TTL_NOTE}
          </div>
        ) : null}
        {offsetErr ? (
          <div className='mt-2 text-[11px] text-destructive leading-relaxed'>
            {offsetErr}
          </div>
        ) : null}
        <div className='mt-2 text-[11px] text-faint leading-relaxed'>
          {t('tpsl-ladder-step-ratios-cannot-changed-here')}
        </div>
        {legs.length > 1 ? (
          <div className='mt-1 text-[11px] text-faint leading-relaxed'>
            {t('tpsl-only-legs-edited-submitted-rest-left')}
          </div>
        ) : null}
        {failed ? (
          <div className='mt-2 text-[11px] text-warning leading-relaxed'>
            {failed}
          </div>
        ) : null}

        <div className='mt-3.5 flex gap-2.5'>
          <button
            type='button'
            onClick={onClose}
            disabled={amend.isPending}
            className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('order-cancel')}
          </button>
          <DisabledHint
            text={amend.isPending ? undefined : disabledReason}
            className='flex-1'
          >
            <button
              type='button'
              onClick={submit}
              disabled={
                amend.isPending ||
                changed.length === 0 ||
                missingRevision ||
                offsetBad
              }
              className='w-full rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108 disabled:opacity-60'
            >
              {amend.isPending
                ? t('auth-submitting')
                : missingRevision
                  ? t('tpsl-close-reopen')
                  : t('tpsl-save-changes')}
            </button>
          </DisabledHint>
        </div>
      </div>
    </ModalSheet>
  );
}

/**
 * Breakeven floor under a fixed stop (#1511): which number is the user's and
 * which one fires, and — once the typed price sits on the worse side of the
 * floor — that saving it won't move the line that fires. This dialog has no
 * tick (it serves perp and option legs alike), so prices print as stored,
 * truncated (`fmtPriceExact`), never rounded.
 */
function FloorNotes({
  leg,
  target,
}: {
  leg: ConditionalOrderView;
  target: string;
}) {
  const floor = breakevenFloorOf(leg);
  if (!floor) return null;
  const user = userPriceUnderFloor(leg);
  const hint = breakevenFloorHint(floor, target, (v) => fmtPriceExact(v));
  return (
    <>
      <BreakevenFloorNote
        floor={fmtPriceExact(floor.price)}
        user={user ? fmtPriceExact(user) : undefined}
      />
      {hint ? (
        <div className='text-[11px] text-warning leading-relaxed'>{hint}</div>
      ) : null}
    </>
  );
}
