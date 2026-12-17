import type {
  TradeNoteDoc,
  TradeNoteView as TradeNoteRecord,
} from '@hoko/schemas';
import { cn } from '@hoko/ui';
import { Fragment, type ReactNode } from 'react';
import { type MessageKey, t } from '@/i18n';
import { fmtHourMinute, fmtMonthDay } from '@/lib/display-time';
import { TRADE_NOTE_PROSE } from './prose';

/**
 * Read-only rendering of trade notes (#1982): the stored Tiptap JSON mapped
 * node by node onto React elements.
 *
 * - **No HTML on the way**: no `dangerouslySetInnerHTML`, no Tiptap /
 *   ProseMirror import (this file is on first-screen paths — review rows,
 *   order tables), text goes in as React text children.
 * - **Allowlist, not trust**: the server already validates the shape
 *   (`tradeNoteDoc`), but anything outside doc → paragraph | bulletList |
 *   orderedList → listItem → paragraph → text with bold / italic is
 *   skipped here too, nested lists included — a future server that accepts
 *   more must not turn into "render whatever came back".
 */

const KIND_LABEL = {
  open: 'trade-note-kind-open',
  add: 'trade-note-kind-add',
  position: 'trade-note-kind-position',
} as const satisfies Record<TradeNoteRecord['kind'], MessageKey>;

/** Labels before each note: `auto` = only when there's more than one */
export type TradeNoteLabels = 'auto' | 'always' | 'never';

export interface TradeNoteViewProps {
  /** Notes as listed by the api (already sorted by `at`, ascending) */
  notes: readonly TradeNoteRecord[];
  /**
   * For HoverCard / Popover: one size smaller, tighter lines, scrolls past
   * a max height
   */
  compact?: boolean;
  labels?: TradeNoteLabels;
  className?: string;
}

/**
 * A position's / order's notes, each prefixed "开仓 / 加仓 / 持仓 · 12-01
 * 14:32" (display time zone) when more than one is shown. Renders nothing
 * for an empty list
 */
export function TradeNoteView({
  notes,
  compact = false,
  labels = 'auto',
  className,
}: TradeNoteViewProps) {
  if (notes.length === 0) return null;
  const showLabels =
    labels === 'always' || (labels === 'auto' && notes.length > 1);
  return (
    <div
      className={cn(
        'flex flex-col',
        compact
          ? 'scrollbar-styled max-h-64 gap-2.5 overflow-y-auto'
          : 'gap-3.5',
        className,
      )}
    >
      {notes.map((note) => (
        <section key={note.id} className='min-w-0'>
          {showLabels ? (
            <div
              className={cn(
                'mb-1 flex items-baseline gap-1.5 text-muted-foreground',
                compact ? 'text-[10px]' : 'text-[11px]',
              )}
            >
              <span className='font-semibold text-foreground'>
                {t(KIND_LABEL[note.kind])}
              </span>
              <span className='font-mono tabular-nums'>
                {fmtNoteTime(note.at)}
              </span>
            </div>
          ) : null}
          <TradeNoteBody doc={note.doc} compact={compact} />
        </section>
      ))}
    </div>
  );
}

/** `12-01 14:32` in the display time zone, as the review rows show times */
export function fmtNoteTime(ts: number): string {
  return `${fmtMonthDay(ts)} ${fmtHourMinute(ts)}`;
}

export interface TradeNoteBodyProps {
  doc: TradeNoteDoc;
  compact?: boolean;
  className?: string;
}

/** One note document, no label (a draft preview, a single note) */
export function TradeNoteBody({
  doc,
  compact = false,
  className,
}: TradeNoteBodyProps) {
  return (
    <div
      className={cn(
        // the user's own words: copyable on a touch screen (index.css)
        'hoko-copyable',
        TRADE_NOTE_PROSE,
        compact ? 'text-xs leading-snug' : 'text-sm leading-relaxed',
        className,
      )}
    >
      {renderBlocks(doc)}
    </div>
  );
}

// ---------- JSON → elements (defensive: input is treated as unknown) ----------

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return typeof v === 'object' && v !== null;
}

function list(node: unknown): unknown[] {
  return isRecord(node) && Array.isArray(node.content) ? node.content : [];
}

function renderBlocks(doc: unknown): ReactNode[] {
  if (!isRecord(doc) || doc.type !== 'doc') return [];
  const out: ReactNode[] = [];
  list(doc).forEach((block, i) => {
    if (!isRecord(block)) return;
    // Index keys throughout: a rendered note is static, position is its
    // identity (nothing reorders it in place)
    const key = i;
    if (block.type === 'paragraph') out.push(renderParagraph(block, key));
    else if (block.type === 'bulletList') {
      const items = renderItems(block);
      if (items.length > 0) out.push(<ul key={key}>{items}</ul>);
    } else if (block.type === 'orderedList') {
      const items = renderItems(block);
      const start = isRecord(block.attrs) ? block.attrs.start : undefined;
      if (items.length > 0)
        out.push(
          <ol
            key={key}
            start={
              typeof start === 'number' && Number.isInteger(start) && start > 1
                ? start
                : undefined
            }
          >
            {items}
          </ol>,
        );
    }
  });
  return out;
}

function renderItems(listNode: Json): ReactNode[] {
  const out: ReactNode[] = [];
  list(listNode).forEach((item, i) => {
    if (!isRecord(item) || item.type !== 'listItem') return;
    // Paragraphs only: a nested list (outside the allowlist) is skipped
    const paragraphs = list(item)
      .map((p, j) =>
        isRecord(p) && p.type === 'paragraph' ? renderParagraph(p, j) : null,
      )
      .filter((p) => p !== null);
    if (paragraphs.length > 0)
      // biome-ignore lint/suspicious/noArrayIndexKey: static note, see renderBlocks
      out.push(<li key={i}>{paragraphs}</li>);
  });
  return out;
}

function renderParagraph(p: Json, key: number): ReactNode {
  const runs: ReactNode[] = [];
  list(p).forEach((node, i) => {
    if (!isRecord(node) || node.type !== 'text') return;
    if (typeof node.text !== 'string' || node.text === '') return;
    const marks = Array.isArray(node.marks) ? node.marks : [];
    const has = (type: string) =>
      marks.some((m) => isRecord(m) && m.type === type);
    let el: ReactNode = node.text;
    if (has('italic')) el = <em>{el}</em>;
    if (has('bold')) el = <strong>{el}</strong>;
    // biome-ignore lint/suspicious/noArrayIndexKey: static note, see renderBlocks
    runs.push(<Fragment key={i}>{el}</Fragment>);
  });
  // An empty paragraph is a blank line the user left: keep its height
  return <p key={key}>{runs.length > 0 ? runs : <br />}</p>;
}
