/**
 * Smoke test: the definition of position ROE `unrealizedPnlRatio`, run on real
 * demo trading.
 *
 * Why it exists: this field means "PnL ÷ margin used" (i.e. the ROE on the
 * app's positions page), not "PnL ÷ notional" — the latter is only a tenth of
 * the former on a 10x position. On OKX it's upstream `uplRatio` passed
 * through as is; on Bitget it's the newly wired `profitRate`, which was
 * originally checked only against the official docs' example. This script
 * prints real payloads, replacing inference with measurement: whether the
 * upstream field exists, its decimal scale, and which division it actually
 * equals.
 *
 * Safety boundaries (same rules as smoke-perp-tpsl-attach):
 * - Runs only on accounts with `simulated=true`, asserted before running;
 *   exits if not met;
 * - Buys only the **minimum orderable quantity**, closes the same quantity
 *   right after reading, with a fallback in finally;
 * - Prints positions before and after for checking; prints no key material.
 *
 * Usage: bun --env-file=../../.env run scripts/smoke-pnl-ratio.ts --account=<okx/bitget demo row id>[,<id>…]
 */
import { schema } from '@hoko/db';
import {
  type ExchangeCredentials,
  type ExchangeId,
  getAdapter,
} from '@hoko/exchange-adapters';
import { decryptCredentials } from '../src/lib/crypto';
import {
  closePerpPosition,
  perpInstrumentMeta,
  placePerpOrder,
} from '../src/lib/perp-order';
import { requireScriptAccounts } from './lib/script-accounts';

const { exchangeAccounts } = schema;
const SYMBOL = 'BTC-USDT-PERP';

let pass = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass++;
    console.log(`  ✅ ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

type Account = typeof exchangeAccounts.$inferSelect;

/**
 * One round per account: open a minimum position → read raw payload and
 * mapped result → close it. Accounts that can't open (e.g. the OKX read-only
 * Key with acctLv=1) are recorded as skipped, not counted as passed.
 */
async function probe(exchange: ExchangeId, account: Account): Promise<void> {
  // Redundant assertion: the caller's where already restricts this, but this
  // line is the last gate for "never run on live"
  if (account.simulated !== true) {
    console.error('拒绝在非模拟盘账户上运行');
    process.exit(1);
  }
  const userId = account.userId;
  const credentials = decryptCredentials<ExchangeCredentials>(account);
  const client = getAdapter(exchange).createPrivateClient(credentials);
  /**
   * The adapter's signed GET is a private method; the smoke script borrows it
   * as is rather than copying the auth logic
   */
  const rawGet = (
    client as unknown as {
      get: (p: string, q?: Record<string, string>) => Promise<unknown>;
    }
  ).get.bind(client);

  console.log(`\n  ==== ${exchange} ${account.apiKeyMasked} ====`);
  const before = await client.getPositions('perp');
  console.log(
    `  account=${account.id} 开仓前在仓 ${before.length} 条` +
      (before.length ? `：${before.map((p) => p.ref.symbol).join(',')}` : ''),
  );

  const meta = await perpInstrumentMeta(exchange, SYMBOL, true);
  const lot = meta.lotSize || meta.minTradeSize;
  const lotDp = String(lot).split('.')[1]?.length ?? 0;
  const qty = meta.minTradeSize.toFixed(lotDp);

  let addedQty: string | undefined;
  try {
    console.log(`\n  【1】市价买入最小数量 ${qty}`);
    const placed = await placePerpOrder(userId, {
      idempotencyKey: `smoke-ratio-${exchange}-${Date.now()}`,
      exchange,
      symbol: SYMBOL,
      side: 'buy',
      type: 'market',
      quantity: qty,
      marginMode: 'cross',
    });
    if ('error' in placed) {
      // Failing to open isn't a failure: an OKX spot-mode account (acctLv=1)
      // can't trade perps in the first place. Record it honestly as skipped;
      // don't write "didn't get tested" as "tested".
      console.log(`  ⚠️ 开仓被拒，跳过本所：${JSON.stringify(placed)}`);
      return;
    }
    addedQty = qty;
    // The exchange merges fills into the position with a beat of delay;
    // reading too early returns an empty position
    await new Promise((r) => setTimeout(r, 2000));

    const F =
      exchange === 'bitget'
        ? {
            ratio: 'profitRate',
            pnl: 'unrealisedPnl',
            margin: 'positionBalance',
          }
        : { ratio: 'uplRatio', pnl: 'upl', margin: 'margin' };

    console.log('\n  【2】原始报文（只打与收益率有关的键）');
    /**
     * Right after the minimum position opens the mark price may not have
     * moved, so PnL is exactly 0 — both candidate denominators yield 0, the
     * criterion degenerates to 0/0, and we can't tell which one upstream
     * divides by (hit once in measurement). Wait until PnL is nonzero before
     * judging; if it never is, honestly report "undeterminable" rather than
     * letting it pretend to pass.
     */
    let row: Record<string, string> | undefined;
    for (let i = 0; i < 10; i++) {
      const raw =
        exchange === 'bitget'
          ? await rawGet('/api/v3/position/current-position', {
              category: 'USDT-FUTURES',
            })
          : await rawGet('/api/v5/account/positions', { instType: 'SWAP' });
      const rows = (
        Array.isArray(raw)
          ? raw
          : ((raw as { list?: unknown[] } | null)?.list ?? [])
      ) as Record<string, string>[];
      row = rows.find((r) => (r.symbol ?? r.instId ?? '').includes('BTC'));
      if (row && Number(row[F.pnl]) !== 0) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (!row) {
      check('原始报文里能找到刚开的仓', false, '读了 10 次都没有');
      return;
    }
    if (Number(row[F.pnl]) === 0) {
      check('盈亏非 0（否则分母判不出）', false, '等了 15s 盈亏仍为 0');
      return;
    }
    console.log(`      keys: ${Object.keys(row).join(',')}`);
    console.log(
      `      ${F.ratio}=${row[F.ratio]} ${F.pnl}=${row[F.pnl]} ${F.margin}=${row[F.margin] ?? row.imr}`,
    );

    console.log('\n  【3】口径核对');
    const ratio = Number(row[F.ratio]);
    const pnl = Number(row[F.pnl]);
    const margin = Number(row[F.margin] || row.imr || '0');
    const notional =
      exchange === 'bitget'
        ? Math.abs(Number(row.total)) * Number(row.markPrice)
        : Number(row.notionalUsd);
    check(
      `上游有 ${F.ratio} 字段且是数`,
      row[F.ratio] !== undefined &&
        String(row[F.ratio]).trim() !== '' &&
        Number.isFinite(ratio),
      `${row[F.ratio]}`,
    );
    const byMargin = pnl / margin;
    const byNotional = pnl / notional;
    console.log(`      盈亏/保证金   = ${byMargin.toFixed(8)}`);
    console.log(`      盈亏/名义价值 = ${byNotional.toFixed(8)}  ← 旧口径`);
    console.log(`      上游给的      = ${ratio.toFixed(8)}`);
    // Right after opening, PnL ≈ fees and both divisions are tiny in absolute
    // terms, so "which is closer" drowns in noise; the criterion uses ratios:
    // ratio/byMargin should be ≈ 1, while ratio/byNotional ≈ the leverage.
    check(
      '上游口径 = 盈亏 ÷ 保证金（不是 ÷ 名义价值）',
      Math.abs(ratio / byMargin - 1) < 0.05,
      `ratio/byMargin=${(ratio / byMargin).toFixed(4)}（应≈1）、` +
        `ratio/byNotional=${(ratio / byNotional).toFixed(2)}（应≈杠杆 ${row.leverage ?? row.lever}）`,
    );

    /**
     * [4] is **a separate read**; the price has already moved — comparing its
     * values to the [2] snapshot is bound to differ (the first version did
     * exactly that: equal by chance on Bitget, a false failure on OKX). The
     * criterion can only be self-consistent within one snapshot: the mapped
     * ratio should be ≈ its own pnl ÷ its own marginUsed.
     */
    console.log('\n  【4】映射结果（adapter → 统一 Position，另一次读）');
    const mapped = (await client.getPositions('perp')).find((p) =>
      p.ref.symbol.startsWith('BTC'),
    );
    console.log(
      `      unrealizedPnlRatio=${mapped?.unrealizedPnlRatio ?? '（缺省）'} ` +
        `unrealizedPnl=${mapped?.unrealizedPnl ?? '—'} ` +
        `marginUsed=${mapped?.marginUsed ?? '—'} leverage=${mapped?.leverage ?? '—'}`,
    );
    const mRatio = Number(mapped?.unrealizedPnlRatio);
    const mByMargin =
      Number(mapped?.unrealizedPnl) / Number(mapped?.marginUsed ?? '0');
    check(
      'unrealizedPnlRatio 已映射，且同一快照内 = 盈亏 ÷ marginUsed',
      Number.isFinite(mRatio) &&
        // This read's PnL may also happen to be zero: then ratio must also be
        // 0 (self-consistent within the snapshot); the ratio criterion
        // degenerates to 0/0 here too
        (mByMargin === 0
          ? mRatio === 0
          : Math.abs(mRatio / mByMargin - 1) < 0.05),
      `ratio=${mRatio} vs pnl/marginUsed=${mByMargin.toFixed(10)}`,
    );
  } finally {
    if (addedQty) {
      console.log('\n  【清理】把买入的数量平回去');
      const r = await closePerpPosition(userId, {
        exchange,
        symbol: SYMBOL,
        positionSide: 'long',
        marginMode: 'cross',
        execution: 'market',
        quantity: addedQty,
      });
      console.log(`      ${JSON.stringify(r).slice(0, 240)}`);
    }
    // The final read has its own error guard: cleanup is already done; this
    // last bit is only printed for humans. Letting its network jitter throw
    // the script would bury the "cleanup succeeded" conclusion along with it.
    try {
      const after = await client.getPositions('perp');
      console.log(
        `      平仓后在仓 ${after.length} 条` +
          (after.length
            ? `：${after.map((p) => `${p.ref.symbol}×${p.quantity}`).join(',')}`
            : ''),
      );
    } catch (e) {
      console.log(`      ⚠️ 收尾读失败：${e instanceof Error ? e.message : e}`);
    }
    await client.close?.();
  }
}

/**
 * One exchange may have **several** demo trading accounts bound, and not all
 * can trade perps (the OKX read-only Key with acctLv=1 is always rejected).
 * The first version picked one with findFirst, so which row it hit depended on
 * row order; the second version **ran every** demo account of that exchange —
 * really opening positions on every user's demo account in the DB (#679).
 * Now it runs only the rows named by `--account`; give several ids for
 * several exchanges; pick them first with list-accounts.ts.
 */
const accounts = await requireScriptAccounts({
  usage:
    'bun --env-file=../../.env run scripts/smoke-pnl-ratio.ts --account=<okx/bitget 模拟盘行 id>[,<id>…]',
  exchanges: ['okx', 'bitget'],
});
for (const account of accounts) {
  const exchange = account.exchange;
  console.log(`\n######## ${exchange} ${account.id} ########`);
  try {
    await probe(exchange, account);
  } catch (e) {
    failed++;
    console.log(
      `  ❌ ${exchange} 整轮异常：${e instanceof Error ? e.message : e}`,
    );
  }
}

console.log(`\n=== ${pass} 通过 / ${failed} 失败 ===`);
process.exit(failed > 0 ? 1 : 0);
