import type { HapticKind } from '@/platform';

/**
 * Which mutations buzz the phone when they settle (#2340): placing an order
 * (perp limit / market / plan, both option flows) and closing or reversing
 * a position — the moments the user taps a button and waits for the
 * exchange's answer. Accepted = `success`, rejected / failed = `error`.
 *
 * Accepted ≠ filled (root AGENTS.md): the success pattern says the exchange
 * took the order, which is all the toast beside it says too.
 *
 * Cancels, amends, TP/SL edits, settings and the like stay silent: they are
 * frequent, often dragged on the chart, and a buzz on each would wear thin.
 * Executed for every mutation by the MutationCache in providers.tsx (the same
 * exit as error reporting and post-trade sync), so a new order hook is
 * covered once its key is listed here.
 */
const ORDER_MUTATIONS: ReadonlySet<string> = new Set([
  'perp_order',
  'perp_plan_order',
  'perp_position_close',
  'perp_position_reverse',
  'option_novice_order',
  'option_pro_order',
  'option_position_close',
]);

export function orderHaptic(
  mutationKey: unknown,
  outcome: { ok: true } | { ok: false; error: unknown },
): HapticKind | null {
  const name = Array.isArray(mutationKey) ? mutationKey[0] : undefined;
  if (typeof name !== 'string' || !ORDER_MUTATIONS.has(name)) return null;
  if (outcome.ok) return 'success';
  // Cancelled by leaving the page: nothing was rejected
  const e = outcome.error;
  if (e instanceof DOMException && e.name === 'AbortError') return null;
  return 'error';
}
