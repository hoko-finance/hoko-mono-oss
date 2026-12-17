import {
  TRADE_NOTE_MAX_CHARS,
  type TradeNoteDoc,
  tradeNoteDoc,
  tradeNoteIsEmpty,
  tradeNoteLength,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { lazy, type ReactNode, Suspense, useEffect, useState } from 'react';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { t } from '@/i18n';
import { EditorBoundary, EditorFallback } from '../rich-text/editor-loading';
import { normalizeTradeNoteJson } from './normalize';

/**
 * The editor chunk (Tiptap + ProseMirror). Kept behind `lazy` so that
 * opening a page with a note entry costs nothing until the dialog opens
 */
const loadEditor = () => import('./trade-note-editor');
const TradeNoteEditor = lazy(() =>
  loadEditor().then((m) => ({ default: m.TradeNoteEditor })),
);

/**
 * The editor's height while it isn't there (loading / failed), so the sheet
 * doesn't jump when it lands
 */
const EDITOR_HEIGHT = 'h-[10.6rem]';

/**
 * Starts fetching the editor chunk ahead of time — call it on hover / focus
 * of the entry that opens the dialog, so the editor is there on click.
 * Safe to call repeatedly (the module loader dedupes).
 */
export function preloadTradeNoteEditor(): void {
  void loadEditor().catch(() => {
    // A failed preload is retried by the real open, which shows the error
  });
}

/**
 * One figure of the order / position the note is about, shown above the
 * editor (order price and size, entry price, margin…): you write the note
 * looking at what you're writing about. `value` carries its own unit
 */
export interface TradeNoteFact {
  label: ReactNode;
  value: ReactNode;
}

export interface TradeNoteDialogProps {
  /**
   * The note being edited; null / undefined = writing a new one. Only
   * read on mount
   */
  initial?: TradeNoteDoc | null;
  /**
   * Save. `null` = delete: sent by the Delete button, and by Save when the
   * text is empty (empty means delete, same rule as the server's
   * `tradeNoteIsEmpty`). The dialog makes no request — the caller does and
   * closes the dialog when it's done
   */
  onSave: (doc: TradeNoteDoc | null) => void;
  /** Cancel / ✕. Not callable while `saving` */
  onClose: () => void;
  /**
   * The caller's request is in flight: buttons, ✕ and the editor are
   * disabled
   */
  saving?: boolean;
  /** The caller's last save error, shown above the buttons */
  error?: ReactNode;
  /** Defaults to "交易笔记" */
  title?: ReactNode;
  /** A line under the title, e.g. the instrument and side */
  subtitle?: ReactNode;
  /**
   * Read-only notes shown above the editor — a position's open / add order
   * notes when its own layer is being edited, so opening the editor straight
   * from the icon doesn't hide them
   */
  context?: ReactNode;
  /**
   * The row's key figures, in a small grid under the title (orders: price,
   * size, value; positions: entry price, size, margin). Read-only
   */
  facts?: readonly TradeNoteFact[];
}

/**
 * Write / edit / delete one trade note (#1982). A ModalSheet: centered on
 * wide screens, a bottom sheet on small ones.
 *
 * Save is blocked over the length limit (the counter turns red) and when the
 * document fails `tradeNoteDoc` for any other reason, so what reaches
 * `onSave` is always something the server accepts.
 */
export function TradeNoteDialog({
  initial,
  onSave,
  onClose,
  saving = false,
  error,
  title,
  subtitle,
  context,
  facts,
}: TradeNoteDialogProps) {
  const [seed] = useState(() =>
    initial ? normalizeTradeNoteJson(initial) : null,
  );
  const hadNote = seed !== null && !tradeNoteIsEmpty(seed);
  const [doc, setDoc] = useState<TradeNoteDoc>(
    () => seed ?? normalizeTradeNoteJson(null),
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A second tap on "确认删除" should not survive the request finishing
  useEffect(() => {
    if (saving) setConfirmDelete(false);
  }, [saving]);

  const empty = tradeNoteIsEmpty(doc);
  const length = tradeNoteLength(doc);
  const over = length > TRADE_NOTE_MAX_CHARS;
  // Node-count caps etc. — the editor can't normally hit them, but a
  // rejected save is worse than a disabled button with a reason
  const invalid = !over && !empty && !tradeNoteDoc.safeParse(doc).success;
  const blocked = over || invalid;

  const save = () => {
    if (saving || blocked) return;
    onSave(empty ? null : doc);
  };

  return (
    <ModalSheet onClose={onClose} closable={!saving} className='md:w-120'>
      <div className={MODAL_BODY}>
        <div className='mb-3 pr-8'>
          <div className='font-bold text-base'>
            {title ?? t('trade-note-title')}
          </div>
          {subtitle ? (
            <div className='mt-0.5 text-[11px] text-muted-foreground'>
              {subtitle}
            </div>
          ) : null}
        </div>

        {facts?.length ? (
          <dl className='mb-3 grid grid-cols-3 gap-x-3 gap-y-2 rounded-md border border-border bg-secondary/30 px-2.5 py-2'>
            {facts.map((f, i) => (
              // Static per open: index keys are stable
              // biome-ignore lint/suspicious/noArrayIndexKey: see above
              <div key={i} className='min-w-0'>
                <dt className='truncate text-[10px] text-muted-foreground'>
                  {f.label}
                </dt>
                <dd className='truncate font-mono text-[12px]'>{f.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        {context ? (
          <div className='mb-3 rounded-md border border-border bg-secondary/30 p-2.5'>
            {context}
          </div>
        ) : null}

        <EditorBoundary
          className={EDITOR_HEIGHT}
          failed={t('trade-note-editor-load-failed')}
        >
          <Suspense
            fallback={
              <EditorFallback className={EDITOR_HEIGHT}>
                {t('trade-note-loading-editor')}
              </EditorFallback>
            }
          >
            <TradeNoteEditor
              initial={seed}
              onChange={setDoc}
              disabled={saving}
              autoFocus
            />
          </Suspense>
        </EditorBoundary>

        {over ? (
          <div className='mt-1.5 text-[11px] text-destructive leading-relaxed'>
            {t('trade-note-too-long', { max: TRADE_NOTE_MAX_CHARS })}
          </div>
        ) : invalid ? (
          <div className='mt-1.5 text-[11px] text-destructive leading-relaxed'>
            {t('trade-note-invalid')}
          </div>
        ) : hadNote && empty ? (
          <div className='mt-1.5 text-[11px] text-faint leading-relaxed'>
            {t('trade-note-empty-saves-as-delete')}
          </div>
        ) : null}
        {error ? (
          <div className='mt-3 text-[11px] text-destructive leading-relaxed'>
            {error}
          </div>
        ) : null}

        <div className='mt-4 flex gap-2.5'>
          {hadNote ? (
            <button
              type='button'
              disabled={saving}
              onClick={() => {
                if (confirmDelete) onSave(null);
                else setConfirmDelete(true);
              }}
              className={cn(
                'rounded-lg border py-2.5 text-sm disabled:opacity-60',
                confirmDelete
                  ? 'basis-28 border-destructive bg-destructive/10 font-bold text-destructive'
                  : 'basis-20 border-input text-destructive',
              )}
            >
              {confirmDelete
                ? t('trade-note-confirm-delete')
                : t('trade-note-delete')}
            </button>
          ) : null}
          <button
            type='button'
            onClick={onClose}
            disabled={saving}
            className='basis-20 rounded-lg border border-input py-2.5 text-muted-foreground text-sm disabled:opacity-60'
          >
            {t('order-cancel')}
          </button>
          <button
            type='button'
            onClick={save}
            disabled={saving || blocked}
            className='flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108 disabled:opacity-60'
          >
            {saving ? t('trade-note-saving') : t('trade-note-save')}
          </button>
        </div>
      </div>
    </ModalSheet>
  );
}
