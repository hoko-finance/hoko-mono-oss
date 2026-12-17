/**
 * #1491: TP/SL strategies are **written** as rule lists only (real database;
 * the group skips when the DB is unreachable, and fails under
 * `REQUIRE_TEST_INFRA=1`).
 *
 * What only a real database shows:
 * - an option rule list fits the template row as stored (the `rules` jsonb
 *   column, `trigger_price_type` NULL under its perp-only CHECK) and reads
 *   back to the same strategy, with canonical limit offsets; a perp rule list
 *   keeps its trigger type under the same CHECK;
 * - phase ④: a single-leg body is refused before anything is written, and a
 *   row still in that format (one that slipped past the phase ③ backfill)
 *   reads back as an empty strategy — no legs, nothing planned, no throw;
 * - an `orders.tpsl` snapshot frozen from a rule-list template keeps the list
 *   and reads back whole;
 * - **propagation**: an order whose live legs were planned from the template,
 *   propagated to the same strategy re-saved, stays on **amend** (same leg
 *   rows, same specs) — no rebind (which would cancel the legs and start a
 *   new group, dropping a TP fill the breakeven ratchet was waiting on).
 *
 * Fixtures use fixed `TEST_*` uuids and `privy_did='test:tpsl-rules-write'`;
 * cleaned before and after.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { templateStrategyColumns } from '../apps/api/src/lib/tpsl-strategy-write';
import { createDb } from '../packages/db/src/client';
import { schema } from '../packages/db/src/index';
import {
  type ConditionalSpec,
  isRetiredSingleLegStrategy,
  type OptionTpslRule,
  type OrderTpslSnapshot,
  optionStrategyLegSources,
  optionStrategyOfTemplateRow,
  planStoredOptionStrategy,
  type StoredOptionStrategyRead,
  type TpslTemplateUpsert,
} from '../packages/schemas/src/index';
import { optionStrategyLegs } from '../packages/schemas/src/planners/legs-testkit';
import {
  applyPropagationItem,
  isSameShape,
  legsMatchSpecs,
} from '../packages/tpsl-domain/src/propagation';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'tpsl-rules-write',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '止盈止损规则清单写入的真库测试',
});

const USER = '00000000-0000-4000-8000-000000149201';
const ACCOUNT = '00000000-0000-4000-8000-000000149202';
const TPL_LEGACY = '00000000-0000-4000-8000-000000149203';
const TPL_RULES = '00000000-0000-4000-8000-000000149204';
const TPL_REFUSED = '00000000-0000-4000-8000-000000149205';
const TPL_PERP = '00000000-0000-4000-8000-000000149206';
const ORDER = '00000000-0000-4000-8000-000000149207';
const RUN = '00000000-0000-4000-8000-000000149208';
const SYMBOL = 'BTC-01JAN99-99999-C';

const { tpslTemplates, orders } = schema;
const conn = () => db as NonNullable<typeof db>;

/**
 * A legacy option strategy as stored before phase ②: what a row that slipped
 * past the phase ③ backfill would hold. Staged TP, a trailing stop tracking
 * from entry, breakeven after the first TP.
 */
const LEGACY = {
  takeProfit: {
    triggerType: 'market_trigger',
    triggerPriceSource: 'premium',
    execution: 'staged',
    stages: [
      { value: '10', ratio: '50', execution: 'limit', limitOffset: '-1.0' },
      { value: '30', ratio: '50' },
    ],
  },
  stopLoss: {
    triggerType: 'market_trigger',
    triggerPriceSource: 'premium',
    execution: 'trailing',
    trailingOffset: '20',
  },
  breakevenAfterTp: true,
} satisfies Pick<
  TpslTemplateUpsert,
  'takeProfit' | 'stopLoss' | 'breakevenAfterTp'
>;

/**
 * The same strategy as a rule list, with a non-canonical limit offset (the
 * write path stores `1`)
 */
const OPTION_RULES: OptionTpslRule[] = [
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '10',
    ratio: '50',
    exec: 'limit',
    offsetPct: '-1.0',
    source: 'premium',
  },
  {
    kind: 'fixed',
    side: 'tp',
    basis: 'change',
    value: '30',
    ratio: '50',
    exec: 'market',
    source: 'premium',
  },
  {
    kind: 'trailing',
    side: 'sl',
    actBasis: 'change',
    cbMode: 'ratio',
    cb: '20',
    ratio: '100',
    source: 'premium',
  },
  { kind: 'breakeven', side: 'sl' },
];

const body = (extra: Partial<TpslTemplateUpsert> = {}): TpslTemplateUpsert => ({
  name: 'test-rules-write',
  scope: 'option',
  mode: 'pro',
  isDefault: false,
  breakevenAfterTp: false,
  optionRules: OPTION_RULES,
  ...extra,
});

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
    sql`delete from hoko.tpsl_templates where user_id = ${USER}::uuid`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}::uuid`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}::uuid`);
}

async function insertTemplate(
  id: string,
  input: TpslTemplateUpsert,
): Promise<typeof tpslTemplates.$inferSelect> {
  const [row] = await conn()
    .insert(tpslTemplates)
    .values({
      id,
      userId: USER,
      name: input.name,
      scope: input.scope,
      mode: input.mode,
      ...templateStrategyColumns(input),
      isDefault: false,
    })
    .returning();
  if (!row) throw new Error('template insert failed');
  return row;
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert({ id: USER, privyDid: 'test:tpsl-rules-write' }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, simulated, status,
       credentials_ciphertext, dek_ciphertext, kms_key_id)
    values (${ACCOUNT}::uuid, ${USER}::uuid, 'okx', true, 'active',
            'test-ciphertext', 'test-dek', 'test-kms')`);
  // A row in the retired single-leg format, stored the way it was before
  // phase ②
  await conn().execute(sql`
    insert into hoko.tpsl_templates
      (id, user_id, name, scope, mode, take_profit, stop_loss, breakeven_after_tp)
    values (${TPL_LEGACY}::uuid, ${USER}::uuid, 'test-legacy', 'option', 'pro',
            ${JSON.stringify(LEGACY.takeProfit)}::jsonb,
            ${JSON.stringify(LEGACY.stopLoss)}::jsonb, true)`);
});

afterAll(async () => {
  if (!DB_UP) return;
  await cleanup();
});

async function row(id: string) {
  const r = await conn().query.tpslTemplates.findFirst({
    where: eq(tpslTemplates.id, id),
  });
  if (!r) throw new Error(`template ${id} missing`);
  return r;
}

describe.skipIf(!DB_UP)(
  'TP/SL rule lists as the only write format (#1491, real DB)',
  () => {
    test('an option rule list is stored in `rules` with canonical offsets and plans', async () => {
      const stored = await insertTemplate(TPL_RULES, body());
      expect(stored.takeProfit).toBeNull();
      expect(stored.stopLoss).toBeNull();
      expect(stored.breakevenAfterTp).toBe(false);
      expect(stored.triggerPriceType).toBeNull();
      expect(stored.laddered).toBe(true);
      expect(stored.trailingStop).toBe(true);
      const rules = optionStrategyOfTemplateRow(await row(TPL_RULES));
      expect(rules.optionRules?.map((r) => [r.side, r.kind])).toEqual([
        ['tp', 'fixed'],
        ['tp', 'fixed'],
        ['sl', 'trailing'],
        ['sl', 'breakeven'],
      ]);
      // Canonical offset text on write
      expect(rules.optionRules?.[0]).toMatchObject({
        exec: 'limit',
        offsetPct: '1',
      });
      const a = planStoredOptionStrategy(rules, AXIS, BOTH);
      expect(a.skipped).toEqual([]);
      expect(a.specs.length).toBeGreaterThan(2);
    });

    test('phase ④: a single-leg body is refused before any write', async () => {
      let caught: unknown;
      try {
        await insertTemplate(
          TPL_REFUSED,
          body({ optionRules: undefined, ...LEGACY }),
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(HTTPException);
      expect((caught as HTTPException).status).toBe(400);
      const none = await conn().query.tpslTemplates.findFirst({
        where: eq(tpslTemplates.id, TPL_REFUSED),
      });
      expect(none).toBeUndefined();
    });

    test('phase ④: a row still in the single-leg format reads as an empty strategy', async () => {
      const r = await row(TPL_LEGACY);
      expect(isRetiredSingleLegStrategy(r)).toBe(true);
      const legacy = optionStrategyOfTemplateRow(r);
      expect(legacy).toEqual({ breakevenAfterTp: false });
      expect(optionStrategyLegSources(legacy)).toEqual({});
      expect(optionStrategyLegs(legacy)).toEqual({ breakevenAfterTp: false });
      expect(planStoredOptionStrategy(legacy, AXIS, { legs: [] })).toEqual({
        specs: [],
        skipped: [],
      });
    });

    test('a perp rule list keeps its trigger type (CHECK holds)', async () => {
      const perp = await insertTemplate(
        TPL_PERP,
        body({
          scope: 'perp',
          optionRules: undefined,
          triggerPriceType: 'mark',
          rules: [
            {
              kind: 'fixed',
              side: 'tp',
              basis: 'change',
              value: '5',
              ratio: '100',
              exec: 'market',
            },
            {
              kind: 'fixed',
              side: 'sl',
              basis: 'change',
              value: '2',
              ratio: '100',
              exec: 'market',
            },
          ],
        }),
      );
      expect(perp.triggerPriceType).toBe('mark');
      expect(perp.rules).toHaveLength(2);
      expect(perp.takeProfit).toBeNull();
    });

    test('the order snapshot keeps the rule list and reads back whole', async () => {
      const tpl = await row(TPL_RULES);
      const snapshot: OrderTpslSnapshot = {
        templateId: tpl.id,
        templateVersion: tpl.version,
        name: tpl.name,
        mode: tpl.mode,
        rules: optionStrategyOfTemplateRow(tpl),
        anchorPremium: '0.02',
        origin: 'direct',
        anchorSource: 'order_price',
        attached: [],
        deferred: [
          { leg: 'takeProfit', reason: 'post_attach' },
          { leg: 'stopLoss', reason: 'post_attach' },
        ],
      };
      await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, simulated, market_type,
         symbol, client_order_id, side, type, price, quantity, filled_quantity,
         avg_fill_price, status, template_id, template_version, tpsl)
      values (${ORDER}::uuid, ${USER}::uuid, ${ACCOUNT}::uuid, 'okx', true,
              'option', ${SYMBOL}, 'testrulesw01', 'buy', 'limit', '0.02', '1',
              '1', '0.02', 'filled', ${TPL_RULES}::uuid, 1,
              ${JSON.stringify(snapshot)}::jsonb)`);
      const back = await conn().query.orders.findFirst({
        where: eq(orders.id, ORDER),
      });
      const frozen = back?.tpsl?.rules as StoredOptionStrategyRead;
      expect(frozen.optionRules).toEqual(snapshot.rules.optionRules);
      expect(frozen.takeProfit).toBeUndefined();
      expect(optionStrategyLegSources(frozen)).toEqual({
        takeProfit: 'premium',
        stopLoss: 'premium',
      });
      // The list's single-leg view (rebuilt from the side shapes the
      // carrier decision and panels read, #1619)
      const view = optionStrategyLegs(frozen);
      expect(view.breakevenAfterTp).toBe(true);
      expect(view.takeProfit?.stages?.map((s) => s.limitOffset)).toEqual([
        '1',
        undefined,
      ]);
      expect(view.stopLoss).toMatchObject({
        execution: 'trailing',
        trailingOffset: '20',
      });
    });

    test('propagation: re-saved as the same rule list, the order stays on amend (no rebind)', async () => {
      const rules = optionStrategyOfTemplateRow(await row(TPL_RULES));
      // Live legs planned from the template as stored
      const live = planStoredOptionStrategy(rules, AXIS, BOTH).specs;
      let n = 0;
      for (const spec of live) {
        n++;
        await conn().execute(sql`
        insert into hoko.conditional_orders
          (user_id, exchange_account_id, exchange, market_type, symbol, kind,
           status, client_order_id, source_order_id, group_id, spec)
        values (${USER}::uuid, ${ACCOUNT}::uuid, 'okx', 'option', ${SYMBOL},
                ${spec.kind}, 'active', ${`testrulesleg${n}`}, ${ORDER}::uuid,
                ${ORDER}::uuid, ${JSON.stringify(spec)}::jsonb)`);
      }
      const before = await conn().execute(sql`
      select id, kind from hoko.conditional_orders
       where source_order_id = ${ORDER}::uuid order by id`);
      // Re-saved through the write path (the raw, non-canonical body again)
      const resaved = optionStrategyOfTemplateRow({
        scope: 'option',
        rules: templateStrategyColumns(body()).rules,
      });
      const planned = planStoredOptionStrategy(resaved, AXIS, BOTH).specs;
      // The run-level hint and the per-order criterion agree: same shape
      expect(isSameShape(rules, resaved)).toBe(true);
      expect(
        legsMatchSpecs(
          live.map((s) => ({ kind: s.kind as 'tp' | 'sl', spec: s })),
          planned,
        ),
      ).toBe(true);

      const outcome = await applyPropagationItem(
        conn(),
        {
          withLocks: async (_a, fn) => ({ acquired: true, value: await fn() }),
          planLegs: async ({ rules: target, anchorPremium }) => {
            const sources = optionStrategyLegSources(target);
            return planStoredOptionStrategy(
              target,
              { ...AXIS, anchorPremium },
              {
                legs: (['takeProfit', 'stopLoss'] as const).filter(
                  (l) => sources[l],
                ),
              },
            );
          },
          newClientOrderId: () => `testrulesnew${++n}`,
        },
        {
          runId: RUN,
          localOrderId: ORDER,
          toVersion: 2,
          targetRules: { name: 'test-rules-write', ...resaved },
          frozenMode: isSameShape(rules, resaved) ? 'amend' : 'rebind',
        },
      );
      expect(outcome.status).toBe('succeeded');
      const after = await conn().execute(sql`
      select id, kind, status, spec from hoko.conditional_orders
       where source_order_id = ${ORDER}::uuid order by id`);
      // Amend: the same rows, still active, carrying the same specs
      expect([...after].map((r) => (r as { id: string }).id)).toEqual(
        [...before].map((r) => (r as { id: string }).id),
      );
      expect(
        [...after].every((r) => (r as { status: string }).status === 'active'),
      ).toBe(true);
      // jsonb doesn't keep key order: compare as objects, ordered by leg
      const byLeg = (xs: ConditionalSpec[]) =>
        [...xs].sort((x, y) =>
          `${x.kind}${x.kind === 'tp' || x.kind === 'sl' ? x.stageIndex : ''}`.localeCompare(
            `${y.kind}${y.kind === 'tp' || y.kind === 'sl' ? y.stageIndex : ''}`,
          ),
        );
      expect(
        byLeg([...after].map((r) => (r as { spec: ConditionalSpec }).spec)),
      ).toEqual(byLeg(live));
    });
  },
);
