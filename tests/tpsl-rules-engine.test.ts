/**
 * #1491: engine reads stored TP/SL strategies in two places — the entry
 * executor (legs for an entry trigger's fill, from the snapshot api froze
 * into `spec.order.template`) and the propagation worker (legs for a
 * template edit, from the run's `target_rules`). Both read through
 * `planStoredOptionStrategy`; this proves they plan a **rule-list** row as
 * the planner does, and (phase ④) that a body still in the retired
 * single-leg format plans nothing instead of failing.
 *
 * The entry half runs on the real database (the executor writes the legs and
 * the order snapshot itself); premium-axis sources only, so no market data
 * is fetched. Fixtures: fixed `TEST_*` uuids, `privy_did='test:tpsl-rules-engine'`.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { EntryExecutor } from '../apps/engine/src/conditional-orders/entry-executor';
import { PropagationWorker } from '../apps/engine/src/conditional-orders/propagation-worker';
import { createDb } from '../packages/db/src/client';
import { schema } from '../packages/db/src/index';
import {
  type ConditionalSpec,
  type EntryOrderSnapshot,
  planStoredOptionStrategy,
  type StoredOptionStrategy,
  type TpslRule,
} from '../packages/schemas/src/index';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'tpsl-rules-engine',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: 'engine 读规则清单的真库测试',
});

const USER = '00000000-0000-4000-8000-000000149211';
const ACCOUNT = '00000000-0000-4000-8000-000000149212';
const ORDER = '00000000-0000-4000-8000-000000149213';
const TPL = '00000000-0000-4000-8000-000000149214';
const SYMBOL = 'BTC-01JAN99-99999-C';
const conn = () => db as NonNullable<typeof db>;

/**
 * Legacy option legs (premium axis), as stored before phase ②: what a row
 * that slipped past the phase ③ backfill would hold
 */
const LEGACY: StoredOptionStrategy = {
  takeProfit: {
    triggerType: 'market_trigger',
    triggerPriceSource: 'premium',
    execution: 'staged',
    stages: [
      { value: '20', ratio: '50' },
      { value: '60', ratio: '50' },
    ],
    trailingTail: { value: '80', trailingOffset: '10', ratio: '25' },
  } satisfies TpslRule,
  stopLoss: {
    triggerType: 'market_trigger',
    triggerPriceSource: 'premium_last',
    execution: 'market',
    value: '30',
  } satisfies TpslRule,
  breakevenAfterTp: true,
};
/**
 * Its rule-list twin, as the phase ② write normalization converted it (the
 * conversion is gone with phase ④; the output is pinned here)
 */
const RULES: StoredOptionStrategy = {
  breakevenAfterTp: false,
  optionRules: [
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '20',
      ratio: '50',
      exec: 'market',
      source: 'premium',
    },
    {
      kind: 'fixed',
      side: 'tp',
      basis: 'change',
      value: '60',
      ratio: '50',
      exec: 'market',
      source: 'premium',
    },
    {
      kind: 'trailing',
      side: 'tp',
      actBasis: 'change',
      act: '80',
      cbMode: 'ratio',
      cb: '10',
      ratio: '25',
      source: 'premium',
    },
    {
      kind: 'fixed',
      side: 'sl',
      basis: 'change',
      value: '30',
      ratio: '100',
      exec: 'market',
      source: 'premium_last',
    },
    { kind: 'breakeven', side: 'sl' },
  ],
};
const AXIS = {
  optionType: 'call' as const,
  anchorPremium: '0.02',
  refPrices: {},
};
const BOTH = { legs: ['takeProfit', 'stopLoss'] as const };

async function cleanup(): Promise<void> {
  if (!db) return;
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}::uuid`,
  );
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}::uuid`);
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}::uuid`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}::uuid`);
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({ id: USER, privyDid: 'test:tpsl-rules-engine' }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, simulated, status,
       credentials_ciphertext, dek_ciphertext, kms_key_id)
    values (${ACCOUNT}::uuid, ${USER}::uuid, 'okx', true, 'active',
            'test-ciphertext', 'test-dek', 'test-kms')`);
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, simulated, market_type,
       symbol, client_order_id, side, type, price, quantity, filled_quantity,
       status)
    values (${ORDER}::uuid, ${USER}::uuid, ${ACCOUNT}::uuid, 'okx', true,
            'option', ${SYMBOL}, 'testrulesen01', 'buy', 'limit', '0.02', '1',
            '0', 'open')`);
});

afterAll(async () => {
  if (!DB_UP) return;
  await cleanup();
});

describe('engine reads rule-list strategies (#1491)', () => {
  test('propagation worker: plans the rule list as the planner does; a retired run plans nothing', async () => {
    const w = new PropagationWorker() as unknown as {
      planLegs(a: {
        order: unknown;
        rules: StoredOptionStrategy;
        anchorPremium: string;
      }): Promise<{ specs: ConditionalSpec[]; skipped: unknown[] }>;
    };
    // Unfilled order: the hard-stop crossing check doesn't fetch a ticker
    const order = {
      id: ORDER,
      symbol: SYMBOL,
      exchange: 'okx',
      exchangeAccountId: ACCOUNT,
      filledQuantity: '0',
    };
    const a = await w.planLegs({ order, rules: RULES, anchorPremium: '0.02' });
    // Two stages + trailing tail + the stop (it covers the whole position,
    // so no breakeven backstop is added)
    expect(a.specs.length).toBe(4);
    expect(a).toStrictEqual(planStoredOptionStrategy(RULES, AXIS, BOTH));
    // Phase ④: no conversion, no throw — an empty plan, said once
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const b = await w.planLegs({
        order,
        rules: LEGACY,
        anchorPremium: '0.02',
      });
      expect(b).toEqual({ specs: [], skipped: [] });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(ORDER);
    } finally {
      warn.mockRestore();
    }
  });

  test.skipIf(!DB_UP)(
    'entry executor (real DB): creates the twin’s legs and freezes the rule list on the order',
    async () => {
      const ex = new EntryExecutor({} as never) as unknown as {
        linkEntryGroup(
          row: unknown,
          account: unknown,
          localOrderId: string,
          px: string,
          order: EntryOrderSnapshot,
        ): Promise<void>;
      };
      const snapshot = {
        underlying: 'BTC',
        settle: 'usd',
        expiryTs: 4_070_908_800_000,
        symbol: SYMBOL,
        priceOption: 'ask',
        quantity: '1',
        execution: 'limit',
        template: { id: TPL, version: 1, name: 'test', mode: 'pro', ...RULES },
      } as unknown as EntryOrderSnapshot;
      await ex.linkEntryGroup(
        {
          groupId: null,
          exchange: 'okx',
          userId: USER,
          symbol: SYMBOL,
        },
        { id: ACCOUNT, simulated: true },
        ORDER,
        '0.02',
        snapshot,
      );
      const legs = await conn().query.conditionalOrders.findMany({
        where: eq(schema.conditionalOrders.sourceOrderId, ORDER),
      });
      const want = planStoredOptionStrategy(RULES, AXIS, BOTH).specs;
      const key = (s: ConditionalSpec) =>
        `${s.kind}:${s.kind === 'tp' || s.kind === 'sl' ? (s.stageIndex ?? '') : ''}:${'trailing' in s && s.trailing ? 't' : ''}:${'breakevenBackstop' in s ? 'b' : ''}`;
      const sort = (xs: ConditionalSpec[]) =>
        [...xs].sort((x, y) => key(x).localeCompare(key(y)));
      expect(sort(legs.map((l) => l.spec))).toEqual(sort(want));
      const order = await conn().query.orders.findFirst({
        where: eq(schema.orders.id, ORDER),
      });
      expect(order?.tpsl?.rules).toEqual(RULES);
      expect(order?.tpsl?.deferred.map((d) => d.reason)).toEqual([
        'entry_trigger_order',
        'entry_trigger_order',
      ]);
    },
  );
});
