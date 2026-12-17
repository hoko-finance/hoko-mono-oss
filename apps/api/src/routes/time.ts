import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';

/**
 * The server's clock, for the chart's countdown to bar close and its clock
 * (Vela 0.10.20 `clockCorrection.setServerTimeSource`, #1844).
 *
 * Why: those read the device clock, and candles open on the exchange's. A
 * device 22s fast ended every countdown 22s early and hid it until the next
 * candle arrived. Vela can tell a slow clock from live candles (one can't
 * arrive before it opens) but nothing in candle times shows a fast one, so
 * it asks the server. It asks up to three times every 30 minutes, keeps the
 * answer with the shortest round trip and allows half of it, and ignores
 * answers slower than 5s.
 *
 * - Public and unthrottled, like /health: it reads no exchange, database or
 *   Redis, so a rate limiter would cost more than the handler, and its Redis
 *   round trip would land between the request and the stamp, on one leg of
 *   the round trip only.
 * - `no-store`: a cached answer is a stale time (Vela's contract), and
 *   nothing between here and the page (CDN, the service worker, the
 *   browser's HTTP cache) may hand one back.
 * - The stamp is taken in the handler, as late as possible before the reply.
 */
const timeRoute = createRoute({
  method: 'get',
  path: '/',
  responses: {
    200: {
      description: '服务端当前时间（epoch 毫秒），供图表倒计时与时钟校正',
      content: {
        'application/json': {
          schema: z.object({ now: z.number().int() }),
        },
      },
    },
  },
});

export const timeRoutes = new OpenAPIHono().openapi(timeRoute, (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ now: Date.now() }, 200);
});
