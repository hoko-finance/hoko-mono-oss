import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

/**
 * Sync triggers must carry the account id (#829).
 *
 * Without accountId, `syncOptionActivity` / `syncPerpActivity` /
 * `syncPerpPositions` resolve the account by exchange: once two accounts are
 * bound on the same exchange, a "sync each account once" loop that drops
 * `account.id` ends up **syncing the first account twice and never the
 * second** — no error, just the second account's orders, fills and positions
 * frozen at binding time forever. accountId is optional in opts and the type
 * system can't catch it, so it's pinned by source:
 *
 * Every call either passes `accountId` in its arguments or uses one of the
 * allowlisted forms below.
 */
const FILES = [
  '../apps/api/src/lib/option-activity.ts',
  '../apps/api/src/lib/perp-activity.ts',
  '../apps/api/src/lib/perp-positions-stream.ts',
  // The last reconcile before keys are destroyed (unbind / cutover /
  // account deletion), moved out of routes/exchange-accounts.ts in #2333
  '../apps/api/src/lib/account-teardown.ts',
] as const;

const CALL = /\b(syncOptionActivity|syncPerpActivity|syncPerpPositions)\(/g;

/**
 * Forms that are correct without accountId:
 * - `userId, 'okx'`: with no syncable account at all, this triggers
 *   auto-provisioning of the dev platform account, so there's no account id
 *   to pass;
 * - `userId, exchange, opts`: when force collides with an in-flight round, it
 *   queues a replay of **the same call**, passing opts through unchanged, so
 *   whether accountId is present is decided by the original call.
 */
const ALLOWED = [/^\s*userId,\s*'okx'/, /^\s*userId,\s*exchange,\s*opts\s*\)/];

/** Takes from after `name(` up to the matching closing parenthesis */
function argsAt(src: string, openParen: number): string {
  let depth = 1;
  for (let i = openParen + 1; i < src.length; i++) {
    const ch = src[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return src.slice(openParen + 1, i + 1);
    }
  }
  return src.slice(openParen + 1);
}

describe('sync triggers carry the account id (#829)', () => {
  for (const file of FILES) {
    test(file, () => {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8');
      const offenders: string[] = [];
      let calls = 0;
      for (const m of src.matchAll(CALL)) {
        const at = m.index ?? 0;
        // The definition itself (`export async function syncX(`) isn't a call
        if (/function\s+$/.test(src.slice(Math.max(0, at - 20), at))) continue;
        calls++;
        const args = argsAt(src, at + m[0].length - 1);
        if (/\baccountId\b/.test(args)) continue;
        if (ALLOWED.some((re) => re.test(args))) continue;
        const line = src.slice(0, at).split('\n').length;
        offenders.push(`${file}:${line} ${m[1]}(${args.trim().slice(0, 80)}`);
      }
      expect(calls).toBeGreaterThan(0);
      expect(offenders).toEqual([]);
    });
  }
});

/**
 * When the server re-invokes an order function with a **derived idempotency
 * key**, accountId must pass through the request's value, not the resolved
 * one (#829 review): the digest includes accountId, so filling in the resolved
 * value would make existing ledger rows (whose digest lacks it) hit 409
 * idempotency_conflict when re-placed on the same lot / template version.
 */
describe('follow-up calls deriving the idempotency key pass through the accountId of the request', () => {
  // The per-lot native attach that this first guarded was retired in #1489;
  // the protection set's native legs make the same derived-key call.
  test('perp protection set native legs → placePerpPlanOrder', () => {
    const src = readFileSync(
      new URL('../apps/api/src/lib/perp-protection-set.ts', import.meta.url),
      'utf8',
    );
    const at = src.indexOf('await placePerpPlanOrder(');
    expect(at).toBeGreaterThan(0);
    const args = argsAt(src, at + 'await placePerpPlanOrder'.length);
    expect(args).toMatch(/\baccountId: req\.accountId\b/);
    expect(args).toMatch(/\bidempotencyKey\b/);
  });
});
