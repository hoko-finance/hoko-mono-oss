/**
 * The read-only agent API `/agent/v1` (#2183): **real-database integration**
 * through the mounted app. The DB group skips when the database is
 * unreachable; red outright under `REQUIRE_TEST_INFRA=1`.
 *
 * What has to hold:
 * - every endpoint returns **the same data** the web's route reads for the
 *   same user and query — the same data-layer call, compared here with the
 *   enrichment fields taken off (the Privy routes themselves need a Privy
 *   token, which a test can't mint; their handlers are that one call);
 * - every record names its exchange, market type, account and the
 *   exchange's own instrument id, and perps and options share the lists;
 * - read-only by construction: no method but GET under `/agent/v1`, a Privy
 *   token is refused, notes need `read:notes`;
 * - no credential or encrypted column ever appears in a response, and the
 *   API sends no CORS headers.
 *
 * Fixtures have their own ids and are written to need no exchange: every
 * account's sync stamps sit an hour ahead, so the reads never judge them
 * stale and start a background sync (which would hit the exchange and, on
 * failing, change the sync metadata between the two reads compared).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { sql } from 'drizzle-orm';
import { closeGroupKeySql } from '../apps/api/src/lib/close-group-key';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'agent-api',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '/agent/v1 只读接口（#2183）真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000a21830';
const OTHER = '00000000-0000-4000-8000-000000a21831';
/** OKX, labeled: perps + options */
const ACC_OKX = '00000000-0000-4000-8000-000000a21832';
/** Bitget, no label: perps */
const ACC_BG = '00000000-0000-4000-8000-000000a21833';
/** The other user's account: must never show up */
const ACC_OTHER = '00000000-0000-4000-8000-000000a21834';

const OPT = 'BTC-27MAR26-70000-C';

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-a183-${seq.toString(16).padStart(12, '0')}`;
}

function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}

const T0 = Date.UTC(2026, 10, 1);
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

type AppModule = typeof import('../apps/api/src/app');
let app: AppModule['app'];
let keyRead = '';
let keyNotes = '';
let keyHashes: string[] = [];

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const user of [USER, OTHER]) {
    for (const table of [
      'trade_notes',
      'trade_playbooks',
      'api_keys',
      'funding_payments',
      'option_settlements',
      'position_lot_closes',
      'position_lots',
      'fills',
      'perp_positions',
      'orders',
      'exchange_accounts',
    ]) {
      await db.execute(
        sql`delete from ${sql.raw(`hoko.${table}`)} where user_id = ${user}`,
      );
    }
    await db.execute(sql`delete from hoko.users where id = ${user}`);
  }
}

async function account(
  id: string,
  user: string,
  exchange: 'okx' | 'bitget',
  label: string | null,
): Promise<void> {
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, label, status, credentials_ciphertext,
       dek_ciphertext, kms_key_id, api_key_masked, perps_synced_at,
       options_synced_at)
    values (${id}, ${user}, ${exchange}, ${label}, 'active',
            'SECRET-CIPHERTEXT', 'SECRET-DEK', 'SECRET-KMS', 'MASK*****',
            now() + interval '1 hour', now() + interval '1 hour')`);
}

async function order(args: {
  acc: string;
  exchange: 'okx' | 'bitget';
  market: 'perp' | 'option';
  symbol: string;
  status: string;
  min: number;
  side?: 'buy' | 'sell';
  user?: string;
}): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, quantity,
       filled_quantity, status, created_at, updated_at)
    values (${id}, ${args.user ?? USER}, ${args.acc}, ${args.exchange},
            ${args.market}, ${args.symbol}, ${`ex-${id.slice(-6)}`},
            ${`a2183-${id.slice(-8)}`}, ${args.side ?? 'buy'}, 'limit', '1',
            ${args.status === 'filled' ? '1' : '0'},
            ${sql.raw(`'${args.status}'::hoko.order_status`)},
            ${at(args.min)}::timestamptz, ${at(args.min)}::timestamptz)`);
  return id;
}

async function fill(args: {
  acc: string;
  exchange: 'okx' | 'bitget';
  market: 'perp' | 'option';
  symbol: string;
  orderId: string | null;
  side: 'buy' | 'sell';
  min: number;
}): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.fills
      (id, order_id, user_id, exchange_account_id, exchange, market_type,
       symbol, side, exchange_fill_id, exchange_order_id, price, quantity, fee,
       fee_currency, liquidity, source, ts)
    values (${id}, ${args.orderId}, ${USER}, ${args.acc}, ${args.exchange},
            ${args.market}, ${args.symbol}, ${args.side},
            ${`f2183-${id.slice(-8)}`}, ${`exo-${id.slice(-6)}`}, '100', '1',
            '0.1', 'USDT', 'taker', ${args.orderId ? 'hoko' : 'external'},
            ${at(args.min)}::timestamptz)`);
  return id;
}

/** A position opened and fully closed by one fill each; returns the lot */
async function closedPosition(args: {
  acc: string;
  exchange: 'okx' | 'bitget';
  market: 'perp' | 'option';
  symbol: string;
  openMin: number;
  closeMin: number;
  pnl: string;
}): Promise<string> {
  const open = await order({ ...args, status: 'filled', min: args.openMin });
  await fill({ ...args, orderId: open, side: 'buy', min: args.openMin });
  const lot = uid();
  await conn().execute(sql`
    insert into hoko.position_lots
      (id, user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
       opened_at, order_id)
    values (${lot}, ${USER}, ${args.acc}, ${args.exchange}, ${args.market},
            ${args.symbol}, 'long', 'cross', 'hoko', '1', '0', '100', '0.1',
            ${at(args.openMin)}::timestamptz, ${open})`);
  const close = await order({
    ...args,
    status: 'filled',
    side: 'sell',
    min: args.closeMin,
  });
  const closeFill = await fill({
    ...args,
    orderId: close,
    side: 'sell',
    min: args.closeMin,
  });
  await conn().execute(sql`
    insert into hoko.position_lot_closes
      (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, close_fill_id, close_order_id, close_kind, qty, close_price, fee,
       realized_pnl_usd, fee_usd, pnl_basis, closed_at, close_group_key)
    values (${lot}, ${USER}, ${args.acc}, ${args.exchange}, ${args.market},
            ${args.symbol}, 'long', ${closeFill}, ${close}, 'fill', '1', '110',
            '0.1', ${args.pnl}, '0.2', 'attributed',
            ${at(args.closeMin)}::timestamptz,
            ${closeGroupKeySql({
              closeOrderId: close,
              exchangeAccountId: args.acc,
              settlementId: null,
              closeFillId: closeFill,
              symbol: args.symbol,
              side: 'long',
              closedAtMs: T0 + args.closeMin * 60_000,
            })})`);
  return lot;
}

const NOTE = (text: string) => ({
  type: 'doc' as const,
  content: [
    { type: 'paragraph' as const, content: [{ type: 'text' as const, text }] },
  ],
});

let okxPerpLot = '';
let openPerpOrder = '';

async function seed(): Promise<void> {
  await conn().execute(
    testUsersInsert(
      { id: USER, privyDid: 'test:agent-api-2183' },
      { id: OTHER, privyDid: 'test:agent-api-2183-other' },
    ),
  );
  await account(ACC_OKX, USER, 'okx', 'Main OKX');
  await account(ACC_BG, USER, 'bitget', null);
  await account(ACC_OTHER, OTHER, 'okx', 'Not yours');

  // Open orders: a perp and an option on OKX, a perp on Bitget
  openPerpOrder = await order({
    acc: ACC_OKX,
    exchange: 'okx',
    market: 'perp',
    symbol: 'BTC-USDT-PERP',
    status: 'open',
    min: 500,
  });
  await order({
    acc: ACC_OKX,
    exchange: 'okx',
    market: 'option',
    symbol: OPT,
    status: 'open',
    min: 501,
  });
  await order({
    acc: ACC_BG,
    exchange: 'bitget',
    market: 'perp',
    symbol: 'ETH-USDT-PERP',
    status: 'open',
    min: 502,
  });
  // Someone else's order: never in USER's lists
  await order({
    acc: ACC_OTHER,
    exchange: 'okx',
    market: 'perp',
    symbol: 'BTC-USDT-PERP',
    status: 'open',
    min: 503,
    user: OTHER,
  });

  // Closed positions: OKX perp, OKX option, Bitget perp
  okxPerpLot = await closedPosition({
    acc: ACC_OKX,
    exchange: 'okx',
    market: 'perp',
    symbol: 'BTC-USDT-PERP',
    openMin: 0,
    closeMin: 60,
    pnl: '9.8',
  });
  await closedPosition({
    acc: ACC_OKX,
    exchange: 'okx',
    market: 'option',
    symbol: OPT,
    openMin: 100,
    closeMin: 160,
    pnl: '-3.2',
  });
  await closedPosition({
    acc: ACC_BG,
    exchange: 'bitget',
    market: 'perp',
    symbol: 'ETH-USDT-PERP',
    openMin: 200,
    closeMin: 260,
    pnl: '4.4',
  });
  // A fill placed outside Hoko: only under attribution=all
  await fill({
    acc: ACC_BG,
    exchange: 'bitget',
    market: 'perp',
    symbol: 'ETH-USDT-PERP',
    orderId: null,
    side: 'buy',
    min: 300,
  });

  // An open perp position snapshot (OKX)
  await conn().execute(sql`
    insert into hoko.perp_positions
      (id, user_id, exchange_account_id, exchange, symbol, side, margin_mode,
       data, synced_at)
    values (${uid()}, ${USER}, ${ACC_OKX}, 'okx', 'BTC-USDT-PERP', 'long',
            'cross', ${JSON.stringify({
              ref: {
                exchange: 'okx',
                marketType: 'perp',
                symbol: 'BTC-USDT-PERP',
              },
              side: 'long',
              quantity: '1',
              entryPrice: '100',
              markPrice: '101',
              unrealizedPnl: '1',
              unrealizedPnlUsd: '1',
              notionalUsd: '101',
              ts: 1,
            })}::jsonb, now())`);

  await conn().execute(sql`
    insert into hoko.option_settlements
      (id, user_id, exchange_account_id, exchange, symbol, side,
       settlement_price, pnl, pnl_currency, exchange_record_id, settled_at)
    values (${uid()}, ${USER}, ${ACC_OKX}, 'okx', ${OPT}, 'long', '71000',
            '0.004', 'BTC', 'rec-a2183', ${at(400)}::timestamptz)`);
  for (const [acc, exch, sym, amt, min] of [
    [ACC_OKX, 'okx', 'BTC-USDT-PERP', '-0.12', 480],
    [ACC_BG, 'bitget', 'ETH-USDT-PERP', '0.05', 481],
  ] as const) {
    await conn().execute(sql`
      insert into hoko.funding_payments
        (id, user_id, exchange_account_id, exchange, symbol, amount, currency,
         exchange_record_id, settled_at)
      values (${uid()}, ${USER}, ${acc}, ${exch}, ${sym}, ${amt}, 'USDT',
              ${`fund-a2183-${min}`}, ${at(min)}::timestamptz)`);
  }

  const notes = await import('../apps/api/src/lib/trade-notes');
  const n1 = await notes.putTradeNote(
    USER,
    { kind: 'order', orderId: openPerpOrder },
    NOTE('breakout retest'),
  );
  const n2 = await notes.putTradeNote(
    USER,
    { kind: 'lot', lotId: okxPerpLot },
    NOTE('held too long'),
  );
  if (!n1.ok || !n2.ok) throw new Error('note fixture failed');
  const books = await import('../apps/api/src/lib/trade-playbooks');
  const pb = await books.createTradePlaybook(USER, { title: 'My rules' });
  if (!pb.ok) throw new Error('playbook fixture failed');

  const keys = await import('../apps/api/src/lib/api-keys');
  const a = await keys.createApiKey(USER, { name: 'reader', scopes: ['read'] });
  const b = await keys.createApiKey(USER, {
    name: 'notes',
    scopes: ['read', 'read:notes'],
  });
  if (!a.ok || !b.ok) throw new Error('key fixture failed');
  keyRead = a.key.key;
  keyNotes = b.key.key;
  keyHashes = [keys.hashApiKey(keyRead), keys.hashApiKey(keyNotes)];
}

beforeAll(async () => {
  if (!DB_UP) return;
  await cleanup();
  await seed();
  ({ app } = await import('../apps/api/src/app'));
});

afterAll(async () => {
  await cleanup();
});

async function get(
  path: string,
  key: string = keyRead,
  headers: Record<string, string> = {},
) {
  const res = await app.request(`/agent/v1${path}`, {
    headers: { Authorization: `Bearer ${key}`, ...headers },
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: JSON.parse(text) as Record<string, unknown> & {
      [k: string]: unknown;
    },
  };
}

/** The enrichment fields; taken off both sides to compare with the web's data */
const ADDED = [
  'exchange',
  'marketType',
  'symbol',
  'rawSymbol',
  'accountId',
  'accountName',
];
function stripRows<T extends Record<string, unknown>>(
  body: T,
  listKeys: string[],
): T {
  const out: Record<string, unknown> = { ...body };
  for (const k of listKeys) {
    const rows = out[k];
    if (!Array.isArray(rows)) continue;
    out[k] = rows.map((r: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(r).filter(([f]) => !ADDED.includes(f))),
    );
  }
  return out as T;
}
/** JSON round trip: what the web's route would have sent */
const wire = (v: unknown) => JSON.parse(JSON.stringify(v));

type Row = Record<string, unknown>;
function expectContext(row: Row) {
  expect(typeof row.exchange).toBe('string');
  expect(['perp', 'option', 'spot']).toContain(row.marketType as string);
  expect(typeof row.symbol).toBe('string');
  expect([ACC_OKX, ACC_BG]).toContain(row.accountId as string);
  expect(row.accountName).toBe(
    row.accountId === ACC_OKX ? 'Main OKX' : `bitget ${ACC_BG.slice(0, 6)}`,
  );
  // okx / bitget perps and okx options all have a mapping rule
  expect(typeof row.rawSymbol).toBe('string');
}

describe.skipIf(!DB_UP)('/agent/v1 (#2183)', () => {
  test('only GET routes under /agent/v1, and exactly the documented set', () => {
    const mine = app.routes.filter(
      (r) => r.path === '/agent/v1' || r.path.startsWith('/agent/v1/'),
    );
    expect(mine.length).toBeGreaterThan(0);
    for (const r of mine) expect(r.method).toBe('GET');
    expect([...new Set(mine.map((r) => r.path))].sort()).toEqual(
      [
        // #2188's public, key-free directory, mounted under the same prefix
        '/agent/v1/data-sources',
        '/agent/v1/data-sources/:exchange',
        '/agent/v1/instruments/resolve',
        '/agent/v1/fills',
        '/agent/v1/funding-payments',
        '/agent/v1/me',
        '/agent/v1/option-settlements',
        '/agent/v1/orders',
        '/agent/v1/orders/history',
        '/agent/v1/positions',
        '/agent/v1/positions/history',
        '/agent/v1/trade-notes',
        '/agent/v1/trade-playbooks',
        '/agent/v1/trade-playbooks/:id',
      ].sort(),
    );
  });

  test('a Privy token, no token, or a non-GET is refused', async () => {
    // A Privy access token is a JWT: not hk_-shaped → invalid_api_key
    const jwt =
      'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJkaWQ6cHJpdnk6eCJ9.c2ln';
    for (const path of ['/me', '/positions/history', '/fills']) {
      const r = await get(path, jwt);
      expect(r.status).toBe(401);
      expect(r.json).toEqual({ error: 'invalid_api_key' });
    }
    const none = await app.request('/agent/v1/me');
    expect(none.status).toBe(401);
    // No write exists: POST / DELETE fall through to the framework 404
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await app.request('/agent/v1/trade-notes', {
        method,
        headers: { Authorization: `Bearer ${keyNotes}` },
      });
      expect(r.status).toBe(404);
    }
  });

  test('notes and playbooks need read:notes', async () => {
    for (const path of ['/trade-notes', '/trade-playbooks']) {
      const denied = await get(path, keyRead);
      expect(denied.status).toBe(403);
      expect(denied.json).toEqual({
        error: 'insufficient_scope',
        required: 'read:notes',
      });
    }
  });

  test('/me: the key, the deployment, the accounts — never the key or credentials', async () => {
    const r = await get('/me');
    expect(r.status).toBe(200);
    const body = r.json as {
      key: Row;
      deployment: string;
      accounts: Row[];
    };
    expect(body.key.name).toBe('reader');
    expect(body.key.prefix).toBe(keyRead.slice(0, 12));
    expect(body.key.scopes).toEqual(['read']);
    // The paper build is HOKO_PAPER for good (`PAPER_ONLY_BUILD`): its /me
    // says `paper`, and the export's --verify runs this file there
    expect(body.deployment).toBe(PAPER_ONLY_BUILD ? 'paper' : 'live');
    // Error reports file /agent/v1 requests under the owner's Privy DID (the
    // identity every other report uses) — resolved with the key, not shown
    const keys = await import('../apps/api/src/lib/api-keys');
    const who = await keys.authenticateApiKey(keyRead);
    expect(who.ok && who.ownerDid).toBe('test:agent-api-2183');
    expect(body.accounts.map((a) => a.accountId).sort()).toEqual(
      [ACC_OKX, ACC_BG].sort(),
    );
    expect(body.accounts.find((a) => a.accountId === ACC_BG)?.accountName).toBe(
      `bitget ${ACC_BG.slice(0, 6)}`,
    );
  });

  test('/positions = GET /positions/summary’s data, rows named', async () => {
    const { getPositionsSummary, latestEquityUsd } = await import(
      '../apps/api/src/lib/position-summary'
    );
    const r = await get('/positions');
    expect(r.status).toBe(200);
    const equityUsd = await latestEquityUsd(USER);
    const web = wire(
      await getPositionsSummary(USER, {
        ...(equityUsd !== undefined ? { equityUsd } : {}),
      }),
    );
    expect(stripRows(r.json, ['positions', 'accounts'])).toEqual(
      stripRows(web, ['positions', 'accounts']),
    );
    const rows = r.json.positions as Row[];
    expect(rows.length).toBe(1);
    for (const row of rows) expectContext(row);
    expect(rows[0]?.rawSymbol).toBe('BTC-USDT-SWAP');
  });

  test('/positions/history = the review’s data; perps and options together', async () => {
    const { listPositionHistory } = await import(
      '../apps/api/src/lib/position-history'
    );
    const r = await get('/positions/history');
    expect(r.status).toBe(200);
    const web = wire(await listPositionHistory(USER, {}));
    expect(stripRows(r.json, ['rows'])).toEqual(stripRows(web, ['rows']));
    const rows = r.json.rows as Row[];
    expect(rows.length).toBe(3);
    for (const row of rows) expectContext(row);
    expect(new Set(rows.map((x) => x.marketType))).toEqual(
      new Set(['perp', 'option']),
    );
    const opt = rows.find((x) => x.marketType === 'option');
    expect(opt?.rawSymbol).toBe('BTC-USD-260327-70000-C');
    expect(rows.find((x) => x.exchange === 'bitget')?.rawSymbol).toBe(
      'ETHUSDT',
    );
    // Funding unknown is said, never 0 (the description's contract)
    const perp = rows.find((x) => x.id === okxPerpLot);
    expect(perp?.fundingIncluded).toBe(false);
    expect(perp?.fundingSource).toBe('unknown');

    const okx = await get('/positions/history?exchange=okx&limit=1');
    expect(stripRows(okx.json, ['rows'])).toEqual(
      stripRows(
        wire(await listPositionHistory(USER, { exchange: 'okx', limit: 1 })),
        ['rows'],
      ),
    );
    expect((okx.json.rows as Row[]).map((x) => x.exchange)).toEqual(['okx']);
    expect(typeof okx.json.nextCursor).toBe('string');
  });

  test('/orders, /orders/history, /fills = the activity feed’s data', async () => {
    const activity = await import('../apps/api/src/lib/activity');
    const open = await get('/orders');
    expect(stripRows(open.json, ['orders'])).toEqual(
      stripRows(wire(await activity.listActivityOpenOrders(USER, {})), [
        'orders',
      ]),
    );
    const openRows = open.json.orders as Row[];
    expect(openRows.length).toBe(3);
    for (const row of openRows) expectContext(row);
    expect(new Set(openRows.map((x) => x.marketType))).toEqual(
      new Set(['perp', 'option']),
    );

    const hist = await get('/orders/history?marketType=perp');
    expect(stripRows(hist.json, ['orders'])).toEqual(
      stripRows(
        wire(
          await activity.listActivityOrderHistory(USER, { marketType: 'perp' }),
        ),
        ['orders'],
      ),
    );
    for (const row of hist.json.orders as Row[]) expectContext(row);

    // attribution stays the caller's: hoko (default) vs all
    const hoko = await get('/fills');
    const all = await get('/fills?attribution=all');
    expect(hoko.json.attribution).toBe('hoko');
    expect(all.json.attribution).toBe('all');
    expect((all.json.fills as Row[]).length).toBe(
      (hoko.json.fills as Row[]).length + 1,
    );
    expect(stripRows(all.json, ['fills'])).toEqual(
      stripRows(
        wire(await activity.listActivityFills(USER, { attribution: 'all' })),
        ['fills'],
      ),
    );
    for (const row of all.json.fills as Row[]) expectContext(row);

    const bg = await get('/fills?attribution=all&exchange=bitget');
    const bgRows = bg.json.fills as Row[];
    expect(bgRows.length).toBeGreaterThan(0);
    expect(new Set(bgRows.map((x) => x.exchange))).toEqual(new Set(['bitget']));
  });

  test('/option-settlements and /funding-payments', async () => {
    const settle = await import('../apps/api/src/lib/option-settlements');
    const s = await get('/option-settlements');
    expect(stripRows(s.json, ['settlements'])).toEqual(
      stripRows(wire(await settle.listLocalOptionSettlements(USER, {})), [
        'settlements',
      ]),
    );
    const rows = s.json.settlements as Row[];
    expect(rows.length).toBe(1);
    expectContext(rows[0] as Row);
    expect(rows[0]?.marketType).toBe('option');

    const funding = await import('../apps/api/src/lib/funding-payments');
    const f = await get('/funding-payments');
    expect(stripRows(f.json, ['payments'])).toEqual(
      stripRows(wire(await funding.listFundingPayments(USER, {})), [
        'payments',
      ]),
    );
    const pays = f.json.payments as Row[];
    expect(pays.map((p) => p.amount)).toEqual(['0.05', '-0.12']);
    for (const p of pays) expectContext(p);
    const okx = await get('/funding-payments?exchange=okx');
    expect((okx.json.payments as Row[]).map((p) => p.exchange)).toEqual([
      'okx',
    ]);
  });

  test('/trade-notes and /trade-playbooks with read:notes', async () => {
    const notes = await get('/trade-notes', keyNotes);
    expect(notes.status).toBe(200);
    const rows = notes.json.notes as Row[];
    expect(rows.map((n) => n.text).sort()).toEqual(
      ['breakout retest', 'held too long'].sort(),
    );
    for (const n of rows) expectContext(n);
    const onOrder = rows.find((n) => n.anchor === 'order');
    expect(onOrder?.orderId).toBe(openPerpOrder);
    expect(onOrder?.orderSide).toBe('buy');
    const onPos = rows.find((n) => n.anchor === 'position');
    expect(onPos?.anchorLotId).toBe(okxPerpLot);
    expect(onPos?.side).toBe('long');

    const filtered = await get('/trade-notes?marketType=option', keyNotes);
    expect(filtered.json.notes).toEqual([]);

    const list = await get('/trade-playbooks', keyNotes);
    const books = list.json.playbooks as Row[];
    expect(books.map((b) => b.title)).toEqual(['My rules']);
    const one = await get(`/trade-playbooks/${books[0]?.id}`, keyNotes);
    expect(one.status).toBe(200);
    expect(typeof one.json.text).toBe('string');
    const missing = await get(
      '/trade-playbooks/00000000-0000-4000-8000-000000000000',
      keyNotes,
    );
    expect(missing.status).toBe(404);
  });

  test('no credential, ciphertext or key material in any response; no CORS', async () => {
    const paths = [
      '/me',
      '/positions',
      '/positions/history',
      '/orders',
      '/orders/history?includeConditionals=true',
      '/fills?attribution=all',
      '/option-settlements',
      '/funding-payments',
      '/trade-notes',
      '/trade-playbooks',
    ];
    const origin = (process.env.CORS_ORIGINS ?? 'http://localhost:5173')
      .split(',')[0]
      ?.trim() as string;
    for (const path of paths) {
      const r = await get(path, keyNotes, { Origin: origin });
      expect(r.status).toBe(200);
      for (const needle of [
        'SECRET-',
        'MASK*****',
        'credential',
        'Ciphertext',
        'ciphertext',
        'dekCiphertext',
        'kmsKeyId',
        'kms_key_id',
        'apiKeyMasked',
        'api_key_masked',
        'keyHash',
        'privyDid',
        'test:agent-api-2183',
        keyRead,
        keyNotes,
        ...keyHashes,
      ]) {
        expect(r.text).not.toContain(needle);
      }
      expect(r.headers.get('access-control-allow-origin')).toBeNull();
    }
    // A preflight gets nothing to allow either
    const pre = await app.request('/agent/v1/me', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();
    // Control: the same origin is allowed elsewhere, so the nulls above are
    // the exclusion working, not an origin that was never allowed
    const elsewhere = await app.request('/health', {
      headers: { Origin: origin },
    });
    expect(elsewhere.headers.get('access-control-allow-origin')).toBe(origin);
  });
});
