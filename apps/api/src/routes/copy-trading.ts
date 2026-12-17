import { OpenAPIHono } from '@hono/zod-openapi';
import { type AuthEnv, requireAuth } from '../middleware/auth';

const router = new OpenAPIHono<AuthEnv>();
router.use('*', requireAuth);

/**
 * Lead/copy trading (P1): native first on the same exchange; across
 * exchanges, engine syncs signals and executes
 */
export const copyTradingRoutes = router
  .get('/traders', (c) => {
    // TODO: trader list (filter by ROE / max drawdown / win rate / risk level;
    // leaderboard computed by a scheduled task)
    return c.json({ error: 'TODO' }, 501);
  })
  .get('/traders/:id', (c) => {
    // TODO: trader profile (traceable historical performance, risk disclosure)
    return c.json({ error: 'TODO' }, 501);
  })
  .post('/follows', (c) => {
    // TODO: start copying (amount/ratio, max loss per trade, max daily loss,
    // auto stop-loss; risk disclosure and disclaimer confirmation before
    // copying)
    return c.json({ error: 'TODO' }, 501);
  })
  .post('/follows/:id/pause', (c) => {
    // TODO: pause/resume copying
    return c.json({ error: 'TODO' }, 501);
  })
  .get('/follows/:id/executions', (c) => {
    // TODO: copy records (source, instrument, execution price, fee, PnL,
    // failure reason)
    return c.json({ error: 'TODO' }, 501);
  });
