/**
 * The remote MCP endpoint `/mcp` and its Protected Resource Metadata
 * (#2200), driven through the mounted app with the official SDK client
 * (`@modelcontextprotocol/client`) over `app.request`.
 *
 * What has to hold:
 * - the same 13 tools as hoko-agent-kit's stdio server, all read-only;
 * - every tool returns **the same JSON** as the matching `/agent/v1`
 *   endpoint for the same key (real database; the group skips when it's
 *   unreachable, red under `REQUIRE_TEST_INFRA=1`);
 * - both protocol eras: a 2025-era client (`initialize`) and a 2026-07-28
 *   client (`server/discover`) are served by the same stateless endpoint;
 * - auth: no / bad token → 401 with the RFC 9728 challenge pointing at the
 *   exact PRM URL; a key without `read:notes` gets a readable tool error on
 *   the notes tools, an OAuth connection gets the 403 step-up challenge;
 * - a browser Origin that isn't ours → 403; CORS lets the MCP headers
 *   through and exposes WWW-Authenticate;
 * - the PRM at both well-known paths.
 *
 * Fixtures have their own ids (…a2200…) and need no exchange: sync stamps
 * sit an hour ahead (see tests/agent-api.test.ts for why).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { closeGroupKeySql } from '../apps/api/src/lib/close-group-key';
import { createDb } from '../packages/db/src/client';
import { testUsersInsert } from './helpers/users';
import { infraUp } from './infra';

const DATABASE_URL = process.env.DATABASE_URL;
const db = DATABASE_URL ? createDb(DATABASE_URL) : undefined;

const DB_UP = await infraUp({
  tag: 'mcp',
  probe: db ? () => db.execute(sql`select 1`) : undefined,
  what: 'DATABASE_URL',
  group: '远程 MCP 端点 /mcp（#2200）真库集成测试',
});

const USER = '00000000-0000-4000-8000-000000a22000';
const ACC_OKX = '00000000-0000-4000-8000-000000a22001';
const OPT = 'BTC-27MAR26-70000-C';

let seq = 0;
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-a220-${seq.toString(16).padStart(12, '0')}`;
}
function conn() {
  if (!db) throw new Error('db unavailable');
  return db;
}
const T0 = Date.UTC(2026, 10, 1);
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

type AppModule = typeof import('../apps/api/src/app');
let app: AppModule['app'];
let urls: typeof import('../apps/api/src/lib/public-urls');
let keyRead = '';
let keyNotes = '';

const TOOLS = [
  'get_me',
  'get_account_summary',
  'list_closed_positions',
  'list_open_orders',
  'list_order_history',
  'list_fills',
  'list_option_settlements',
  'list_funding_payments',
  'list_trade_notes',
  'list_trade_playbooks',
  'get_trade_playbook',
  'list_data_sources',
  'resolve_instrument',
].sort();

async function cleanup(): Promise<void> {
  if (!db) return;
  for (const table of [
    'trade_notes',
    'trade_playbooks',
    'api_keys',
    'funding_payments',
    'option_settlements',
    'position_lot_closes',
    'position_lots',
    'fills',
    'orders',
    'exchange_accounts',
  ]) {
    await db.execute(
      sql`delete from ${sql.raw(`hoko.${table}`)} where user_id = ${USER}`,
    );
  }
  await db.execute(sql`delete from hoko.users where id = ${USER}`);
}

async function order(args: {
  market: 'perp' | 'option';
  symbol: string;
  status: string;
  min: number;
  side?: 'buy' | 'sell';
}): Promise<string> {
  const id = uid();
  await conn().execute(sql`
    insert into hoko.orders
      (id, user_id, exchange_account_id, exchange, market_type, symbol,
       exchange_order_id, client_order_id, side, type, quantity,
       filled_quantity, status, created_at, updated_at)
    values (${id}, ${USER}, ${ACC_OKX}, 'okx', ${args.market}, ${args.symbol},
            ${`ex-${id.slice(-6)}`}, ${`a2200-${id.slice(-8)}`},
            ${args.side ?? 'buy'}, 'limit', '1',
            ${args.status === 'filled' ? '1' : '0'},
            ${sql.raw(`'${args.status}'::hoko.order_status`)},
            ${at(args.min)}::timestamptz, ${at(args.min)}::timestamptz)`);
  return id;
}

async function fill(args: {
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
    values (${id}, ${args.orderId}, ${USER}, ${ACC_OKX}, 'okx', ${args.market},
            ${args.symbol}, ${args.side}, ${`f2200-${id.slice(-8)}`},
            ${`exo-${id.slice(-6)}`}, '100', '1', '0.1', 'USDT', 'taker',
            ${args.orderId ? 'hoko' : 'external'}, ${at(args.min)}::timestamptz)`);
  return id;
}

async function closedPosition(
  market: 'perp' | 'option',
  symbol: string,
  openMin: number,
): Promise<string> {
  const closeMin = openMin + 60;
  const open = await order({ market, symbol, status: 'filled', min: openMin });
  await fill({ market, symbol, orderId: open, side: 'buy', min: openMin });
  const lot = uid();
  await conn().execute(sql`
    insert into hoko.position_lots
      (id, user_id, exchange_account_id, exchange, market_type, symbol, side,
       margin_mode, source, open_qty, remaining_qty, entry_price, entry_fee,
       opened_at, order_id)
    values (${lot}, ${USER}, ${ACC_OKX}, 'okx', ${market}, ${symbol}, 'long',
            'cross', 'hoko', '1', '0', '100', '0.1',
            ${at(openMin)}::timestamptz, ${open})`);
  const close = await order({
    market,
    symbol,
    status: 'filled',
    side: 'sell',
    min: closeMin,
  });
  const closeFill = await fill({
    market,
    symbol,
    orderId: close,
    side: 'sell',
    min: closeMin,
  });
  await conn().execute(sql`
    insert into hoko.position_lot_closes
      (lot_id, user_id, exchange_account_id, exchange, market_type, symbol,
       side, close_fill_id, close_order_id, close_kind, qty, close_price, fee,
       realized_pnl_usd, fee_usd, pnl_basis, closed_at, close_group_key)
    values (${lot}, ${USER}, ${ACC_OKX}, 'okx', ${market}, ${symbol}, 'long',
            ${closeFill}, ${close}, 'fill', '1', '110', '0.1', '9.8', '0.2',
            'attributed', ${at(closeMin)}::timestamptz,
            ${closeGroupKeySql({
              closeOrderId: close,
              exchangeAccountId: ACC_OKX,
              settlementId: null,
              closeFillId: closeFill,
              symbol,
              side: 'long',
              closedAtMs: T0 + closeMin * 60_000,
            })})`);
  return lot;
}

async function seed(): Promise<void> {
  await conn().execute(
    testUsersInsert({ id: USER, privyDid: 'test:mcp-2200' }),
  );
  await conn().execute(sql`
    insert into hoko.exchange_accounts
      (id, user_id, exchange, label, status, credentials_ciphertext,
       dek_ciphertext, kms_key_id, api_key_masked, perps_synced_at,
       options_synced_at)
    values (${ACC_OKX}, ${USER}, 'okx', 'MCP OKX', 'active',
            'SECRET-CIPHERTEXT', 'SECRET-DEK', 'SECRET-KMS', 'MASK*****',
            now() + interval '1 hour', now() + interval '1 hour')`);
  const openOrder = await order({
    market: 'perp',
    symbol: 'BTC-USDT-PERP',
    status: 'open',
    min: 500,
  });
  const lot = await closedPosition('perp', 'BTC-USDT-PERP', 0);
  await closedPosition('option', OPT, 100);
  await fill({
    market: 'perp',
    symbol: 'BTC-USDT-PERP',
    orderId: null,
    side: 'buy',
    min: 300,
  });
  await conn().execute(sql`
    insert into hoko.option_settlements
      (id, user_id, exchange_account_id, exchange, symbol, side,
       settlement_price, pnl, pnl_currency, exchange_record_id, settled_at)
    values (${uid()}, ${USER}, ${ACC_OKX}, 'okx', ${OPT}, 'long', '71000',
            '0.004', 'BTC', 'rec-a2200', ${at(400)}::timestamptz)`);
  await conn().execute(sql`
    insert into hoko.funding_payments
      (id, user_id, exchange_account_id, exchange, symbol, amount, currency,
       exchange_record_id, settled_at)
    values (${uid()}, ${USER}, ${ACC_OKX}, 'okx', 'BTC-USDT-PERP', '-0.12',
            'USDT', 'fund-a2200', ${at(480)}::timestamptz)`);

  const doc = (text: string) => ({
    type: 'doc' as const,
    content: [
      {
        type: 'paragraph' as const,
        content: [{ type: 'text' as const, text }],
      },
    ],
  });
  const notes = await import('../apps/api/src/lib/trade-notes');
  const n1 = await notes.putTradeNote(
    USER,
    { kind: 'order', orderId: openOrder },
    doc('mcp breakout'),
  );
  const n2 = await notes.putTradeNote(
    USER,
    { kind: 'lot', lotId: lot },
    doc('mcp held'),
  );
  if (!n1.ok || !n2.ok) throw new Error('note fixture failed');
  const books = await import('../apps/api/src/lib/trade-playbooks');
  const pb = await books.createTradePlaybook(USER, { title: 'MCP rules' });
  if (!pb.ok) throw new Error('playbook fixture failed');

  const keys = await import('../apps/api/src/lib/api-keys');
  const a = await keys.createApiKey(USER, {
    name: 'mcp-read',
    scopes: ['read'],
  });
  const b = await keys.createApiKey(USER, {
    name: 'mcp-notes',
    scopes: ['read', 'read:notes'],
  });
  if (!a.ok || !b.ok) throw new Error('key fixture failed');
  keyRead = a.key.key;
  keyNotes = b.key.key;
}

beforeAll(async () => {
  if (DB_UP) {
    await cleanup();
    await seed();
  }
  ({ app } = await import('../apps/api/src/app'));
  urls = await import('../apps/api/src/lib/public-urls');
});

afterAll(async () => {
  await cleanup();
});

/** `fetch` into the in-process app: the SDK transport's only network */
function appFetch(target: { request: AppModule['app']['request'] }) {
  return (url: string | URL, init?: RequestInit) =>
    Promise.resolve(target.request(String(url), init));
}

type Era = 'legacy' | 'modern';

async function connect(
  key: string,
  era: Era = 'legacy',
  target: { request: AppModule['app']['request'] } = app,
): Promise<Client> {
  const client = new Client(
    { name: 'hoko-mcp-test', version: '1.0.0' },
    era === 'modern'
      ? { versionNegotiation: { mode: { pin: '2026-07-28' } } }
      : {},
  );
  const transport = new StreamableHTTPClientTransport(
    new URL('http://localhost/mcp'),
    {
      fetch: appFetch(target),
      authProvider: { token: async () => key },
    },
  );
  await client.connect(transport);
  return client;
}

type ToolResult = {
  isError?: boolean;
  content: { type: string; text?: string }[];
};

function bodyOf(r: unknown): unknown {
  const res = r as ToolResult;
  const text = res.content.find((c) => c.type === 'text')?.text;
  if (text === undefined) throw new Error('no text content');
  return JSON.parse(text);
}

async function rest(path: string, key: string) {
  const res = await app.request(`/agent/v1${path}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as unknown;
}

describe('/mcp and PRM without a database', () => {
  test('PRM: the same document at the path form and the root form', async () => {
    const want = {
      resource: urls.mcpResourceUrl(),
      authorization_servers: [urls.oauthIssuer()],
      scopes_supported: ['read', 'read:notes'],
      bearer_methods_supported: ['header'],
      resource_name: 'Hoko',
    };
    // The path form is what the 401 points at; it must be RFC 9728 §3.1's
    // insertion into the resource URL — /mcp on the dedicated host
    // (PUBLIC_MCP_ORIGIN), /api/mcp in the same-host layout
    const resourcePath = new URL(want.resource).pathname;
    expect(['/mcp', '/api/mcp']).toContain(resourcePath);
    const prm = new URL(urls.protectedResourceMetadataUrl());
    expect(prm.pathname).toBe(
      `/.well-known/oauth-protected-resource${resourcePath}`,
    );
    // Both path forms are served (either layout works without a route
    // change); the content follows the configured layout
    for (const path of [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-protected-resource/api/mcp',
      '/.well-known/oauth-protected-resource',
    ]) {
      const res = await app.request(path, {
        headers: { Origin: 'https://claude.ai' },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(want);
      // Browser-based clients read it from any origin
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
    }
  });

  test('no token → 401 with the RFC 9728 challenge, no error code', async () => {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${urls.protectedResourceMetadataUrl()}", scope="read"`,
    );
  });

  test('an unknown token → 401 invalid_token, same challenge', async () => {
    for (const token of [`hk_${'x'.repeat(40)}`, 'eyJhbGciOi.not.ours']) {
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe(
        'Bearer error="invalid_token", error_description="The access token ' +
          `is invalid", resource_metadata="${urls.protectedResourceMetadataUrl()}", ` +
          'scope="read"',
      );
      expect(await res.text()).not.toContain(token);
    }
  });

  test('an Origin not on the list → 403 before anything else', async () => {
    for (const origin of [
      'https://evil.example',
      'null',
      'http://localhost:6666',
    ]) {
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(res.status).toBe(403);
      expect(res.headers.get('www-authenticate')).toBeNull();
    }
  });

  test('CORS: our origin may preflight the MCP headers and read the challenge', async () => {
    const origin = urls.publicOrigin();
    const pre = await app.request('/mcp', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers':
          'authorization, content-type, mcp-protocol-version, mcp-method, mcp-name',
      },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe(origin);
    const allowed = (pre.headers.get('access-control-allow-headers') ?? '')
      .toLowerCase()
      .split(/\s*,\s*/);
    for (const h of [
      'authorization',
      'content-type',
      'mcp-protocol-version',
      'mcp-session-id',
      'mcp-method',
      'mcp-name',
      'last-event-id',
    ]) {
      expect(allowed).toContain(h);
    }
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('access-control-allow-origin')).toBe(origin);
    expect(
      (res.headers.get('access-control-expose-headers') ?? '').toLowerCase(),
    ).toContain('www-authenticate');

    const foreign = await app.request('/mcp', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('an OAuth connection without read:notes gets the 403 step-up on notes tools', async () => {
    const { createMcpRoutes } = await import('../apps/api/src/routes/mcp');
    // The OAuth verifier is #2201's; the route only needs a principal
    const oauthApp = new Hono().route(
      '/mcp',
      createMcpRoutes({
        verify: async (token) =>
          token === 'oauth-test-token'
            ? {
                ok: true,
                principal: {
                  kind: 'oauth',
                  userId: USER,
                  scopes: ['read'],
                  ownerDid: 'test:mcp-2200',
                  grantId: `grant-${Date.now()}`,
                  expiresAt: Date.now() + 3_600_000,
                },
              }
            : { ok: false, error: 'invalid_token' },
      }),
    );
    for (const era of ['legacy', 'modern'] as const) {
      const client = await connect('oauth-test-token', era, oauthApp);
      const tools = await client.listTools();
      expect(tools.tools.length).toBe(TOOLS.length);
      let challenged: unknown;
      try {
        await client.callTool({ name: 'list_trade_playbooks', arguments: {} });
      } catch (err) {
        challenged = err;
      }
      expect(challenged).toBeDefined();
      await client.close();
    }
    // The wire: 403 + insufficient_scope listing every scope the call needs
    const res = await oauthApp.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer oauth-test-token',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'list_trade_notes', arguments: {} },
      }),
    });
    expect(res.status).toBe(403);
    const challenge = res.headers.get('www-authenticate') ?? '';
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="read read:notes"');
    expect(challenge).toContain(
      `resource_metadata="${urls.protectedResourceMetadataUrl()}"`,
    );
  });
});

describe.skipIf(!DB_UP)('/mcp tools (#2200, real database)', () => {
  test('tools/list: the 13 stdio tools, all read-only', async () => {
    const client = await connect(keyRead);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.annotations?.destructiveHint).toBe(false);
      expect(t.description?.length).toBeGreaterThan(40);
    }
    await client.close();
  });

  test('every tool returns the /agent/v1 JSON for the same key', async () => {
    const client = await connect(keyNotes);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args });
      expect((r as ToolResult).isError).toBeFalsy();
      return bodyOf(r);
    };
    const pairs: [string, Record<string, unknown>, string][] = [
      ['get_me', {}, '/me'],
      ['get_account_summary', {}, '/positions'],
      ['get_account_summary', { exchange: 'okx' }, '/positions?exchange=okx'],
      ['list_closed_positions', {}, '/positions/history'],
      [
        'list_closed_positions',
        { marketType: 'option', limit: 1 },
        '/positions/history?marketType=option&limit=1',
      ],
      ['list_open_orders', {}, '/orders'],
      [
        'list_order_history',
        { includeConditionals: true },
        '/orders/history?includeConditionals=true',
      ],
      ['list_fills', { attribution: 'all' }, '/fills?attribution=all'],
      ['list_option_settlements', {}, '/option-settlements'],
      [
        'list_funding_payments',
        { from: T0, to: T0 + 86_400_000 },
        `/funding-payments?fromTs=${T0}&toTs=${T0 + 86_400_000}`,
      ],
      ['list_trade_notes', {}, '/trade-notes'],
      ['list_trade_playbooks', {}, '/trade-playbooks'],
      ['list_data_sources', { exchange: 'okx' }, '/data-sources/okx'],
      [
        'resolve_instrument',
        { exchange: 'okx', symbol: 'BTC-USDT-PERP' },
        '/instruments/resolve?exchange=okx&symbol=BTC-USDT-PERP',
      ],
    ];
    for (const [tool, args, path] of pairs) {
      expect({ tool, body: await call(tool, args) }).toEqual({
        tool,
        body: await rest(path, keyNotes),
      });
    }
    const books = (await call('list_trade_playbooks')) as {
      playbooks: { id: string }[];
    };
    const id = books.playbooks[0]?.id as string;
    expect(await call('get_trade_playbook', { id })).toEqual(
      await rest(`/trade-playbooks/${id}`, keyNotes),
    );
    // The fixtures are really there (an empty == empty would prove nothing)
    const hist = (await call('list_closed_positions')) as { rows: unknown[] };
    expect(hist.rows.length).toBe(2);
    await client.close();
  });

  test('a read-only key: notes tools answer a readable insufficient_scope', async () => {
    const client = await connect(keyRead);
    for (const [name, args] of [
      ['list_trade_notes', {}],
      ['list_trade_playbooks', {}],
      ['get_trade_playbook', { id: '00000000-0000-4000-8000-000000000000' }],
    ] as const) {
      const r = (await client.callTool({
        name,
        arguments: args,
      })) as ToolResult;
      expect(r.isError).toBe(true);
      const body = bodyOf(r) as { error: { code: string; hint?: string } };
      expect(body.error.code).toBe('insufficient_scope');
      expect(body.error.hint).toContain('read:notes');
    }
    await client.close();
  });

  test('bad arguments are tool errors with the reason, not data', async () => {
    const client = await connect(keyRead);
    const r = (await client.callTool({
      name: 'list_fills',
      arguments: { attribution: 'hoko', from: 'yesterday-ish' },
    })) as ToolResult;
    expect(r.isError).toBe(true);
    expect((bodyOf(r) as { error: { code: string } }).error.code).toBe(
      'invalid_argument',
    );
    const unknown = (await client.callTool({
      name: 'list_data_sources',
      arguments: { exchange: 'nosuch' },
    })) as ToolResult;
    expect(unknown.isError).toBe(true);
    expect((bodyOf(unknown) as { error: { code: string } }).error.code).toBe(
      'unknown_exchange',
    );
    await client.close();
  });

  test('a 2026-07-28 client is served by the same endpoint', async () => {
    const client = await connect(keyRead, 'modern');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
    const me = bodyOf(
      await client.callTool({ name: 'get_me', arguments: {} }),
    ) as { key: { name: string } };
    expect(me.key.name).toBe('mcp-read');
    await client.close();
  });

  test('a raw 2025-03-26 initialize is answered statelessly', async () => {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keyRead}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'old-client', version: '0.1' },
        },
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toBeNull();
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    const text = await res.text();
    expect(text).toContain('"serverInfo"');
    expect(text).toContain('"name":"hoko"');
    // A 2025 session operation has nothing to act on
    const get = await app.request('/mcp', {
      headers: {
        Authorization: `Bearer ${keyRead}`,
        Accept: 'text/event-stream',
      },
    });
    expect(get.status).toBe(405);
  });

  test('one key, one quota: /agent/v1 GETs and /mcp POSTs share its 60 / min', async () => {
    // Its own key (the others are used by the rest of this file) and its own
    // address: /agent/v1's per-IP series lives in Redis for a minute, and
    // the bare app.request has no socket — every run would be "unknown"
    const keys = await import('../apps/api/src/lib/api-keys');
    const k = await keys.createApiKey(USER, {
      name: 'mcp-shared-quota',
      scopes: ['read'],
    });
    if (!k.ok) throw new Error('key fixture failed');
    const env = {
      requestIP: () => ({
        address: `quota-${crypto.randomUUID()}`,
        family: 'IPv4',
        port: 0,
      }),
    };
    const auth = { Authorization: `Bearer ${k.key.key}` };
    const viaRest = () => app.request('/agent/v1/me', { headers: auth }, env);
    const viaMcp = () =>
      app.request(
        '/mcp',
        {
          method: 'POST',
          headers: {
            ...auth,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'quota-test', version: '0.1' },
            },
          }),
        },
        env,
      );
    const codes: number[] = [];
    for (let i = 0; i < 70; i++) {
      codes.push((await (i % 2 ? viaMcp() : viaRest())).status);
    }
    // Counted per verb (or per surface) this would be 70 × 200. The first
    // request may be counted in memory while Redis connects (rate-limit.ts
    // falls back), so the boundary is 60 or 61
    const allowed = codes.filter((s) => s === 200).length;
    expect(allowed).toBeGreaterThanOrEqual(60);
    expect(allowed).toBeLessThanOrEqual(61);
    expect(codes.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(codes.slice(-2)).toEqual([429, 429]);
  });

  test('no credential or ciphertext in any tool result', async () => {
    const client = await connect(keyNotes);
    for (const name of [
      'get_me',
      'get_account_summary',
      'list_closed_positions',
      'list_open_orders',
      'list_fills',
      'list_trade_notes',
    ]) {
      const args = name === 'list_fills' ? { attribution: 'all' } : {};
      const r = (await client.callTool({
        name,
        arguments: args,
      })) as ToolResult;
      const text = JSON.stringify(r);
      for (const needle of [
        'SECRET-',
        'MASK*****',
        'ciphertext',
        'privyDid',
        'test:mcp-2200',
        keyRead,
        keyNotes,
      ]) {
        expect(text).not.toContain(needle);
      }
    }
    await client.close();
  });
});
