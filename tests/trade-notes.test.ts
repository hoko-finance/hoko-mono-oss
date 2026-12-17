/**
 * Trade-reason notes (#1981): **real-database integration** for the three
 * anchors, the batched reads the lists / positions / review attach, and
 * ownership. The DB group skips when the database is unreachable; red
 * outright under `REQUIRE_TEST_INFRA=1`.
 *
 * Why a real database: the review's open / add attribution and the plan
 * order → claimed child order → lot chain are joins in SQL, and the open
 * position anchor reuses the review's gaps-and-islands grouping
 * (lib/position-groups.ts) — a pure-function replica would test neither.
 *
 * The "note never fails the order" half is asserted twice: on
 * `saveNoteForPlacement` itself (throws / hangs → false, never throws), and
 * on the four placement handlers' source order (place → bail on failure →
 * only then store the note), since driving them for real means an exchange.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { TradeNoteDoc } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'trade-notes',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '交易理由（#1981）真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000001981';
const ACC = '00000000-0000-4000-8000-000000011981';
const OTHER = '00000000-0000-4000-8000-000000021981';
const OTHER_ACC = '00000000-0000-4000-8000-000000031981';

type Notes = typeof import('../apps/api/src/lib/trade-notes');
type History = typeof import('../apps/api/src/lib/position-history');
let notes: Notes;
let history: History;

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-9981-${seq.toString(16).padStart(12, '0')}`;
}

const T0 = Date.UTC(2026, 9, 1);
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

const doc = (text: string): TradeNoteDoc => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});
const EMPTY: TradeNoteDoc = { type: 'doc', content: [{ type: 'paragraph' }] };

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const user of [USER, OTHER]) {
    await db.execute(sql`delete from hoko.trade_notes where user_id = ${user}`);
    await db.execute(
      sql`delete from hoko.position_lots where user_id = ${user}`,
    );
    await db.execute(sql`delete from hoko.orders where user_id = ${user}`);
    await db.execute(
      sql`delete from hoko.perp_plan_order_requests where user_id = ${user}`,
    );
    await db.execute(
      sql`delete from hoko.exchange_accounts where user_id = ${user}`,
    );
    await db.execute(sql`delete from hoko.users where id = ${user}`);
  }
}

async function order(args: {
  symbol: string;
  min: number;
  planRequestId?: string;
  user?: string;
  acc?: string;
}): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       client_order_id, side, type, quantity, filled_quantity, status, origin,
       plan_request_id, created_at)
    values (${id}, ${args.user ?? USER}, ${args.acc ?? ACC}, 'okx', 'perp',
            ${args.symbol}, ${`hk1981-${id.slice(-6)}`}, 'buy', 'market', '1',
            '1', 'filled'::hoko.order_status,
            ${args.planRequestId ? 'exchange' : 'user'},
            ${args.planRequestId ?? null}, ${at(args.min)}::timestamptz)`);
  return id;
}

async function lot(args: {
  symbol: string;
  openedMin: number;
  /** null = still open */
  closedMin: number | null;
  orderId: string | null;
}): Promise<string> {
  const id = uid();
  const open = args.closedMin === null;
  await conn().execute(sql`
    insert into hoko.position_lots
      (id, user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
       order_id, opened_at, closed_at)
    values (${id}, ${USER}, ${ACC}, 'okx', 'perp', ${args.symbol}, 'long',
            'cross', ${args.orderId ? 'hoko' : 'external'}, '1',
            ${open ? '1' : '0'}, '100', '0', ${args.orderId},
            ${at(args.openedMin)}::timestamptz,
            ${open ? null : at(args.closedMin as number)}::timestamptz)`);
  return id;
}

async function planLedger(args: {
  clientOrderId: string;
  planOrderId: string | null;
  min: number;
}): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.perp_plan_order_requests
      (id, user_id, exchange_account_id, exchange, symbol, client_order_id,
       request_digest, status, plan_order_id, created_at)
    values (${id}, ${USER}, ${ACC}, 'okx', 'ETH-USDT-PERP', ${args.clientOrderId},
            'digest', 'placed', ${args.planOrderId}, ${at(args.min)}::timestamptz)`);
  return id;
}

// Fixture ids, filled in beforeAll
const f = {
  oOpen: '',
  oAdd: '',
  lotA1: '',
  lotA2: '',
  plan: '',
  oChild: '',
  lotB: '',
  oHeld: '',
  lotC: '',
  planBitget: '',
  otherOrder: '',
};

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await conn().execute(
    testUsersInsert(
      { id: USER, privyDid: 'test:trade-notes-1981' },
      { id: OTHER, privyDid: 'test:trade-notes-1981-other' },
    ),
  );
  for (const [id, user] of [
    [ACC, USER],
    [OTHER_ACC, OTHER],
  ] as const) {
    await conn().execute(sql`
      insert into hoko.exchange_accounts
        (id, user_id, exchange, status, credentials_ciphertext, dek_ciphertext,
         kms_key_id)
      values (${id}, ${user}, 'okx', 'active', 'x', 'x', 'test')`);
  }
  notes = await import('../apps/api/src/lib/trade-notes');
  history = await import('../apps/api/src/lib/position-history');

  // A: closed BTC position — opened by one order, added to by another
  f.oOpen = await order({ symbol: 'BTC-USDT-PERP', min: 0 });
  f.oAdd = await order({ symbol: 'BTC-USDT-PERP', min: 10 });
  f.lotA1 = await lot({
    symbol: 'BTC-USDT-PERP',
    openedMin: 1,
    closedMin: 30,
    orderId: f.oOpen,
  });
  f.lotA2 = await lot({
    symbol: 'BTC-USDT-PERP',
    openedMin: 11,
    closedMin: 30,
    orderId: f.oAdd,
  });
  // B: closed ETH position opened by a triggered plan order: lot → claimed
  // child order (origin=exchange) → plan_request_id → ledger row
  f.plan = await planLedger({
    clientOrderId: 'hk1981-plan',
    planOrderId: 'PLAN-1',
    min: 40,
  });
  f.oChild = await order({
    symbol: 'ETH-USDT-PERP',
    min: 50,
    planRequestId: f.plan,
  });
  f.lotB = await lot({
    symbol: 'ETH-USDT-PERP',
    openedMin: 51,
    closedMin: 60,
    orderId: f.oChild,
  });
  // C: SOL still held (one earlier closed round, so the anchor must be the
  // current round's first lot, not the symbol's first lot ever)
  await lot({
    symbol: 'SOL-USDT-PERP',
    openedMin: 70,
    closedMin: 75,
    orderId: null,
  });
  f.oHeld = await order({ symbol: 'SOL-USDT-PERP', min: 80 });
  f.lotC = await lot({
    symbol: 'SOL-USDT-PERP',
    openedMin: 81,
    closedMin: null,
    orderId: f.oHeld,
  });
  // A Bitget-style plan row: no clientOid read back, only the plan id
  f.planBitget = await planLedger({
    clientOrderId: 'hk1981-plan-bg',
    planOrderId: 'PLAN-BG',
    min: 90,
  });
  f.otherOrder = await order({
    symbol: 'BTC-USDT-PERP',
    min: 0,
    user: OTHER,
    acc: OTHER_ACC,
  });
});

afterAll(async () => {
  await cleanup();
});

describe.skipIf(!DB_UP)('trade notes on the real database', () => {
  test('notes written on orders, a plan order and a position all read back on the review row', async () => {
    for (const [anchor, text] of [
      [{ kind: 'order', orderId: f.oOpen }, '突破前高'],
      [{ kind: 'order', orderId: f.oAdd }, '回踩加仓'],
      [{ kind: 'lot', lotId: f.lotA1 }, '复盘：止损太近'],
      [{ kind: 'plan', planRequestId: f.plan }, '计划委托：等回调'],
    ] as const) {
      const r = await notes.putTradeNote(USER, anchor, doc(text));
      expect(r.ok).toBe(true);
    }
    const { rows } = await history.listPositionHistory(USER, { limit: 50 });
    const a = rows.find((r) => r.id === f.lotA1);
    expect(a?.notes.map((n) => [n.kind, n.doc.content[0]])).toEqual([
      ['open', doc('突破前高').content[0]],
      ['add', doc('回踩加仓').content[0]],
      ['position', doc('复盘：止损太近').content[0]],
    ]);
    expect(a?.notes[0]?.orderId).toBe(f.oOpen);
    expect(a?.notes[0]?.at).toBe(T0);
    expect(a?.notes[2]?.anchorLotId).toBe(f.lotA1);

    // The plan order's note comes through the claimed child order, as `open`
    // (its lot is the position's first), timed at the plan's placement
    const b = rows.find((r) => r.id === f.lotB);
    expect(b?.notes).toHaveLength(1);
    expect(b?.notes[0]?.kind).toBe('open');
    expect(b?.notes[0]?.planRequestId).toBe(f.plan);
    expect(b?.notes[0]?.at).toBe(T0 + 40 * 60_000);

    // Held positions aren't review rows
    expect(rows.some((r) => r.id === f.lotC)).toBe(false);
  });

  test('a held position carries its current round anchor and the same notes', async () => {
    await notes.putTradeNote(
      USER,
      { kind: 'order', orderId: f.oHeld },
      doc('持有理由'),
    );
    await notes.putTradeNote(USER, { kind: 'lot', lotId: f.lotC }, doc('仓位'));
    const map = await notes.openPositionNotes(USER, 'perp', [ACC]);
    const held = notes.positionNoteFieldsFor(
      map,
      ACC,
      'SOL-USDT-PERP',
      'long',
      undefined,
    );
    expect(held.noteAnchorLotId).toBe(f.lotC);
    expect(held.notes?.map((n) => n.kind)).toEqual(['open', 'position']);
    // Closed positions and other margin modes / sides get nothing
    expect(map.size).toBe(1);
    expect(
      notes.positionNoteFieldsFor(map, ACC, 'SOL-USDT-PERP', 'short', 'cross'),
    ).toEqual({});
  });

  test('order list and plan list rows get their notes in one batch each', async () => {
    const byOrder = await notes.notesForOrders(USER, [
      { id: f.oOpen, createdAt: new Date(T0) },
      { id: f.oHeld, createdAt: new Date(T0 + 80 * 60_000) },
      { id: f.lotB, createdAt: new Date(T0) }, // not an order: no note
    ]);
    expect(byOrder.get(f.oOpen)?.kind).toBe('open');
    expect(byOrder.get(f.oHeld)?.at).toBe(T0 + 80 * 60_000);
    expect(byOrder.size).toBe(2);

    await notes.putTradeNote(
      USER,
      { kind: 'plan', planRequestId: f.planBitget },
      doc('bitget'),
    );
    const plan = await notes.notesForPlanRows(USER, [
      { accountId: ACC, planOrderId: 'PLAN-1', clientOrderId: 'hk1981-plan' },
      // no clientOrderId read back: tied by (account, plan order id)
      { accountId: ACC, planOrderId: 'PLAN-BG' },
      { accountId: ACC, planOrderId: 'NOT-OURS' },
    ]);
    expect(plan[0]?.planRequestId).toBe(f.plan);
    expect(plan[0]?.note?.doc).toEqual(doc('计划委托：等回调'));
    expect(plan[1]?.planRequestId).toBe(f.planBitget);
    expect(plan[1]?.note?.planRequestId).toBe(f.planBitget);
    expect(plan[2]).toEqual({});
  });

  test("someone else's anchors are 404 and their notes never leak", async () => {
    const put = await notes.putTradeNote(
      OTHER,
      { kind: 'order', orderId: f.oOpen },
      doc('x'),
    );
    expect(put).toEqual({ ok: false, status: 404, error: 'not_found' });
    expect(
      await notes.deleteTradeNote(OTHER, { kind: 'lot', lotId: f.lotA1 }),
    ).toEqual({ ok: false, status: 404, error: 'not_found' });
    expect(
      await notes.putTradeNote(
        OTHER,
        { kind: 'plan', planRequestId: f.plan },
        doc('x'),
      ),
    ).toMatchObject({ ok: false, status: 404 });
    const read = await notes.notesForOrders(OTHER, [
      { id: f.oOpen, createdAt: new Date() },
    ]);
    expect(read.size).toBe(0);
    const { rows } = await history.listPositionHistory(OTHER, { limit: 50 });
    expect(rows).toHaveLength(0);
    // The owner's note is untouched
    const own = await notes.notesForOrders(USER, [
      { id: f.oOpen, createdAt: new Date() },
    ]);
    expect(own.get(f.oOpen)?.doc).toEqual(doc('突破前高'));
  });

  test('PUT is an upsert; an empty doc deletes; DELETE is idempotent', async () => {
    const anchor = { kind: 'order', orderId: f.oAdd } as const;
    const first = await notes.putTradeNote(USER, anchor, doc('v1'));
    const second = await notes.putTradeNote(USER, anchor, doc('v2'));
    expect(first.ok && second.ok && first.note?.id === second.note?.id).toBe(
      true,
    );
    const cleared = await notes.putTradeNote(USER, anchor, EMPTY);
    expect(cleared).toEqual({ ok: true });
    expect(
      (
        await notes.notesForOrders(USER, [
          { id: f.oAdd, createdAt: new Date() },
        ])
      ).size,
    ).toBe(0);
    expect(await notes.deleteTradeNote(USER, anchor)).toEqual({ ok: true });
  });

  test('the table holds exactly one anchor per row', async () => {
    // Drizzle's query is a thenable, not a Promise — await it in a try
    const rejected = async (q: PromiseLike<unknown>) => {
      try {
        await q;
        return false;
      } catch {
        return true;
      }
    };
    expect(
      await rejected(
        conn().execute(sql`
          insert into hoko.trade_notes (user_id, order_id, anchor_lot_id, body, plain)
          values (${USER}, ${f.oHeld}, ${f.lotC}, '{}'::jsonb, 'x')`),
      ),
    ).toBe(true);
    expect(
      await rejected(
        conn().execute(sql`
          insert into hoko.trade_notes (user_id, body, plain)
          values (${USER}, '{}'::jsonb, 'x')`),
      ),
    ).toBe(true);
  });

  test('a note sent with an order: stored after acceptance, failure only reports noteSaved=false', async () => {
    // Plan order: found by its clientOrderId, anchored on the ledger row
    expect(
      await notes.saveNoteForPlacement(
        USER,
        { planClientOrderId: 'hk1981-plan-bg' },
        doc('随单写入'),
      ),
    ).toBe(true);
    // Nothing to store → no noteSaved field at all
    expect(
      await notes.saveNoteForPlacement(USER, { orderId: f.oOpen }, undefined),
    ).toBeUndefined();
    expect(
      await notes.saveNoteForPlacement(USER, { orderId: f.oOpen }, EMPTY),
    ).toBeUndefined();
    // Scheduled options entry: accepted, nothing to anchor to
    expect(
      await notes.saveNoteForPlacement(USER, { none: 'scheduled' }, doc('x')),
    ).toBe(false);
    // The write throws → false, never a throw
    expect(
      await notes.saveNoteForPlacement(USER, { orderId: f.oOpen }, doc('x'), {
        put: async () => {
          throw new Error('db down');
        },
      }),
    ).toBe(false);
    // The write hangs → false once the bound passes
    expect(
      await notes.saveNoteForPlacement(USER, { orderId: f.oOpen }, doc('x'), {
        put: () => new Promise(() => {}),
        timeoutMs: 20,
      }),
    ).toBe(false);
  });
});

describe('placement handlers store the note only after the order was accepted', () => {
  const read = (p: string) =>
    readFileSync(
      new URL(`../apps/api/src/routes/${p}`, import.meta.url),
      'utf8',
    );
  const cases = [
    ['perps.ts', 'placePerpOrder('],
    ['perps.ts', 'placePerpPlanOrder('],
    ['options.ts', 'placeNoviceOptionOrder('],
    ['options.ts', 'placeProOptionOrder('],
  ] as const;
  test.each(cases)('%s %s', (file, call) => {
    const src = read(file);
    const start = src.indexOf(`await ${call}`);
    expect(start).toBeGreaterThan(-1);
    const handlerStart = src.lastIndexOf('.openapi(', start);
    const handlerEnd = src.indexOf('.openapi(', start);
    const handler = src.slice(handlerStart, handlerEnd);
    // The note never reaches the placement call (nor its idempotency digest)
    expect(handler).toMatch(
      /const \{ note, \.\.\.req \} = c\.req\.valid\('json'\)/,
    );
    expect(handler).toContain(`${call}user.id, req,`);
    const place = handler.indexOf(call);
    const bail = handler.indexOf('.ok)', place);
    const save = handler.indexOf('saveNoteForPlacement(', place);
    expect(bail).toBeGreaterThan(place);
    expect(save).toBeGreaterThan(bail);
  });
});
