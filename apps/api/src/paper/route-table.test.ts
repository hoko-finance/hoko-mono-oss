/**
 * Pins the live api's route table (#1899): wiring the paper deployment into
 * app.ts must leave a process **without** `HOKO_PAPER` routing exactly as
 * before — same middleware, same endpoints, same order (Hono matches in
 * registration order, so a guard slipped in front would change behavior
 * even with the same set of paths).
 *
 * The snapshot was taken on the commit before the paper wiring landed. The
 * fourth `ALL /*` (the trade-mode check after CORS, #2350) was added later on
 * purpose: the live api runs that check too. The
 * edition seam's routes (`registerCloudRoutes`) are left out of it: they
 * differ between the hosted and the open-source edition, and the seam is
 * pinned by its own tests; what this guards is everything app.ts mounts
 * around it.
 */
import { expect, test } from 'bun:test';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { OpenAPIHono } from '@hono/zod-openapi';

test.skipIf(PAPER_ONLY_BUILD)(
  'without HOKO_PAPER the route table is unchanged',
  async () => {
    expect(process.env.HOKO_PAPER ?? '').toBe('');
    const { app } = await import('../app');
    const { registerCloudRoutes } = await import('../cloud-routes');
    const seam = new OpenAPIHono();
    registerCloudRoutes(seam);
    const fromSeam = new Set(seam.routes.map((r) => `${r.method} ${r.path}`));
    const table = app.routes
      .map((r) => `${r.method} ${r.path}`)
      .filter((line) => !fromSeam.has(line));
    expect(table).toMatchSnapshot();
  },
);
