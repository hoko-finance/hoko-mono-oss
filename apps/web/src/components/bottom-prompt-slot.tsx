import { type ReactNode, useLayoutEffect, useRef } from 'react';
import { create } from 'zustand';

/**
 * "有新版本" (New version) and "添加到主屏" (Add to Home Screen) share this one
 * spot at the bottom right / above the tab bar; only one shows at a time, and
 * the update wins — two stacked would both cover content and leave it unclear
 * which to tap first, and a user running the old bundle who installs to the
 * home screen first just installs the old bundle. These two are mounted at
 * different levels (the update bar outside AuthGate, the install hint inside
 * Layout), so this module-level flag is the only way they can inform each
 * other.
 */
export const useUpdatePromptShown = create<boolean>(() => false);

/**
 * Heights of the cards currently on screen, keyed per mounted card. A map
 * rather than "set on mount, remove on unmount": the two cards hand over in
 * one go (the update bar mounts, then the install hint unmounts a render
 * later), and a plain remove on unmount would wipe the room the update bar
 * had just reserved.
 */
const promptHeights = new Map<symbol, number>();

function writePromptSpace() {
  const h = Math.max(0, ...promptHeights.values());
  const root = document.documentElement.style;
  if (h > 0) {
    root.setProperty('--bottom-prompt-space', `calc(${h}px + 0.75rem)`);
  } else {
    root.removeProperty('--bottom-prompt-space');
  }
}

/**
 * The spot both cards share: bottom right on wide screens, a full-width card
 * above the tab bar on small ones. While mounted it publishes its height as
 * `--bottom-prompt-space` (index.css), which <main> adds to its small-screen
 * bottom padding: a fixed card always covers whatever is under it, but with
 * the room reserved the page's last rows can at least be scrolled clear of it
 * (#1931: on the settings page the last rows could never get out from under
 * the install card). Desktop doesn't use the variable — the card is a narrow
 * box in the corner there.
 */
export function BottomPromptSlot({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const key = Symbol('bottom-prompt');
    const measure = () => {
      promptHeights.set(key, el.offsetHeight);
      writePromptSpace();
    };
    measure();
    // The card's height changes with the language, the hint kind and the
    // width (text wraps); happy-dom in the component tests has no observer
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(measure);
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      promptHeights.delete(key);
      writePromptSpace();
    };
  }, []);
  return (
    <div
      ref={ref}
      className='fixed inset-x-4 bottom-[calc(var(--tabbar-h)+0.75rem)] z-50 md:inset-x-auto md:right-6 md:bottom-[calc(var(--statusbar-h)+1.5rem)] md:w-84'
    >
      {children}
    </div>
  );
}
