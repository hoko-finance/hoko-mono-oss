import type {
  PriceAlert,
  PriceAlertImportResult,
  PriceAlertListResult,
} from '@hoko/schemas';
import { api, queryInit } from '@/lib/api';
import type { PriceAlertsTransport } from './store';

/**
 * `/price-alerts` through the typed client (#2025). Kept out of store.ts so
 * the store's tests don't load the api client (and Privy behind it).
 *
 * Writes carry no timeout, like every mutation here: a write given up on
 * the client may still land on the server, and the store's answer to a
 * failure is a reload anyway. The list load times out like any query.
 */

export class PriceAlertsHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
  ) {
    super(`price alerts request failed: ${status}${code ? ` ${code}` : ''}`);
  }
}

/** What the typed client's responses have in common */
interface Res {
  status: number;
  json(): Promise<unknown>;
}

async function ok<T>(res: Res): Promise<T> {
  if (res.status === 200) return (await res.json()) as T;
  let code: string | undefined;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === 'string') code = body.error;
  } catch {
    // Not JSON (a proxy's page): the status says enough
  }
  throw new PriceAlertsHttpError(res.status, code);
}

const alerts = () => api['price-alerts'];

export const httpPriceAlertsTransport: PriceAlertsTransport = {
  async list() {
    return ok<PriceAlertListResult>(
      await alerts().$get(undefined, queryInit()),
    );
  },
  async create(req) {
    const r = await ok<{ alert: PriceAlert }>(
      await alerts().$post({ json: req }),
    );
    return r.alert;
  },
  async patch(id, patch) {
    const r = await ok<{ alert: PriceAlert }>(
      await alerts()[':id'].$patch({ param: { id }, json: patch }),
    );
    return r.alert;
  },
  async action(id, action) {
    const route = alerts()[':id'][action];
    const r = await ok<{ alert: PriceAlert }>(
      await route.$post({ param: { id } }),
    );
    return r.alert;
  },
  async remove(id) {
    await ok(await alerts()[':id'].$delete({ param: { id } }));
  },
  async import(list) {
    return ok<PriceAlertImportResult>(
      await alerts().import.$post({ json: { alerts: [...list] } }),
    );
  },
  async moveDrawing(req) {
    const r = await ok<{ alerts: PriceAlert[] }>(
      await alerts().drawing.anchors.$post({ json: req }),
    );
    return r.alerts;
  },
  async removeDrawing(req) {
    const r = await ok<{ removed: PriceAlert[] }>(
      await alerts().drawing.remove.$post({ json: req }),
    );
    return r.removed;
  },
  async clearEnded(ids) {
    const r = await ok<{ removed: string[] }>(
      await alerts().ended.clear.$post({ json: { ids: [...ids] } }),
    );
    return r.removed;
  },
  async clearFirings() {
    await ok(await alerts().firings.clear.$post());
  },
};
