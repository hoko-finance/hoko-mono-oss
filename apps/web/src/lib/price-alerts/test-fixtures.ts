import {
  applyAlertPatch,
  moveLineAnchors,
  pauseAlert,
  rearmAlert,
  resumeAlert,
} from '@hoko/price-alerts';
import {
  isPriceAlertEnded,
  type PriceAlert,
  type PriceAlertFiring,
  priceAlert,
} from '@hoko/schemas';
import type { NewPriceAlert, PriceAlertsTransport } from './store';

/**
 * Shared by this directory's tests: an alert input and ticker frames in the
 * shapes the app stores, and a fake `/price-alerts` server (#2025).
 */

export const T0 = 1_800_000_000_000;

export function newAlert(over: Partial<NewPriceAlert> = {}): NewPriceAlert {
  return {
    exchange: 'okx',
    env: 'live',
    symbol: 'BTC-USDT-PERP',
    target: { kind: 'price', price: '100' },
    condition: 'cross',
    frequency: { kind: 'once' },
    ...over,
  };
}

/**
 * An in-memory `/price-alerts` with the server's rules (the same shared
 * ops api applies), for the store's tests: what it holds, the calls made in
 * order, and a switch to make the next writes fail.
 */
export function fakeServer() {
  const rows = new Map<string, PriceAlert>();
  let firings: PriceAlertFiring[] = [];
  const calls: string[] = [];
  const state = { fail: false };
  const write = <T>(name: string, run: () => T): Promise<T> => {
    calls.push(name);
    if (state.fail) return Promise.reject(new Error(`${name} refused`));
    return Promise.resolve(run());
  };
  const update = (id: string, fn: (a: PriceAlert) => PriceAlert | null) => {
    const cur = rows.get(id);
    const next = cur ? fn(cur) : null;
    if (!next) throw new Error('not applicable');
    rows.set(id, priceAlert.parse(next));
    return rows.get(id) as PriceAlert;
  };
  const onDrawing = (
    a: PriceAlert,
    s: { env: string; symbol: string; drawingId: string },
  ) =>
    a.target.kind === 'line' &&
    a.target.drawingId === s.drawingId &&
    a.env === s.env &&
    a.symbol === s.symbol;
  const transport: PriceAlertsTransport = {
    list: () => {
      calls.push('list');
      return Promise.resolve({ alerts: [...rows.values()], firings });
    },
    create: (req) =>
      write('create', () => {
        const a = priceAlert.parse({ ...req, status: 'active', createdAt: T0 });
        rows.set(a.id, a);
        return a;
      }),
    patch: (id, patch) =>
      write('patch', () => update(id, (a) => applyAlertPatch(a, patch, T0))),
    action: (id, name) =>
      write(name, () =>
        update(id, (a) =>
          name === 'pause'
            ? pauseAlert(a)
            : name === 'resume'
              ? resumeAlert(a)
              : rearmAlert(a, T0),
        ),
      ),
    remove: (id) => write('remove', () => void rows.delete(id)),
    import: (list) =>
      write('import', () => {
        const added: string[] = [];
        const existing: string[] = [];
        for (const a of list) {
          if (rows.has(a.id)) existing.push(a.id);
          else {
            rows.set(a.id, a);
            added.push(a.id);
          }
        }
        return { added, existing, skipped: [] };
      }),
    moveDrawing: (req) =>
      write('moveDrawing', () => {
        const out: PriceAlert[] = [];
        for (const a of rows.values()) {
          if (!onDrawing(a, req)) continue;
          const next = moveLineAnchors(a, req.anchors);
          if (next) {
            rows.set(a.id, next);
            out.push(next);
          }
        }
        return out;
      }),
    removeDrawing: (req) =>
      write('removeDrawing', () => {
        const gone = [...rows.values()].filter((a) => onDrawing(a, req));
        for (const a of gone) rows.delete(a.id);
        return gone;
      }),
    clearEnded: (ids) =>
      write('clearEnded', () =>
        ids.filter((id) => {
          const a = rows.get(id);
          return a !== undefined && isPriceAlertEnded(a) && rows.delete(id);
        }),
      ),
    clearFirings: () =>
      write('clearFirings', () => {
        firings = [];
      }),
  };
  return {
    transport,
    rows,
    calls,
    state,
    setFirings: (f: PriceAlertFiring[]) => {
      firings = f;
    },
  };
}

/** Lets queued requests and their answers run */
export async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}
