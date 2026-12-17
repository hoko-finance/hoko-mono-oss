import type { AccountEquity, Balance, ExchangeId } from '@hoko/schemas';

/**
 * The asset page's "资产" (Assets) tab, grouped exchange → account → coin.
 *
 * ## Why the group and account rows are in USD, not coin units
 * Coin amounts of different coins can't be added: "0.0132 BTC + 100 USDT"
 * has no meaning. So every aggregate row (exchange, account) is a USD sum,
 * and only the coin rows carry coin units. Available / in use are converted
 * at the coin's own `usdValue / total` (the exchange's conversion, same basis
 * as the value column), so on each row available + in use ≈ value.
 *
 * ## Coins with no USD conversion
 * They're **left out** of the sums rather than counted as 0, and the count is
 * returned (`unvalued`) so the row can say the sum is short — same reason the
 * flat table sorted them last instead of as 0: no conversion ≠ worthless.
 *
 * ## Live and demo are separate groups
 * Grouping key is exchange **and** environment: summing a demo account's
 * play money into the same "OKX" total as real money is the one mistake this
 * table must not make.
 */
export interface UsdSums {
  value: number;
  available: number;
  frozen: number;
  /** Coins with no `usdValue`, not included in the three sums */
  unvalued: number;
}

export interface AccountAssets {
  account: AccountEquity;
  /** Sorted by USD value desc, unconverted ones last */
  balances: Balance[];
  sums: UsdSums;
  /** `balances` is absent: equity fetch failed this round */
  failed: boolean;
}

export interface ExchangeAssetGroup {
  key: string;
  exchange: ExchangeId;
  simulated: boolean;
  accounts: AccountAssets[];
  sums: UsdSums;
  coins: number;
  failedAccounts: number;
}

function usdOf(b: Balance): number | undefined {
  if (b.usdValue === undefined) return undefined;
  const v = Number(b.usdValue);
  return Number.isFinite(v) ? v : undefined;
}

export function sortBalances(balances: Balance[]): Balance[] {
  const usd = (b: Balance) => usdOf(b) ?? -1;
  return [...balances].sort(
    (x, y) => usd(y) - usd(x) || x.currency.localeCompare(y.currency),
  );
}

function emptySums(): UsdSums {
  return { value: 0, available: 0, frozen: 0, unvalued: 0 };
}

export function balanceUsdSums(balances: Balance[]): UsdSums {
  const s = emptySums();
  for (const b of balances) {
    const value = usdOf(b);
    if (value === undefined) {
      s.unvalued += 1;
      continue;
    }
    s.value += value;
    const total = Number(b.total);
    // total 0 can't carry a price; such a row has value 0 anyway
    const price = total > 0 ? value / total : 0;
    s.available += Number(b.available) * price;
    s.frozen += Number(b.frozen) * price;
  }
  return s;
}

function addSums(a: UsdSums, b: UsdSums): UsdSums {
  return {
    value: a.value + b.value,
    available: a.available + b.available,
    frozen: a.frozen + b.frozen,
    unvalued: a.unvalued + b.unvalued,
  };
}

/**
 * Groups accounts by exchange + environment. Groups sort by USD value desc
 * (live before demo on a tie, then by exchange id, so the order is stable
 * across polls); accounts inside a group likewise, failed ones last.
 */
export function groupAssetsByExchange(
  accounts: AccountEquity[],
): ExchangeAssetGroup[] {
  const groups = new Map<string, ExchangeAssetGroup>();
  for (const account of accounts) {
    const key = `${account.exchange}:${account.simulated ? 'demo' : 'live'}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        exchange: account.exchange,
        simulated: account.simulated,
        accounts: [],
        sums: emptySums(),
        coins: 0,
        failedAccounts: 0,
      };
      groups.set(key, g);
    }
    const balances = sortBalances(account.balances ?? []);
    const sums = balanceUsdSums(balances);
    const failed = account.balances === undefined;
    g.accounts.push({ account, balances, sums, failed });
    g.sums = addSums(g.sums, sums);
    g.coins += balances.length;
    if (failed) g.failedAccounts += 1;
  }
  const out = [...groups.values()];
  for (const g of out) {
    g.accounts.sort(
      (x, y) =>
        Number(x.failed) - Number(y.failed) ||
        y.sums.value - x.sums.value ||
        x.account.accountId.localeCompare(y.account.accountId),
    );
  }
  return out.sort(
    (x, y) =>
      y.sums.value - x.sums.value ||
      Number(x.simulated) - Number(y.simulated) ||
      x.exchange.localeCompare(y.exchange),
  );
}
