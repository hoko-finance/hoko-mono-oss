import { useEffect, useState } from 'react';

/**
 * Subscribes to a CSS media query.
 *
 * If a breakpoint check can use Tailwind's `lg:` classes, don't use this:
 * that's pure CSS, with no first-frame flash and no subscription cost. This is
 * for cases where "the two breakpoints render different trees": small screens
 * put content into a ModalSheet, wide screens lay it out flat. Rendering both
 * and hiding one with `hidden` means carrying the dialog's open state plus a
 * duplicate DOM along.
 *
 * The initial value is read synchronously from matchMedia (not false first
 * and corrected in an effect); otherwise small screens flash the wide layout
 * for one frame.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(
    () => window.matchMedia(query).matches,
  );
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    // The window may have been resized before the subscription was set up
    // (query changed, component mounted after the resize)
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}
