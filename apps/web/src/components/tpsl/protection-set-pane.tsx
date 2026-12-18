import type { ProtectionReceiptItem } from '@hoko/schemas';
import { Button, Checkbox, cn, Switch } from '@hoko/ui';
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useId,
  useState,
} from 'react';
import { DisabledHint, Hint } from '@/components/hint';
import {
  MODAL_BODY,
  MODAL_FOOT,
  MODAL_SCROLL,
  ModalSheet,
} from '@/components/modal-sheet';
import { BackstopPreviewNote } from '@/components/tpsl/breakeven-backstop';
import { PositionTpslEditor } from '@/components/tpsl/position-tpsl-editor';
import type {
  RuleCarrier,
  RuleLocks,
} from '@/components/tpsl/position-tpsl-rule-card';
import { t } from '@/i18n';
import { useNeedsConfirm } from '@/lib/confirm-prefs';
import {
  type PreviewItem,
  type ProtectionPreview,
  previewChangeCount,
} from '@/lib/perp-protection-set';
import type { PositionRuleDraft } from '@/lib/position-tpsl-rules';
import { fmtPrice } from '@/lib/price-format';

/**
 * The market-neutral core of a position's **protection set editor**
 * (#958 for perps, #1492 phase 5 for options): one list of the position's
 * TP / SL legs, edited as a whole and submitted as one request that makes
 * the list reality.
 *
 * Why a core with an adapter rather than an option copy of the perp pane:
 * the parts that make the editor safe — seed once and freeze the CAS
 * baseline, reseed only after a 409 / partial failure, a fresh idempotency
 * key per confirm and never an automatic retry, the change preview, the
 * per-item receipt, breakeven auto-untick — are the same for both markets,
 * and two copies would drift the first time one of them is fixed. What
 * differs (how legs are read and seeded, carriers, field locks, trigger
 * sources, price / size grids, the request shape, refusal texts, the
 * mutation) is what the adapter supplies.
 *
 * Layout (#994): this renders the dialog's **scroll area + fixed footer**;
 * the header is placed by the shell in `MODAL_HEAD` — however long the
 * list, the header and "取消 / 确认" (Cancel / Confirm) never scroll away.
 * "确认" (Confirm) opens a "将要做的变更" (Changes to be made) layer for a
 * second confirmation (`ConfirmChangesSheet`).
 */

/** What every existing leg the editor seeds carries */
export interface ProtectionExistingBase {
  side: 'tp' | 'sl';
  /**
   * Draft at seeding time (comparison baseline; stored apart from the edited
   * one)
   */
  seed: PositionRuleDraft;
}

/** The editor's current state, as the adapter's judgments read it */
export interface ProtectionSetState<E extends ProtectionExistingBase> {
  drafts: readonly PositionRuleDraft[];
  existing: Readonly<Record<string, E>>;
  /** Existing legs the user deleted (= to be canceled) */
  removed: readonly string[];
  breakeven: boolean;
  /**
   * The breakeven ladder (#2232), as the submit carries it: only with
   * `breakeven` and only where the drafts can climb. Absent = the market's
   * editor doesn't offer it (options)
   */
  ladder?: boolean;
}

/** The per-item receipt both endpoints answer with */
export interface ProtectionSetReceiptLike {
  ok: boolean;
  items: ProtectionReceiptItem[];
}

type EditorProps = ComponentProps<typeof PositionTpslEditor>;

export interface ProtectionSetAdapter<E extends ProtectionExistingBase, Req> {
  /** The read sources the seed needs have arrived */
  ready: boolean;
  /** Reading them failed (the loading line says so instead of spinning) */
  loadError: boolean;
  /** The loading line's text when `loadError` */
  loadErrorText: string;
  /**
   * Seed from the current read. `undefined` = the read is incomplete; the
   * adapter has asked for another round and the core tries again on the
   * next render (opening with a partial draft would submit it as the
   * target).
   */
  seed: () =>
    | {
        drafts: PositionRuleDraft[];
        existing: Record<string, E>;
        breakeven: boolean;
        ladder?: boolean;
      }
    | undefined;
  /**
   * A change applied to the **first** seeding only (chart drags / splits);
   * reseeds after 409 / partial failure follow the current state
   */
  firstSeed?:
    | ((s: { drafts: PositionRuleDraft[]; existing: Record<string, E> }) => {
        drafts: PositionRuleDraft[];
        removed: string[];
      })
    | undefined;
  /** Refetch the read sources before a reseed */
  reload: () => Promise<void>;
  /**
   * The existing leg removed together with `id` (Bitget's order-attached
   * pair, #970): deleting one asks first
   */
  partnerOf?:
    | ((existing: Record<string, E>, id: string) => string | undefined)
    | undefined;
  carrierOf: (r: PositionRuleDraft, st: ProtectionSetState<E>) => RuleCarrier;
  locksOf: (r: PositionRuleDraft, st: ProtectionSetState<E>) => RuleLocks;
  noteOf: (r: PositionRuleDraft, st: ProtectionSetState<E>) => ReactNode;
  preview: (st: ProtectionSetState<E>) => ProtectionPreview;
  /** The footnote of the change preview (undefined = none) */
  previewNote: (
    preview: ProtectionPreview,
    st: ProtectionSetState<E>,
  ) => string | undefined;
  /**
   * Why the changed set can't be submitted yet (incomplete, wrong side, a
   * shape the server refuses), or undefined. Asked only when something
   * changed
   */
  problem: (st: ProtectionSetState<E>) => string | undefined;
  /** Why breakeven can't be ticked right now (undefined = it can) */
  breakevenReason: (drafts: readonly PositionRuleDraft[]) => string | undefined;
  /**
   * The breakeven ladder (#2232): why it can't be switched on (undefined =
   * it can). Absent = this editor doesn't offer the ladder (options)
   */
  ladderReason?: (drafts: readonly PositionRuleDraft[]) => string | undefined;
  /** Will the set get a breakeven backstop (#1488) */
  backstopPlanned: (
    drafts: readonly PositionRuleDraft[],
    breakeven: boolean,
  ) => boolean;
  request: (st: ProtectionSetState<E>, idempotencyKey: string) => Req;
  /** Prefix of the per-confirm idempotency key */
  idempotencyPrefix: string;
  submit: {
    mutate: (
      req: Req,
      cb: {
        onSuccess: (r: ProtectionSetReceiptLike) => void;
        onError: (e: Error) => void;
      },
    ) => void;
    isPending: boolean;
  };
  /** 409 `protection_stale`: say so in place and reseed */
  isStale: (e: Error) => boolean;
  /**
   * A failed receipt item → its line (error code text; an outcome-unknown
   * item must not read as "rejected")
   */
  itemText: (i: ProtectionReceiptItem) => string;
  /**
   * Everything PositionTpslEditor takes besides the list and callbacks (a
   * function of the state: per-rule ctx can depend on the seeded legs)
   */
  editor: (
    st: ProtectionSetState<E>,
  ) => Omit<
    EditorProps,
    'rules' | 'onChange' | 'carrierOf' | 'locksOf' | 'noteOf'
  >;
  /**
   * Market rules applied to every edit before it lands (e.g. option trailing
   * legs execute at market only)
   */
  normalize?: ((next: PositionRuleDraft[]) => PositionRuleDraft[]) | undefined;
  /** Lines above the list (unreadable carriers, detach notices) */
  header?: ((st: ProtectionSetState<E>) => ReactNode) | undefined;
  /** Tick for printing prices in the preview / pair confirm */
  tick: string | undefined;
}

export function ProtectionSetPane<E extends ProtectionExistingBase, Req>({
  adapter: a,
  onClose,
  below,
  onApplied,
}: {
  adapter: ProtectionSetAdapter<E, Req>;
  onClose: () => void;
  /** Extra content after the list, still inside the scroll area */
  below?: ReactNode;
  /** Whole submit accepted (`r.ok`), before onClose; `req` is what was sent */
  onApplied?: ((req: Req) => void) | undefined;
}) {
  const submit = a.submit;
  /**
   * Reseed after the current state changed (409 / partial failure): first
   * refresh the read sources, then reseed from the refreshed data —
   * reseeding from a stale row would treat just-placed legs as
   * "nonexistent".
   */
  const reload = async () => {
    await a.reload();
    setReseedWanted(true);
  };

  /**
   * The draft is frozen at seeding (it's also the CAS baseline; same basis
   * as the amend dialog's seedTarget): a draft that follows polling would
   * submit changes made elsewhere as if they were the user's own input.
   * Reseed only in two cases: the first time the read is complete; after
   * submit when the server returns 409 / partial failure (the current state
   * changed).
   */
  const [seed, setSeed] = useState<
    | {
        drafts: PositionRuleDraft[];
        existing: Record<string, E>;
        breakeven: boolean;
        ladder?: boolean;
      }
    | undefined
  >(undefined);
  const [drafts, setDrafts] = useState<PositionRuleDraft[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const [breakeven, setBreakeven] = useState(false);
  const [ladder, setLadder] = useState(false);
  /**
   * The "将要做的变更" (Changes to be made) confirm layer is open (footer
   * "确认" (Confirm) clicked, not yet confirmed a second time)
   */
  const [confirming, setConfirming] = useState(false);
  const [receipt, setReceipt] = useState<ProtectionSetReceiptLike>();
  const [stale, setStale] = useState(false);
  const [reseedWanted, setReseedWanted] = useState(true);
  /**
   * `firstSeed` applies only to the first seeding: reseeds after 409 /
   * partial failure follow the current state; the user has already seen and
   * submitted it
   */
  const [firstPending, setFirstPending] = useState(a.firstSeed !== undefined);
  /**
   * One of an existing pair was deleted and the other remains: wait for the
   * user to confirm removing both together (#970)
   */
  const [pairConfirm, setPairConfirm] = useState<{
    next: PositionRuleDraft[];
    gone: string[];
    partner: PositionRuleDraft;
  }>();

  // The adapter is rebuilt every render (it closes over live query data), so
  // this runs each render while a reseed is wanted — the same cadence the
  // perp pane always had (its deps included a per-render position ctx)
  useEffect(() => {
    if (!reseedWanted || !a.ready) return;
    const s = a.seed();
    if (!s) return;
    setSeed(s);
    const first =
      firstPending && a.firstSeed
        ? a.firstSeed(s)
        : { drafts: s.drafts, removed: [] };
    setDrafts(first.drafts);
    setFirstPending(false);
    setRemoved(first.removed);
    setBreakeven(s.breakeven);
    setLadder(s.ladder === true);
    setReseedWanted(false);
  }, [reseedWanted, a, firstPending]);

  const existing: Record<string, E> = seed?.existing ?? {};
  /**
   * Why breakeven can't be ticked right now. It only **masks** the tick
   * (#1539 re-review B), it doesn't clear it: a set with no stop in it can't
   * carry breakeven, but the user's choice comes back as soon as a stop is
   * added. Clearing it (as before) made "the user's own stop filled, its
   * backstop still guards the rest, the user adds a new stop" submit
   * breakeven off — and the server rightly read that as "breakeven switched
   * off" and cancelled the armed backstop.
   */
  const breakevenReason = a.breakevenReason(drafts);
  const breakevenOn = breakeven && !breakevenReason;
  // Masked like breakeven: the user's switch stays, the set carries it only
  // while the drafts can climb
  const ladderReason = a.ladderReason?.(drafts);
  const ladderOn = breakevenOn && ladder && !ladderReason;
  const st: ProtectionSetState<E> = {
    drafts,
    existing,
    removed,
    breakeven: breakevenOn,
    ...(a.ladderReason ? { ladder: ladderOn } : {}),
  };

  const apply = (next: PositionRuleDraft[], gone: readonly string[]) => {
    if (gone.length) setRemoved((r) => [...r, ...gone]);
    setDrafts(next);
  };
  /**
   * Existing legs deleted in the editor = to be canceled; a deleted new
   * draft is simply gone. A leg with a partner (Bitget's order-attached
   * pair) asks first: confirm → both go into the cancel list; cancel → the
   * list is unchanged.
   */
  const onChange = (edited: PositionRuleDraft[]) => {
    const next = a.normalize ? a.normalize(edited) : edited;
    const ids = new Set(next.map((d) => d.id));
    const gone = drafts
      .filter((d) => !ids.has(d.id) && existing[d.id])
      .map((d) => d.id);
    for (const id of gone) {
      const pid = a.partnerOf?.(existing, id);
      const partner = pid ? next.find((d) => d.id === pid) : undefined;
      if (partner) {
        setPairConfirm({ next, gone, partner });
        return;
      }
    }
    apply(next, gone);
  };

  const preview = a.preview(st);
  // One per preview line (#1595). The tick compared as the submit would send
  // it: a seeded tick masked by a set without a stop is no change
  const seedBreakeven =
    seed?.breakeven === true && !a.breakevenReason(seed.drafts);
  const changeCount = previewChangeCount(
    preview,
    seed !== undefined &&
      (breakevenOn !== seedBreakeven ||
        // #2232: switching the ladder alone is a change to submit
        (a.ladderReason !== undefined &&
          ladderOn !==
            (seedBreakeven &&
              seed.ladder === true &&
              !a.ladderReason(seed.drafts)))),
  );
  const blockedReason =
    changeCount === 0 ? t('perp-nothing-changed') : a.problem(st);

  const doSubmit = () => {
    if (!seed || submit.isPending || blockedReason) return;
    const req = a.request(
      st,
      // A new key per confirm: retries don't converge via the key but via the
      // server's CAS against the current state (replaying an old key returns
      // the previous ack and wouldn't redo the failed items)
      `${a.idempotencyPrefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    );
    setStale(false);
    submit.mutate(req, {
      onSuccess: (r) => {
        setReceipt(r);
        if (r.ok) {
          onApplied?.(req);
          onClose();
          return;
        }
        // Partial failure: close the confirm layer and return to the main
        // screen to view per-row acks
        setConfirming(false);
        void reload();
      },
      onError: (e) => {
        setConfirming(false);
        if (a.isStale(e)) {
          setStale(true);
          void reload();
        }
      },
    });
  };

  /**
   * With "保护集预览变更" (Preview protection set changes) turned off in
   * settings (#1039), a click submits immediately via the same doSubmit. But
   * if this batch **cancels a stop-loss**, the list still pops: SL cancels
   * can't skip it (the position may be naked afterwards), even with just one
   * in a batch submit
   */
  const confirmPreview = useNeedsConfirm('protection-preview');
  // A backstop the submit cancels is a stop too (#1539 re-review): the
  // position may be left without one
  const cancelsStopLoss =
    preview.canceled.some((i) => i.side === 'sl') ||
    preview.backstop?.action === 'canceled';
  const onConfirmClick = () => {
    if (confirmPreview || cancelsStopLoss) setConfirming(true);
    else doSubmit();
  };

  // The shadcn Checkbox is a Radix button, not an input: the label names it
  // by id (clicking the text still toggles it)
  const breakevenId = useId();

  if (!seed) {
    return (
      <>
        <div className={cn(MODAL_SCROLL, 'pb-3')}>
          <div className='rounded-md border border-input p-4 text-center text-[12px] text-muted-foreground'>
            {a.loadError ? a.loadErrorText : t('tpsl-loading')}
          </div>
          {below}
        </div>
        <div className={MODAL_FOOT}>
          <Button
            type='button'
            variant='outline'
            onClick={onClose}
            className='h-auto w-full rounded-lg py-2.5 text-muted-foreground'
          >
            {t('order-cancel')}
          </Button>
        </div>
      </>
    );
  }

  return (
    <>
      <div className={cn(MODAL_SCROLL, 'pb-3')}>
        {a.header?.(st)}
        {stale ? (
          <div className='mb-3 rounded-md border border-warning/40 p-3 text-[11px] text-warning leading-relaxed'>
            {t('tpsl-protection-changed-elsewhere-reloaded')}
          </div>
        ) : null}

        <PositionTpslEditor
          {...a.editor(st)}
          rules={drafts}
          carrierOf={(r) => a.carrierOf(r, st)}
          locksOf={(r) => a.locksOf(r, st)}
          noteOf={(r) => a.noteOf(r, st)}
          onChange={onChange}
        />

        <label
          htmlFor={breakevenId}
          className={cn(
            'mt-3 flex gap-2 text-[11px] leading-relaxed',
            breakevenReason
              ? 'cursor-not-allowed text-faint'
              : 'cursor-pointer text-muted-foreground',
          )}
        >
          <Checkbox
            id={breakevenId}
            className='mt-0.5'
            // Blocked = the user's choice shown, greyed: a set that can't
            // carry breakeven right now hasn't switched it off (#1539)
            checked={breakeven}
            disabled={Boolean(breakevenReason)}
            onCheckedChange={(v) => setBreakeven(v === true)}
          />
          <span>
            {breakevenReason ? (
              <Hint text={breakevenReason}>{t('tpsl-breakeven-after-tp')}</Hint>
            ) : (
              t('tpsl-breakeven-after-tp')
            )}
            <span className='block text-[10px] text-faint'>
              {breakevenReason ?? t('tpsl-breakeven-after-tp-desc')}
            </span>
          </span>
        </label>
        {a.ladderReason && breakevenOn ? (
          <LadderRow on={ladder} reason={ladderReason} onChange={setLadder} />
        ) : null}
        {/* #1488: the stops don't cover the whole position, so breakeven
            also adds a backstop for the rest. A second description line of
            the checkbox above (#1541): indented by the box (size-4) + gap-2
            = pl-6 and set like its first line (text-[10px]); the per-order
            dialog's pl-5.5 is for its smaller size-3.5 box */}
        {!breakevenReason && a.backstopPlanned(drafts, breakevenOn) ? (
          <BackstopPreviewNote
            className='mt-1 pl-6 text-[10px]'
            noStop={!drafts.some((d) => d.side === 'sl')}
          />
        ) : null}

        {pairConfirm ? (
          <AttachedPairConfirm
            partner={pairConfirm.partner}
            tick={a.tick}
            onCancel={() => setPairConfirm(undefined)}
            onConfirm={() => {
              const { next, gone, partner } = pairConfirm;
              setPairConfirm(undefined);
              apply(
                next.filter((d) => d.id !== partner.id),
                [...gone, partner.id],
              );
            }}
          />
        ) : null}

        {receipt && !receipt.ok ? (
          <ReceiptList
            receipt={receipt}
            itemText={a.itemText}
            drafts={drafts}
          />
        ) : null}
        {below}
      </div>

      <div className={MODAL_FOOT}>
        <div className='flex gap-2.5'>
          <Button
            type='button'
            variant='outline'
            onClick={onClose}
            disabled={submit.isPending}
            className='h-auto basis-24 rounded-lg py-2.5 text-muted-foreground'
          >
            {t('order-cancel')}
          </Button>
          <DisabledHint className='flex flex-1' text={blockedReason}>
            <Button
              type='button'
              onClick={onConfirmClick}
              disabled={submit.isPending || Boolean(blockedReason)}
              className='h-auto flex-1 rounded-lg py-2.5 font-bold'
            >
              {submit.isPending
                ? t('tpsl-placing')
                : t('tpsl-confirm-changes-count', { count: changeCount })}
            </Button>
          </DisabledHint>
        </div>
      </div>

      {confirming ? (
        <ConfirmChangesSheet
          preview={preview}
          note={a.previewNote(preview, st)}
          tick={a.tick}
          pending={submit.isPending}
          onBack={() => setConfirming(false)}
          onConfirm={doSubmit}
        />
      ) : null}
    </>
  );
}

/**
 * The "将要做的变更" (Changes to be made) confirm layer (#994): pops on the
 * footer "确认" (Confirm), lists keep / amend / cancel / new / migrate, and
 * submits only after a second confirmation. While submitting the button is
 * disabled and ✕ isn't clickable (no leaving while the outcome is
 * undecided).
 */
function ConfirmChangesSheet({
  preview,
  note,
  tick,
  pending,
  onBack,
  onConfirm,
}: {
  preview: ProtectionPreview;
  note: string | undefined;
  tick: string | undefined;
  pending: boolean;
  onBack: () => void;
  onConfirm: () => void;
}) {
  return (
    <ModalSheet onClose={onBack} closable={!pending} className='md:w-105'>
      <div className={MODAL_BODY}>
        <div className='mb-2 font-semibold text-sm'>
          {t('tpsl-preview-title')}
        </div>
        <PreviewList preview={preview} note={note} tick={tick} />
        <div className='mt-3 flex gap-2.5'>
          <Button
            type='button'
            variant='outline'
            onClick={onBack}
            disabled={pending}
            className='h-auto basis-24 rounded-lg py-2.5 text-muted-foreground'
          >
            {t('tpsl-back-to-edit')}
          </Button>
          <Button
            type='button'
            onClick={onConfirm}
            disabled={pending}
            className='h-auto flex-1 rounded-lg py-2.5 font-bold'
          >
            {pending ? t('tpsl-placing') : t('tpsl-confirm-changes')}
          </Button>
        </div>
      </div>
    </ModalSheet>
  );
}

const sideLabel = (side: 'tp' | 'sl') =>
  side === 'tp' ? t('perp-take-profit') : t('perp-stop-loss');
const carrierLabel = (c: RuleCarrier | undefined) =>
  c === 'exchange'
    ? t('tpsl-exchange')
    : c === 'plan'
      ? t('order-trigger-order')
      : t('perp-hoko-monitored');

/**
 * Preview of changes in five categories: keep / amend / cancel / new /
 * **migrate**. Migrations are spelled out one by one, e.g.
 * "止损 68 000：交易所 → Hoko 监控（先挂新再撤旧）" (SL 68 000: exchange → Hoko
 * monitoring (place new, then cancel old)) — an SL the user never touched
 * will be switched to another carrier, and that must be said before
 * submit.
 */
function PreviewList({
  preview,
  note,
  tick,
}: {
  preview: ProtectionPreview;
  note: string | undefined;
  tick: string | undefined;
}) {
  // #1511: a stop held at the breakeven floor says which line will fire
  const line = (i: PreviewItem) =>
    `${sideLabel(i.side)}${i.kind === 'trailing' ? `（${t('tpsl-trailing')}）` : ''} ${
      i.kind === 'trailing' ? i.price : fmtPrice(i.price, tick)
    }${
      i.effective
        ? t('tpsl-breakeven-floor-in-effect-v0', {
            v0: fmtPrice(i.effective, tick),
          })
        : ''
    }`;
  // #1580 / #1595: a stop whose breakeven the submit switches says so,
  // whether it is amended in place or migrated to another carrier
  // The ladder flip (#2232) the same way, after the breakeven one
  const withBreakeven = (i: PreviewItem, text: string) =>
    [
      text,
      ...(i.breakevenTo === undefined
        ? []
        : [
            t(
              i.breakevenTo
                ? 'tpsl-preview-breakeven-off-to-on'
                : 'tpsl-preview-breakeven-on-to-off',
            ),
          ]),
      ...(i.ladderTo === undefined
        ? []
        : [
            t(
              i.ladderTo
                ? 'tpsl-preview-ladder-off-to-on'
                : 'tpsl-preview-ladder-on-to-off',
            ),
          ]),
    ].join(' · ');
  const groups: [string, PreviewItem[], (i: PreviewItem) => string][] = [
    [
      t('tpsl-preview-migrated'),
      preview.migrated,
      (i) =>
        withBreakeven(
          i,
          t('tpsl-preview-migrate-line', {
            leg: line(i),
            from: carrierLabel(i.from),
            to: carrierLabel(i.to),
          }),
        ),
    ],
    [
      t('tpsl-preview-placed'),
      preview.placed,
      (i) => `${line(i)} · ${carrierLabel(i.to)}`,
    ],
    [
      t('tpsl-preview-amended'),
      preview.amended,
      (i) => withBreakeven(i, line(i)),
    ],
    [
      t('tpsl-preview-canceled'),
      preview.canceled,
      (i) =>
        i.sameOrder
          ? `${line(i)} · ${t('tpsl-preview-same-attached-order')}`
          : line(i),
    ],
    [t('tpsl-preview-kept'), preview.kept, line],
  ];
  return (
    <div className='rounded-md border border-input p-3 text-[11px] leading-relaxed'>
      {groups.map(([title, items, fmt]) =>
        items.length ? (
          <div key={title} className='mt-1'>
            <span className='text-muted-foreground'>
              {title} {items.length}
            </span>
            {items.map((i) => (
              <div key={i.id} className='pl-2 font-mono text-[10.5px]'>
                {fmt(i)}
              </div>
            ))}
          </div>
        ) : null,
      )}
      {preview.backstop ? (
        <div
          className={cn(
            'mt-1',
            preview.backstop.action === 'canceled'
              ? 'text-down'
              : 'text-muted-foreground',
          )}
        >
          {backstopLine(preview.backstop, tick)}
        </div>
      ) : null}
      {preview.breakevenLine ? (
        <div
          className={cn(
            'mt-1',
            preview.breakevenLine.action !== 'held'
              ? 'text-down'
              : 'text-warning',
          )}
        >
          {preview.breakevenLine.action === 'refused'
            ? t('tpsl-preview-breakeven-line-refused', {
                line: fmtPrice(preview.breakevenLine.line, tick),
              })
            : preview.breakevenLine.action === 'floorCrossed'
              ? t('tpsl-preview-breakeven-floor-crossed', {
                  held: fmtPrice(preview.breakevenLine.held, tick),
                })
              : t('tpsl-preview-breakeven-line-held', {
                  line: fmtPrice(preview.breakevenLine.line, tick),
                  held: fmtPrice(preview.breakevenLine.held, tick),
                })}
        </div>
      ) : null}
      {note ? (
        <div className='mt-1.5 text-[10px] text-faint'>{note}</div>
      ) : null}
    </div>
  );
}

/** The backstop's line in the preview (#1539 re-review, #1580) */
function backstopLine(
  b: NonNullable<ProtectionPreview['backstop']>,
  tick: string | undefined,
): string {
  if (b.action === 'canceled') return t('tpsl-preview-backstop-canceled');
  if (b.action === 'placed') {
    return t(
      b.armsNow
        ? 'tpsl-preview-backstop-placed-now'
        : 'tpsl-preview-backstop-placed-dormant',
    );
  }
  return b.armedAt
    ? t('tpsl-preview-backstop-kept-v0', { v0: fmtPrice(b.armedAt, tick) })
    : t('tpsl-preview-backstop-kept-dormant');
}

/**
 * Second confirmation when deleting one of Bitget's order-attached pair
 * (#970). Same basis as the per-row cancel confirm for placed protection:
 * state the consequence (the other leg goes too, leaving that side of the
 * position without exchange-side protection), with only two exits.
 */
function AttachedPairConfirm({
  partner,
  tick,
  onCancel,
  onConfirm,
}: {
  partner: PositionRuleDraft;
  tick: string | undefined;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const other = `${sideLabel(partner.side)} ${
    partner.kind === 'trailing' ? partner.cb : fmtPrice(partner.trigger, tick)
  }`;
  return (
    <ModalSheet onClose={onCancel} className='md:w-105'>
      <div className={MODAL_BODY}>
        <div className='mb-2 font-semibold text-sm'>
          {t('tpsl-attached-pair-confirm-title')}
        </div>
        <div className='rounded-md border border-destructive/60 bg-destructive/5 p-3 text-[11px] leading-relaxed'>
          {t('tpsl-attached-pair-confirm-body', { other })}
        </div>
        <div className='mt-3 flex gap-2'>
          <Button
            type='button'
            variant='outline'
            onClick={onCancel}
            className='tap-h h-auto flex-1 text-[11px]'
          >
            {t('order-cancel')}
          </Button>
          <Button
            type='button'
            variant='destructive'
            onClick={onConfirm}
            className='tap-h h-auto flex-1 text-[11px]'
          >
            {t('tpsl-attached-pair-remove-both')}
          </Button>
        </div>
      </div>
    </ModalSheet>
  );
}

/**
 * Per-row acks on partial failure: failed items show their reason in place,
 * successful ones collapse into a count
 */
function ReceiptList({
  receipt,
  itemText,
  drafts,
}: {
  receipt: ProtectionSetReceiptLike;
  itemText: (i: ProtectionReceiptItem) => string;
  drafts: readonly PositionRuleDraft[];
}) {
  const failed = receipt.items.filter((i) => !i.ok);
  const sideOf = (i: ProtectionReceiptItem) =>
    drafts.find((d) => d.id === i.ref)?.side;
  return (
    <div className='mt-3 rounded-md border border-warning/40 p-3 text-[11px] leading-relaxed'>
      <div className='text-warning'>
        {t('tpsl-protection-partly-applied', {
          done: receipt.items.length - failed.length,
          failed: failed.length,
        })}
      </div>
      {failed.map((i) => {
        const side = sideOf(i);
        return (
          <div key={i.ref} className='mt-1 text-warning'>
            {side ? `${sideLabel(side)} · ` : ''}
            {itemText(i)}
          </div>
        );
      })}
    </div>
  );
}

/**
 * The breakeven ladder switch (#2232) under the breakeven box, indented as
 * its second line (box size-4 + gap-2 = pl-6). The reason shows inline when
 * it can't climb — touch has no hover — and a switch already on stays on,
 * masked, like the breakeven tick (#1539).
 */
function LadderRow(props: {
  on: boolean;
  reason: string | undefined;
  onChange: (on: boolean) => void;
}) {
  const id = useId();
  return (
    <div className='mt-1.5 flex flex-col gap-0.5 pl-6 text-[11px]'>
      <div className='flex items-center gap-2'>
        <Switch
          id={id}
          checked={props.on}
          disabled={Boolean(props.reason)}
          onCheckedChange={props.onChange}
        />
        <label
          htmlFor={id}
          className={cn(
            props.reason
              ? 'cursor-not-allowed text-faint'
              : 'cursor-pointer text-muted-foreground',
          )}
        >
          <Hint text={t('tpsl-ladder-tip')}>{t('tpsl-ladder-switch')}</Hint>
        </label>
      </div>
      <span className='text-[10px] text-faint leading-relaxed'>
        {props.reason ?? t('tpsl-ladder-tip')}
      </span>
    </div>
  );
}
