/**
 * The paper account's ledger and epochs (Discussion #1895).
 *
 * The balance is never stored as a mutable number: it is the sum of the
 * current epoch's entries. Every PnL-affecting event is one entry with an
 * idempotency key, so a replayed fill or a funding settlement seen twice
 * cannot change the balance twice, and per-epoch analysis (#1902) is a
 * plain aggregation over entries.
 *
 * Isolated-margin transfers are deliberately **not** entries: they move
 * money between the cross wallet and a position without changing what the
 * account owns (see margin.ts' money model).
 *
 * An epoch is one "life" of the account. A reset starts a new epoch whose
 * first entry is a `reset` credit of the initial balance; entries of older
 * epochs stay for history but never count toward the current balance.
 * Positions and orders of the old epoch are voided by the caller without
 * booking PnL — a reset is a fresh start, not a liquidation.
 *
 * ## Currencies (epic #1997)
 * Every entry is in one currency (`PAPER_CURRENCIES`); balances are summed
 * per currency and never across. USDT is the default everywhere so the
 * perp side — and every entry written before currencies existed — reads
 * exactly as before. Coin balances (BTC / ETH) only move through options.
 */

import { z } from 'zod';
import {
  PAPER_CURRENCIES,
  PAPER_INITIAL_BALANCE,
  PAPER_QUOTE,
  type PaperCurrency,
  roundMoney,
} from './rules';

export const paperLedgerEntryType = z.enum([
  'fee',
  'funding',
  'realized',
  'liquidation',
  'reset',
  // Options (epic #1997, options.ts): the premium paid (−) / received (+)
  // by a fill, and the payout of an expired position
  'premium',
  'settlement',
]);
export type PaperLedgerEntryType = z.infer<typeof paperLedgerEntryType>;

export const paperLedgerEntry = z.object({
  epoch: z.number().int().positive(),
  type: paperLedgerEntryType,
  /** Signed amount in `currency`: + credits the account, − debits it */
  amount: z.number().finite(),
  /** Currency of `amount`; USDT when absent (every pre-#1997 entry) */
  currency: z.enum(PAPER_CURRENCIES).default(PAPER_QUOTE),
  /**
   * Unique per economic event (see `ledgerKey`); the storage layer puts a
   * unique index on it
   */
  key: z.string().min(1),
  /** Instrument key (`exchange:symbol`), absent for `reset` */
  instrument: z.string().optional(),
  ts: z.number().int().nonnegative(),
});
export type PaperLedgerEntry = z.infer<typeof paperLedgerEntry>;

/**
 * Sign rules per type. `fee` is always a debit and `reset` always a
 * credit; a wrong sign there is a bug, not a market outcome, so building an
 * entry refuses it instead of booking it.
 */
const SIGN: Record<PaperLedgerEntryType, 'debit' | 'credit' | 'any'> = {
  fee: 'debit',
  funding: 'any',
  realized: 'any',
  liquidation: 'any',
  reset: 'credit',
  premium: 'any',
  // An expired long option pays ≥ 0; a negative payout is a bug
  settlement: 'credit',
};

/**
 * Idempotency key for an entry. `ref` identifies the event within its type:
 * a fill id for `fee` / `realized`, the funding key for `funding`
 * (funding.ts), a position id for `liquidation`. The epoch is part of the
 * key so the same ref in a new epoch (ids restarting from a fresh engine
 * state) cannot collide with history.
 *
 * A non-USDT entry gets the currency appended: the opening `reset` of one
 * epoch is the same event in USDT, BTC and ETH (ref = the epoch), and
 * without the suffix the coin credits would collide with the USDT one and
 * be dropped as duplicates. USDT keys stay unsuffixed so the keys already
 * stored keep de-duplicating the events they were written for.
 */
export function ledgerKey(
  epoch: number,
  type: PaperLedgerEntryType,
  ref: string,
  currency: PaperCurrency = PAPER_QUOTE,
): string {
  const key = `${epoch}:${type}:${ref}`;
  return currency === PAPER_QUOTE ? key : `${key}:${currency}`;
}

export function ledgerEntry(params: {
  epoch: number;
  type: PaperLedgerEntryType;
  amount: number;
  ref: string;
  instrument?: string;
  ts: number;
  currency?: PaperCurrency;
}): PaperLedgerEntry {
  const amount = roundMoney(params.amount);
  const currency = params.currency ?? PAPER_QUOTE;
  const sign = SIGN[params.type];
  if ((sign === 'debit' && amount > 0) || (sign === 'credit' && amount < 0)) {
    throw new RangeError(
      `paper ledger: ${params.type} must be a ${sign}, got ${amount}`,
    );
  }
  return paperLedgerEntry.parse({
    epoch: params.epoch,
    type: params.type,
    amount,
    currency,
    key: ledgerKey(params.epoch, params.type, params.ref, currency),
    instrument: params.instrument,
    ts: params.ts,
  });
}

/**
 * Balance of `epoch` in `currency` (USDT by default): the sum of its
 * entries, de-duplicated by key (the first occurrence wins — the same rule
 * as the storage layer's unique index, so an in-memory replay and the
 * database agree).
 */
export function epochBalance(
  entries: readonly PaperLedgerEntry[],
  epoch: number,
  currency: PaperCurrency = PAPER_QUOTE,
): number {
  const seen = new Set<string>();
  let sum = 0;
  for (const e of entries) {
    if (e.epoch !== epoch || e.currency !== currency || seen.has(e.key))
      continue;
    seen.add(e.key);
    sum += e.amount;
  }
  return roundMoney(sum);
}

/**
 * Sum of entries per type in `epoch` and `currency` (USDT by default),
 * de-duplicated like `epochBalance`.
 */
export function epochTotals(
  entries: readonly PaperLedgerEntry[],
  epoch: number,
  currency: PaperCurrency = PAPER_QUOTE,
): Record<PaperLedgerEntryType, number> {
  const totals: Record<PaperLedgerEntryType, number> = {
    fee: 0,
    funding: 0,
    realized: 0,
    liquidation: 0,
    reset: 0,
    premium: 0,
    settlement: 0,
  };
  const seen = new Set<string>();
  for (const e of entries) {
    if (e.epoch !== epoch || e.currency !== currency || seen.has(e.key))
      continue;
    seen.add(e.key);
    totals[e.type] += e.amount;
  }
  for (const k of paperLedgerEntryType.options)
    totals[k] = roundMoney(totals[k]);
  return totals;
}

/**
 * Starts the next epoch (the first one when `currentEpoch` is null): the
 * new epoch number and its opening `reset` credit. `ref` of the reset is the
 * epoch number itself, so starting the same epoch twice yields the same key.
 */
export function startEpoch(
  currentEpoch: number | null,
  ts: number,
  initialBalance = PAPER_INITIAL_BALANCE,
): { epoch: number; entry: PaperLedgerEntry } {
  const epoch = (currentEpoch ?? 0) + 1;
  return {
    epoch,
    entry: ledgerEntry({
      epoch,
      type: 'reset',
      amount: initialBalance,
      ref: String(epoch),
      ts,
    }),
  };
}

/**
 * The coin credits opening `epoch` (one `reset` entry per coin with a
 * positive amount), next to `startEpoch`'s USDT one. Same ref as the USDT
 * credit — the epoch — so a repeat yields the same keys (`ledgerKey`'s
 * currency suffix keeps them apart from the USDT entry). This is also how
 * a wallet created before coin balances existed gets them: the storage
 * layer writes these for the wallet's *current* epoch, idempotently.
 */
export function coinOpeningEntries(
  epoch: number,
  ts: number,
  balances: Readonly<Partial<Record<PaperCurrency, number>>>,
): PaperLedgerEntry[] {
  const out: PaperLedgerEntry[] = [];
  for (const currency of PAPER_CURRENCIES) {
    if (currency === PAPER_QUOTE) continue;
    const amount = balances[currency];
    if (amount === undefined || !(amount > 0)) continue;
    out.push(
      ledgerEntry({
        epoch,
        type: 'reset',
        amount,
        ref: String(epoch),
        ts,
        currency,
      }),
    );
  }
  return out;
}
