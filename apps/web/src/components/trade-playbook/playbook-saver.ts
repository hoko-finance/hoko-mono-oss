import type {
  TradePlaybookDoc,
  TradePlaybookUpdateRequest,
  TradePlaybookView,
} from '@hoko/schemas';
import type { PutPlaybookResult } from '@/lib/trade-playbooks';

/** Typing pauses this long before an autosave goes out */
export const PLAYBOOK_SAVE_DELAY_MS = 1000;

/**
 * Where one playbook's saving stands, as the panel shows it beside the
 * title:
 * - `idle`     just loaded, nothing edited
 * - `pending`  edited, waiting for the typing pause
 * - `saving`   a PUT is out
 * - `saved`    the server has everything typed
 * - `error`    the last PUT failed (network, 429, 5xx); retried by hand
 * - `too-long` over the character cap: nothing is sent until it's shorter
 * - `conflict` another device saved first; `latest` is its version, and
 *              nothing more is sent until the user picks one
 * - `gone`     deleted on another device (404)
 */
export type PlaybookSaveStatus =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error' }
  | { kind: 'too-long' }
  | { kind: 'conflict'; latest: TradePlaybookView }
  | { kind: 'gone' };

export interface PlaybookSaverDeps {
  put: (
    id: string,
    req: TradePlaybookUpdateRequest,
  ) => Promise<PutPlaybookResult>;
  /** A version the server now holds (saved, or adopted after a conflict) */
  onSaved: (p: TradePlaybookView) => void;
  /** Over the character cap (the server would refuse it with a 400) */
  tooLong: (doc: TradePlaybookDoc) => boolean;
  delayMs?: number;
}

/**
 * The autosave queue of one open playbook (#2083).
 *
 * - **Debounced**: an edit waits for a pause in typing; `flush` sends now
 *   (switching playbook, closing the panel, the tab going hidden).
 * - **One request at a time**: each PUT carries `baseUpdatedAt`, the
 *   version the edit is based on, and the next one needs this one's reply
 *   to know it — two in flight would have the second refused as a conflict
 *   with ourselves. Edits made meanwhile wait and go right after.
 * - **Never last-write-wins**: on 409 nothing more is sent until the user
 *   chooses between the other device's version (`takeLatest`) and theirs
 *   (`overwrite`, a PUT based on the version that beat it). A playbook is
 *   a long document; silently dropping one side's edits is the thing the
 *   server's version check exists to prevent.
 * - **Never retried by itself**: a failed save stays failed until the user
 *   retries (or edits again) — a blind resend after an unknown outcome
 *   could land on top of another device's newer save.
 * - The body sent is always the newest whole document, so an edit that
 *   arrives while an older one is out simply replaces what's waiting.
 */
export class PlaybookSaver {
  private base: number;
  private body: TradePlaybookDoc | null = null;
  private title: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight = false;
  /** `flush` was asked for while a PUT was out: send right after it */
  private again = false;
  private status: PlaybookSaveStatus = { kind: 'idle' };
  private listener: ((s: PlaybookSaveStatus) => void) | null = null;
  private onLost: (() => void) | null = null;
  private discarded = false;

  constructor(
    readonly id: string,
    baseUpdatedAt: number,
    private readonly deps: PlaybookSaverDeps,
  ) {
    this.base = baseUpdatedAt;
  }

  get state(): PlaybookSaveStatus {
    return this.status;
  }

  /** The version the next PUT is based on */
  get baseUpdatedAt(): number {
    return this.base;
  }

  /** Something typed hasn't reached the server yet (or is on its way) */
  get dirty(): boolean {
    return this.body !== null || this.title !== null || this.inflight;
  }

  subscribe(cb: (s: PlaybookSaveStatus) => void): () => void {
    this.listener = cb;
    return () => {
      if (this.listener === cb) this.listener = null;
    };
  }

  edit(doc: TradePlaybookDoc): void {
    this.body = doc;
    if (this.blocked()) return;
    this.clearTimer();
    if (this.deps.tooLong(doc)) {
      this.set({ kind: 'too-long' });
      return;
    }
    if (!this.inflight) this.set({ kind: 'pending' });
    this.timer = setTimeout(
      () => this.flush(),
      this.deps.delayMs ?? PLAYBOOK_SAVE_DELAY_MS,
    );
  }

  /** A new title: sent at once (there's no typing pause to wait for) */
  rename(title: string): void {
    this.title = title;
    this.flush();
  }

  /** Send what's waiting now; also the "retry" after a failed save */
  flush(): void {
    this.clearTimer();
    if (this.inflight) {
      this.again = true;
      return;
    }
    if (this.blocked()) return;
    const body = this.body && !this.deps.tooLong(this.body) ? this.body : null;
    const title = this.title;
    if (body === null && title === null) {
      if (this.body !== null) this.set({ kind: 'too-long' });
      return;
    }
    const req: TradePlaybookUpdateRequest = {
      baseUpdatedAt: this.base,
      ...(body ? { body } : {}),
      ...(title !== null ? { title } : {}),
    };
    if (body) this.body = null;
    this.title = null;
    this.inflight = true;
    this.set({ kind: 'saving' });
    void this.deps.put(this.id, req).then((r) => this.settle(r, body, title));
  }

  /**
   * After a conflict: keep this device's text, written over the version
   * that beat it
   */
  overwrite(): void {
    if (this.status.kind !== 'conflict') return;
    this.base = this.status.latest.updatedAt;
    this.set({ kind: 'pending' });
    this.flush();
  }

  /**
   * After a conflict: drop what's unsaved here and continue from the other
   * device's version. Returns it, for the editor to be reloaded with
   */
  takeLatest(): TradePlaybookView | null {
    if (this.status.kind !== 'conflict') return null;
    const latest = this.status.latest;
    this.body = null;
    this.title = null;
    this.base = latest.updatedAt;
    this.deps.onSaved(latest);
    this.set({ kind: 'idle' });
    return latest;
  }

  /**
   * A newer version read from the server while nothing is unsaved here
   * (another device's edit, seen on refetch): continue from it
   */
  adopt(p: TradePlaybookView): boolean {
    if (this.dirty || this.blocked() || p.updatedAt <= this.base) return false;
    this.base = p.updatedAt;
    this.set({ kind: 'idle' });
    return true;
  }

  /**
   * The panel let go of this playbook (switched to another, or closed):
   * whatever is unsaved goes out now, and from here on nobody is watching —
   * a save that then fails can't show its state, so `onLost` is told
   * instead (the panel toasts it)
   */
  detach(onLost: () => void): void {
    this.listener = null;
    this.onLost = onLost;
    this.flush();
    if (this.status.kind === 'too-long' && this.body !== null) onLost();
  }

  /**
   * The playbook is being deleted: nothing unsaved is worth sending (it
   * would only come back 404 and be reported as lost)
   */
  discard(): void {
    this.discarded = true;
    this.listener = null;
    this.onLost = null;
    this.clearTimer();
    this.body = null;
    this.title = null;
    this.status = { kind: 'gone' };
  }

  private settle(
    r: PutPlaybookResult,
    sentBody: TradePlaybookDoc | null,
    sentTitle: string | null,
  ): void {
    this.inflight = false;
    // A late reply for a deleted playbook would put it back in the list
    if (this.discarded) return;
    const again = this.again;
    this.again = false;
    switch (r.kind) {
      case 'ok':
        this.base = r.playbook.updatedAt;
        this.deps.onSaved(r.playbook);
        if (this.body === null && this.title === null) {
          this.set({ kind: 'saved' });
        } else if (again || this.title !== null || this.onLost) {
          this.flush();
        } else if (this.timer === null) {
          // Waiting edits whose timer already fired into the PUT we just
          // finished: they'd otherwise wait for the next keystroke
          this.flush();
        } else {
          this.set({ kind: 'pending' });
        }
        return;
      case 'conflict':
        this.restore(sentBody, sentTitle);
        this.set({ kind: 'conflict', latest: r.playbook });
        break;
      case 'not-found':
        this.body = null;
        this.title = null;
        this.set({ kind: 'gone' });
        break;
      case 'error':
        this.restore(sentBody, sentTitle);
        this.set({ kind: 'error' });
        break;
    }
    this.clearTimer();
    this.onLost?.();
  }

  /** What failed to go out is unsaved again, unless newer text replaced it */
  private restore(body: TradePlaybookDoc | null, title: string | null): void {
    this.body ??= body;
    this.title ??= title;
  }

  /** Waiting on the user: nothing goes out by itself */
  private blocked(): boolean {
    return this.status.kind === 'conflict' || this.status.kind === 'gone';
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private set(s: PlaybookSaveStatus): void {
    this.status = s;
    this.listener?.(s);
  }
}
