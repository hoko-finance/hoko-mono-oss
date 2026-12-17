import { createHmac } from 'node:crypto';
import type { InstrumentRef } from '@hoko/schemas';
import type { PositionChange } from '../../core/clients';
import {
  AuthError,
  ExchangeUnavailableError,
  type NormalizedError,
} from '../../core/errors';
import type { ExchangeCredentials } from '../../core/registry';
import { PushSubscription } from '../../core/subscription';
import { ReconnectingWs } from '../../core/ws';
import { isBitgetWsAuthCode } from './auth-codes';
import { bitgetPerpRef } from './map';

/**
 * Bitget private WS · UTA positions channel (Issue #353; used only as a
 * "change notification").
 *
 * Protocol sources (.claude/skills/bitget-api):
 * - address: overview.md › demo trading: live
 *   `wss://ws.bitget.com/v3/ws/private`, demo
 *   `wss://wspap.bitget.com/v3/ws/private` (environment decided by host);
 * - login: overview.md › WebSocket › login: `sign = base64(hmac256(timestamp
 *   + 'GET' + '/user/verify', secret))`. The docs contradict themselves on
 *   timestamp (the text says "Unix milliseconds", the Java sample uses
 *   `currentTimeMillis() / 1000`, the request sample `1538054050` is in
 *   seconds) — **seconds**, following the two samples; failure returns
 *   `{event:'error', code:'30005', msg:'login fail'}` (docs sample). In
 *   testing a nonexistent key returns 30011 with a numeric code and the peer
 *   **doesn't disconnect**, so closing the connection relies on our own
 *   fatal (see auth-codes.ts);
 * - channel: websocket-private.md › positions: `{instType:'UTA',
 *   topic:'position'}`; the first subscription pushes a full
 *   `action:'snapshot'`, then event-driven `update` deltas (open fills,
 *   close order place / fill / amend / cancel);
 * - heartbeat: **interval semantics**, send `"ping"` every 30s; the server
 *   disconnects if no ping arrives within 2 minutes (the same pitfall as the
 *   public channels; see the pingMode comment in core/ws.ts); ≤10 messages
 *   per second per connection.
 */
export const BITGET_PRIVATE_WS = 'wss://ws.bitget.com/v3/ws/private';
export const BITGET_PRIVATE_WS_DEMO = 'wss://wspap.bitget.com/v3/ws/private';

type BitgetCredentials = Extract<ExchangeCredentials, { passphrase: string }>;

/**
 * Login frame (exported so unit tests can check the signature against the
 * docs sample)
 */
export function bitgetWsLoginFrame(
  credentials: Pick<BitgetCredentials, 'apiKey' | 'apiSecret' | 'passphrase'>,
  nowMs: number = Date.now(),
): string {
  const timestamp = String(Math.floor(nowMs / 1000));
  const sign = createHmac('sha256', credentials.apiSecret)
    .update(`${timestamp}GET/user/verify`)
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

export const BITGET_POSITIONS_SUBSCRIBE = JSON.stringify({
  op: 'subscribe',
  args: [{ instType: 'UTA', topic: 'position' }],
});

interface BitgetFrame {
  event?: string;
  code?: string | number;
  msg?: string;
  arg?: { instType?: string; topic?: string };
  action?: string;
  ts?: number;
  data?: {
    symbol?: string;
    marginCoin?: string;
    size?: string;
    updatedTime?: string;
  }[];
}

/**
 * Position push → change notifications (pure function, exported for unit
 * tests). `size` is passed through as is (in base); the category is built
 * from `marginCoin` (`USDT-FUTURES` / `USDC-FUTURES`), defaulting to USDT.
 */
export function parseBitgetPositionFrame(frame: BitgetFrame): PositionChange[] {
  if (frame.arg?.topic !== 'position' || !Array.isArray(frame.data)) return [];
  const out: PositionChange[] = [];
  for (const row of frame.data) {
    if (!row.symbol) continue;
    const category = `${row.marginCoin || 'USDT'}-FUTURES`;
    let ref: InstrumentRef;
    try {
      ref = bitgetPerpRef(row.symbol, category);
    } catch {
      // Rows whose unified symbol can't be built (symbol doesn't end with the
      // margin coin) produce nothing
      continue;
    }
    const ts = Number(row.updatedTime ?? frame.ts);
    out.push({
      kind: 'update',
      ref,
      ts: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
      quantity: row.size ?? '',
    });
  }
  return out;
}

/**
 * Login success criterion: code missing / empty string / '0' / 0 all count
 * as success (see the onMessage comment)
 */
function loginOk(code: string | number | undefined): boolean {
  return code === undefined || code === '' || String(code) === '0';
}

/**
 * Upper bound on waiting for the subscribe ack after a successful login. If
 * login succeeds but the subscription isn't confirmed (an error comes back,
 * or the ack never arrives), the connection stays alive on heartbeats,
 * `resync` is never sent, and the consumer thinks this account is covered —
 * silently degrading to pure polling, without even backing off. On timeout
 * it's declared dead, falling into the same path as a rejected login
 * (review 2026-09-21, item 4).
 */
const SUBSCRIBE_ACK_TIMEOUT_MS = 10_000;

/**
 * Error frame in the login / subscribe phase → the error that ends the
 * subscription (exported for unit tests). Codes really about the key itself
 * are AuthError (code table and testing in auth-codes.ts); everything else
 * is ExchangeUnavailableError — same basis as REST's bitgetResponseError.
 * code is normalized to a string first: the original code is kept for
 * isIpRejection and the reported exchange_code, and Bitget returns numbers.
 */
export function bitgetPrivateStreamError(
  code: string | number | undefined,
  msg: string | undefined,
): NormalizedError {
  const raw = {
    code: code === undefined ? undefined : String(code),
    message: msg,
  };
  return raw.code !== undefined && isBitgetWsAuthCode(raw.code)
    ? new AuthError(
        'bitget',
        `bitget private ws auth failed: ${msg ?? raw.code}`,
        raw,
      )
    : new ExchangeUnavailableError(
        'bitget',
        `bitget private ws error ${raw.code ?? '-'}: ${msg ?? ''}`,
        raw,
      );
}

export class BitgetPositionStream {
  readonly subscription = new PushSubscription<PositionChange>();
  private readonly ws: ReconnectingWs;
  private subscribed = false;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private readonly ackTimeoutMs: number;
  private closed = false;

  constructor(
    credentials: BitgetCredentials,
    opts: { url?: string; label?: string; subscribeAckTimeoutMs?: number } = {},
  ) {
    this.ackTimeoutMs = opts.subscribeAckTimeoutMs ?? SUBSCRIBE_ACK_TIMEOUT_MS;
    const url =
      opts.url ??
      (credentials.simulated ? BITGET_PRIVATE_WS_DEMO : BITGET_PRIVATE_WS);
    const label = opts.label ?? 'bitget-private';
    this.ws = new ReconnectingWs({
      url,
      label,
      onOpen: () => {
        this.subscribed = false;
        this.clearAckTimer();
        this.ws.send(bitgetWsLoginFrame(credentials));
      },
      onMessage: (text) => this.onMessage(text, label),
      pingIdleMs: 30_000,
      pingMode: 'interval',
      pongTimeoutMs: 30_000,
      buildPing: () => 'ping',
    });
    this.subscription.onUnsubscribe = () => this.close();
  }

  private onMessage(text: string, label: string): void {
    if (text === 'pong') return;
    let frame: BitgetFrame;
    try {
      frame = JSON.parse(text) as BitgetFrame;
    } catch {
      return;
    }
    if (frame.event === 'login') {
      // In testing (demo trading 2026-09-21) the ack's `code` is the
      // **number** 0, while the docs sample has the string "0"; comparing as
      // a string would treat success as rejection and back off ten minutes
      // right after logging in
      if (loginOk(frame.code)) {
        this.ws.send(BITGET_POSITIONS_SUBSCRIBE);
        this.armAckTimer(label);
        return;
      }
      this.fatal(
        label,
        `login rejected code=${frame.code} ${frame.msg ?? ''}`,
        bitgetPrivateStreamError(frame.code, frame.msg),
      );
      return;
    }
    if (frame.event === 'error') {
      // Any error before the subscription is confirmed is fatal: before login
      // = login failure (30005 / 30011 etc.), after login but before
      // subscription = the one subscription on this connection was rejected.
      // Only errors after confirmation are just logged
      if (!this.subscribed) {
        this.fatal(
          label,
          `error before login code=${frame.code} ${frame.msg ?? ''}`,
          bitgetPrivateStreamError(frame.code, frame.msg),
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
      this.subscription.push({ kind: 'resync', ts: Date.now() });
      return;
    }
    for (const change of parseBitgetPositionFrame(frame)) {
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
          new ExchangeUnavailableError(
            'bitget',
            `bitget private ws: ${reason}`,
          ),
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
   * consumer's for await throws it), letting the consumer decide when to
   * come back with backoff. Ending with an error rather than done (#420): an
   * invalid key should record the account fault window, while login failures
   * of unknown cause and ack timeouts shouldn't, and consumers can only tell
   * them apart by error type.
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
