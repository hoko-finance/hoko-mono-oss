import { createHmac } from 'node:crypto';
import type { PositionChange } from '../../core/clients';
import {
  AuthError,
  ExchangeUnavailableError,
  type NormalizedError,
} from '../../core/errors';
import type { ExchangeCredentials } from '../../core/registry';
import { PushSubscription } from '../../core/subscription';
import { ReconnectingWs } from '../../core/ws';
import { isOkxWsAuthCode } from './auth-codes';
import { okxInstIdToRef } from './map';
import { OKX_WS_HEARTBEAT } from './ws-heartbeat';

/**
 * OKX private WS · positions channel (Issue #353; used only as a "change
 * notification").
 *
 * Protocol sources (.claude/skills/okx-api):
 * - URL: overview.md › live `wss://ws.okx.com:8443/ws/v5/private`, demo
 *   `wss://wspap.okx.com:8443/ws/v5/private` (the host decides the
 *   environment; private WS does not carry the `x-simulated-trading`
 *   header);
 * - Login: overview.md › WebSocket › "登录" (Login): `sign =
 *   base64(hmac256(timestamp + 'GET' + '/users/self/verify', secret))`,
 *   timestamp **in seconds**; success returns `{event:'login', code:'0'}`,
 *   failure `{event:'error', code, msg}` and the server then disconnects —
 *   no login retry; the caller handles it with backoff (an invalid key
 *   reconnecting every 30s would be hammering the exchange's login rate
 *   limit);
 * - Channel: trading-account-ws.md › "持仓频道" (positions channel):
 *   `{channel:'positions', instType:'SWAP',
 *   extraParams:'{"updateInterval":"0"}'}` — `0` = push only on position
 *   events, no 5s periodic snapshot; otherwise the consumer runs an empty
 *   fast sync every 5s;
 * - Heartbeat: text 'ping', **sent every 15s on a timer** (interval
 *   semantics; reason in the constructor); the server closes the connection
 *   if it receives nothing for 30s (code 4004).
 *
 * SWAP only: this stream's consumer is the perp position panel; option
 * positions don't go through this path.
 */
export const OKX_PRIVATE_WS = 'wss://ws.okx.com:8443/ws/v5/private';
export const OKX_PRIVATE_WS_DEMO = 'wss://wspap.okx.com:8443/ws/v5/private';

type OkxCredentials = Extract<ExchangeCredentials, { passphrase: string }>;

/**
 * Login frame (exported so unit tests can check the signature against the
 * docs' example)
 */
export function okxWsLoginFrame(
  credentials: Pick<OkxCredentials, 'apiKey' | 'apiSecret' | 'passphrase'>,
  nowMs: number = Date.now(),
): string {
  const timestamp = String(Math.floor(nowMs / 1000));
  const sign = createHmac('sha256', credentials.apiSecret)
    .update(`${timestamp}GET/users/self/verify`)
    .digest('base64');
  return JSON.stringify({
    op: 'login',
    args: [
      {
        apiKey: credentials.apiKey,
        passphrase: credentials.passphrase,
        timestamp,
        sign,
      },
    ],
  });
}

export const OKX_POSITIONS_SUBSCRIBE = JSON.stringify({
  op: 'subscribe',
  args: [
    {
      channel: 'positions',
      instType: 'SWAP',
      extraParams: '{"updateInterval":"0"}',
    },
  ],
});

interface OkxFrame {
  event?: string;
  code?: string | number;
  msg?: string;
  arg?: { channel?: string; instType?: string };
  eventType?: string;
  data?: { instType?: string; instId?: string; pos?: string; uTime?: string }[];
}

/**
 * Positions channel push → change notifications (pure function, exported for
 * unit tests). Non-positions frames and non-SWAP rows produce nothing. `pos`
 * is passed through as is: OKX counts in contracts, and contract value isn't
 * applied here — the notification is not a data source.
 */
export function parseOkxPositionFrame(frame: OkxFrame): PositionChange[] {
  if (frame.arg?.channel !== 'positions' || !Array.isArray(frame.data)) {
    return [];
  }
  const out: PositionChange[] = [];
  for (const row of frame.data) {
    if (row.instType !== 'SWAP' || !row.instId) continue;
    const ts = Number(row.uTime);
    out.push({
      kind: 'update',
      ref: okxInstIdToRef(row.instId, 'perp'),
      ts: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
      quantity: row.pos ?? '',
    });
  }
  return out;
}

/**
 * Max wait for the subscribe ack after a successful login. If login succeeds
 * but the subscription isn't confirmed (error returned, or no ack at all),
 * the connection stays alive on heartbeats, `resync` never goes out, and the
 * consumer thinks the account is covered — silently degrading to pure
 * polling, without backoff. A timeout is declared dead and takes the same
 * path as a rejected login (review 2026-09-21, item 4).
 */
const SUBSCRIBE_ACK_TIMEOUT_MS = 10_000;

/**
 * Error frame during login / subscribe → error that ends the subscription
 * (exported for unit tests). Codes that really are about the key itself are
 * AuthError (code table and measurements in auth-codes.ts); everything else
 * is ExchangeUnavailableError — same basis as REST's okxResponseError. The
 * code is normalized to a string first: the original code is needed by
 * isIpRejection and by the reported exchange_code.
 */
export function okxPrivateStreamError(
  code: string | number | undefined,
  msg: string | undefined,
): NormalizedError {
  const raw = {
    code: code === undefined ? undefined : String(code),
    message: msg,
  };
  return raw.code !== undefined && isOkxWsAuthCode(raw.code)
    ? new AuthError(
        'okx',
        `okx private ws auth failed: ${msg ?? raw.code}`,
        raw,
      )
    : new ExchangeUnavailableError(
        'okx',
        `okx private ws error ${raw.code ?? '-'}: ${msg ?? ''}`,
        raw,
      );
}

export class OkxPositionStream {
  readonly subscription = new PushSubscription<PositionChange>();
  private readonly ws: ReconnectingWs;
  private subscribed = false;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private readonly ackTimeoutMs: number;
  private closed = false;

  constructor(
    credentials: OkxCredentials,
    opts: { url?: string; label?: string; subscribeAckTimeoutMs?: number } = {},
  ) {
    this.ackTimeoutMs = opts.subscribeAckTimeoutMs ?? SUBSCRIBE_ACK_TIMEOUT_MS;
    const url =
      opts.url ??
      (credentials.simulated ? OKX_PRIVATE_WS_DEMO : OKX_PRIVATE_WS);
    const label = opts.label ?? 'okx-private';
    this.ws = new ReconnectingWs({
      url,
      label,
      // Every (re)connect must log in and subscribe again: login state lives
      // with the connection
      onOpen: () => {
        this.subscribed = false;
        this.clearAckTimer();
        this.ws.send(okxWsLoginFrame(credentials));
      },
      onMessage: (text) => this.onMessage(text, label),
      /**
       * **Interval semantics**: measured on demo (2026-09-21), the private
       * connection was closed by the peer every 30s with close code 4004
       * "No data received in 30s.". The positions channel pushes only on
       * events, and minutes without a frame are normal, so idle semantics
       * can't hold up on this connection.
       *
       * This config is now **shared with the public side** (Issue #384): the
       * original comment said "the public channel's continuous market data
       * masks this" — that masking stopped working once subscriptions passed
       * 400 and the pool overflowed into sparse-inbound okx-public#1/#2, and
       * the public side got hit by 4004 every few minutes too. Two heartbeat
       * semantics for one exchange is a breeding ground for bugs, hence the
       * convergence into ws-heartbeat.ts.
       */
      ...OKX_WS_HEARTBEAT,
    });
    this.subscription.onUnsubscribe = () => this.close();
  }

  private onMessage(text: string, label: string): void {
    if (text === 'pong') return;
    let frame: OkxFrame;
    try {
      frame = JSON.parse(text) as OkxFrame;
    } catch {
      return;
    }
    if (frame.event === 'login') {
      // Compare as strings (Bitget's code was measured to be a number; both
      // are normalized to strings before comparing)
      if (String(frame.code) === '0') {
        this.ws.send(OKX_POSITIONS_SUBSCRIBE);
        this.armAckTimer(label);
        return;
      }
      this.fatal(
        label,
        `login rejected code=${frame.code} ${frame.msg ?? ''}`,
        okxPrivateStreamError(frame.code, frame.msg),
      );
      return;
    }
    if (frame.event === 'error') {
      // Any error before the subscription is confirmed is fatal: before login
      // = login failed (60009 etc.), after login but before subscribe = the
      // only subscription on this connection was rejected. Only errors after
      // confirmation are merely logged
      if (!this.subscribed) {
        this.fatal(
          label,
          `error before login code=${frame.code} ${frame.msg ?? ''}`,
          okxPrivateStreamError(frame.code, frame.msg),
        );
      } else {
        console.warn(
          `[ws:${label}] error code=${frame.code} ${frame.msg ?? ''}`,
        );
      }
      return;
    }
    if (frame.event === 'subscribe') {
      this.subscribed = true;
      this.clearAckTimer();
      console.info(`[ws:${label}] positions channel subscribed`);
      // Send resync as soon as the subscription succeeds: changes missed while
      // disconnected are recovered by the consumer's full re-query
      this.subscription.push({ kind: 'resync', ts: Date.now() });
      return;
    }
    for (const change of parseOkxPositionFrame(frame)) {
      this.subscription.push(change);
    }
  }

  private armAckTimer(label: string): void {
    this.clearAckTimer();
    this.ackTimer = setTimeout(() => {
      if (!this.subscribed) {
        const reason = `no subscribe ack within ${this.ackTimeoutMs}ms`;
        this.fatal(
          label,
          reason,
          new ExchangeUnavailableError('okx', `okx private ws: ${reason}`),
        );
      }
    }, this.ackTimeoutMs);
  }

  private clearAckTimer(): void {
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
  }

  /**
   * Fatal: close the connection and end the subscription with err (the
   * consumer's for await throws it), letting the consumer decide via backoff
   * when to come back. Ends with an error rather than done (#420): an invalid
   * key must record an account outage period, while an unexplained login
   * failure or ack timeout must not; the consumer can only tell them apart
   * by error type.
   */
  private fatal(label: string, reason: string, err: NormalizedError): void {
    if (this.closed) return;
    console.warn(`[ws:${label}] ${reason}`);
    this.close();
    this.subscription.fail(err);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearAckTimer();
    this.ws.close();
  }
}
