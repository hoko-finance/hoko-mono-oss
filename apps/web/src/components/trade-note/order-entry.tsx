import {
  type TradeNoteDoc,
  tradeNoteIsEmpty,
  tradeNotePlainText,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { NotebookPen, NotebookText } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { toast } from 'react-toastify';
import { t } from '@/i18n';
import { useTradeNoteDrafts } from '@/stores/trade-note-drafts';
import { preloadTradeNoteEditor, TradeNoteDialog } from './trade-note-dialog';

/**
 * One line of a note: its plain-text projection with line breaks folded to
 * ` · `, for the entry row and the confirm dialog's recap row (both
 * truncate with CSS, so this doesn't cut). Bullets are dropped — `· •`
 * side by side reads as noise; ordered numbers stay, they carry meaning
 */
export function tradeNoteOneLine(doc: TradeNoteDoc): string {
  return tradeNotePlainText(doc)
    .split('\n')
    .map((s) => s.replace(/^• /, '').trim())
    .filter(Boolean)
    .join(' · ');
}

/** What an order form takes from its draft at the moment of submitting */
export interface OrderNoteSnapshot {
  /** Spread into the request: `{ note }`, or nothing when there's no text */
  fields: { note?: TradeNoteDoc };
  /**
   * Call once the order is **accepted** (the mutation's success). Clears the
   * draft that was sent and, when the ack says the note didn't make it
   * (`noteSaved: false`), adds a separate warning toast — the success toast /
   * view stays as it is. Never call it on reject / error / unknown outcome
   * (a 502 ackUnknown may still be accepted; the draft has to be there for
   * the retry, which carries it again)
   */
  accepted: (ack: { noteSaved?: boolean }) => void;
}

/**
 * The order-form side of a trade note (#1983): the draft of slot `key`
 * (`tradeNoteDraftKey`; undefined = nothing to key it by yet, so no entry)
 */
export function useOrderNoteDraft(key: string | undefined) {
  const doc = useTradeNoteDrafts((s) =>
    key === undefined ? undefined : s.drafts[key],
  );
  const setDraft = useTradeNoteDrafts((s) => s.set);
  const filled = doc !== undefined && !tradeNoteIsEmpty(doc);
  return {
    /** The draft, only when it says something */
    doc: filled ? doc : undefined,
    set: (next: TradeNoteDoc | null) => {
      if (key !== undefined) setDraft(key, next);
    },
    /**
     * Snapshot for one submit. An empty doc is never sent: the server
     * validates a sent note and rejects **the whole order** with 400 when it
     * fails, so "nothing" must travel as an absent field
     */
    take: (): OrderNoteSnapshot => {
      const sent = filled ? doc : undefined;
      return {
        fields: sent ? { note: sent } : {},
        accepted: (ack) => {
          if (!sent || key === undefined) return;
          useTradeNoteDrafts.getState().clearIfSent(key, sent);
          if (ack.noteSaved === false)
            toast.warning(t('trade-note-order-not-saved'));
        },
      };
    },
  };
}

/**
 * The confirm dialog's recap row for a note that will be sent (none when
 * there's no draft): `[label, one line]` in ConfirmDetail's row shape
 */
export function orderNoteConfirmRow(
  doc: TradeNoteDoc | undefined,
): [string, string][] {
  return doc ? [[t('trade-note-title'), tradeNoteOneLine(doc)]] : [];
}

/**
 * The compact "交易笔记" row next to an order form's submit button (#1983).
 *
 * Always exactly one line, so it adds the same ~18px on a phone whether a
 * note is written or not: empty → "添加交易笔记"; written → the note's first
 * words, truncated, + "编辑". The editor opens in `TradeNoteDialog` and only
 * writes the draft — the note travels with the next order (see
 * `useOrderNoteDraft`).
 *
 * `unavailable`: the order this form would place can't carry a note (an
 * options plan order with an entry trigger is only scheduled — there's no
 * order to hang it on until it fires). The row then states that instead of
 * offering an editor whose text would be dropped; a draft already written
 * stays for the next immediate order.
 */
export function TradeNoteOrderEntry({
  doc,
  onChange,
  subtitle,
  unavailable,
  className,
}: {
  doc: TradeNoteDoc | undefined;
  onChange: (doc: TradeNoteDoc | null) => void;
  /** Under the dialog title, e.g. the contract */
  subtitle?: ReactNode;
  unavailable?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  if (unavailable)
    return (
      <div
        className={cn(
          'flex min-w-0 items-center gap-1.5 text-[11px] text-faint',
          className,
        )}
      >
        <NotebookPen size={12} aria-hidden className='shrink-0' />
        <span className='truncate'>{unavailable}</span>
      </div>
    );
  return (
    <>
      <button
        type='button'
        onClick={() => setOpen(true)}
        onPointerEnter={preloadTradeNoteEditor}
        onFocus={preloadTradeNoteEditor}
        aria-label={doc ? t('trade-note-order-edit-aria') : undefined}
        className={cn(
          'group flex min-w-0 max-w-full items-center gap-1.5 self-start text-left text-[11px]',
          doc ? 'w-full' : 'text-muted-foreground hover:text-primary',
          className,
        )}
      >
        {doc ? (
          <>
            <NotebookText
              size={12}
              aria-hidden
              className='shrink-0 text-primary'
            />
            <span className='min-w-0 flex-1 truncate text-foreground'>
              {tradeNoteOneLine(doc)}
            </span>
            <span className='shrink-0 text-primary group-hover:underline'>
              {t('trade-note-order-edit')}
            </span>
          </>
        ) : (
          <>
            <NotebookPen size={12} aria-hidden className='shrink-0' />
            <span>{t('trade-note-order-add')}</span>
          </>
        )}
      </button>
      {open ? (
        <TradeNoteDialog
          initial={doc ?? null}
          subtitle={
            subtitle ? (
              <>
                {subtitle} · {t('trade-note-order-sent-with-order')}
              </>
            ) : (
              t('trade-note-order-sent-with-order')
            )
          }
          onSave={(next) => {
            onChange(next);
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
