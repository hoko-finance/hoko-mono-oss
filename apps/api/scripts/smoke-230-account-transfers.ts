/**
 * Smoke test (#230): the **product path** for transfer records — the adapter's
 * `getAccountTransfers` + api's `transfersNetUsd` (FX rate from the same
 * `getBalances`) + `computeTodayPnl`.
 *
 * ## Three modes
 *
 * **Read-only by default**: lists transfers within the lookback window and
 * converts to USD. Proves two things unit tests can't: whether what the
 * adapter filters out of real payloads is exactly the "principal moving"
 * kinds, with correct sign and currency; and whether the USD FX rate can be
 * derived from the same balance call.
 *
 *   bun --env-file=../../.env run scripts/smoke-230-account-transfers.ts \
 *     --account=<id>[,<id>…] [--since-days=30]
 *
 * `--since-days` defaults to 30 days (demo accounts often have no recent
 * transfers); OKX `/account/bills` keeps only 7 days.
 *
 * **`--transfer=<USDT>`: really transfer once and back** (#230 criterion
 * "after depositing X today, today's PnL is unchanged"). **OKX demo only**
 * (live rows are rejected outright; --allow-live is not honored):
 * 1. Record equity at T0 as the day-cutoff baseline (per-account shape,
 *    isomorphic to the row the product writes);
 * 2. Transfer X out from trading account → funding account (the demo funding
 *    account is empty, so it can only go out first, then back);
 * 3. Poll until this transfer appears in the records, compute with
 *    `computeTodayPnl`: raw equity delta ≈ −X, today's PnL after subtracting
 *    net inflow ≈ 0 (only the dozen-odd seconds of market movement remain);
 * 4. Transfer X back from funding account → trading account, compute again:
 *    net inflow ≈ 0, today's PnL ≈ 0.
 * Step 4 is a fallback in finally: if step 2 succeeded and something fails
 * midway, the money is still transferred back.
 *
 *   bun --env-file=../../.env run scripts/smoke-230-account-transfers.ts \
 *     --account=<okx demo row> --transfer=1000
 *   # or use OKX_API_* from the root .env directly (requires OKX_SIMULATED=1):
 *   bun --env-file=../../.env run scripts/smoke-230-account-transfers.ts \
 *     --env-okx --transfer=1000
 *
 * **`--baseline=<equity USD>@<ms timestamp>`: read-only, runs
 * `computeTodayPnl` once against a known historical baseline**. For exchanges
 * where an API transfer can't be produced (Bitget demo has no transfer
 * endpoint, #800): make a deposit on the website (e.g. claim demo coins), use
 * the equity and time recorded beforehand as the baseline, and today's PnL
 * should be ≈ 0.
 *
 *   bun --env-file=../../.env run scripts/smoke-230-account-transfers.ts \
 *     --env-bitget --baseline=0@1791263552593
 *
 * `--env-bitget` reads `BITGET_API_*` from the root .env (requires
 * `BITGET_SIMULATED=1`; api's env schema doesn't have these variables, so it
 * reads process.env directly).
 *
 * 2026-10-06: both OKX demo keys in the account table (028abcd5 / 5542b751)
 * return 50120 "API key 权限不足" (insufficient API key permissions) on
 * `asset/transfer` — placing orders works, transfers don't; transfers need a
 * separately created demo key with all permissions ticked (the one in the root
 * .env).
 *
 * Criterion threshold: |today's PnL| < 2% of X. With open positions, a dozen
 * seconds of market movement leak into this number, so pick a larger X
 * (≥ 1000) so the transfer itself dominates.
 */
import { createHmac } from 'node:crypto';
import {
  type ExchangeCredentials,
  getAdapter,
  type PrivateTradingClient,
} from '@hoko/exchange-adapters';
import type { ExchangeId } from '@hoko/schemas';
import { decryptCredentials } from '../src/lib/crypto';
import { envCredentialsFor } from '../src/lib/platform-credentials';
import { computeTodayPnl, transfersNetUsd } from '../src/lib/today-pnl';
import { requireScriptAccounts } from './lib/script-accounts';

type OkxCredentials = Extract<ExchangeCredentials, { passphrase: string }>;

/**
 * One account under test: a row from the account table (decrypted), or the
 * managed key from the root .env
 */
interface Target {
  id: string;
  exchange: ExchangeId;
  simulated: boolean;
  credentials: ExchangeCredentials;
}

const arg = (k: string) =>
  process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const days = Number(arg('since-days') ?? 30);
const transferAmt = arg('transfer');
const baselineArg = arg('baseline');
const USAGE =
  'bun --env-file=../../.env run scripts/smoke-230-account-transfers.ts (--account=<id>[,<id>…] | --env-okx | --env-bitget) [--since-days=30] [--transfer=<USDT>（仅 OKX 模拟盘）] [--baseline=<权益USD>@<毫秒时刻>]';

async function loadTargets(): Promise<Target[]> {
  if (process.argv.includes('--env-bitget')) {
    const e = process.env;
    if (
      e.BITGET_SIMULATED !== '1' ||
      !e.BITGET_API_KEY ||
      !e.BITGET_API_SECRET ||
      !e.BITGET_API_PASSPHRASE
    ) {
      console.error(
        `根 .env 没有 Bitget 模拟盘 Key（需 BITGET_SIMULATED=1）\n用法：${USAGE}`,
      );
      process.exit(2);
    }
    return [
      {
        id: 'env-bitget',
        exchange: 'bitget',
        simulated: true,
        credentials: {
          exchange: 'bitget',
          apiKey: e.BITGET_API_KEY,
          apiSecret: e.BITGET_API_SECRET,
          passphrase: e.BITGET_API_PASSPHRASE,
          simulated: true,
        },
      },
    ];
  }
  if (process.argv.includes('--env-okx')) {
    const env = envCredentialsFor('okx');
    // Demo only: this key will be used for real transfers
    if (!env?.simulated) {
      console.error(
        `根 .env 没有 OKX 模拟盘 Key（需 OKX_SIMULATED=1）\n用法：${USAGE}`,
      );
      process.exit(2);
    }
    return [
      {
        id: 'env-okx',
        exchange: 'okx',
        simulated: true,
        credentials: env.credentials,
      },
    ];
  }
  const rows = await requireScriptAccounts({ usage: USAGE });
  return rows.map((r) => ({
    id: r.id,
    exchange: r.exchange,
    simulated: r.simulated,
    credentials: decryptCredentials<ExchangeCredentials>(r),
  }));
}
const targets = await loadTargets();

const sumUsd = (bs: { usdValue?: string }[]) =>
  bs.reduce((s, b) => s + Number(b.usdValue ?? 0), 0);

/**
 * OKX funds transfer (POST /api/v5/asset/transfer, 6 = funding account,
 * 18 = trading account)
 */
async function okxTransfer(
  cred: OkxCredentials,
  amt: string,
  from: '6' | '18',
  to: '6' | '18',
): Promise<string> {
  const path = '/api/v5/asset/transfer';
  const body = JSON.stringify({ ccy: 'USDT', amt, from, to });
  const ts = new Date().toISOString();
  const sign = createHmac('sha256', cred.apiSecret)
    .update(`${ts}POST${path}${body}`)
    .digest('base64');
  const res = await fetch(`https://www.okx.com${path}`, {
    method: 'POST',
    body,
    headers: {
      'OK-ACCESS-KEY': cred.apiKey,
      'OK-ACCESS-SIGN': sign,
      'OK-ACCESS-TIMESTAMP': ts,
      'OK-ACCESS-PASSPHRASE': cred.passphrase,
      'Content-Type': 'application/json',
      'x-simulated-trading': '1',
    },
  });
  const j = (await res.json()) as {
    code: string;
    msg: string;
    data?: { transId?: string }[];
  };
  if (j.code !== '0')
    throw new Error(`transfer ${from}→${to} ${j.code} ${j.msg}`);
  return j.data?.[0]?.transId ?? '';
}

/**
 * Poll until the net transfers since `since` (raw amount per currency) reach
 * expect; waits at most 30 seconds
 */
async function waitForTransfers(
  getTransfers: NonNullable<PrivateTradingClient['getAccountTransfers']>,
  since: number,
  expectNet: number,
) {
  for (let i = 0; i < 15; i++) {
    const list = await getTransfers({ since });
    const net = list.reduce((s, t) => s + Number(t.amount), 0);
    if (Math.abs(net - expectNet) < 1e-6) return list;
    await Bun.sleep(2000);
  }
  throw new Error(`30 秒内流水净额没到 ${expectNet}`);
}

async function runTransferCheck(
  row: Target,
  client: PrivateTradingClient,
  amt: string,
): Promise<boolean> {
  const cred = row.credentials;
  if (cred.exchange !== 'okx' || !row.simulated) {
    console.log('  ✗ --transfer 只允许 OKX 模拟盘');
    return false;
  }
  const getTransfers = client.getAccountTransfers?.bind(client);
  if (!getTransfers) return false;
  const x = Number(amt);
  const t0 = Date.now();
  const bal0 = await client.getBalances();
  const eq0 = sumUsd(bal0);
  const baseline = {
    equityUsd: eq0,
    capturedAt: t0,
    accounts: [
      {
        accountId: row.id,
        equityUsd: eq0,
        currencies: bal0.map((b) => b.currency),
      },
    ],
  };
  const judge = async (label: string, expectNet: number) => {
    const list = await waitForTransfers(getTransfers, t0, expectNet);
    const bal = await client.getBalances();
    const eq = sumUsd(bal);
    const transfers = transfersNetUsd(list, bal);
    // The criterion itself is on demo numbers: computeTodayPnl filters out
    // simulated, so feed it in as live here
    const view = computeTodayPnl(baseline, [
      { accountId: row.id, simulated: false, equityUsd: eq, transfers },
    ]);
    const pnl = view.status === 'ok' ? Number(view.pnlUsd) : Number.NaN;
    const ok = Number.isFinite(pnl) && Math.abs(pnl) < x * 0.02;
    console.log(
      `  ${ok ? '✓' : '✗'} ${label}：原始权益差 ${(eq - eq0).toFixed(2)}，` +
        `流水 ${list.map((t) => `${t.amount} ${t.currency}`).join(' / ')}，` +
        `今日盈亏 ${view.status === 'ok' ? `${view.pnlUsd}（净划入 ${JSON.stringify(view.transfers)}）` : view.status}`,
    );
    return ok;
  };

  console.log(
    `  T0 交易账户权益 ${eq0.toFixed(2)} USD；划出 ${amt} USDT → 资金账户`,
  );
  let out = false;
  let back = false;
  let pass = true;
  try {
    await okxTransfer(cred, amt, '18', '6');
    out = true;
    pass = (await judge(`划出 ${amt} 之后`, -x)) && pass;
    await okxTransfer(cred, amt, '6', '18');
    back = true;
    pass = (await judge(`划回 ${amt} 之后`, 0)) && pass;
  } catch (e) {
    pass = false;
    console.log(`  ✗ ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (out && !back) {
      // Fallback: don't leave money in the funding account, or the next smoke run
      // will think the trading account is short
      await okxTransfer(cred, amt, '6', '18').then(
        () => console.log(`  （已兜底划回 ${amt} USDT）`),
        (e) => console.log(`  ✗ 兜底划回失败，请手动处理：${String(e)}`),
      );
    }
  }
  return pass;
}

/**
 * Read-only: compute today's PnL once using the given historical baseline.
 * Same criterion as --transfer: |today's PnL| is far smaller than net inflow
 * over the period (2%) — no trading happened in that span, so all equity change
 * should be the transfer.
 */
async function runBaselineCheck(
  row: Target,
  client: PrivateTradingClient,
  spec: string,
): Promise<boolean> {
  const [eqStr, tsStr] = spec.split('@');
  const eq0 = Number(eqStr);
  const since = Number(tsStr);
  const getTransfers = client.getAccountTransfers?.bind(client);
  if (!getTransfers || !Number.isFinite(eq0) || !(since > 0)) {
    console.log(`  ✗ --baseline 形如 0@1791263552593，收到 ${spec}`);
    return false;
  }
  const [bal, list] = await Promise.all([
    client.getBalances(),
    getTransfers({ since }),
  ]);
  const eq = sumUsd(bal);
  const transfers = transfersNetUsd(list, bal);
  const view = computeTodayPnl(
    {
      equityUsd: eq0,
      capturedAt: since,
      accounts: [{ accountId: row.id, equityUsd: eq0, currencies: [] }],
    },
    // The criterion itself is on demo numbers: computeTodayPnl filters out
    // simulated, so feed it in as live here
    [{ accountId: row.id, simulated: false, equityUsd: eq, transfers }],
  );
  console.log(`  基准 ${eq0} USD @ ${new Date(since).toISOString()}`);
  console.log(`  当前权益 ${eq.toFixed(2)} USD；期间划转 ${list.length} 笔：`);
  for (const t of list) {
    console.log(`    ${t.amount.padStart(14)} ${t.currency} id=${t.recordId}`);
  }
  if (view.status !== 'ok' || !view.transfers.known) {
    console.log(`  ✗ 今日盈亏 ${JSON.stringify(view)}`);
    return false;
  }
  const net = Number(view.transfers.netUsd);
  const pnl = Number(view.pnlUsd);
  const ok = Math.abs(pnl) < Math.max(1, Math.abs(net) * 0.02);
  console.log(
    `  ${ok ? '✓' : '✗'} 原始权益差 ${(eq - eq0).toFixed(2)}，净划入 ${view.transfers.netUsd}，今日盈亏 ${view.pnlUsd}`,
  );
  return ok;
}

let failed = false;
for (const row of targets) {
  const client = getAdapter(row.exchange).createPrivateClient(row.credentials);
  console.log(
    `\n[account] ${row.id} ${row.exchange} simulated=${row.simulated}`,
  );
  if (!client.getAccountTransfers) {
    console.log(
      '  未实现 getAccountTransfers → 今日盈亏对该所标「未扣除当日充提」',
    );
    await client.close();
    continue;
  }
  try {
    if (transferAmt !== undefined) {
      if (!(await runTransferCheck(row, client, transferAmt))) failed = true;
      continue;
    }
    if (baselineArg !== undefined) {
      if (!(await runBaselineCheck(row, client, baselineArg))) failed = true;
      continue;
    }
    const since = Date.now() - days * 86_400_000;
    const [balances, transfers] = await Promise.all([
      client.getBalances(),
      client.getAccountTransfers({ since }),
    ]);
    console.log(`  ${days} 天内划转 ${transfers.length} 笔`);
    for (const t of transfers.slice(0, 10)) {
      console.log(
        `    ${new Date(t.ts).toISOString()} ${t.amount.padStart(14)} ${t.currency} id=${t.recordId}`,
      );
    }
    for (const t of transfers) {
      if (!Number.isFinite(Number(t.amount)) || Number(t.amount) === 0) {
        console.log(`  ✗ 金额不是非零数字：${JSON.stringify(t)}`);
        failed = true;
      }
    }
    const net = transfersNetUsd(transfers, balances);
    console.log(`  折 USD：${JSON.stringify(net)}`);
  } catch (e) {
    failed = true;
    console.log(`  ✗ ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    await client.close();
  }
}
process.exit(failed ? 1 : 0);
