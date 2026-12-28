import { cn, Popover, PopoverContent, PopoverTrigger } from '@hoko/ui';
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  LayoutDashboard,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { ActionHint } from '@/components/hint';
import { t } from '@/i18n';
import type { LayoutHub } from '@/lib/markets/layout-hub';
import {
  atLayoutLimit,
  layoutLimitText,
  layoutName,
} from '@/lib/markets/layout-names';
import type { MarketsLayoutsSnapshot } from '@/lib/markets/layouts';

export interface MarketsLayoutMenuProps {
  list: MarketsLayoutsSnapshot;
  /** The layout shown; null = the default one */
  current: string | null;
  watchInUse: LayoutHub['watchInUse'];
  /** The shown layout's content can be read (it finished opening) */
  canCopy: boolean;
  onPick: (id: string | null) => void;
  onNew: (from: 'blank' | 'copy') => void;
  /**
   * Opens a layout in a window of its own; `inUse` = another window has it.
   * Undefined = no second window to be had here
   */
  onOpenWindow:
    | ((id: string, name: string, inUse: boolean) => void)
    | undefined;
  /** For one in use, `onOpenWindow` brings its window forward */
  canFocusWindow: boolean;
  onRename: (id: string | null, name: string) => void;
  onDelete: (id: string, name: string) => void;
  /** Reads the list again: another device may have changed it */
  onRefresh: () => void;
}

/**
 * The 「行情」 page's layouts (epic #2488), at the far left of the top bar:
 * the one shown by name, the menu to switch, create, rename and delete.
 * A layout is the whole page — windows, symbols, drawings — unlike the grid
 * menu next to it (perp-chart-layout-select.tsx), which splits the one shown.
 *
 * Naming and confirming happen in dialogs of the page's
 * (markets-layouts.tsx): the menu lives in the chart's top bar and goes
 * with the chart when a layout is opened again
 */
export function MarketsLayoutMenu(props: MarketsLayoutMenuProps) {
  const [open, setOpen] = useState(false);
  /** The menu closed for something that takes the focus itself */
  const [handedOff, setHandedOff] = useState(false);
  const name = layoutName(props.current, props.list);
  const run = (action: () => void) => {
    setHandedOff(true);
    setOpen(false);
    action();
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setHandedOff(false);
        if (next) props.onRefresh();
      }}
    >
      <ActionHint text={t('markets-layout-menu-hint')}>
        <PopoverTrigger asChild>
          <button
            type='button'
            aria-label={
              name === undefined
                ? t('markets-layout-menu')
                : `${t('markets-layout-menu')}: ${name}`
            }
            // The same box as the page's other two topbar controls
            // (markets-topbar-controls.tsx); tap-y gives a finger 40px of
            // height without making the bar taller
            className='tap-y flex h-7 min-w-0 max-w-40 shrink items-center gap-1.5 rounded-md border border-border px-2 text-foreground text-xs hover:bg-accent aria-expanded:bg-accent'
          >
            <LayoutDashboard className='size-3.5 shrink-0 text-muted-foreground' />
            <span className='truncate'>{name ?? t('markets-layout-menu')}</span>
            <ChevronDown className='size-3.5 shrink-0 text-muted-foreground' />
          </button>
        </PopoverTrigger>
      </ActionHint>
      {/* Mounted with `open`: Radix's own mounting on open needs a DOM at
          import time, which component tests don't have (shortcuts-panel.tsx) */}
      {open ? (
        <PopoverContent
          align='start'
          container={document.body}
          aria-label={t('markets-layout-menu')}
          className='w-80 p-1'
          onCloseAutoFocus={(e) => {
            if (handedOff) e.preventDefault();
          }}
        >
          <MenuBody {...props} run={run} />
        </PopoverContent>
      ) : null}
    </Popover>
  );
}

function MenuBody({
  list,
  current,
  watchInUse,
  canCopy,
  onPick,
  onNew,
  onOpenWindow,
  canFocusWindow,
  onRename,
  onDelete,
  onRefresh,
  run,
}: MarketsLayoutMenuProps & { run: (action: () => void) => void }) {
  const [inUse, setInUse] = useState<ReadonlySet<string | null>>(new Set());
  useEffect(() => watchInUse(setInUse), [watchInUse]);
  const full = atLayoutLimit(list.doc);
  const unreadable = list.status === 'unreadable';
  // On screen rather than in a tooltip: a disabled button can't explain
  // itself to a finger
  const note =
    list.status === 'loading'
      ? t('markets-layout-loading')
      : unreadable
        ? t('markets-layout-failed-unreadable')
        : list.status === 'failed'
          ? t('markets-layout-list-failed')
          : full
            ? layoutLimitText()
            : null;
  const blocked = full || unreadable || list.status === 'loading';
  const ids = [null, ...list.doc.items.map((l) => l.id)];
  return (
    <>
      <ul className='scrollbar-styled max-h-[min(24rem,60dvh)] overflow-y-auto'>
        {ids.map((id) => {
          const name = layoutName(id, list) ?? t('markets-layout-default');
          const used = inUse.has(id);
          // One window at a time saves a layout: switched to while another
          // has it, this one could only look at it. The mark on the row says
          // why; it can be picked again as soon as that window closes or
          // goes to another layout
          const taken = used && id !== current;
          return (
            <li
              key={id ?? 'default'}
              className={cn(
                'flex items-center rounded-[5px]',
                !taken && 'hover:bg-secondary/50',
              )}
            >
              <button
                type='button'
                aria-current={id === current}
                disabled={taken}
                onClick={() =>
                  run(() => {
                    if (id !== current) onPick(id);
                  })
                }
                className='flex pointer-coarse:min-h-11 min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-[13px] disabled:cursor-default disabled:text-muted-foreground'
              >
                <Check
                  className={cn(
                    'size-3.5 shrink-0',
                    id !== current && 'invisible',
                  )}
                />
                <span className='truncate'>{name}</span>
                {used ? (
                  <span className='shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning'>
                    {t('markets-layout-in-use')}
                  </span>
                ) : null}
              </button>
              {!onOpenWindow ? null : id === null ||
                id === current ||
                (used && !canFocusWindow) ? (
                // Not for the default one: it is the page's own. Nor for one
                // already shown, here or in a window out of our reach: only
                // one window can save a layout, the second would be read-only
                <ActionSpace />
              ) : (
                <RowAction
                  hint={t(
                    used
                      ? 'markets-layout-show-window'
                      : 'markets-layout-open-window',
                  )}
                  label={t(
                    used
                      ? 'markets-layout-show-window-v0'
                      : 'markets-layout-open-window-v0',
                    { v0: name },
                  )}
                  onClick={() => run(() => onOpenWindow(id, name, used))}
                >
                  <ExternalLink className='size-3.5' />
                </RowAction>
              )}
              {unreadable ? null : (
                <>
                  <RowAction
                    hint={t('markets-layout-rename')}
                    label={t('markets-layout-rename-v0', { v0: name })}
                    onClick={() => run(() => onRename(id, name))}
                  >
                    <Pencil className='size-3.5' />
                  </RowAction>
                  {id === null || id === current || used ? (
                    // The default layout stays: older versions read and
                    // write it. One in use, here or in another window, would
                    // be deleted from under it: left or closed first, it can go
                    <ActionSpace />
                  ) : (
                    <RowAction
                      hint={t('markets-layout-delete')}
                      label={t('markets-layout-delete-v0', { v0: name })}
                      onClick={() => run(() => onDelete(id, name))}
                    >
                      <Trash2 className='size-3.5' />
                    </RowAction>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ul>
      <div className='mt-1 border-border border-t pt-1'>
        <NewRow
          disabled={blocked}
          onClick={() => run(() => onNew('blank'))}
          icon={<Plus className='size-3.5 shrink-0' />}
          label={t('markets-layout-new')}
        />
        <NewRow
          disabled={blocked || !canCopy}
          onClick={() => run(() => onNew('copy'))}
          icon={<Copy className='size-3.5 shrink-0' />}
          label={t('markets-layout-copy')}
        />
        {note ? (
          <div
            role='status'
            className='flex items-center gap-2 px-2 py-1.5 text-[11px] text-muted-foreground leading-relaxed'
          >
            <span className='min-w-0 flex-1'>{note}</span>
            {list.status === 'failed' ? (
              <button
                type='button'
                onClick={onRefresh}
                className='tap-h shrink-0 px-2 text-primary hover:underline'
              >
                {t('markets-layout-list-retry')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}

/** Where a row lacks an action: keeps each one in its column */
const ActionSpace = () => (
  <span className='pointer-coarse:size-11 size-7 shrink-0' />
);

function RowAction({
  hint,
  label,
  onClick,
  children,
}: {
  hint: string;
  /** With the layout's name: twenty rows of "Rename" say nothing read out */
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <ActionHint text={hint}>
      <button
        type='button'
        aria-label={label}
        onClick={onClick}
        className='flex pointer-coarse:size-11 size-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground'
      >
        {children}
      </button>
    </ActionHint>
  );
}

function NewRow({
  disabled,
  onClick,
  icon,
  label,
}: {
  disabled: boolean;
  onClick: () => void;
  icon: ReactNode;
  label: string;
}) {
  return (
    <button
      type='button'
      disabled={disabled}
      onClick={onClick}
      className='flex pointer-coarse:min-h-11 w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-[13px] hover:bg-secondary/50 disabled:pointer-events-none disabled:opacity-50'
    >
      {icon}
      {label}
    </button>
  );
}
