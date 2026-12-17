/**
 * Coverage assertions for rebind cleanup (**no database**; reads the drizzle
 * snapshot + the real source).
 *
 * Why this layer exists: `clearExchangeOrderData`
 * (apps/api/src/routes/exchange-accounts.ts) is the single exit for "clearing
 * local data attached to this account row when a rebind flips the account
 * environment", and its correctness criterion is an **enumeration** — every
 * new table keyed by exchange_account_id needs one more delete here. Missing
 * one causes no compile error and unit tests stay green; it's only found when
 * production breaks, and it's the hardest kind to trace:
 *
 * - It happened once: 0018's three perp tables (perp_positions /
 *   perp_plan_orders / perp_plan_order_requests) were missed, and the old
 *   environment's positions and plan orders kept showing under the flipped
 *   account's label;
 * - It happened again: option_settlements was missed. Like fills it's
 *   "append-only entries + onConflictDoNothing dedupe", with dedupe key
 *   (exchange_account_id, exchange_record_id); the two environments' billId
 *   sequences are unrelated, so on a collision a real settlement entry is
 *   silently dropped as a duplicate, and with only a 7-day lookback window it
 *   can never be recovered afterwards.
 *
 * So "every new table must get a decision" is mechanized here: any table in
 * the snapshot with exchange_account_id must either appear in the cleanup
 * function or be explicitly registered in the exemption table below with a
 * reason.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import journal from '../packages/db/drizzle/meta/_journal.json';
import { CLOUD_REBIND_EXEMPT } from './helpers/cloud-fixtures';

interface Snapshot {
  tables: Record<string, { columns: Record<string, unknown> }>;
}

const last = journal.entries[journal.entries.length - 1];
const snapshot: Snapshot = await import(
  `../packages/db/drizzle/meta/${String(last?.idx).padStart(4, '0')}_snapshot.json`
).then((m) => m.default ?? m);

const source = await Bun.file(
  new URL('../apps/api/src/routes/exchange-accounts.ts', import.meta.url)
    .pathname,
).text();

/**
 * The cleanup function body (up to the next top-level declaration) — look for
 * deletes only within it, so matches elsewhere don't mislead
 */
const clearBody = (() => {
  const start = source.indexOf('async function clearExchangeOrderData(');
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf('\n}\n', start);
  return source.slice(start, end);
})();

/**
 * Explicit exemptions: account-scoped tables **not** cleared on rebind, each
 * with a reason.
 * New tables aren't here by default — before adding one, think through what
 * happens when it stays in the database after the environment flips.
 */
const EXEMPT: Record<string, string> = {
  // Copy-trading relationships are user configuration, not trade records:
  // changing keys doesn't mean unfollowing
  'hoko.copy_follows': '跟单关系属用户配置，重绑不应静默解除',
  // Hosted tables' exemptions come in through the seam (#899; the public
  // edition doesn't have these tables)
  ...CLOUD_REBIND_EXEMPT,
};

const accountScoped = Object.entries(snapshot.tables)
  .filter(([, t]) => 'exchange_account_id' in t.columns)
  .map(([name]) => name);

describe('rebind clear coverage: every account-scoped table must be accounted for', () => {
  test('the snapshot does contain account-scoped tables (the assertion itself is not vacuous)', () => {
    expect(accountScoped.length).toBeGreaterThan(5);
  });

  test.each(accountScoped)('%s', (table) => {
    const camel = table
      .replace(/^hoko\./, '')
      .replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
    const cleared = clearBody.includes(`.delete(${camel})`);
    const exempt = EXEMPT[table];
    if (exempt) {
      // An exempt table shouldn't also be cleared — being in both means the
      // reason has gone stale
      expect(
        cleared,
        `${table} 已登记豁免（${exempt}），却又出现在清理函数里`,
      ).toBe(false);
      return;
    }
    expect(
      cleared,
      `${table} 按 exchange_account_id 归属，却不在 clearExchangeOrderData 里：` +
        '重绑翻转环境后它会顶着新账户标记留在库里（去重键撞号会静默丢数据）。' +
        '要么补一条 delete，要么在本文件的 EXEMPT 里登记理由。',
    ).toBe(true);
  });
});

/**
 * perp_position_epochs is keyed by position_key (`<accountId>:…`), not by an
 * exchange_account_id column, so the enumeration above can't see it. Both
 * exits that delete an account's perp_positions must end its rounds too:
 * the row id outlives the binding, and a held round left behind was
 * inherited by the next account's first snapshot — a stale `external` round
 * muting a position Hoko opened, or a `hoko` round threading a live
 * position under a deleted simulated order.
 */
describe('rebind ends the position rounds with the positions', () => {
  // dropAccountMirrors moved to lib/account-teardown.ts (#2333: shared by
  // unbind, cutover and account deletion)
  const sources = [
    source,
    readFileSync(
      new URL('../apps/api/src/lib/account-teardown.ts', import.meta.url),
      'utf8',
    ),
  ];
  const bodyOf = (fn: string) => {
    const src = sources.find((s) => s.includes(`async function ${fn}(`)) ?? '';
    const start = src.indexOf(`async function ${fn}(`);
    expect(start).toBeGreaterThan(-1);
    return src.slice(start, src.indexOf('\n}\n', start));
  };
  test.each(['clearExchangeOrderData', 'dropAccountMirrors'])('%s', (fn) => {
    const body = bodyOf(fn);
    expect(body).toContain('.delete(perpPositions)');
    expect(body).toContain('endAccountPositionRounds(tx, exchangeAccountId)');
  });
});
