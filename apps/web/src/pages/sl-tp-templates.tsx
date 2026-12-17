import type { TpslTemplate } from '@hoko/schemas';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { Hint } from '@/components/hint';
import { ModalSheet } from '@/components/modal-sheet';
import { PageBreadcrumb } from '@/components/page-breadcrumb';
import { TemplateFormV3Sheet } from '@/components/tpsl/template-form-v3-sheet';
import { t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { perpTemplateUnusableReason } from '@/lib/perp-orders';
import { describeTemplate, MODE_LABEL } from '@/lib/tpsl-summary';
import {
  sizingBasisNotice,
  slUncoveredNotice,
  useDeleteTpslTemplate,
  useSetDefaultTpslTemplate,
  useTpslTemplates,
} from '@/lib/tpsl-templates';

/**
 * TP/SL strategy management: list + create/edit Sheet (bottom sheet on
 * mobile / centered on desktop) + delete confirmation.
 *
 * There is only one form: the rule-list version `TemplateFormV3Sheet`. A v1
 * form (per-leg segmented controls for trigger type / trigger price source /
 * execution type) used to remain here, only for editing legacy strategies
 * that can't be upgraded into a rule list (PnL-ratio triggers, order
 * triggers, legs with different sources). On 2026-09-20 we decided to stop
 * maintaining it: two sets of controls for the same field inevitably drift
 * (the trigger price source ended up with three sets of names in three
 * places, Issue #298), and those shapes are ones the new form deliberately
 * doesn't offer. Legacy strategies that can't be upgraded open as an empty
 * form in the new one, for the user to refill (the top of the form explains
 * this).
 */

type FormScope = TpslTemplate['scope'];

const SCOPE_LABEL: Record<FormScope, string> = {
  option: t('shell-options'),
  perp: t('misc-perpetuals'),
};

/** Numbers are always font-mono */
function renderNums(text: string): ReactNode[] {
  return text.split(/([+-]?\d[\d.:/%]*)/g).map((part, i) =>
    /^[+-]?\d/.test(part) ? (
      <span
        // biome-ignore lint/suspicious/noArrayIndexKey: display-only fragments from a regex split; position is identity
        key={i}
        className='font-mono'
      >
        {part}
      </span>
    ) : (
      <span
        // biome-ignore lint/suspicious/noArrayIndexKey: display-only fragments from a regex split; position is identity
        key={i}
      >
        {part}
      </span>
    ),
  );
}

// ---------- Page ----------

export function SlTpTemplatesPage() {
  const { data: templates, isPending, isError, refetch } = useTpslTemplates();
  const setDefault = useSetDefaultTpslTemplate();
  const del = useDeleteTpslTemplate();

  /**
   * Rule-list form (shared by options and perps): null = closed;
   * {editing: null} = create; {editing: tpl} = edit. Both create and edit go
   * only through here (the v1 form is deleted, see the file header).
   */
  const [sheet, setSheet] = useState<{ editing: TpslTemplate | null } | null>(
    null,
  );
  const [pendingDelete, setPendingDelete] = useState<TpslTemplate | null>(null);

  const openEdit = (tpl: TpslTemplate) => setSheet({ editing: tpl });

  const confirmDelete = () => {
    if (!pendingDelete) return;
    del.mutate(pendingDelete.id, {
      onSuccess: () => setPendingDelete(null),
    });
  };

  return (
    <div className='mx-auto max-w-200 px-4 py-4 md:px-6 md:py-6'>
      {/* The parent isn't hard-coded to "设置" (Settings): the option order
          panel and the dashboard's beginner tasks also link here */}
      <PageBreadcrumb current={t('shell-manage-tp-sl-strategies')} />
      {/* Same as exchange-manage: on small screens the breadcrumb serves as
          the title, and the h1 is for screen readers only */}
      <div className='md:mb-6'>
        <h1 className='sr-only font-semibold text-[18px] md:not-sr-only'>
          {t('shell-manage-tp-sl-strategies')}
        </h1>
      </div>

      <div className='mb-3.5 flex items-center justify-between'>
        <span className='font-semibold text-[15px]'>
          {tNodes('tpsl-my-strategies-v0', {
            v0: templates && (
              <>
                {' '}
                (<span className='font-mono'>{templates.length}</span>)
              </>
            ),
          })}
        </span>
        <button
          type='button'
          onClick={() => setSheet({ editing: null })}
          className='flex pointer-coarse:min-h-8 items-center gap-1 rounded-md bg-primary px-3.5 py-1.75 font-bold text-[12px] text-primary-foreground hover:brightness-108'
        >
          {t('tpsl-new-strategy')}
        </button>
      </div>

      {isPending && (
        <div className='flex flex-col gap-2.5'>
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className='rounded-lg border border-input bg-card p-3.5'
            >
              <div className='h-3.5 w-32 animate-pulse rounded bg-secondary' />
              <div className='mt-2.5 h-3 w-64 animate-pulse rounded bg-secondary/60' />
            </div>
          ))}
        </div>
      )}

      {isError && (
        <div className='rounded-lg border border-input bg-card p-6 text-center'>
          <div className='text-[13px] text-muted-foreground'>
            {t('tpsl-failed-load-tp-sl-strategies')}
          </div>
          <button
            type='button'
            onClick={() => void refetch()}
            className='mt-3 rounded-md border border-input px-4 py-1.75 text-[12px] hover:border-primary'
          >
            {t('shell-retry')}
          </button>
        </div>
      )}

      {templates && templates.length === 0 && (
        <div className='rounded-lg border border-input bg-card p-8 text-center'>
          <div className='font-semibold text-[13px]'>
            {t('tpsl-no-tp-sl-strategies-yet')}
          </div>
          <div className='mt-1.5 text-[12px] text-muted-foreground'>
            {t('tpsl-break-even-stops-staged-tp-sl')}
          </div>
          <button
            type='button'
            onClick={() => setSheet({ editing: null })}
            className='mt-4 inline-flex items-center gap-1 rounded-md bg-primary px-4 py-2 font-bold text-[12px] text-primary-foreground hover:brightness-108'
          >
            {t('tpsl-create-first-strategy')}
          </button>
        </div>
      )}

      {templates && templates.length > 0 && (
        <div className='flex flex-col gap-2.5'>
          {templates.map((tpl) => (
            <div
              key={tpl.id}
              // grid rather than flex, so that **the same DOM** rearranges
              // across the two breakpoints: one column on small screens (name
              // → description → actions, with order moving actions to the last
              // row), two columns on wide screens (name | actions, description
              // spanning the full row). With flex the action group would have
              // to be duplicated with each copy hidden, and the same button
              // would appear twice on the page.
              className={`grid gap-2 rounded-lg border p-3.5 transition-colors md:grid-cols-[minmax(0,1fr)_auto] md:items-center ${
                tpl.isDefault
                  ? 'border-primary bg-accent text-accent-foreground'
                  : 'border-input bg-card hover:border-primary'
              }`}
            >
              {/* Name and status tags. Wrapping is allowed: a row of English
                  tags is much wider than Chinese, and a slightly longer
                  strategy name would push the whole page into 1px of
                  horizontal scrolling */}
              <div className='flex min-w-0 flex-wrap items-center gap-2'>
                <span className='min-w-0 break-all font-bold text-[13px]'>
                  {renderNums(tpl.name)}
                </span>
                {tpl.isDefault ? (
                  <span className='shrink-0 rounded bg-primary px-1.75 py-0.5 font-bold text-[10px] text-primary-foreground'>
                    {t('tpsl-default')}
                  </span>
                ) : null}
                <span className='shrink-0 rounded bg-secondary px-1.75 py-0.5 text-[10px] text-muted-foreground'>
                  {SCOPE_LABEL[tpl.scope]}
                </span>
                {tpl.rules && (
                  // Rule-list format: ones that can be lowered to an execution
                  // shape place orders as usual; ones that can't (ROE basis,
                  // spread pullback, mixed same-side rules…) state the reason
                  // on the card, so the user doesn't first discover it's
                  // grayed out in the order panel
                  <Hint
                    text={
                      perpTemplateUnusableReason(tpl) ??
                      // SL side totaling < 100 can be ordered, but the card
                      // must note that the remaining position has no SL line
                      slUncoveredNotice(tpl) ??
                      // ROE basis is converted at the order's leverage (#924)
                      sizingBasisNotice(tpl) ??
                      t('tpsl-rule-list-format-each-rule-has')
                    }
                  >
                    <span
                      className={`shrink-0 rounded px-1.75 py-0.5 text-[10px] ${
                        perpTemplateUnusableReason(tpl)
                          ? 'bg-warning/15 text-warning'
                          : 'bg-secondary text-muted-foreground'
                      }`}
                    >
                      {perpTemplateUnusableReason(tpl)
                        ? t('tpsl-rule-list-not-orderable-yet')
                        : t('tpsl-rule-list')}
                    </span>
                  </Hint>
                )}
                <span className='hidden font-mono text-[10px] text-faint md:inline'>
                  v{tpl.version}
                </span>
              </div>
              {/* Action group: on small screens it sits at the very bottom of
                  the card on its own row; on wide screens it returns to the
                  right of the title row.
                  This is the card's last row, so any extra height piles up as
                  blank space at the bottom, asymmetric against the top's 14px
                  padding; hence two tap-target schemes for the two kinds of
                  buttons: "设为默认" (Set as default) has a border and visible
                  height, so it simply gets 32px; "编辑/删除" (Edit/Delete) are
                  plain text and use tap-area instead — a pseudo-element
                  stretches the clickable area to 44px without taking height,
                  so the default strategy's card (which has only these two at
                  the bottom) also aligns with the top.
                  The cost is that on touch screens these two need 20px between
                  them: each pseudo-element extends out to 44px wide, and with
                  too little gap they overlap, with the later "删除" (Delete)
                  on top — aiming slightly right of "编辑" (Edit) would open the
                  delete confirmation */}
              <div className='order-last flex items-center gap-2 pointer-coarse:gap-5 md:order-none md:justify-end'>
                {tpl.isDefault ? null : (
                  <button
                    type='button'
                    disabled={setDefault.isPending}
                    onClick={() => setDefault.mutate(tpl.id)}
                    // A primary-colored border (same color as "编辑" (Edit)):
                    // the category tags are also small bg-secondary rounded
                    // blocks, so without a border you can't tell this one is
                    // clickable
                    className='pointer-coarse:min-h-8 shrink-0 rounded border border-primary bg-secondary px-1.75 py-0.5 text-[10px] text-muted-foreground hover:brightness-108 disabled:opacity-50'
                  >
                    {t('tpsl-set-default')}
                  </button>
                )}
                <button
                  type='button'
                  onClick={() => openEdit(tpl)}
                  className='tap-area ml-auto shrink-0 text-[12px] text-primary hover:brightness-108'
                >
                  {t('tpsl-edit')}
                </button>
                <button
                  type='button'
                  onClick={() => setPendingDelete(tpl)}
                  className='tap-area shrink-0 text-[12px] text-faint hover:text-destructive'
                >
                  {t('tpsl-delete')}
                </button>
              </div>
              <div className='text-[11px] text-muted-foreground md:col-span-2'>
                {renderNums(
                  // Applicable mode was removed (always shared); only legacy
                  // restricted strategies still show a note
                  tpl.mode === 'all'
                    ? describeTemplate(tpl)
                    : `${describeTemplate(tpl)} · ${MODE_LABEL[tpl.mode]}`,
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {setDefault.isError && (
        <div className='mt-2.5 text-[12px] text-destructive'>
          {setDefault.error.message}
        </div>
      )}

      <div className='mt-4 text-[11px] text-faint'>
        {/* "临时覆盖参数" (Temporary parameter override) is still not
            implemented in either order panel (it needs a rule snapshot in the
            order request and solving order attribution), so don't promise it
            here — the option panel offers per-leg parameters and a trigger
            price preview (audit A9) */}
        {t('tpsl-once-saved-strategy-can-picked-straight')}
      </div>

      {sheet && (
        <TemplateFormV3Sheet
          editing={sheet.editing}
          onClose={() => setSheet(null)}
        />
      )}

      {pendingDelete && (
        <ModalSheet
          onClose={() => {
            // Closing isn't allowed while the delete request is in flight, so
            // the user doesn't think it was canceled
            if (!del.isPending) {
              setPendingDelete(null);
              del.reset();
            }
          }}
          closable={!del.isPending}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {tNodes('tpsl-delete-v0', { v0: pendingDelete.name })}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {tNodes('tpsl-order-panel-stops-offering-tp-sl', {
                v0:
                  pendingDelete.isDefault &&
                  t('tpsl-currently-default-strategy-after-deleting-there'),
              })}
            </div>
            {del.isError && (
              <div className='text-[12px] text-destructive'>
                {del.error.message}
              </div>
            )}
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => {
                  setPendingDelete(null);
                  del.reset();
                }}
                disabled={del.isPending}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
              >
                {t('order-cancel')}
              </button>
              <button
                type='button'
                disabled={del.isPending}
                onClick={() => confirmDelete()}
                className='flex-1 rounded-lg bg-destructive py-2.5 font-bold text-destructive-foreground text-sm hover:brightness-110 disabled:opacity-60'
              >
                {del.isPending ? t('tpsl-deleting') : t('tpsl-delete-confirm')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}
    </div>
  );
}
