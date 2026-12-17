import type { TradeNoteView as TradeNoteRecord } from '@hoko/schemas';
import { Button, cn, Popover, PopoverContent, PopoverTrigger } from '@hoko/ui';
import {
  type ReactNode,
  type SyntheticEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { useMediaQuery } from '@/hooks/use-media-query';
import { t } from '@/i18n';
import {
  ownTradeNote,
  type TradeNoteTarget,
  useSaveTradeNote,
  writeTargetOf,
} from '@/lib/trade-notes';
import {
  preloadTradeNoteEditor,
  TradeNoteDialog,
  type TradeNoteFact,
} from './trade-note-dialog';
import { TradeNoteIcon } from './trade-note-icon';
import { TradeNoteView } from './trade-note-view';

/**
 * Below this a note opens as a bottom sheet instead of a Popover — the same
 * breakpoint where ModalSheet turns into a bottom sheet (md = 768px). A
 * Popover on a phone is a narrow strip hugging the screen edge
 */
const PHONE_QUERY = '(max-width: 767px)';

/**
 * Portaled layers (Popover, sheets, the editor) still bubble React events
 * through the component tree: a click inside them would reach the row and,
 * on a review row, expand its close details
 */
const stop = (e: SyntheticEvent) => e.stopPropagation();

export interface TradeNoteEditDialogProps {
  /** The layer being written: the row's own anchor */
  target: TradeNoteTarget;
  /**
   * The row's notes. Only the one on `target`'s layer is edited (see
   * `ownTradeNote`); the others are context the dialog doesn't touch
   */
  notes?: readonly TradeNoteRecord[] | undefined;
  /** A line under the title, e.g. the instrument */
  subtitle?: ReactNode;
  /** The row's key figures shown above the editor */
  facts?: readonly TradeNoteFact[];
  onClose: () => void;
}

/**
 * `TradeNoteDialog` wired to the api: saves / deletes the note on
 * `target`'s layer, closes on success, keeps the error in the dialog on
 * failure (the user resends by pressing Save again — never automatically)
 */
export function TradeNoteEditDialog({
  target,
  notes,
  subtitle,
  facts,
  onClose,
}: TradeNoteEditDialogProps) {
  const save = useSaveTradeNote();
  const own = ownTradeNote(target, notes);
  // The row's other notes (a position's open / add order notes): not edited
  // here, but shown read-only above the editor with where they're edited
  const others = (notes ?? []).filter((n) => n !== own);
  const context =
    others.length > 0 ? (
      <div className='flex flex-col gap-1.5'>
        <TradeNoteView notes={others} compact labels='always' />
        {target.kind === 'position' ? (
          <div className='text-[10px] text-faint leading-snug'>
            {t('trade-note-table-order-notes-read-only')}
          </div>
        ) : null}
      </div>
    ) : undefined;
  return (
    <TradeNoteDialog
      initial={own?.doc ?? null}
      saving={save.isPending}
      error={save.error?.message}
      subtitle={subtitle}
      context={context}
      facts={facts}
      onClose={onClose}
      onSave={(doc) =>
        save.mutate(
          { target: writeTargetOf(target, notes), doc },
          { onSuccess: onClose },
        )
      }
    />
  );
}

/**
 * Label of the "write / edit" action for a row: position rows say which
 * layer ("持仓笔记") since their list also shows order notes
 */
export function tradeNoteEditLabel(
  target: TradeNoteTarget,
  notes: readonly TradeNoteRecord[] | undefined,
): string {
  const has = ownTradeNote(target, notes) !== undefined;
  if (target.kind === 'position')
    return has
      ? t('trade-note-table-edit-position')
      : t('trade-note-table-add-position');
  return has ? t('trade-note-table-edit') : t('trade-note-table-add');
}

export interface TradeNoteEntryProps {
  /** Notes to show (a position's list mixes open / add / position notes) */
  notes?: readonly TradeNoteRecord[] | undefined;
  /**
   * Where edits are written. Absent = read only (e.g. a position with no
   * local lot yet: its notes still show, there's nothing to anchor a new
   * one to)
   */
  target?: TradeNoteTarget | undefined;
  /** Default true; false shows notes without any edit entry */
  editable?: boolean;
  /**
   * With no notes, show the dim pen that opens the editor straight away.
   * Off by default: most rows put "添加笔记" in their action row instead
   */
  addable?: boolean;
  /** Under the dialog / sheet title, e.g. the instrument */
  subtitle?: ReactNode;
  /**
   * The row's key figures (order price / size, entry price / margin…), shown
   * above the editor
   */
  facts?: readonly TradeNoteFact[];
  /** Icon size in px */
  size?: number;
  className?: string;
  /**
   * Told when any layer behind the icon (Popover, bottom sheet, editor)
   * opens or closes — for a host that has its own preview of the same notes
   * (the review row's HoverCard, #1985) and must not show both at once
   */
  onOpenChange?: (open: boolean) => void;
  /**
   * Clicking the icon opens the editor straight away instead of the notes
   * Popover / sheet (order and position tables: the user is there to write;
   * the editor shows the row's other notes read-only). Only when editable
   * with a target — read-only rows still open the viewer. The review keeps
   * the viewer: its hover card already previews and it's mostly read
   */
  opensEditor?: boolean;
}

/**
 * The note icon beside an instrument name, with everything behind it:
 * - notes exist → click opens them (desktop: a Popover with the compact
 *   view; phones: a bottom sheet), with an edit button when editable;
 * - no notes, `addable` and editable → a dim pen opening the editor.
 *
 * Renders nothing when there is neither something to show nor something to
 * add. Order-layer notes on a position are shown but not edited here — the
 * editor writes `target`'s layer only.
 */
export function TradeNoteEntry({
  notes,
  target,
  editable = true,
  addable = false,
  subtitle,
  facts,
  size,
  className,
  onOpenChange,
  opensEditor = false,
}: TradeNoteEntryProps) {
  const phone = useMediaQuery(PHONE_QUERY);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const layerOpen = open || editing;
  // The latest callback without re-running the effect on every render (hosts
  // pass inline arrows); reported on changes only, not on mount
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const reported = useRef(false);
  useEffect(() => {
    if (reported.current === layerOpen) return;
    reported.current = layerOpen;
    onOpenChangeRef.current?.(layerOpen);
  }, [layerOpen]);
  useEffect(
    () => () => {
      if (reported.current) onOpenChangeRef.current?.(false);
    },
    [],
  );
  const list = notes ?? [];
  const editTarget = editable ? target : undefined;
  if (list.length === 0 && !(addable && editTarget)) return null;

  const startEdit = () => {
    setOpen(false);
    setEditing(true);
  };
  const editor =
    editing && editTarget ? (
      <TradeNoteEditDialog
        target={editTarget}
        notes={list}
        subtitle={subtitle}
        facts={facts}
        onClose={() => setEditing(false)}
      />
    ) : null;

  if (list.length === 0 || (opensEditor && editTarget)) {
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: only stops portaled clicks from reaching the row; the button inside is the control
      // biome-ignore lint/a11y/useKeyWithClickEvents: same — no action of its own
      <span className='contents' onClick={stop}>
        <TradeNoteIcon
          hasNote={list.length > 0}
          // Straight to the editor: the hint says edit, not view
          label={
            list.length > 0 && editTarget
              ? tradeNoteEditLabel(editTarget, list)
              : undefined
          }
          size={size}
          className={className}
          onPointerEnter={preloadTradeNoteEditor}
          onFocus={preloadTradeNoteEditor}
          onClick={startEdit}
        />
        {editor}
      </span>
    );
  }

  const body = (
    <NotesBody
      notes={list}
      target={editTarget}
      compact={!phone}
      onEdit={startEdit}
    />
  );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: see above
    // biome-ignore lint/a11y/useKeyWithClickEvents: see above
    <span className='contents' onClick={stop}>
      {phone ? (
        <>
          <TradeNoteIcon
            size={size}
            className={className}
            onClick={() => setOpen(true)}
          />
          {open ? (
            <ModalSheet onClose={() => setOpen(false)} dismissible>
              <div className={MODAL_BODY}>
                <div className='mb-3 pr-8'>
                  <div className='font-bold text-base'>
                    {t('trade-note-title')}
                  </div>
                  {subtitle ? (
                    <div className='mt-0.5 text-[11px] text-muted-foreground'>
                      {subtitle}
                    </div>
                  ) : null}
                </div>
                {body}
              </div>
            </ModalSheet>
          ) : null}
        </>
      ) : (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <TradeNoteIcon size={size} className={className} />
          </PopoverTrigger>
          <PopoverContent
            align='start'
            className='w-80 p-3 font-sans'
            onClick={stop}
          >
            {subtitle ? (
              <div className='mb-2 font-mono text-[11px] text-muted-foreground'>
                {subtitle}
              </div>
            ) : null}
            {body}
          </PopoverContent>
        </Popover>
      )}
      {editor}
    </span>
  );
}

function NotesBody({
  notes,
  target,
  compact,
  onEdit,
}: {
  notes: readonly TradeNoteRecord[];
  target: TradeNoteTarget | undefined;
  compact: boolean;
  onEdit: () => void;
}) {
  // A position lists its orders' notes too; say where those are edited so
  // the button below doesn't read as "edit all of this"
  const orderNotesShown =
    target?.kind === 'position' && notes.some((n) => n.kind !== 'position');
  return (
    <div className='flex flex-col gap-3'>
      <TradeNoteView notes={notes} compact={compact} />
      {target ? (
        <div className='flex flex-col gap-1.5'>
          {orderNotesShown ? (
            <div
              className={cn(
                'text-faint leading-snug',
                compact ? 'text-[10px]' : 'text-[11px]',
              )}
            >
              {t('trade-note-table-order-notes-read-only')}
            </div>
          ) : null}
          <Button
            variant='outline'
            size='sm'
            className='self-start'
            onPointerEnter={preloadTradeNoteEditor}
            onFocus={preloadTradeNoteEditor}
            onClick={onEdit}
          >
            {tradeNoteEditLabel(target, notes)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * For rows whose small-screen card has an action row: with no notes yet,
 * "添加笔记" goes into that row (`addAction`, shaped as a `CardAction` —
 * put it **first**, it's secondary, so a full row moves it into "⋯"), and
 * `dialog` is the editor it opens — mount it once per row. Once a note
 * exists the name-side `TradeNoteEntry` icon is the entry and `addAction`
 * is undefined.
 */
export function useTradeNoteAddAction(
  target: TradeNoteTarget | undefined,
  notes: readonly TradeNoteRecord[] | undefined,
  subtitle?: ReactNode,
  facts?: readonly TradeNoteFact[],
): {
  addAction: { key: string; label: string; onSelect: () => void } | undefined;
  dialog: ReactNode;
} {
  const [editing, setEditing] = useState(false);
  const addAction =
    target && !notes?.length
      ? {
          key: 'trade-note',
          label: t('trade-note-table-add'),
          onSelect: () => setEditing(true),
        }
      : undefined;
  const dialog =
    editing && target ? (
      // biome-ignore lint/a11y/noStaticElementInteractions: only stops portaled clicks from reaching the row
      // biome-ignore lint/a11y/useKeyWithClickEvents: same
      <span className='contents' onClick={stop}>
        <TradeNoteEditDialog
          target={target}
          notes={notes}
          subtitle={subtitle}
          facts={facts}
          onClose={() => setEditing(false)}
        />
      </span>
    ) : null;
  return { addAction, dialog };
}
