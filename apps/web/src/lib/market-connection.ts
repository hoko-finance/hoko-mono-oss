import { t } from '@/i18n';
import type { MarketEnv } from '@/lib/market-live';
import { FRESH_MS, type WsQuota } from '@/stores/market';

/**
 * What the desktop status bar says about the market push feed (#1852): pure
 * functions so the wording / colour rules are testable without a socket.
 *
 * There is exactly one push connection (api /api/ws, use-market-ws.ts); the
 * per-exchange rows in the popover are the channels multiplexed over it, not
 * separate connections — the client can tell them apart only by their last
 * push time, so that's all a row claims.
 */

export type WsStatus = 'connecting' | 'connected' | 'disconnected';
export type ConnectionTone = 'up' | 'warning' | 'down';

/**
 * "Connected but not pushing" threshold. Same criterion the pages use to
 * give up on the push feed and resume full-speed REST polling (FRESH_MS in
 * stores/market.ts) — the longest of them, so the bar never calls the feed
 * stalled while a page still trusts it. One rule, not two.
 */
export const STALE_AFTER_MS = Math.max(
  FRESH_MS.ticker,
  FRESH_MS.option,
  FRESH_MS.book,
);

/**
 * Elapsed time, truncated (not rounded: "59.6 s" must not read as a minute).
 * Seconds → minutes → hours; the bar is 24px tall and the number only needs
 * to convey "how long", not a stopwatch.
 */
export function fmtElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return t('shell-feed-duration-sec', { n: sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return t('shell-feed-duration-min', { n: min });
  return t('shell-feed-duration-hour', { n: Math.floor(min / 60) });
}

export interface MarketConnectionInput {
  status: WsStatus;
  /** wsDownSince from the store */
  downSince: number;
  /** wsConnectedAt from the store (undefined = never connected) */
  connectedAt: number | undefined;
  lastPushAt: number | undefined;
  /** Market channels some page currently subscribes to */
  subscribed: number;
  quota?: WsQuota | undefined;
  now: number;
}

export interface MarketConnectionView {
  tone: ConnectionTone;
  /** Short text always shown next to the dot */
  label: string;
  /**
   * Extra text shown only when something is off (healthy = dot + label only,
   * leaving the bar's middle free for the watchlist strip)
   */
  detail?: string;
}

/** "最后一笔行情 N 秒前" (Last update N s ago) */
export function lastPushText(
  lastPushAt: number | undefined,
  now: number,
): string {
  return lastPushAt === undefined
    ? t('shell-feed-no-updates-yet')
    : t('shell-feed-last-update-ago', { dur: fmtElapsed(now - lastPushAt) });
}

export function marketConnectionView(
  input: MarketConnectionInput,
): MarketConnectionView {
  const { status, downSince, connectedAt, lastPushAt, subscribed, now } = input;
  const everConnected = connectedAt !== undefined;
  // Ahead of the status, which flips through connecting / connected on every
  // retry. Not `down`: nothing is broken, the prices are polled
  if (input.quota?.full) {
    return { tone: 'warning', label: t('shell-feed-over-cap') };
  }
  if (status === 'disconnected') {
    return {
      tone: 'down',
      label: t('shell-feed-disconnected-for', {
        dur: fmtElapsed(now - downSince),
      }),
      ...(lastPushAt !== undefined
        ? { detail: lastPushText(lastPushAt, now) }
        : {}),
    };
  }
  if (status === 'connecting') {
    // A reconnect attempt is momentary between backoff waits; keep the
    // outage length visible so the text doesn't reset on every attempt
    return everConnected
      ? {
          tone: 'warning',
          label: t('shell-feed-reconnecting'),
          detail: t('shell-feed-disconnected-for', {
            dur: fmtElapsed(now - downSince),
          }),
        }
      : { tone: 'warning', label: t('shell-feed-connecting') };
  }
  // Connected. Silence only counts once the connection has had a fair
  // chance to push (measured from whichever is later: the last push or the
  // connect), and only while some page is actually subscribed — /assets
  // subscribes nothing, and a quiet feed there is not a fault.
  const since = Math.max(lastPushAt ?? 0, connectedAt ?? 0);
  if (subscribed > 0 && now - since > STALE_AFTER_MS) {
    return {
      tone: 'warning',
      label: t('shell-feed-connected'),
      detail: lastPushText(lastPushAt, now),
    };
  }
  return { tone: 'up', label: t('shell-feed-connected') };
}

/** Why this window has no live feed, and what to do about it */
export function overCapText(quota: WsQuota | undefined): string | undefined {
  if (!quota?.full) return undefined;
  return quota.max === undefined
    ? t('shell-feed-over-cap-hint')
    : t('shell-feed-over-cap-hint-n', { n: quota.max });
}

export interface FeedRow {
  exchange: string;
  env: MarketEnv;
  /** Latest push on any of this exchange+env's subscribed channels */
  lastAt?: number;
}

/**
 * Groups subscribed md:{kind}:{exchange}:{env}:… channels by exchange + env
 * for the popover. Unrecognised shapes are skipped (same rule as the WS
 * client's channelEnv: never guess an environment).
 */
export function groupFeeds(
  channels: readonly string[],
  channelAt: Readonly<Record<string, number>>,
): FeedRow[] {
  const rows = new Map<string, FeedRow>();
  for (const c of channels) {
    const [md, , exchange, env] = c.split(':');
    if (md !== 'md' || !exchange || (env !== 'live' && env !== 'demo')) {
      continue;
    }
    const key = `${exchange}:${env}`;
    const row = rows.get(key) ?? { exchange, env };
    const at = channelAt[c];
    if (at !== undefined && (row.lastAt === undefined || at > row.lastAt)) {
      row.lastAt = at;
    }
    rows.set(key, row);
  }
  return [...rows.values()].sort(
    (a, b) =>
      a.exchange.localeCompare(b.exchange) ||
      // Live before demo for the same exchange
      (a.env === b.env ? 0 : a.env === 'live' ? -1 : 1),
  );
}
