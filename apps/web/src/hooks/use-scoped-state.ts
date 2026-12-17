import { useCallback, useRef, useState } from 'react';

/**
 * A piece of state that belongs to one scope and reads as `undefined` as soon
 * as the scope changes — in the same render, not one effect later.
 *
 * For state that must never outlive what it was made for: the chart's picked
 * order and draft line (perp-chart-panel.tsx) are bound to an exchange,
 * environment, trade account and contract. Clearing them in an effect keyed
 * only on exchange + contract let a demo draft survive a switch to a live
 * account and go out there on Confirm, with no dialog (2026-10-21 review);
 * an effect would also leave one render where the old value is still drawn
 * and clickable.
 */
export function useScopedState<T>(
  scope: string,
): [
  T | undefined,
  (next: T | undefined | ((cur: T | undefined) => T | undefined)) => void,
] {
  const [s, setS] = useState<{ scope: string; value?: T }>({ scope });
  // Drop the old value outright (a render-phase update, React re-renders
  // before committing): switching back must not bring a stale draft back
  if (s.scope !== scope) setS({ scope });
  const value = s.scope === scope ? s.value : undefined;
  // The setter keeps one identity (callers put it in effect / memo deps) and
  // writes under the scope of the latest render
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const set = useCallback(
    (next: T | undefined | ((cur: T | undefined) => T | undefined)) =>
      setS((prev) => {
        const sc = scopeRef.current;
        const cur = prev.scope === sc ? prev.value : undefined;
        const v =
          typeof next === 'function'
            ? (next as (cur: T | undefined) => T | undefined)(cur)
            : next;
        return v === undefined ? { scope: sc } : { scope: sc, value: v };
      }),
    [],
  );
  return [value, set];
}
