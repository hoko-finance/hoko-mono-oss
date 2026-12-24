/**
 * Watchlist groups in the contract picker's "自选" (Watchlist) tab (#2276;
 * the design was settled on a probe page with the user, see the Issue).
 *
 * - Group headers "▾ name · count" fold on click; their ⋯ menu renames
 *   (inline), moves up / down and deletes (confirmed; the stars go back to
 *   「未分组」). 「未分组」 (Ungrouped) is not a group — the items with no
 *   group — so it has no menu, no handle, and always comes last.
 * - A row's ⋯ is "移到分组" (Move to group), ending in "新建分组…" (New
 *   group…), which creates the group with that symbol in it.
 * - Drag (mouse: anywhere on a header / row; touch: only from the ⋮⋮
 *   handle, elsewhere scrolls the list; both start after 4px, so a tap — on
 *   the handle too — still selects / folds): headers reorder groups, rows
 *   reorder inside a group or move to another. The dragged one lifts and
 *   follows the pointer, the rest slide out of its way (FLIP), the target
 *   group's header lights up, release glides it into place, Esc puts it
 *   back. Off while searching or naming.
 * - No groups at all: exactly the flat list of before, no headers.
 *
 * The picker (components/perp-symbol-picker.tsx) owns the list element, the
 * empty states and the "新建分组" (New group) button; this renders the
 * sections inside its CommandList.
 */
import {
  displaySymbol,
  type PerpContract,
  WATCHLIST_GROUP_NAME_MAX,
  watchlistGroupNameProblem,
} from '@hoko/schemas';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  CommandItem,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@hoko/ui';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FolderInput,
  GripVertical,
  MoreHorizontal,
  Pencil,
  Plus,
  Star,
  Trash2,
} from 'lucide-react';
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { t } from '@/i18n';
import {
  type MoveTarget,
  mergeGroupOrder,
  type WatchGroup,
  type Watchlist,
  withGroupOrder,
  withMove,
} from '@/lib/watchlist-groups';
import { ContractRowBody } from './perp-contract-row';

/** Section key of 「未分组」 (not a group id: those are uuids) */
const UNGROUPED = '__ungrouped';

export type WatchEditing =
  | { kind: 'new'; symbol?: string }
  | { kind: 'rename'; id: string }
  | null;

/** The group name rules (schemas' watchlistGroupNameProblem), worded */
function nameProblemText(
  name: string,
  groups: readonly WatchGroup[],
  selfId?: string,
): string | null {
  switch (watchlistGroupNameProblem(name, groups, selfId)) {
    case null:
    case 'empty':
      return null;
    case 'reserved':
      return t('perp-group-name-reserved');
    case 'taken':
      return t('perp-group-named-v0-exists', { v0: name.trim() });
    case 'too_long':
      return t('perp-group-name-up-v0-characters', {
        v0: WATCHLIST_GROUP_NAME_MAX,
      });
  }
}

/** React portals bubble to the cmdk row: a menu click must not select it */
const keepInMenu = {
  onClick: (e: React.MouseEvent) => e.stopPropagation(),
  onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
};

/**
 * Inline name field (new group / rename). An invalid name says why under the
 * field and isn't saved; Enter on a valid one saves, an empty one cancels,
 * Esc cancels (the picker's onEscapeKeyDown, before Radix closes it).
 *
 * Focus: opened from a ⋯ menu, the menu is still closing — it hands focus
 * over once unmounted (`focusRef`, called from onCloseAutoFocus); focusing
 * earlier loses it back to the closing menu
 */
export function GroupNameInput({
  initial,
  groups,
  selfId,
  focusRef,
  onSave,
  onCancel,
}: {
  initial: string;
  groups: readonly WatchGroup[];
  selfId?: string;
  focusRef: RefObject<(() => void) | null>;
  onSave: (name: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const done = useRef(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const focus = () => {
      ref.current?.focus();
      ref.current?.select();
    };
    focusRef.current = focus;
    const id = setTimeout(focus, 0);
    return () => {
      clearTimeout(id);
      if (focusRef.current === focus) focusRef.current = null;
    };
  }, [focusRef]);
  const commit = () => {
    if (done.current) return;
    const name = value.trim();
    if (name === '') {
      done.current = true;
      onCancel();
      return;
    }
    const why = nameProblemText(name, groups, selfId);
    if (why) {
      setError(why);
      return;
    }
    done.current = true;
    if (name === initial.trim()) onCancel();
    else onSave(name);
  };
  return (
    <div className='bg-muted/40'>
      <div className='flex items-center gap-1.5 px-2 py-1'>
        <ChevronDown size={12} className='shrink-0 text-faint' />
        <input
          ref={ref}
          value={value}
          maxLength={WATCHLIST_GROUP_NAME_MAX + 10}
          placeholder={t('perp-group-name')}
          aria-label={t('perp-group-name')}
          aria-invalid={error !== null}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            // cmdk's root handles Enter / arrows: keep them in the field
            e.stopPropagation();
            if (e.key === 'Enter') commit();
          }}
          // Leaving a valid name saves it; leaving an empty / invalid one
          // keeps the field (losing focus to a closing menu isn't a cancel)
          onBlur={() => {
            if (value.trim() !== '' && !nameProblemText(value, groups, selfId))
              commit();
          }}
          className={cn(
            'h-6 min-w-0 flex-1 rounded-sm border border-input bg-background px-1.5 text-[11px] outline-none focus-visible:ring-1 focus-visible:ring-ring',
            error && 'border-destructive focus-visible:ring-destructive',
          )}
        />
        <span className='hidden shrink-0 text-[10px] text-faint sm:inline'>
          {t('perp-enter-save-esc-cancel')}
        </span>
      </div>
      {error ? (
        <div className='px-2 pb-1 pl-6 text-[10px] text-destructive'>
          {error}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The 全部合约 tab's star when groups exist (#2276): opens "加入自选到…"
 * instead of starring at once. Picking a group stars into it; "新建分组…"
 * creates one with the symbol; closing without a pick stars nothing. The
 * device's last pick is marked (useLastWatchGroup)
 */
export function AddToGroupStar({
  name,
  groups,
  lastGroup,
  onPick,
  onNewGroup,
  onMenuClosed,
}: {
  /** Contract name for the label */
  name: string;
  groups: readonly WatchGroup[];
  lastGroup: string | null | undefined;
  onPick: (groupId: string | null) => void;
  onNewGroup: () => void;
  onMenuClosed: (e: Event) => void;
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type='button'
          aria-label={t('perp-add-v0-watchlist', { v0: name })}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className='-my-1.5 flex shrink-0 items-center self-stretch px-1.5 text-faint transition-colors hover:text-muted-foreground data-[state=open]:text-warning'
        >
          <Star size={14} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align='end'
        className='min-w-40 text-xs'
        onCloseAutoFocus={onMenuClosed}
        {...keepInMenu}
      >
        <DropdownMenuLabel className='flex items-center gap-1.5 text-[11px] text-muted-foreground'>
          <Star size={13} /> {t('perp-add-to-watchlist-group')}
        </DropdownMenuLabel>
        {[...groups, { id: UNGROUPED, name: t('perp-ungrouped') }].map((g) => {
          const id = g.id === UNGROUPED ? null : g.id;
          return (
            <DropdownMenuItem key={g.id} onSelect={() => onPick(id)}>
              <span className='flex-1 truncate'>{g.name}</span>
              {lastGroup !== undefined && id === lastGroup ? (
                <span className='text-[10px] text-faint'>
                  {t('perp-last-used')}
                </span>
              ) : null}
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onNewGroup}>
          <Plus size={13} /> {t('perp-new-group-ellipsis')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const LAST_GROUP_KEY = 'hoko-watch-last-group';

/**
 * The group the last star went into, on this device (the "上次" (Last) mark).
 * undefined = never picked; null = 「未分组」. Local only: it's a hint for
 * the next pick, not account data
 */
export function useLastWatchGroup(): [
  string | null | undefined,
  (id: string | null) => void,
] {
  const [value, setValue] = useState<string | null | undefined>(() => {
    try {
      const raw = localStorage.getItem(LAST_GROUP_KEY);
      return raw === null ? undefined : raw === '' ? null : raw;
    } catch {
      return undefined;
    }
  });
  const set = (id: string | null) => {
    setValue(id);
    try {
      localStorage.setItem(LAST_GROUP_KEY, id ?? '');
    } catch {}
  };
  return [value, set];
}

/**
 * Drag handle: the only way to drag on touch; shown on hover with a mouse.
 *
 * A tap on it is a tap on the row / header, not nothing: on touch it's always
 * there, 16px wide and as tall as the row, right where a thumb aiming at the
 * contract name lands. It used to swallow its clicks, so those taps did
 * nothing at all and the picker felt broken (iPhone / iPad, 2026-12-22). In a
 * row the click just bubbles to the CommandItem; a header's handle sits next
 * to the fold button, hence `onClick`
 */
function Grip({
  touch,
  scope,
  onPointerDown,
  onClick,
}: {
  touch: boolean;
  scope: 'row' | 'head';
  onPointerDown: (e: ReactPointerEvent) => void;
  onClick?: () => void;
}) {
  return (
    <span
      aria-hidden
      title={t('perp-drag-reorder')}
      onPointerDown={(e) => {
        e.stopPropagation();
        onPointerDown(e);
      }}
      onClick={onClick}
      className={cn(
        'absolute top-1/2 left-0 flex h-full w-4 -translate-y-1/2 cursor-grab touch-none items-center justify-center text-faint active:cursor-grabbing',
        !touch &&
          (scope === 'row'
            ? 'opacity-0 group-hover/row:opacity-100'
            : 'opacity-0 group-hover/head:opacity-100'),
      )}
    >
      <GripVertical size={12} />
    </span>
  );
}

type DragState =
  | { kind: 'group'; id: string; order: string[] }
  | ({ kind: 'item'; from: string } & MoveTarget);

type Section = {
  id: string;
  name: string;
  /** Items in the group, listed here or not */
  total: number;
  /** Listed on this exchange and matching the query, in order */
  rows: PerpContract[];
};

export function WatchlistGroups({
  watchlist,
  rows,
  query,
  current,
  touch,
  listRef,
  editing,
  setEditing,
  focusName,
  onMenuClosed,
  onSelect,
  onToggle,
  onDraggingChange,
  onCreate,
  onRename,
  onDelete,
  onReorderGroups,
  onMove,
}: {
  watchlist: Watchlist;
  /** The watchlist's contracts listed on this exchange */
  rows: readonly PerpContract[];
  /** Upper-cased search query ('' = none) */
  query: string;
  /** The page's current contract (highlighted) */
  current: string;
  touch: boolean;
  /** The picker's CommandList (the drag measures and scrolls it) */
  listRef: RefObject<HTMLDivElement | null>;
  editing: WatchEditing;
  setEditing: (e: WatchEditing) => void;
  focusName: RefObject<(() => void) | null>;
  onMenuClosed: (e: Event) => void;
  onSelect: (symbol: string) => void;
  onToggle: (symbol: string) => void;
  onDraggingChange: (dragging: boolean) => void;
  onCreate: (name: string, symbol?: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onReorderGroups: (fullOrder: string[]) => void;
  onMove: (m: MoveTarget) => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [deleting, setDeleting] = useState<WatchGroup | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  /**
   * The drop, shown until the cache has it: the mutation's optimistic value
   * lands a tick after release (it awaits cancelQueries), and without this
   * the rows would snap back for that tick and then jump again
   */
  const [dropped, setDropped] = useState<DragState | null>(null);
  useEffect(() => {
    // A new watchlist object = the cache moved on (the optimistic value, or
    // the server's answer): the drop is in it, or was refused
    void watchlist;
    setDropped(null);
  }, [watchlist]);
  useEffect(() => {
    if (!dropped) return;
    const id = setTimeout(() => setDropped(null), 1500);
    return () => clearTimeout(id);
  }, [dropped]);

  const searching = query !== '';
  const canDrag = !searching && editing === null;
  const groups = watchlist.groups;
  const noGroups = groups.length === 0;

  const preview = drag ?? dropped;
  const view = useMemo(() => {
    if (preview?.kind === 'group')
      return withGroupOrder(watchlist, mergeGroupOrder(groups, preview.order));
    if (preview?.kind === 'item') return withMove(watchlist, preview);
    return watchlist;
  }, [watchlist, groups, preview]);

  const rowOf = useMemo(() => new Map(rows.map((r) => [r.symbol, r])), [rows]);
  const sections: Section[] = useMemo(
    () =>
      [...view.groups, { id: UNGROUPED, name: t('perp-ungrouped') }].map(
        (g) => {
          const key = g.id === UNGROUPED ? null : g.id;
          const mine = view.items.filter((x) => x.groupId === key);
          const listed = mine
            .map((x) => rowOf.get(x.symbol))
            .filter((r): r is PerpContract => r !== undefined)
            .filter(
              (r) =>
                query === '' ||
                r.base.includes(query) ||
                displaySymbol(r.symbol).includes(query),
            );
          return { id: g.id, name: g.name, total: mine.length, rows: listed };
        },
      ),
    [view, rowOf, query],
  );

  // —— Drag ——
  const swallowClick = useRef(false);
  const dragCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanup.current?.(), []);
  /**
   * Drag feedback. The dragged row / group follows the pointer (`follow`: a
   * translate on top of its live slot); everything else slides to its new
   * place (FLIP: last layout's tops in `anim.prev`, animate the difference);
   * on release the dragged one glides from under the pointer into its slot.
   * Rows are animated relative to their group, which is animated itself —
   * otherwise a moving group's rows would move twice
   */
  const anim = useRef({ on: false, prev: new Map<string, number>() });
  const follow = useRef<{ key: string; y: number; grab: number } | null>(null);
  const elFor = (key: string) =>
    listRef.current?.querySelector<HTMLElement>(
      key.startsWith('row:')
        ? `[data-watch-row="${key.slice(4)}"]`
        : `[data-watch-block="${key.slice(6)}"]`,
    ) ?? null;
  const applyFollow = () => {
    const f = follow.current;
    const el = f && elFor(f.key);
    if (!f || !el) return;
    el.style.transform = '';
    const top = el.getBoundingClientRect().top;
    el.style.transform = `translateY(${f.y - f.grab - top}px)`;
  };
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const a = anim.current;
    const dragged = follow.current?.key;
    const keyOf = (el: HTMLElement) =>
      el.dataset.watchRow
        ? `row:${el.dataset.watchRow}`
        : `block:${el.dataset.watchBlock}`;
    const els = [
      ...list.querySelectorAll<HTMLElement>(
        '[data-watch-block],[data-watch-row]',
      ),
    ];
    for (const el of els)
      if (keyOf(el) !== dragged) for (const x of el.getAnimations()) x.cancel();
    const now = new Map<string, number>();
    for (const el of els)
      if (keyOf(el) !== dragged)
        now.set(keyOf(el), el.getBoundingClientRect().top);
    if (a.on) {
      for (const el of els) {
        const k = keyOf(el);
        const prev = a.prev.get(k);
        const cur = now.get(k);
        if (k === dragged || prev === undefined || cur === undefined) continue;
        let dy = prev - cur;
        if (el.dataset.watchRow) {
          const b = el.closest<HTMLElement>('[data-watch-block]');
          const bk = b ? `block:${b.dataset.watchBlock}` : null;
          if (bk === dragged) continue;
          const bp = bk ? a.prev.get(bk) : undefined;
          const bc = bk ? now.get(bk) : undefined;
          if (bp !== undefined && bc !== undefined) dy -= bp - bc;
        }
        if (Math.abs(dy) > 0.5)
          el.animate(
            [
              { transform: `translateY(${dy}px)` },
              { transform: 'translateY(0)' },
            ],
            { duration: 180, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
          );
      }
    }
    applyFollow();
    a.prev = now;
  });

  /**
   * `handle`: pressed on the ⋮⋮ (touch or mouse); on the row / header body
   * only a mouse drags, a finger there scrolls the list. Either way the drag
   * starts after 4px, a press that doesn't travel stays a tap
   */
  const startDrag = (
    e: ReactPointerEvent,
    what:
      | { kind: 'group'; id: string }
      | { kind: 'item'; symbol: string; from: string },
    handle: boolean,
  ) => {
    if (e.button !== 0) return;
    // A new press: whatever its click is, it isn't the last drag's
    swallowClick.current = false;
    if (!handle && e.pointerType !== 'mouse') return;
    const list = listRef.current;
    if (!list || !canDrag) return;
    dragCleanup.current?.();
    if (handle) e.preventDefault();
    const { pointerId, pointerType, clientX: x0, clientY: y0 } = e;
    const scroll0 = list.scrollTop;
    // Targets from the layout at press time (why: dropIndex in
    // lib/statusbar-watchlist.ts), shifted by how far the list has scrolled
    const blocks = [
      ...list.querySelectorAll<HTMLElement>('[data-watch-block]'),
    ].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        id: el.dataset.watchBlock as string,
        top: r.top,
        bottom: r.bottom,
        mid: r.top + r.height / 2,
      };
    });
    const marks = [
      ...list.querySelectorAll<HTMLElement>('[data-watch-row]'),
    ].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        symbol: el.dataset.watchRow as string,
        block: el.dataset.watchRowBlock as string,
        mid: r.top + r.height / 2,
      };
    });
    const key =
      what.kind === 'group' ? `block:${what.id}` : `row:${what.symbol}`;
    let active = false;
    let lastY = y0;
    let state: DragState | null = null;
    const lift = () => {
      const el = elFor(key);
      if (!el) return;
      follow.current = {
        key,
        y: lastY,
        grab: y0 - el.getBoundingClientRect().top,
      };
      anim.current.on = true;
      onDraggingChange(true);
    };
    const compute = (clientY: number): DragState => {
      const y = clientY + (list.scrollTop - scroll0);
      if (what.kind === 'group') {
        const others = blocks.filter(
          (b) => b.id !== what.id && b.id !== UNGROUPED,
        );
        const order = others.map((b) => b.id);
        order.splice(others.filter((b) => b.mid < y).length, 0, what.id);
        return { kind: 'group', id: what.id, order };
      }
      const first = blocks[0];
      const last = blocks[blocks.length - 1];
      const block =
        blocks.find((b) => y >= b.top && y < b.bottom) ??
        (first && y < first.top ? first : last);
      const id = block?.id ?? UNGROUPED;
      const inBlock = marks.filter(
        (m) => m.block === id && m.symbol !== what.symbol,
      );
      const idx = inBlock.filter((m) => m.mid < y).length;
      return {
        kind: 'item',
        from: what.from,
        symbol: what.symbol,
        groupId: id === UNGROUPED ? null : id,
        before: inBlock[idx]?.symbol ?? null,
      };
    };
    const update = () => {
      const next = compute(lastY);
      if (JSON.stringify(next) !== JSON.stringify(state)) {
        state = next;
        setDrag(next);
      }
    };
    // Auto-scroll near the list's top / bottom edge while dragging
    const timer = setInterval(() => {
      if (!active) return;
      const r = list.getBoundingClientRect();
      const edge = 28;
      const before = list.scrollTop;
      if (lastY < r.top + edge) list.scrollTop -= 8;
      else if (lastY > r.bottom - edge) list.scrollTop += 8;
      if (list.scrollTop !== before) {
        applyFollow();
        update();
      }
    }, 16);
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      lastY = ev.clientY;
      if (!active) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
        active = true;
      }
      if (!follow.current) lift();
      if (follow.current) follow.current.y = lastY;
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'grabbing';
      applyFollow();
      update();
    };
    const finish = (commit: boolean) => {
      cleanup();
      if (!active) return;
      // Glide from under the pointer into the final slot
      const f = follow.current;
      const el = f && elFor(f.key);
      if (f && el) {
        anim.current.prev.set(f.key, el.getBoundingClientRect().top);
        el.style.transform = '';
      }
      follow.current = null;
      setTimeout(() => {
        if (!follow.current) anim.current.on = false;
      }, 300);
      // The click that follows a real drag is swallowed. A mouse's comes in
      // the same task; a finger's comes later, and iOS still sends one after
      // a drag of up to ~10px (the next press ends the wait early, above)
      swallowClick.current = true;
      setTimeout(
        () => {
          swallowClick.current = false;
        },
        pointerType === 'mouse' ? 0 : 400,
      );
      setDrag(null);
      onDraggingChange(false);
      const st = state;
      if (!commit || !st) return;
      if (st.kind === 'group') {
        const full = mergeGroupOrder(groups, st.order);
        if (full.join() === groups.map((g) => g.id).join()) return;
        setDropped(st);
        onReorderGroups(full);
        return;
      }
      const moved = withMove(watchlist, st);
      if (
        moved.symbols.join() === watchlist.symbols.join() &&
        moved.items.every((x, i) => x.groupId === watchlist.items[i]?.groupId)
      )
        return;
      setDropped(st);
      onMove({ symbol: st.symbol, groupId: st.groupId, before: st.before });
    };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) finish(true);
    };
    const cancel = () => finish(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && active) {
        // Ahead of Radix's Esc (document, capture): Esc ends the drag, the
        // picker stays open
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      }
    };
    const cleanup = () => {
      clearInterval(timer);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', onKey, true);
      dragCleanup.current = null;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', onKey, true);
    dragCleanup.current = cleanup;
  };

  const select = (symbol: string) => {
    if (!swallowClick.current) onSelect(symbol);
  };
  const toggleFold = (id: string) => {
    if (swallowClick.current) return;
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  };

  /** Shown groups in display order (hidden ones keep their slots on save) */
  const shownIds = sections
    .filter((s) => s.id !== UNGROUPED && isShown(s))
    .map((s) => s.id);
  const nudge = (id: string, d: -1 | 1) => {
    const i = shownIds.indexOf(id);
    const j = i + d;
    if (i < 0 || j < 0 || j >= shownIds.length) return;
    const next = [...shownIds];
    [next[i], next[j]] = [next[j] as string, next[i] as string];
    onReorderGroups(mergeGroupOrder(groups, next));
  };

  function isShown(s: Section): boolean {
    const isNone = s.id === UNGROUPED;
    // With groups, 「未分组」 stays even when empty: a drop target
    if (isNone && s.total === 0 && (noGroups || searching)) return false;
    if (searching && s.rows.length === 0) return false;
    // Every one of its symbols unlisted on this exchange: hidden, like those
    // symbols themselves (an empty group stays, so it can be filled)
    if (!searching && s.total > 0 && s.rows.length === 0) return false;
    return true;
  }

  const groupMenu = (g: Section) => {
    const i = shownIds.indexOf(g.id);
    return (
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            type='button'
            aria-label={t('perp-group-v0-actions', { v0: g.name })}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className={cn(
              'flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-secondary hover:text-foreground',
              !touch &&
                'opacity-0 focus-visible:opacity-100 group-hover/head:opacity-100 data-[state=open]:opacity-100',
            )}
          >
            <MoreHorizontal size={14} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align='end'
          className='min-w-36 text-xs'
          onCloseAutoFocus={onMenuClosed}
          {...keepInMenu}
        >
          <DropdownMenuItem
            onSelect={() => setEditing({ kind: 'rename', id: g.id })}
          >
            <Pencil size={13} /> {t('perp-rename')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={i <= 0} onSelect={() => nudge(g.id, -1)}>
            <ArrowUp size={13} /> {t('perp-move-up')}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={i < 0 || i >= shownIds.length - 1}
            onSelect={() => nudge(g.id, 1)}
          >
            <ArrowDown size={13} /> {t('perp-move-down')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className='text-destructive focus:text-destructive'
            onSelect={() =>
              setDeleting(groups.find((x) => x.id === g.id) ?? null)
            }
          >
            <Trash2 size={13} /> {t('perp-delete-group')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  };

  const rowMenu = (symbol: string, groupId: string | null) => (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type='button'
          aria-label={t('perp-move-to-group')}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className='flex shrink-0 items-center px-1 text-faint hover:text-foreground'
        >
          <MoreHorizontal size={14} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align='end'
        className='min-w-40 text-xs'
        onCloseAutoFocus={onMenuClosed}
        {...keepInMenu}
      >
        <DropdownMenuLabel className='flex items-center gap-1.5 text-[11px] text-muted-foreground'>
          <FolderInput size={13} /> {t('perp-move-to-group')}
        </DropdownMenuLabel>
        {[...groups, { id: UNGROUPED, name: t('perp-ungrouped') }].map((g) => {
          const id = g.id === UNGROUPED ? null : g.id;
          const here = id === groupId;
          return (
            <DropdownMenuItem
              key={g.id}
              disabled={here}
              onSelect={() => onMove({ symbol, groupId: id, before: null })}
            >
              <Check size={13} className={here ? '' : 'invisible'} />
              <span className='truncate'>{g.name}</span>
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setEditing({ kind: 'new', symbol })}>
          <Plus size={13} /> {t('perp-new-group-ellipsis')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const deletingCount = deleting
    ? watchlist.items.filter((x) => x.groupId === deleting.id).length
    : 0;

  let body: ReactNode = sections.map((s) => {
    if (!isShown(s)) return null;
    const isNone = s.id === UNGROUPED;
    // No groups at all: the flat list of before, no header
    const headless = noGroups && isNone;
    const folded = !searching && collapsed.has(s.id);
    const draggingMe = drag?.kind === 'group' && drag.id === s.id;
    const dropHere =
      drag?.kind === 'item' &&
      (drag.groupId ?? UNGROUPED) === s.id &&
      drag.from !== s.id;
    const draggable = canDrag && !isNone;
    return (
      <div
        key={s.id}
        data-watch-block={s.id}
        className={cn(
          'relative transition-[scale,box-shadow] duration-150',
          draggingMe &&
            'z-30 scale-[1.02] rounded-md bg-popover shadow-black/50 shadow-xl ring-1 ring-primary/60',
        )}
      >
        {headless ? null : editing?.kind === 'rename' && editing.id === s.id ? (
          <GroupNameInput
            initial={s.name}
            groups={groups}
            selfId={s.id}
            focusRef={focusName}
            onSave={(name) => {
              setEditing(null);
              onRename(s.id, name);
            }}
            onCancel={() => setEditing(null)}
          />
        ) : (
          <div
            onPointerDown={(e) => {
              if (draggable) startDrag(e, { kind: 'group', id: s.id }, false);
            }}
            className={cn(
              'group/head relative sticky top-0 z-10 flex items-center gap-1 border-border/60 border-b bg-popover py-1 pr-2 pl-4 transition-colors duration-150',
              dropHere && 'bg-primary/10',
            )}
          >
            {draggable ? (
              <Grip
                touch={touch}
                scope='head'
                onPointerDown={(e) =>
                  startDrag(e, { kind: 'group', id: s.id }, true)
                }
                onClick={() => toggleFold(s.id)}
              />
            ) : null}
            <button
              type='button'
              aria-expanded={!folded}
              onClick={() => toggleFold(s.id)}
              className={cn(
                // The header's own padding is part of the button, or its
                // edges would be dead to a tap (the handle lies on top)
                '-my-1 -ml-4 flex min-w-0 flex-1 items-center gap-1 self-stretch py-1 pl-4 text-left text-[11px] text-muted-foreground hover:text-foreground',
                dropHere && 'text-primary',
              )}
            >
              {folded ? (
                <ChevronRight size={12} className='shrink-0' />
              ) : (
                <ChevronDown size={12} className='shrink-0' />
              )}
              <span className='truncate font-medium'>{s.name}</span>
              <span className='shrink-0 text-faint'>
                {searching ? `${s.rows.length}/${s.total}` : s.total}
              </span>
            </button>
            {isNone ? null : groupMenu(s)}
          </div>
        )}
        {folded
          ? null
          : s.rows.map((c) => {
              const lifted = drag?.kind === 'item' && drag.symbol === c.symbol;
              return (
                <CommandItem
                  key={c.symbol}
                  value={`watch:${c.symbol}`}
                  data-watch-row={c.symbol}
                  data-watch-row-block={s.id}
                  data-watch-lifted={lifted ? '' : undefined}
                  onSelect={() => select(c.symbol)}
                  onPointerDown={(e) => {
                    if (canDrag)
                      startDrag(
                        e,
                        { kind: 'item', symbol: c.symbol, from: s.id },
                        false,
                      );
                  }}
                  className={cn(
                    'group/row relative pointer-coarse:min-h-11 gap-3 pl-5 font-mono transition-[scale,box-shadow] duration-150',
                    c.symbol === current && 'font-semibold text-primary',
                    lifted &&
                      'z-30 scale-[1.03] rounded-md bg-popover! shadow-black/50 shadow-lg ring-1 ring-primary/60',
                  )}
                >
                  {canDrag ? (
                    <Grip
                      touch={touch}
                      scope='row'
                      onPointerDown={(e) =>
                        startDrag(
                          e,
                          { kind: 'item', symbol: c.symbol, from: s.id },
                          true,
                        )
                      }
                    />
                  ) : null}
                  <ContractRowBody
                    row={c}
                    starred
                    onToggle={() => onToggle(c.symbol)}
                    menu={rowMenu(c.symbol, isNone ? null : s.id)}
                    showMenu={touch}
                  />
                </CommandItem>
              );
            })}
        {!folded && !headless && s.rows.length === 0 && s.total === 0 ? (
          <div className='py-2 pl-5 text-[10px] text-faint'>
            {t('perp-no-data')}
          </div>
        ) : null}
      </div>
    );
  });

  if (editing?.kind === 'new') {
    body = (
      <>
        <GroupNameInput
          initial=''
          groups={groups}
          focusRef={focusName}
          onSave={(name) => {
            setEditing(null);
            onCreate(name, editing.symbol);
          }}
          onCancel={() => setEditing(null)}
        />
        {body}
      </>
    );
  }

  return (
    <>
      {body}
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(o) => {
          if (!o) setDeleting(null);
        }}
      >
        <AlertDialogContent {...keepInMenu}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('perp-delete-group-v0', { v0: deleting?.name ?? '' })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('perp-group-v0-symbols-go-back-ungrouped', {
                v0: deletingCount,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t('perp-cancel-delete-group')}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleting) onDelete(deleting.id);
                setDeleting(null);
              }}
            >
              {t('perp-delete-group')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
