/**
 * Probe T-B2: does Bitget public WS kick a **busy stream** for not receiving
 * pings — the criterion for audit 2026-09-09 H2.
 *
 * ## The question
 * `bitget-api/references/overview.md` › WebSocket › Connection says "if the
 * server doesn't receive `"ping"` within 2 minutes, it disconnects
 * automatically". But `ReconnectingWs` originally used OKX semantics ("send a
 * ping only after N seconds of silence") — after subscribing to `books` (50ms
 * pushes) silence never reaches the threshold, so not a single ping goes out.
 * The docs don't say whether a flowing data stream is exempt, so it can only
 * be measured.
 *
 * ## How it's measured
 * Two connections run simultaneously on the same busy channel; the only
 * difference is the heartbeat semantics:
 * - `idle` (before the fix): ping only after 20s of silence — on a busy
 *   stream that means **never**;
 * - `interval` (after the fix): always ping every 20s, regardless of inbound
 *   messages.
 *
 * The criterion is **the onclose count**: run a full 5 minutes (> two
 * 2-minute windows). Running both together rules out network jitter as a
 * shared factor.
 *
 * ## Conclusion (2026-09-09, 6-minute run, books stream ~1100 frames/minute)
 * - `idle`: **not a single ping sent in 6 minutes**, kicked once at 141s and
 *   once at 289s (≈ every 148s, i.e. the docs' 2-minute window plus
 *   reconnect time);
 * - `interval`: 17 pings sent, **never kicked**.
 * Audit H2 is judged **valid** and the fix works. At that rate one connection
 * needlessly resubscribes ~20 times per hour, while the subscription quota is
 * 240 per hour per connection — a few more topics and it can't keep up.
 *
 * ⚠️ Subscription args must be `{instType, topic, symbol}` (instType
 * lowercase). Writing OKX's `{channel, instId}` is silently rejected, showing
 * up as "connected but only pongs arrive"; both lanes become idle streams and
 * the probe looks all green while testing nothing (the first version fell
 * into exactly this).
 *
 * Public market data only, no credentials needed, places no orders.
 *
 * Usage: bun run scripts/probe-bitget-ws-heartbeat.ts [--minutes=5]
 */
import { ReconnectingWs } from '../../../packages/exchange-adapters/src/core/ws';

const MINUTES = Number(
  process.argv
    .find((a) => a.startsWith('--minutes='))
    ?.slice('--minutes='.length) ?? 5,
);
const URL = 'wss://ws.bitget.com/v3/ws/public';
/**
 * books = 50ms pushes, the most extreme form of a "busy stream"; the silence
 * threshold is never reached
 */
// Subscription args are `{instType, topic, symbol}` with lowercase instType —
// **not** OKX's `{channel, instId}` (copying the OKX shape is silently
// rejected, showing up as "subscribed but only ever receiving pongs"; then
// both lanes become idle streams and this probe runs for nothing)
const ARG = { instType: 'usdt-futures', topic: 'books', symbol: 'BTCUSDT' };

interface Lane {
  name: string;
  pingMode: 'idle' | 'interval';
  opens: number;
  closes: number;
  messages: number;
  /**
   * Real market data frames (with an action field); receiving only pongs
   * means the subscription actually failed
   */
  dataFrames: number;
  pings: number;
  lastMessageAt: number;
  ws?: ReconnectingWs;
}

const lanes: Lane[] = [
  {
    name: 'idle（修复前）',
    pingMode: 'idle',
    opens: 0,
    closes: 0,
    messages: 0,
    dataFrames: 0,
    pings: 0,
    lastMessageAt: 0,
  },
  {
    name: 'interval（修复后）',
    pingMode: 'interval',
    opens: 0,
    closes: 0,
    messages: 0,
    dataFrames: 0,
    pings: 0,
    lastMessageAt: 0,
  },
];

const started = Date.now();
const el = () =>
  `${String(Math.round((Date.now() - started) / 1000)).padStart(3)}s`;

for (const lane of lanes) {
  lane.ws = new ReconnectingWs({
    url: URL,
    label: lane.pingMode,
    pingIdleMs: 20_000,
    pingMode: lane.pingMode,
    // The dead-connection threshold is deliberately very loose: this probe
    // counts how many times **the exchange kicks us**, not how many times we
    // declare death and rebuild ourselves. A 30s+ silence fallback would
    // pollute the criterion
    pongTimeoutMs: 300_000,
    buildPing: () => {
      lane.pings++;
      console.log(`[${el()}] ${lane.name}: → ping #${lane.pings}`);
      return 'ping';
    },
    onOpen: () => {
      lane.opens++;
      console.log(`[${el()}] ${lane.name}: open #${lane.opens}，重放订阅`);
      lane.ws?.send(JSON.stringify({ op: 'subscribe', args: [ARG] }));
    },
    onMessage: (text) => {
      lane.messages++;
      lane.lastMessageAt = Date.now();
      if (text.includes('"action"')) lane.dataFrames++;
      if (lane.dataFrames === 1) {
        console.log(`[${el()}] ${lane.name}: 首帧行情 ${text.slice(0, 120)}…`);
      }
    },
    onStatus: (s) => {
      if (s.state === 'degraded' || s.state === 'disconnected') {
        lane.closes++;
        console.log(
          `[${el()}] ${lane.name}: ⚠️ 掉线 #${lane.closes}（state=${s.state}，此前收了 ${lane.messages} 条）`,
        );
      }
    },
  });
}

const report = setInterval(() => {
  const line = lanes
    .map(
      (l) =>
        `${l.name}: 行情帧=${l.dataFrames} pings=${l.pings} 掉线=${l.closes}`,
    )
    .join('   |   ');
  console.log(`[${el()}] ${line}`);
}, 30_000);

await new Promise((r) => setTimeout(r, MINUTES * 60_000));
clearInterval(report);
for (const l of lanes) l.ws?.close();

console.log(`\n=== 跑满 ${MINUTES} 分钟（Bitget 的判死窗口是 2 分钟）===`);
for (const l of lanes) {
  console.log(
    `  ${l.name}\n    行情帧 ${l.dataFrames} / 消息合计 ${l.messages} / 主动发出 ${l.pings} 次 ping / 掉线 ${l.closes} 次 / 建连 ${l.opens} 次`,
  );
}
process.exit(0);
