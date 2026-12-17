import type { ReactNode } from 'react';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import {
  LIMIT_EXEC_TTL_NOTE,
  premiumDecayWarning,
  previewTpslLegs,
  rulesUseLimitExec,
  rulesUsePremiumSource,
  sizingBasisNotice,
  slUncoveredNotice,
  type TpslPerpPreviewCtx,
  type TpslPreviewCtx,
  type TpslPreviewRow,
  type TpslTemplateOption,
  templateBreakeven,
} from '@/lib/tpsl-templates';

/**
 * Details of the selected strategy in the order panel: a one-line summary +
 * per-leg params + a trigger price preview computed from the current order
 * price/market.
 *
 * Audit A9: both order panels used to render only the single
 * activeTemplate.desc line, so users couldn't see at what prices this
 * strategy would be placed for this order — while the panel has every input
 * the conversion needs (order price, option direction, reference price). This
 * reuses the server order path's planRulesToSpecs (see previewTpslLegs),
 * guaranteeing the preview prices use the same formula as the conditional
 * orders actually placed.
 *
 * "本单临时覆盖参数" (Per-order parameter overrides) is still not
 * implemented: it would need the order request to carry a rule snapshot and
 * to solve order attribution (the strategy pointed to by templateId@version
 * would disagree with the actual execution params) — out of scope for this
 * fix, so this honestly directs users to the strategy management page to edit,
 * without implying it can be edited in the panel.
 */
export function TpslTemplateDetail(props: {
  option: TpslTemplateOption;
  /**
   * The option panel passes TpslPreviewCtx; the perp order panel passes
   * TpslPerpPreviewCtx (audit W-L8)
   */
  ctx: TpslPreviewCtx | TpslPerpPreviewCtx;
  /**
   * Expiry of the selected contract: near expiry, legs with a premium trigger
   * source get a decay warning
   */
  expiryTs?: number;
  className?: string;
}) {
  const tpl = props.option.template;
  // The sentinel item (no TP/SL) has no template; fall back to the one-line
  // description
  if (!tpl) {
    return (
      <div className={`text-[11px] text-faint ${props.className ?? ''}`}>
        {props.option.desc}
      </div>
    );
  }

  const rows = previewTpslLegs(tpl, props.ctx);
  /**
   * Separate TP / SL totals. Staged TP gives one number per level, and what
   * users really want to know is "how much in total once all are hit"; with a
   * single-level strategy it equals that row and is still shown — only the
   * two side by side (total TP / total SL) reveal the trade's risk/reward.
   *
   * Only levels whose PnL is computable are summed; if none is, the whole row
   * is omitted (see pnl's default semantics).
   */
  const totals = legTotals(rows, props.ctx);
  // Both notes are option semantics: premium decay only applies to options;
  // the limit TTL is a rule of engine conditional orders, and a perp
  // single-level limit leg attached natively at the exchange has no such 30
  // minutes at all — telling perps "未成交将自动撤销" (Will be auto-canceled if
  // unfilled) would be false
  const decayWarn =
    tpl.scope === 'option' && rulesUsePremiumSource(tpl)
      ? premiumDecayWarning(props.expiryTs)
      : undefined;
  const limitNote =
    tpl.scope === 'option' && rulesUseLimitExec(tpl)
      ? LIMIT_EXEC_TTL_NOTE
      : undefined;
  // SL side total < 100 (an allowed shape): the remaining position has no
  // stop-loss line, which the ⓘ must state (with breakeven on: only until
  // the first TP fills, #1488)
  const slUncovered = slUncoveredNotice(tpl);
  // ROE is converted at the order's leverage (#924): changing leverage later
  // doesn't carry the placed legs along, which users need to know before
  // choosing
  const roiNote = sizingBasisNotice(tpl);
  return (
    <div className={`text-[11px] ${props.className ?? ''}`}>
      <div className='flex flex-col gap-1'>
        {rows.map((r, i) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: display-only per-leg/per-level rows; position is identity
            key={`${r.kind}-${i}`}
            className='flex flex-wrap items-baseline gap-x-1.5'
          >
            <span className={r.kind === 'tp' ? 'text-up' : 'text-down'}>
              {r.label}
            </span>
            <span className='text-faint'>{r.params}</span>
            {r.backstop ? (
              // No price to preview: the state reads as text, not a number
              <span className='ml-auto shrink-0 text-muted-foreground'>
                {r.trigger}
              </span>
            ) : r.pending ? (
              <span className='ml-auto shrink-0 text-warning'>{r.trigger}</span>
            ) : (
              <span className='ml-auto shrink-0 text-muted-foreground'>
                {r.triggerLabel}{' '}
                <span className='font-mono text-foreground'>{r.trigger}</span>
                {/* "赚多少 / 亏多少" (how much gained / lost) follows the
                    trigger price on the same line: the trigger price alone
                    can't answer "is this order worth it", especially when
                    staged (the first level closes only 30%). Levels that can't
                    be computed (trailing shape, cross-contract trigger source,
                    no qty filled in) are omitted entirely rather than printing
                    a 0 posing as a definite value */}
                {r.pnl ? (
                  <span
                    className={`ml-1.5 font-mono ${
                      r.pnl.value >= 0 ? 'text-up' : 'text-down'
                    }`}
                  >
                    {r.pnl.text}
                  </span>
                ) : null}
              </span>
            )}
          </div>
        ))}
        {templateBreakeven(tpl) && (
          <div className='text-faint'>
            {/* Same definition source as engine: perps perpBreakevenFeePct
                  (#697), options optionBreakevenFeePct +
                  optionBreakevenTrigger (#728); changing those means changing
                  this sentence too */}
            {tpl.scope === 'option'
              ? t('tpsl-breakeven-note-option')
              : t('tpsl-breakeven-note-perp')}
          </div>
        )}
      </div>
      {totals ? (
        <div className='mt-1.5 flex flex-wrap items-baseline gap-x-3 border-border/60 border-t pt-1.5'>
          {/* The totals add only the **computable** levels (see pnl in
              previewTpslLegs): in a staged strategy, a level in trailing
              shape can't be computed and so isn't in the sum. This is
              deliberate — filling in a guessed number for the user would turn
              the total from "what you get if these trigger prices fill" into
              a prediction with no source */}
          {totals.tp !== undefined ? (
            <span className='text-muted-foreground'>
              {t('tpsl-take-profit-total')}{' '}
              <span className='font-mono text-up'>{totals.tpText}</span>
            </span>
          ) : null}
          {totals.sl !== undefined ? (
            <span className='text-muted-foreground'>
              {t('tpsl-stop-loss-total')}{' '}
              <span className='font-mono text-down'>{totals.slText}</span>
            </span>
          ) : null}
          <span className='ml-auto text-faint'>
            {t('tpsl-fees-not-included')}
          </span>
        </div>
      ) : null}
      <div className='mt-1 text-faint'>
        {/* This dictionary sentence ends with a {v0}: originally a slot for the
            ⓘ tooltip that held the notes; since the notes became always
            visible nothing goes there, so pass null to render it empty */}
        {tNodes('tpsl-trigger-prices-estimated-from-current-order', {
          v0: null,
        })}
      </div>
      {limitNote && <div className='mt-1 text-faint'>{limitNote}</div>}
      {slUncovered && (
        <div className='mt-1 text-warning leading-relaxed'>{slUncovered}</div>
      )}
      {roiNote && (
        <div className='mt-1 text-faint leading-relaxed'>{roiNote}</div>
      )}
      {decayWarn && (
        <div className='mt-1 text-warning leading-relaxed'>{decayWarn}</div>
      )}
    </div>
  );
}

/**
 * Per-level PnL → the two TP / SL totals. Formatting reuses the `fmtPnl` on
 * ctx (which holds each product's pricing definition), so without it the
 * whole block is omitted — the same switch as the per-level column.
 */
function legTotals(
  rows: TpslPreviewRow[],
  ctx: TpslPreviewCtx | TpslPerpPreviewCtx,
): { tp?: number; tpText?: string; sl?: number; slText?: string } | undefined {
  const fmt = ctx.fmtPnl;
  if (!fmt) return undefined;
  const sum = (kind: 'tp' | 'sl') => {
    const hit = rows.filter((r) => r.kind === kind && r.pnl);
    if (!hit.length) return undefined;
    return hit.reduce((acc, r) => acc + (r.pnl?.value ?? 0), 0);
  };
  const tp = sum('tp');
  const sl = sum('sl');
  if (tp === undefined && sl === undefined) return undefined;
  return {
    ...(tp !== undefined ? { tp, tpText: fmt(tp) } : {}),
    ...(sl !== undefined ? { sl, slText: fmt(sl) } : {}),
  };
}

/**
 * Shell of the "详情" (Details) Sheet: title + subtitle (strategy name) +
 * optional toolbar + detailed preview
 */
function DetailSheet({
  title,
  subtitle,
  toolbar,
  children,
  onClose,
}: {
  title: string;
  subtitle: string;
  toolbar?: ReactNode;
  children: ReactNode;
  onClose: () => void;
}) {
  return (
    <ModalSheet onClose={onClose} className='md:w-105'>
      <div className={MODAL_BODY}>
        <div className='pr-6 pb-1 font-medium text-sm'>{title}</div>
        <div className='pb-2 text-[11px] text-muted-foreground'>{subtitle}</div>
        {toolbar}
        <div className='mt-2.5'>{children}</div>
      </div>
    </ModalSheet>
  );
}

/**
 * The per-leg preview Sheet: all three order panels (perp / option novice /
 * option pro) hang it on the ⓘ in the strategy dropdown. The panel no longer
 * shows the preview permanently — in a narrow column the detailed version
 * wraps each leg onto three lines and pushes the order button off the first
 * screen; and this is a "glance to confirm after picking a strategy" thing,
 * for which one tap away is enough.
 *
 * The "挂止盈止损" (Attach TP/SL) dialog doesn't go through here: that dialog
 * is full-width itself, and the preview is laid out directly inside it.
 */
export function TpslTemplateDetailSheet(props: {
  option: TpslTemplateOption;
  ctx: TpslPreviewCtx | TpslPerpPreviewCtx;
  expiryTs?: number;
  /**
   * Defaults to "本单挂出的止盈止损（预览）" (TP/SL placed by this order
   * (preview))
   */
  title?: string;
  /**
   * Extra controls (perps use it for the open long / open short toggle)
   */
  toolbar?: ReactNode;
  onClose: () => void;
}) {
  return (
    <DetailSheet
      title={props.title ?? t('perp-orders-tp-sl-preview')}
      subtitle={props.option.name}
      toolbar={props.toolbar}
      onClose={props.onClose}
    >
      <TpslTemplateDetail
        option={props.option}
        ctx={props.ctx}
        {...(props.expiryTs !== undefined ? { expiryTs: props.expiryTs } : {})}
      />
    </DetailSheet>
  );
}
