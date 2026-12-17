/**
 * `PUT /options/positions/protection` (#1492 phase 4) end to end on a real
 * DB + Redis with a fake exchange client (the group skips when the infra is
 * unreachable, red under `REQUIRE_TEST_INFRA=1`).
 *
 * What it pins, against the rows engine reads (phase 3's contract):
 * - add / amend / remove / breakeven on-off, the backstop created, moved
 *   with the group, cancelled when not needed or orphaned;
 * - one transaction: a leg that can't be written rolls the whole write back
 *   (nothing new stored, nothing moved);
 * - idempotency: a replay returns the stored receipt and writes nothing; the
 *   same key with other content is `idempotency_conflict`;
 * - CAS: a changed leg on an old revision is `stale`, an unknown one `gone`;
 * - adoption of an order-scoped leg (source order cleared, the order
 *   detached from propagation) and the legs that can't be adopted;
 * - the ack_unknown rebuild reading the position-set gate as "superseded"
 *   (the per-order writers it used to guard were retired in stage 7).
 *
 * No module mocks (they leak across the whole bun run): the OKX factory is
 * swapped with `registerAdapter` and restored in afterAll; market data is
 * preloaded into the process cache under an underlying (`ZZT`) and contracts
 * that exist only here (same approach as perp-protection-row-amend).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import {
  getAdapter,
  type PrivateTradingClient,
  registerAdapter,
} from '../packages/exchange-adapters/src';
import {
  type ConditionalSpec,
  isBreakevenBackstop,
  type OptionProtectionLeg,
  type OptionProtectionSetRequest,
} from '../packages/schemas/src';
import { optionPositionProtectionGroupId } from '../packages/tpsl-domain/src';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'option-protection-set',
  probe: db
    ? async () => {
        await db.execute(sql`select 1`);
        await (await import('../apps/api/src/lib/redis')).redis.ping();
      }
    : undefined,
  what: 'DATABASE_URL / REDIS_URL',
  group: '期权仓位保护集编辑器的真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000149240';
const ACC = '00000000-0000-4000-8000-000000149241';
const TPL = '00000000-0000-4000-8000-000000149242';
const SYMBOL = 'ZZT-26MAR27-1492-C';
const EXPIRY = Date.UTC(2027, 2, 26, 8);
/** Position: 1 contract-unit long at an average premium of 0.05 */
const AVG = '0.05';
/** Live option mark */
const MARK = '0.06';

type Lib = {
  set: typeof import('../apps/api/src/lib/option-protection-set');
  amend: typeof import('../apps/api/src/lib/tpsl-amend');
  cond: typeof import('../apps/api/src/lib/conditional-orders');
  propagate: typeof import('../apps/api/src/lib/tpsl-propagate');
  market: typeof import('../apps/api/src/lib/market');
  crypto: typeof import('../apps/api/src/lib/crypto');
  redis: typeof import('../apps/api/src/lib/redis');
};
let lib: Lib;

let positionQty = '1';
/** The exchange's private read is down (#1547) */
let positionsDown = false;
const fakeClient = {
  getPositions: async () => {
    if (positionsDown) throw new Error('exchange unreachable (test)');
    return livePositions();
  },
  close: async () => {},
} as unknown as PrivateTradingClient;

const livePositions = () => [
  {
    ref: { exchange: 'okx', marketType: 'option', symbol: SYMBOL },
    side: 'long',
    quantity: positionQty,
    entryPrice: AVG,
    markPrice: MARK,
    unrealizedPnl: '0',
  },
];

/**
 * Taken once at module top level and restored in afterAll (why: see
 * perp-tpsl-amendments.test.ts)
 */
const realOkx = getAdapter('okx');

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-b492-${seq.toString(16).padStart(12, '0')}`;
}

const keys: string[] = [];
function key(): string {
  const k = `op-${Date.now().toString(36)}-${keys.length}`;
  keys.push(k);
  return k;
}

async function seedMarket(): Promise<void> {
  const tag = lib.market.marketEnvTag('okx', true);
  const ttl = 10 * 60_000;
  await lib.market.cached(
    `opt:inst-rules:okx${tag}:${SYMBOL}`,
    ttl,
    async () => ({
      lotSize: 0.1,
      minTradeSize: 0.1,
      tickSize: 0.0001,
      tickSizeSteps: [],
    }),
  );
  await lib.market.cached(`tkr:okx${tag}:${SYMBOL}`, ttl, async () => ({
    ref: { exchange: 'okx', marketType: 'option', symbol: SYMBOL },
    last: MARK,
    markPrice: MARK,
    lastTradePrice: MARK,
    ts: Date.now(),
  }));
  await lib.market.cached(`idx:okx${tag}:ZZT`, ttl, async () => '1500');
}

async function clearRows(): Promise<void> {
  if (!db) return;
  await db.execute(sql`
    update hoko.conditional_orders set source_order_id = null
     where user_id = ${USER}`);
  await db.execute(sql`delete from hoko.orders where user_id = ${USER}`);
  await db.execute(
    sql`delete from hoko.conditional_orders where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.option_positions where user_id = ${USER}`,
  );
}

async function cleanup(): Promise<void> {
  if (!db) return;
  await clearRows();
  await db.execute(
    sql`delete from hoko.tpsl_templates where user_id = ${USER}`,
  );
  await db.execute(
    sql`delete from hoko.exchange_accounts where user_id = ${USER}`,
  );
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function seed(): Promise<void> {
  const enc = lib.crypto.encryptCredentials(
    { apiKey: 'test', apiSecret: 'test', passphrase: 'test' },
    { userId: USER, exchange: 'okx', accountId: ACC },
  );
  await conn().execute(
    testUsersInsert({
      id: USER,
      privyDid: 'test:option-protection-set',
      termsVersion: '2026-08-10',
    }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, status, simulated, credentials_ciphertext,
       dek_ciphertext, kms_key_id)
    values (${ACC}, ${USER}, 'okx', 'active', true,
            ${enc.credentialsCiphertext}, ${enc.dekCiphertext},
            ${enc.kmsKeyId})
  `);
  await conn().execute(sql`
    insert into hoko.tpsl_templates (id, user_id, name, scope, mode, version)
    values (${TPL}::uuid, ${USER}::uuid, 'test-1492', 'option', 'pro', 1)`);
}

type Row = {
  id: string;
  kind: string;
  status: string;
  group_id: string | null;
  source_order_id: string | null;
  plan_request_id: string | null;
  revision: number;
  spec: ConditionalSpec & Record<string, unknown>;
  state: Record<string, unknown> | null;
  error: string | null;
  expires_at: Date | string | null;
  client_ref: string | null;
};

async function rows(): Promise<Row[]> {
  return [
    ...(await conn().execute(sql`
      select id, kind, status, group_id, source_order_id, plan_request_id,
             revision, spec, state, error, expires_at, client_ref
        from hoko.conditional_orders
       where user_id = ${USER}
       order by created_at, id`)),
  ] as unknown as Row[];
}
const live = async () =>
  (await rows()).filter((r) => r.status === 'active' || r.status === 'pending');
/** User legs (no backstop), nearest trigger first within a kind */
const userLegs = (rs: Row[]) =>
  rs
    .filter((r) => !isBreakevenBackstop(r.spec))
    .sort(
      (a, b) =>
        a.kind.localeCompare(b.kind) ||
        Number(legSpec(a).trigger?.price ?? 0) -
          Number(legSpec(b).trigger?.price ?? 0),
    );

/** `fields` of the leg's latest `spec_history` entry */
async function lastHistoryFields(id: string): Promise<string[]> {
  const [r] = [
    ...(await conn().execute(sql`
      select spec_history->-1->'fields' as fields
        from hoko.conditional_orders where id = ${id}`)),
  ] as unknown as { fields: string[] | null }[];
  return r?.fields ?? [];
}

function legSpec(r: Row) {
  return r.spec as Extract<ConditionalSpec, { kind: 'tp' | 'sl' }>;
}

function newLeg(
  ref: string,
  side: 'tp' | 'sl',
  trigger: string,
  qty: string,
  extra: Partial<OptionProtectionLeg> = {},
): OptionProtectionLeg {
  return {
    ref,
    side,
    kind: 'fixed',
    trigger,
    qty,
    exec: { type: 'market' },
    src: 'premium',
    origin: { type: 'new' },
    ...extra,
  };
}

/** What the editor seeds from a stored leg (its own fields, as is) */
function seedLeg(
  r: Row,
  ref: string,
  over: Partial<OptionProtectionLeg> = {},
): OptionProtectionLeg {
  const s = legSpec(r);
  const base = Number(s.baseQty ?? positionQty);
  return {
    ref,
    side: s.kind,
    kind: s.trailing ? 'trailing' : 'fixed',
    ...(s.trailing
      ? {
          trigger: s.trailing.activationPrice,
          callback: { type: 'pct', value: s.trailing.callbackPct as string },
        }
      : { trigger: s.trigger?.price as string }),
    qty: String((base * Number(s.ratioPct)) / 100),
    exec: { type: 'market' },
    src: 'premium',
    origin: {
      type: 'existing',
      carrier: 'platform',
      conditionalId: r.id,
      seen: { revision: r.revision },
    },
    ...over,
  };
}

function request(
  legs: OptionProtectionLeg[],
  over: Partial<OptionProtectionSetRequest> = {},
): OptionProtectionSetRequest {
  return {
    exchange: 'okx',
    accountId: ACC,
    symbol: SYMBOL,
    legs,
    remove: [],
    breakeven: false,
    idempotencyKey: key(),
    ...over,
  };
}

const set = (r: OptionProtectionSetRequest) =>
  lib.set.setOptionPositionProtection(USER, r);

/** TP 50/50 at 0.07 / 0.09 + a 50% stop at 0.03, breakeven on */
function staged(): OptionProtectionSetRequest {
  return request(
    [
      newLeg('tp1', 'tp', '0.07', '0.5'),
      newLeg('tp2', 'tp', '0.09', '0.5'),
      newLeg('sl', 'sl', '0.03', '0.5'),
    ],
    { breakeven: true },
  );
}

async function userOrder(opts: {
  status?: string;
  templateId?: string | null;
  filled?: string;
}): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, simulated, market_type,
       symbol, client_order_id, side, type, price, quantity, filled_quantity,
       avg_fill_price, status, origin, template_id, template_version, tpsl)
    values (${id}, ${USER}, ${ACC}, 'okx', true, 'option', ${SYMBOL},
            ${`hk1492o-${id.slice(-6)}`}, 'buy', 'limit', ${AVG}, '1',
            ${opts.filled ?? '1'}, ${AVG},
            ${opts.status ?? 'filled'}::hoko.order_status, 'user',
            ${opts.templateId ?? null}, ${opts.templateId ? 1 : null},
            ${JSON.stringify({
              templateId: opts.templateId ?? undefined,
              templateVersion: opts.templateId ? 1 : undefined,
              rules: { breakevenAfterTp: false },
              currentTemplate: opts.templateId
                ? { id: opts.templateId, version: 1 }
                : 'custom',
              anchorPremium: AVG,
              origin: 'attached',
              attached: [],
              deferred: [],
              amendments: [],
            })}::jsonb)
  `);
  return id;
}

/** An order-scoped leg the opening order's attach would have written */
async function orderLeg(
  orderId: string,
  kind: 'tp' | 'sl',
  price: string,
  status: 'active' | 'pending' | 'triggered' = 'active',
  specOver: Record<string, unknown> = {},
): Promise<string> {
  const id = uid();
  const spec = {
    kind,
    trigger: {
      source: 'premium',
      direction: kind === 'tp' ? 'risesTo' : 'fallsTo',
      price,
      refPrice: AVG,
      absolute: true,
    },
    execution: { type: 'market' },
    ratioPct: '100',
    anchorPremium: AVG,
    ...specOver,
  };
  await conn().execute(sql`
    insert into hoko.conditional_orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol, kind,
       status, group_id, source_order_id, client_order_id, spec, expires_at)
    values (${id}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL}, ${kind},
            ${status}::hoko.conditional_status, ${orderId}, ${orderId},
            ${`c1492-${id.slice(-6)}`}, ${JSON.stringify(spec)}::jsonb,
            ${new Date(EXPIRY).toISOString()}::timestamptz)
  `);
  return id;
}

const byId = async (id: string) => {
  const r = (await rows()).find((x) => x.id === id);
  if (!r) throw new Error(`row ${id}`);
  return r;
};

/**
 * The local long position snapshot (`option_positions`): what the per-leg
 * gates read to tell "the set could take this edit" from "position gone"
 */
async function holdLong(): Promise<void> {
  await conn().execute(sql`
    insert into hoko.option_positions
      (user_id, exchange_account_id, exchange, symbol, side, data, synced_at)
    values (${USER}, ${ACC}, 'okx', ${SYMBOL}, 'long',
            ${JSON.stringify({
              ref: { exchange: 'okx', marketType: 'option', symbol: SYMBOL },
              side: 'long',
              quantity: positionQty,
              entryPrice: AVG,
              markPrice: MARK,
              unrealizedPnl: '0',
            })}::jsonb, now())`);
}

describe.skipIf(!DB_UP)(
  'option position protection set (#1492 phase 4)',
  () => {
    beforeAll(async () => {
      lib = {
        set: await import('../apps/api/src/lib/option-protection-set'),
        amend: await import('../apps/api/src/lib/tpsl-amend'),
        cond: await import('../apps/api/src/lib/conditional-orders'),
        propagate: await import('../apps/api/src/lib/tpsl-propagate'),
        market: await import('../apps/api/src/lib/market'),
        crypto: await import('../apps/api/src/lib/crypto'),
        redis: await import('../apps/api/src/lib/redis'),
      };
      registerAdapter({ ...realOkx, createPrivateClient: () => fakeClient });
      await cleanup();
      await seed();
      await seedMarket();
    });
    afterAll(async () => {
      registerAdapter(realOkx);
      await cleanup();
      for (const k of keys) {
        await lib.redis.redis.del(lib.set.optionReceiptKey(USER, k));
      }
    });
    beforeEach(async () => {
      positionQty = '1';
      positionsDown = false;
      await clearRows();
    });

    test('add: one position group as engine reads it (phase 3 contract)', async () => {
      const req = staged();
      const r = await set(req);
      const groupId = optionPositionProtectionGroupId({
        accountId: ACC,
        symbol: SYMBOL,
        idempotencyKey: req.idempotencyKey,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.receipt).toMatchObject({
        ok: true,
        targetCarrier: 'platform',
        groupId,
      });
      expect(r.receipt.items.map((i) => [i.ref, i.action, i.ok])).toEqual([
        ['tp1', 'placed', true],
        ['tp2', 'placed', true],
        ['sl', 'placed', true],
      ]);
      const all = await rows();
      // Three user legs + the breakeven backstop for the uncovered half
      expect(all).toHaveLength(4);
      for (const row of all) {
        expect(row.status).toBe('active');
        expect(row.group_id).toBe(groupId);
        expect(row.source_order_id).toBeNull();
        expect(row.plan_request_id).toBeNull();
        expect(new Date(row.expires_at as string).getTime()).toBe(EXPIRY);
        const s = legSpec(row);
        expect(s.baseQty).toBe('1');
        expect(s.anchorPremium).toBe(AVG);
        // No position side (it would invert a put's underlying-axis line) and
        // no lot (the base is the whole position)
        expect('positionSide' in s).toBe(false);
        expect('baseLotId' in s).toBe(false);
        expect('marginMode' in s).toBe(false);
      }
      const tp = userLegs(all)
        .filter((x) => x.kind === 'tp')
        .sort(
          (a, b) =>
            Number(legSpec(a).stageIndex) - Number(legSpec(b).stageIndex),
        );
      expect(
        tp.map((x) => [legSpec(x).trigger?.price, legSpec(x).stageIndex]),
      ).toEqual([
        ['0.07', 0],
        ['0.09', 1],
      ]);
      expect(tp.map((x) => legSpec(x).ratioPct)).toEqual(['50', '50']);
      const sl = userLegs(all).find((x) => x.kind === 'sl') as Row;
      expect(legSpec(sl)).toMatchObject({
        ratioPct: '50',
        stageIndex: 0,
        breakevenAfterTp: true,
      });
      const backstop = all.find((x) => isBreakevenBackstop(x.spec)) as Row;
      expect(legSpec(backstop)).toMatchObject({
        kind: 'sl',
        ratioPct: '100',
        breakevenAfterTp: true,
      });
      // client refs live in the editor's own namespace
      expect(all.every((x) => x.client_ref?.startsWith('op'))).toBe(true);
    });

    test('replay: same receipt, nothing written; other content on the key → idempotency_conflict', async () => {
      const req = staged();
      const first = await set(req);
      const before = await rows();
      const again = await set(req);
      expect(again).toEqual(first);
      const after = await rows();
      expect(after.map((x) => [x.id, x.revision])).toEqual(
        before.map((x) => [x.id, x.revision]),
      );
      const conflict = await set({
        ...req,
        legs: req.legs.slice(0, 1),
        breakeven: false,
      });
      expect(conflict).toEqual({
        ok: false,
        status: 409,
        error: 'idempotency_conflict',
      });
    });

    test('a replay whose receipt was lost finds its legs by client_ref', async () => {
      const req = staged();
      await set(req);
      await lib.redis.redis.del(
        lib.set.optionReceiptKey(USER, req.idempotencyKey),
      );
      const before = await rows();
      const again = await set(req);
      expect(again.ok).toBe(true);
      expect((await rows()).map((x) => x.id).sort()).toEqual(
        before.map((x) => x.id).sort(),
      );
    });

    test('amend: changed leg CAS-written, everything regrouped, backstop moved (not recreated)', async () => {
      await set(staged());
      const all = await rows();
      const [tp1, tp2] = userLegs(all).filter((x) => x.kind === 'tp');
      const sl = userLegs(all).find((x) => x.kind === 'sl') as Row;
      const backstop = all.find((x) => isBreakevenBackstop(x.spec)) as Row;
      const req = request(
        [
          seedLeg(tp1 as Row, 'tp1', { trigger: '0.075' }),
          seedLeg(tp2 as Row, 'tp2'),
          seedLeg(sl, 'sl'),
        ],
        { breakeven: true },
      );
      const r = await set(req);
      expect(r.ok && r.receipt.ok).toBe(true);
      if (!r.ok) return;
      expect(r.receipt.items.map((i) => [i.ref, i.action])).toEqual([
        ['tp1', 'amended'],
        ['tp2', 'kept'],
        ['sl', 'kept'],
      ]);
      const after = await live();
      expect(after).toHaveLength(4);
      expect(new Set(after.map((x) => x.group_id))).toEqual(
        new Set<string | null>([r.receipt.groupId ?? null]),
      );
      const tp1After = await byId((tp1 as Row).id);
      expect(legSpec(tp1After).trigger).toMatchObject({
        price: '0.075',
        absolute: true,
      });
      expect(tp1After.revision).toBe((tp1 as Row).revision + 1);
      expect(after.find((x) => isBreakevenBackstop(x.spec))?.id).toBe(
        backstop.id,
      );
    });

    test('stale CAS → 409 with stale / gone, nothing written', async () => {
      await set(staged());
      const [tp1, tp2] = userLegs(await rows()).filter((x) => x.kind === 'tp');
      // tp1 changed elsewhere after the editor read it
      await conn().execute(sql`
      update hoko.conditional_orders set revision = revision + 1
       where id = ${(tp1 as Row).id}`);
      const before = await rows();
      const r = await set(
        request([
          seedLeg(tp1 as Row, 'a', { trigger: '0.072' }),
          seedLeg(tp2 as Row, 'b'),
          {
            ...seedLeg(tp2 as Row, 'x'),
            origin: {
              type: 'existing',
              carrier: 'platform',
              conditionalId: uid(),
              seen: { revision: 0 },
            },
          },
        ]),
      );
      expect(r).toEqual({
        ok: false,
        status: 409,
        error: 'protection_stale',
        stale: ['a'],
        gone: ['x'],
      });
      expect((await rows()).map((x) => [x.id, x.revision, x.group_id])).toEqual(
        before.map((x) => [x.id, x.revision, x.group_id]),
      );
    });

    test('remove: named legs cancelled, the rest untouched; an orphaned backstop goes with the last user leg', async () => {
      await set(staged());
      const all = await rows();
      const [tp1, tp2] = userLegs(all).filter((x) => x.kind === 'tp');
      const sl = userLegs(all).find((x) => x.kind === 'sl') as Row;
      const removal = (r: Row, ref: string) => ({
        ref,
        side: r.kind as 'tp' | 'sl',
        origin: {
          type: 'existing' as const,
          carrier: 'platform' as const,
          conditionalId: r.id,
          seen: { revision: r.revision },
        },
      });
      const r1 = await set(
        request([], { remove: [removal(tp2 as Row, 'tp2')] }),
      );
      expect(r1.ok && r1.receipt.items).toEqual([
        { ref: 'tp2', action: 'canceled', ok: true, carrier: 'platform' },
      ]);
      expect((await byId((tp2 as Row).id)).status).toBe('canceled');
      expect((await byId((tp1 as Row).id)).revision).toBe(
        (tp1 as Row).revision,
      );
      // TP1 + the stop still form a group: its backstop stays
      expect((await live()).some((x) => isBreakevenBackstop(x.spec))).toBe(
        true,
      );

      const r2 = await set(
        request([], {
          remove: [
            removal(await byId((tp1 as Row).id), 'tp1'),
            removal(await byId(sl.id), 'sl'),
          ],
        }),
      );
      expect(r2.ok && r2.receipt.ok).toBe(true);
      expect(await live()).toEqual([]);
      const backstop = (await rows()).find((x) => isBreakevenBackstop(x.spec));
      expect(backstop?.status).toBe('canceled');
      expect(backstop?.error).toBe('backstop_orphaned');
    });

    test('exchange read down: a removal goes through, the legs sent back stay as they are; a new or edited leg still answers 503 (#1547)', async () => {
      await set(staged());
      const before = await rows();
      const legs = userLegs(before);
      const tp2 = legs.filter((x) => x.kind === 'tp')[1] as Row;
      const kept = legs.filter((x) => x.id !== tp2.id);
      const backstop = before.find((x) => isBreakevenBackstop(x.spec)) as Row;
      const removal = {
        ref: 'tp2',
        side: 'tp' as const,
        origin: {
          type: 'existing' as const,
          carrier: 'platform' as const,
          conditionalId: tp2.id,
          seen: { revision: tp2.revision },
        },
      };
      positionsDown = true;

      // A new leg needs the position: refused, nothing written
      const added = await set(
        request(
          [
            ...kept.map((x, i) => seedLeg(x, `k${i}`)),
            newLeg('tp3', 'tp', '0.11', '0.1'),
          ],
          { remove: [removal], breakeven: true },
        ),
      );
      expect(added).toMatchObject({
        ok: false,
        status: 503,
        error: 'position_check_unavailable',
      });
      // So does an edited one (its size / base come from the position)
      const edited = await set(
        request(
          kept.map((x, i) =>
            seedLeg(x, `k${i}`, i === 0 ? { trigger: '0.075' } : {}),
          ),
          { remove: [removal], breakeven: true },
        ),
      );
      expect(edited).toMatchObject({ ok: false, status: 503 });
      // Switching breakeven off would restamp the stop: an edit too
      const flagOff = await set(
        request(
          kept.map((x, i) => seedLeg(x, `k${i}`)),
          { remove: [removal], breakeven: false },
        ),
      );
      expect(flagOff).toMatchObject({ ok: false, status: 503 });
      expect((await byId(tp2.id)).status).toBe('active');

      // What the editor sends for a row's 撤销: every other leg as seen + the
      // removal
      const r = await set(
        request(
          kept.map((x, i) => seedLeg(x, `k${i}`)),
          { remove: [removal], breakeven: true },
        ),
      );
      expect(r.ok && r.receipt.ok).toBe(true);
      expect(r.ok && r.receipt.groupId).toBeUndefined();
      expect(
        r.ok && r.receipt.items.map((i) => `${i.ref}:${i.action}`).sort(),
      ).toEqual(['k0:kept', 'k1:kept', 'tp2:canceled']);
      expect((await byId(tp2.id)).status).toBe('canceled');
      for (const x of kept) {
        const now = await byId(x.id);
        expect(now.revision).toBe(x.revision);
        expect(now.group_id).toBe(x.group_id);
      }
      // TP1 + the stop still form the group: its backstop stays (#1544)
      expect((await byId(backstop.id)).status).toBe('active');

      // A request with no legs never reads the position
      const sl = kept.find((x) => x.kind === 'sl') as Row;
      const tp1 = kept.find((x) => x.kind === 'tp') as Row;
      const r2 = await set(
        request([], {
          remove: [
            {
              ref: 'tp1',
              side: 'tp',
              origin: {
                type: 'existing',
                carrier: 'platform',
                conditionalId: tp1.id,
                seen: { revision: tp1.revision },
              },
            },
          ],
        }),
      );
      expect(r2.ok && r2.receipt.ok).toBe(true);
      expect((await byId(tp1.id)).status).toBe('canceled');
      expect((await byId(sl.id)).status).toBe('active');
    });

    test('removal-only submits reconcile the backstop: the only breakeven stop removed → backstop cancelled; one of two 50% stops removed → a backstop is placed (#1548)', async () => {
      const removal = (r: Row, ref: string) => ({
        ref,
        side: r.kind as 'tp' | 'sl',
        origin: {
          type: 'existing' as const,
          carrier: 'platform' as const,
          conditionalId: r.id,
          seen: { revision: r.revision },
        },
      });
      // (a) TP 50/50 + a 50% breakeven stop + backstop; remove the stop
      await set(staged());
      const a = await rows();
      const sl = userLegs(a).find((x) => x.kind === 'sl') as Row;
      const bs = a.find((x) => isBreakevenBackstop(x.spec)) as Row;
      expect(bs.status).toBe('active');
      const ra = await set(request([], { remove: [removal(sl, 'sl')] }));
      expect(ra.ok && ra.receipt.ok).toBe(true);
      const bsAfter = await byId(bs.id);
      // Not left to lift the deleted stop back as a breakeven stop after TP1
      expect(bsAfter.status).toBe('canceled');
      expect(bsAfter.error).toBe('backstop_not_needed');
      expect(
        (await live()).filter((x) => x.kind === 'tp').map((x) => x.status),
      ).toEqual(['active', 'active']);

      // (b) two 50% stops cover 100%: no backstop; remove one → 50% uncovered
      await clearRows();
      await set(
        request(
          [
            newLeg('tp1', 'tp', '0.07', '0.5'),
            newLeg('tp2', 'tp', '0.09', '0.5'),
            newLeg('sl1', 'sl', '0.03', '0.5'),
            newLeg('sl2', 'sl', '0.02', '0.5'),
          ],
          { breakeven: true },
        ),
      );
      const b = await rows();
      expect(b.some((x) => isBreakevenBackstop(x.spec))).toBe(false);
      const [sl1, sl2] = userLegs(b)
        .filter((x) => x.kind === 'sl')
        .sort(
          (x, y) =>
            Number(legSpec(y).trigger?.price) -
            Number(legSpec(x).trigger?.price),
        ) as [Row, Row];
      const rb = await set(request([], { remove: [removal(sl2, 'sl2')] }));
      expect(rb.ok && rb.receipt.ok).toBe(true);
      const placed = (await live()).filter((x) => isBreakevenBackstop(x.spec));
      expect(placed).toHaveLength(1);
      expect(placed[0]?.group_id).toBe(sl1.group_id);
      expect(placed[0]?.source_order_id).toBeNull();
      // Replaying the same request finds the receipt: no second backstop
      expect(
        (await live()).filter((x) => isBreakevenBackstop(x.spec)),
      ).toHaveLength(1);
    });

    /**
     * #1596: a removal-only request writes `breakeven` onto nothing, so the
     * value is ignored — `true` is accepted like on perps now, and `false`
     * never switches off the flag of the stops left. Two 50% stops, one
     * removed: the backstop follows the remaining stop's own flag (#1548)
     */
    const removeOneOfTwoStops = async (breakeven: boolean) => {
      await clearRows();
      await set(
        request(
          [
            newLeg('tp1', 'tp', '0.07', '0.5'),
            newLeg('tp2', 'tp', '0.09', '0.5'),
            newLeg('sl1', 'sl', '0.03', '0.5'),
            newLeg('sl2', 'sl', '0.02', '0.5'),
          ],
          { breakeven: true },
        ),
      );
      const [keep, gone] = userLegs(await rows())
        .filter((x) => x.kind === 'sl')
        .sort(
          (x, y) =>
            Number(legSpec(y).trigger?.price) -
            Number(legSpec(x).trigger?.price),
        ) as [Row, Row];
      expect(
        (keep.spec as { breakevenAfterTp?: boolean }).breakevenAfterTp,
      ).toBe(true);
      const r = await set(
        request([], {
          remove: [
            {
              ref: 'sl2',
              side: 'sl',
              origin: {
                type: 'existing',
                carrier: 'platform',
                conditionalId: gone.id,
                seen: { revision: gone.revision },
              },
            },
          ],
          breakeven,
        }),
      );
      const kept = await byId(keep.id);
      const backstops = (await live())
        .filter((x) => isBreakevenBackstop(x.spec))
        .map((b) => {
          const spec = b.spec as Record<string, unknown>;
          // Ids, revisions and timestamps differ between runs by construction
          return {
            sameGroup: b.group_id === keep.group_id,
            status: b.status,
            breakevenAfterTp: spec.breakevenAfterTp,
            quantity: spec.quantity,
            ratioPct: spec.ratioPct,
          };
        });
      return { r, kept, gone: await byId(gone.id), backstops };
    };

    test('removal-only with breakeven true: accepted, and ends exactly like false (#1596)', async () => {
      const on = await removeOneOfTwoStops(true);
      expect(on.r.ok && on.r.receipt.ok).toBe(true);
      expect(on.gone.status).toBe('canceled');
      expect(on.backstops).toHaveLength(1);
      expect(on.backstops[0]?.sameGroup).toBe(true);
      const off = await removeOneOfTwoStops(false);
      expect(off.r.ok && off.r.receipt.ok).toBe(true);
      expect(off.backstops).toEqual(on.backstops);
      expect(off.kept.spec).toEqual(on.kept.spec);
    });

    test('removal-only with breakeven false: the stop left keeps its breakeven, never switched off by the request (#1596)', async () => {
      const off = await removeOneOfTwoStops(false);
      expect(off.r.ok && off.r.receipt.ok).toBe(true);
      expect(off.kept.status).toBe('active');
      expect(
        (off.kept.spec as { breakevenAfterTp?: boolean }).breakevenAfterTp,
      ).toBe(true);
      expect(off.backstops).toEqual([
        expect.objectContaining({ breakevenAfterTp: true, sameGroup: true }),
      ]);
    });

    test('breakeven off: stops lose the flag and the backstop is cancelled', async () => {
      await set(staged());
      const all = await rows();
      const legs = userLegs(all);
      const r = await set(
        request(
          legs.map((x, i) => seedLeg(x, `l${i}`)),
          { breakeven: false },
        ),
      );
      expect(r.ok && r.receipt.ok).toBe(true);
      const after = await live();
      expect(after.some((x) => isBreakevenBackstop(x.spec))).toBe(false);
      const sl = after.find((x) => x.kind === 'sl') as Row;
      expect(
        (legSpec(sl) as Extract<ConditionalSpec, { kind: 'sl' }>)
          .breakevenAfterTp,
      ).toBe(false);
      const gone = (await rows()).find((x) => isBreakevenBackstop(x.spec));
      expect(gone?.error).toBe('backstop_not_needed');
      // #1597: the history names the flag the regroup switched (was only
      // ["groupId"])
      expect(await lastHistoryFields(sl.id)).toContain('breakevenAfterTp');
    });

    test('the position grew, the set is resubmitted as it is: the history names ratioPct and baseQty the regroup restated (#1597)', async () => {
      await set(staged());
      const legs = userLegs(await rows());
      const sl = legs.find((x) => x.kind === 'sl') as Row;
      expect(legSpec(sl).baseQty).toBe('1');
      positionQty = '2';
      try {
        const r = await set(
          request(
            legs.map((x, i) => seedLeg(x, `l${i}`)),
            { breakeven: true },
          ),
        );
        expect(r.ok && r.receipt.ok).toBe(true);
        const after = await byId(sl.id);
        expect(legSpec(after).baseQty).toBe('2');
        expect(after.revision).toBe(sl.revision + 1);
        const fields = await lastHistoryFields(sl.id);
        expect(fields).toEqual(expect.arrayContaining(['ratioPct', 'baseQty']));
        // The column is listed exactly when the group moved
        expect(fields.includes('groupId')).toBe(after.group_id !== sl.group_id);
      } finally {
        positionQty = '1';
      }
    });

    test('the user stop filled, then a TP is moved: the backstop stays, on the live base (#1544, #1570)', async () => {
      // TP 50/50 + a 50% stop with breakeven → a backstop for the other half
      await set(staged());
      const all = await rows();
      const b = all.find((x) => isBreakevenBackstop(x.spec)) as Row;
      const sl = userLegs(all).find((x) => x.kind === 'sl') as Row;
      // The user's own stop executed: half the position is gone
      await conn().execute(sql`
        update hoko.conditional_orders set status = 'done'
         where id = ${sl.id}`);
      positionQty = '0.5';
      const tps = userLegs(all).filter((x) => x.kind === 'tp');
      // What the editor sends now: the live TPs (sized on the live 0.5),
      // one TP moved, breakeven on — a set with no stop carries it since
      // #1645 (the editor seeds it on from the backstop)
      const editTps = (breakeven: boolean) =>
        request(
          tps.map((x, i) =>
            seedLeg(x, `t${i}`, {
              qty: '0.2',
              ...(i === 0 ? { trigger: '0.075' } : {}),
            }),
          ),
          { breakeven },
        );
      const r = await set(editTps(true));
      expect(r.ok && r.receipt.ok).toBe(true);
      if (!r.ok) return;
      const after = await byId(b.id);
      expect(after.status).toBe('active');
      expect(after.group_id).toBe(r.receipt.groupId as string);
      // #1570: the new group's base (the live 0.5 its legs were written
      // on), everything else as it was
      expect(after.spec).toEqual({ ...b.spec, baseQty: '0.5' });
      // The user unticks breakeven on that stop-less set (#1645): it goes
      const off = await set(editTps(false));
      expect(off.ok && off.receipt.ok).toBe(true);
      expect((await byId(b.id)).status).toBe('canceled');
    });

    test('TPs only + breakeven (#1645): a dormant premium backstop for the whole position', async () => {
      const r = await set(
        request(
          [
            newLeg('tp1', 'tp', '0.07', '0.5'),
            newLeg('tp2', 'tp', '0.09', '0.5'),
          ],
          { breakeven: true },
        ),
      );
      expect(r.ok && r.receipt.ok).toBe(true);
      if (!r.ok) return;
      const backstops = (await live()).filter((x) =>
        isBreakevenBackstop(x.spec),
      );
      expect(backstops).toHaveLength(1);
      expect(backstops[0]?.group_id).toBe(r.receipt.groupId);
      expect(backstops[0]?.spec).toMatchObject({
        kind: 'sl',
        ratioPct: '100',
        breakevenAfterTp: true,
        trigger: { source: 'premium', direction: 'fallsTo' },
      });
      const spec = backstops[0]?.spec as
        | { trigger: { price?: string } }
        | undefined;
      expect(spec?.trigger.price).toBeUndefined();
    });

    test('breakeven on later: a backstop is created for the new group', async () => {
      const plain = request([
        newLeg('tp1', 'tp', '0.07', '0.5'),
        newLeg('tp2', 'tp', '0.09', '0.5'),
        newLeg('sl', 'sl', '0.03', '0.5'),
      ]);
      const first = await set(plain);
      expect((await rows()).some((x) => isBreakevenBackstop(x.spec))).toBe(
        false,
      );
      const legs = userLegs(await rows());
      const r = await set(
        request(
          legs.map((x, i) => seedLeg(x, `l${i}`)),
          { breakeven: true },
        ),
      );
      expect(r.ok && r.receipt.ok).toBe(true);
      if (!r.ok || !first.ok) return;
      const backstop = (await live()).find((x) => isBreakevenBackstop(x.spec));
      expect(backstop?.group_id).toBe(r.receipt.groupId);
    });

    test('one transaction: a changed leg that fails rolls the new leg back too', async () => {
      await set(
        request([
          newLeg('tp', 'tp', '0.08', '1'),
          newLeg('sl', 'sl', '0.03', '1'),
        ]),
      );
      const before = await rows();
      const tp = before.find((x) => x.kind === 'tp') as Row;
      const sl = before.find((x) => x.kind === 'sl') as Row;
      // The stop moved to 0.065 while the mark is 0.06: crossed on write
      const r = await set(
        request([
          seedLeg(tp, 'tp'),
          seedLeg(sl, 'sl', { trigger: '0.065' }),
          newLeg('tp2', 'tp', '0.1', '0.5'),
        ]),
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.receipt.ok).toBe(false);
      const item = (ref: string) => r.receipt.items.find((i) => i.ref === ref);
      expect(item('sl')).toMatchObject({
        ok: false,
        error: 'trigger_price_crossed',
      });
      expect(item('tp2')).toMatchObject({
        ok: false,
        error: 'platform_write_rolled_back',
      });
      expect(item('tp')).toMatchObject({
        ok: false,
        error: 'platform_write_rolled_back',
      });
      expect(
        (await rows()).map((x) => [x.id, x.revision, x.group_id, x.status]),
      ).toEqual(before.map((x) => [x.id, x.revision, x.group_id, x.status]));
    });

    test('one transaction: a named leg that moved on before the write (triggered) rolls everything back', async () => {
      await set(
        request([
          newLeg('tp', 'tp', '0.08', '1'),
          newLeg('sl', 'sl', '0.03', '1'),
        ]),
      );
      const before = await rows();
      const tp = before.find((x) => x.kind === 'tp') as Row;
      const sl = before.find((x) => x.kind === 'sl') as Row;
      const req = request([
        seedLeg(tp, 'tp'),
        seedLeg(sl, 'sl'),
        newLeg('tp2', 'tp', '0.1', '0.5'),
      ]);
      const current = new Map(
        [tp, sl].map((x) => {
          const cur = lib.set.optionCurrentOf(
            x as unknown as Parameters<typeof lib.set.optionCurrentOf>[0],
          );
          if (!cur) throw new Error('current');
          return [cur.key, cur];
        }),
      );
      const ops = lib.set.classifyOptionLegs(req.legs, current);
      // Engine fires the stop between the checks and the write
      await conn().execute(sql`
      update hoko.conditional_orders
         set status = 'triggered', revision = revision + 1
       where id = ${sl.id}`);
      const out = await lib.set.writeOptionPlatformLegs({
        userId: USER,
        req,
        accountId: ACC,
        groupId: optionPositionProtectionGroupId({
          accountId: ACC,
          symbol: SYMBOL,
          idempotencyKey: req.idempotencyKey,
        }),
        frame: {
          optionType: 'call',
          avgPremium: 0.05,
          qty: 1,
          refPrices: {},
          currentPremium: { premium: MARK },
        },
        expiryTs: EXPIRY,
        layout: lib.set.optionGroupLayout(req.legs, 1, () => 0.06),
        builtSpecs: new Map([
          [
            'tp2',
            {
              kind: 'tp',
              trigger: {
                source: 'premium',
                direction: 'risesTo',
                price: '0.1',
                refPrice: AVG,
                absolute: true,
              },
              execution: { type: 'market' },
              ratioPct: '50',
              stageIndex: 1,
              anchorPremium: AVG,
              baseQty: '1',
            },
          ],
        ]),
        renew: async () => true,
        priorIds: [tp.id, sl.id],
        scope: {
          userId: USER,
          accountId: ACC,
          symbol: SYMBOL,
          side: 'long',
          marketType: 'option',
        },
        current,
        places: ops.flatMap((o) => (o.op === 'place' ? [o.leg] : [])),
        replacements: [],
        regroups: ops.flatMap((o) => (o.op === 'regroup' ? [o] : [])),
      });
      expect(out.get('sl')).toEqual({ ok: false, error: 'order_gone' });
      expect(out.get('tp2')).toEqual({
        ok: false,
        error: 'platform_write_rolled_back',
      });
      const after = await rows();
      expect(after).toHaveLength(before.length);
      expect((await byId(tp.id)).group_id).toBe(tp.group_id);
      expect((await byId(tp.id)).revision).toBe(tp.revision);
    });

    test('adoption: an order-scoped leg joins the position set and its order leaves propagation', async () => {
      const order = await userOrder({ templateId: TPL });
      const tpLeg = await orderLeg(order, 'tp', '0.08');
      const slLeg = await orderLeg(order, 'sl', '0.03');
      const inflightBefore = await lib.propagate.listInflightOrders(USER, TPL);
      expect(inflightBefore.orders.map((o) => o.localOrderId)).toContain(order);

      const tpRow = await byId(tpLeg);
      const r = await set(request([seedLeg(tpRow, 'tp', { qty: '1' })]));
      expect(r.ok && r.receipt.ok).toBe(true);
      if (!r.ok) return;
      // Adoption is a change of the leg (CAS'd against what the user saw)
      expect(r.receipt.items).toEqual([
        {
          ref: 'tp',
          action: 'amended',
          ok: true,
          carrier: 'platform',
          id: tpLeg,
        },
      ]);
      const adopted = await byId(tpLeg);
      expect(adopted.source_order_id).toBeNull();
      expect(adopted.plan_request_id).toBeNull();
      expect(adopted.group_id).toBe(r.receipt.groupId as string);
      expect(adopted.revision).toBe(tpRow.revision + 1);
      expect(legSpec(adopted)).toMatchObject({
        baseQty: '1',
        anchorPremium: AVG,
        ratioPct: '100',
      });
      expect('positionSide' in legSpec(adopted)).toBe(false);
      // The leg the request didn't name stays the order's, untouched
      const untouched = await byId(slLeg);
      expect(untouched.source_order_id).toBe(order);
      expect(untouched.revision).toBe(0);

      const [o] = [
        ...(await conn().execute(sql`
        select template_id, template_version, tpsl from hoko.orders
         where id = ${order}`)),
      ] as {
        template_id: string | null;
        template_version: number | null;
        tpsl: {
          currentTemplate: unknown;
          amendments: Record<string, unknown>[];
        };
      }[];
      expect(o?.template_id).toBeNull();
      expect(o?.template_version).toBeNull();
      expect(o?.tpsl.currentTemplate).toBe('custom');
      expect(o?.tpsl.amendments.at(-1)).toMatchObject({
        kind: 'template_rebound',
        actor: 'user',
        to: 'custom',
        reason: 'position_protection',
        legIds: [tpLeg],
      });
      const inflightAfter = await lib.propagate.listInflightOrders(USER, TPL);
      expect(inflightAfter.orders.map((x) => x.localOrderId)).not.toContain(
        order,
      );
    });

    test('legs that are not adoptable → 422 leg_not_adoptable; a triggered removal → 409 gone', async () => {
      // pending: its order hasn't filled
      const unfilled = await userOrder({ status: 'open', filled: '0' });
      const pending = await orderLeg(unfilled, 'tp', '0.08', 'pending');
      expect(
        await set(request([seedLeg(await byId(pending), 'p', { qty: '1' })])),
      ).toMatchObject({ ok: false, status: 422, error: 'leg_not_adoptable' });

      // its opening order is still filling
      const filling = await userOrder({ status: 'partiallyFilled' });
      const active = await orderLeg(filling, 'tp', '0.085');
      expect(
        await set(request([seedLeg(await byId(active), 'f', { qty: '1' })])),
      ).toMatchObject({ ok: false, status: 422, error: 'leg_not_adoptable' });

      // a close child order of the leg is resting
      const done = await userOrder({});
      const fired = await orderLeg(done, 'tp', '0.09');
      const child = uid();
      await conn().execute(sql`
      insert into hoko.orders
        (id, user_id, exchange_account_id, exchange, market_type, symbol,
         client_order_id, side, type, quantity, filled_quantity, status,
         origin, conditional_order_id)
      values (${child}, ${USER}, ${ACC}, 'okx', 'option', ${SYMBOL},
              ${`hk1492c-${child.slice(-6)}`}, 'sell', 'limit', '1', '0',
              'open'::hoko.order_status, 'engine', ${fired})`);
      expect(
        await set(request([seedLeg(await byId(fired), 'c', { qty: '1' })])),
      ).toMatchObject({ ok: false, status: 422, error: 'leg_not_adoptable' });

      // triggered: kept → 422, removed → 409 gone
      const trig = await orderLeg(done, 'sl', '0.03', 'triggered');
      const trigRow = await byId(trig);
      expect(
        await set(request([seedLeg(trigRow, 't', { qty: '1' })])),
      ).toMatchObject({ ok: false, status: 422, error: 'leg_not_adoptable' });
      expect(
        await set(
          request([], {
            remove: [
              {
                ref: 't',
                side: 'sl',
                origin: {
                  type: 'existing',
                  carrier: 'platform',
                  conditionalId: trig,
                  seen: { revision: trigRow.revision },
                },
              },
            ],
          }),
        ),
      ).toEqual({
        ok: false,
        status: 409,
        error: 'protection_stale',
        stale: [],
        gone: ['t'],
      });
    });

    test('several opening orders, each with a partial limit stop: sent back unedited they pass; edited, the shape rule applies (#1543)', async () => {
      // 1 contract built by two orders of 0.5, each with a TP and a limit
      // stop closing only its own fill (the per-order path's shape)
      const limit = { execution: { type: 'limit', limitOffsetPct: '1' } };
      const a = await userOrder({ filled: '0.5' });
      const b = await userOrder({ filled: '0.5' });
      const tpA = await orderLeg(a, 'tp', '0.08');
      const slA = await orderLeg(a, 'sl', '0.03', 'active', limit);
      const tpB = await orderLeg(b, 'tp', '0.09');
      const slB = await orderLeg(b, 'sl', '0.035', 'active', limit);
      const asSeen = async (legId: string, ref: string, edit = {}) => {
        const r = await byId(legId);
        return seedLeg(r, ref, {
          qty: '0.5',
          ...(r.kind === 'sl'
            ? { exec: { type: 'limit', offsetPct: '1' } as const }
            : {}),
          ...edit,
        });
      };
      const tpARow = await byId(tpA);
      const removeTpA = {
        remove: [
          {
            ref: 'tpA',
            side: 'tp' as const,
            origin: {
              type: 'existing' as const,
              carrier: 'platform' as const,
              conditionalId: tpA,
              seen: { revision: tpARow.revision },
            },
          },
        ],
      };

      // Edited stop: this submission's own shape → refused, nothing written
      const edited = await set(
        request(
          [
            await asSeen(slA, 'slA', { trigger: '0.032' }),
            await asSeen(tpB, 'tpB'),
            await asSeen(slB, 'slB'),
          ],
          removeTpA,
        ),
      );
      expect(edited).toMatchObject({
        ok: false,
        status: 422,
        error: 'staged_limit_unsupported',
      });
      expect((await byId(tpA)).status).toBe('active');

      // "Cancel the first order's TP": the stops come back as seen → passes
      const r = await set(
        request(
          [
            await asSeen(slA, 'slA'),
            await asSeen(tpB, 'tpB'),
            await asSeen(slB, 'slB'),
          ],
          removeTpA,
        ),
      );
      expect(r.ok && r.receipt.ok).toBe(true);
      expect((await byId(tpA)).status).toBe('canceled');
      // Both stops adopted as they were: still limit, each half the position
      for (const id of [slA, slB]) {
        const row = await byId(id);
        expect(row.source_order_id).toBeNull();
        expect(legSpec(row)).toMatchObject({
          baseQty: '1',
          ratioPct: '50',
          execution: { type: 'limit', limitOffsetPct: '1' },
        });
      }
    });

    test('ack_unknown rebuild on a position the set protects: superseded through the real attach — no legs, no failure mark, out of propagation (#1492 stage 7)', async () => {
      // An ack_unknown template order: the shape option-order's catch branch
      // leaves (nothing attached, no history), reconciled to filled
      const order = await userOrder({ templateId: TPL });
      await conn().execute(
        sql`update hoko.orders set reject_reason = 'ack_unknown' where id = ${order}`,
      );
      await holdLong();
      const r = await set(request([newLeg('sl', 'sl', '0.03', '1')]));
      expect(r.ok && r.receipt.ok).toBe(true);

      const { orders } = await import('../packages/db/src/schema');
      const { eq } = await import('drizzle-orm');
      const [row] = await conn()
        .select()
        .from(orders)
        .where(eq(orders.id, order));
      if (!row) throw new Error('order row missing');
      // No injected stub: the real attach runs into attachCore's
      // position-set gate under the close lock
      expect(await lib.amend.rebuildProtectionAfterAckUnknown(row)).toBe(
        'superseded',
      );
      // Nothing was built next to the position set
      expect((await live()).every((x) => x.source_order_id === null)).toBe(
        true,
      );
      const [after] = await conn()
        .select()
        .from(orders)
        .where(eq(orders.id, order));
      expect(after?.templateId).toBeNull();
      expect(after?.tpsl?.deferred ?? []).toEqual([]);
      expect(after?.tpsl?.currentTemplate).toBe('custom');
      expect(after?.tpsl?.amendments).toMatchObject([
        {
          kind: 'template_rebound',
          actor: 'system',
          to: 'custom',
          reason: 'position_protection',
        },
      ]);
      // ... and the next sync round leaves it alone
      expect(
        (await lib.amend.ackUnknownRebuildCandidates(ACC)).map((o) => o.id),
      ).not.toContain(order);
    });

    test('validation inside the lock: a leg larger than the position, a short-only contract', async () => {
      expect(
        await set(request([newLeg('tp', 'tp', '0.08', '1.5')])),
      ).toMatchObject({
        ok: false,
        status: 422,
        error: 'qty_exceeds_position',
      });
      expect(
        await set(request([newLeg('tp', 'tp', '0.08', '0.55')])),
      ).toMatchObject({ ok: false, status: 422, error: 'qty_off_grid' });
      expect(
        await set(request([newLeg('tp', 'tp', '0.055', '1')])),
      ).toMatchObject({
        ok: false,
        status: 422,
        error: 'trigger_price_crossed',
      });
      positionQty = '0';
      expect(
        await set(request([newLeg('tp', 'tp', '0.08', '1')])),
      ).toMatchObject({ ok: false, status: 422, error: 'position_gone' });
      expect(await rows()).toEqual([]);
    });

    test('a duplicate trigger price on one side is refused, against unnamed live legs too', async () => {
      const order = await userOrder({});
      await orderLeg(order, 'tp', '0.08');
      expect(
        await set(request([newLeg('tp', 'tp', '0.08', '0.5')])),
      ).toMatchObject({ ok: false, status: 422, error: 'duplicate_leg_price' });
    });

    // —— #1492 phase 6: per-leg writers vs the position set ——

    test('per-leg PATCH: a position-level leg → 409, a legacy order-scoped leg still amends', async () => {
      const r = await set(request([newLeg('sl', 'sl', '0.03', '1')]));
      expect(r.ok && r.receipt.ok).toBe(true);
      const [sl] = await live();
      if (!sl) throw new Error('no leg');
      expect(
        await lib.amend.amendConditionalOrder(USER, sl.id, {
          expectedRevision: sl.revision,
          triggerPrice: '0.025',
        }),
      ).toMatchObject({
        ok: false,
        status: 409,
        error: 'position_protection_active',
      });
      // Nothing moved: the set's CAS baseline is intact
      expect((await byId(sl.id)).revision).toBe(sl.revision);

      // Dual-read release: an order-scoped leg next to the set (attach at
      // entry, decision b) keeps its per-leg PATCH
      const order = await userOrder({});
      const legacy = await orderLeg(order, 'tp', '0.08');
      expect(
        await lib.amend.amendConditionalOrder(USER, legacy, {
          expectedRevision: 0,
          triggerPrice: '0.09',
        }),
      ).toEqual({ ok: true, revision: 1 });
    });

    test('per-leg PATCH that loses the race to an adoption reads position_protection_active, not revision_conflict', async () => {
      const order = await userOrder({});
      const tp = await orderLeg(order, 'tp', '0.08');
      const before = await byId(tp);
      const r = await set(request([seedLeg(before, 'tp', { qty: '1' })]));
      expect(r.ok && r.receipt.ok).toBe(true);
      // The old dialog still holds the pre-adoption revision
      expect(
        await lib.amend.amendConditionalOrder(USER, tp, {
          expectedRevision: before.revision,
          triggerPrice: '0.09',
        }),
      ).toMatchObject({
        ok: false,
        status: 409,
        error: 'position_protection_active',
      });
    });

    test('per-leg cancel: a position-level leg → 409 while the long is held; open when gone; the set path is not gated', async () => {
      const r = await set(
        request([
          newLeg('tp', 'tp', '0.08', '1'),
          newLeg('sl', 'sl', '0.03', '1'),
        ]),
      );
      expect(r.ok && r.receipt.ok).toBe(true);
      const [tp, sl] = userLegs(await live());
      if (!tp || !sl) throw new Error('legs');
      await holdLong();
      const guard = { refusePositionSet: true };
      expect(await lib.cond.cancelConditionalOrder(USER, sl.id, guard)).toEqual(
        { ok: false, status: 409, error: 'position_protection_active' },
      );
      expect((await byId(sl.id)).status).toBe('active');

      // Legacy order-scoped legs keep their per-leg cancel
      const order = await userOrder({});
      const legacy = await orderLeg(order, 'tp', '0.12');
      expect(
        await lib.cond.cancelConditionalOrder(USER, legacy, guard),
      ).toEqual({ ok: true });

      // Internal callers (the set's own removals) don't pass the flag
      expect(await lib.cond.cancelConditionalOrder(USER, tp.id)).toEqual({
        ok: true,
      });

      // Position gone: the set refuses (`position_gone`), so the per-leg
      // cancel is the only way left and stays open
      await conn().execute(
        sql`delete from hoko.option_positions where user_id = ${USER}`,
      );
      expect(await lib.cond.cancelConditionalOrder(USER, sl.id, guard)).toEqual(
        { ok: true },
      );
    });
  },
);
