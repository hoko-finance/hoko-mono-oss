import { describe, expect, test } from 'bun:test';
import { isPaperApiTarget } from '../api-routing';
import { TRADE_MODE_KEY } from '../paper-mode';
import { switchDestination, switchEntryFor } from './entries';
import {
  classifyPaperResponse,
  createPaperFallback,
  FALLBACK_LOOP_WINDOW_MS,
  type FallbackEnv,
  modeChangedElsewhere,
  PAPER_FALLBACK_KEY,
  type PaperProblem,
  PROBE_DELAYS_MS,
  takeFallbackNotice,
} from './fallback';

/**
 * The in-page switch's decisions (#2352) that don't need a DOM: who gets
 * the in-page entries, where a switch lands, which paper answers mean
 * "fall back to live", and the fallback's probe / loop guard.
 */

describe('switchEntryFor: the four cases', () => {
  test('live host, no access (or still loading): no entry', () => {
    expect(switchEntryFor(true, 'live', false)).toBe('none');
    expect(switchEntryFor(true, 'live', undefined)).toBe('none');
  });
  test('live host with access: in-page', () => {
    expect(switchEntryFor(true, 'live', true)).toBe('in-page');
  });
  test('live host switched to paper: in-page whatever the allowlist says', () => {
    expect(switchEntryFor(true, 'paper', false)).toBe('in-page');
    expect(switchEntryFor(true, 'paper', undefined)).toBe('in-page');
  });
  test('paper host / paper-only build: the cross-origin links', () => {
    expect(switchEntryFor(false, 'paper', false)).toBe('link');
    expect(switchEntryFor(false, 'paper', true)).toBe('link');
  });
  // Self-hosted with one backend (#2375): shown disabled, whatever the
  // host, the mode or the allowlist say
  test('one service not started: unavailable', () => {
    expect(switchEntryFor(false, 'paper', false, 'live')).toBe('unavailable');
    expect(switchEntryFor(false, 'live', true, 'paper')).toBe('unavailable');
    expect(switchEntryFor(true, 'live', true, 'paper')).toBe('unavailable');
  });
});

describe('switchDestination', () => {
  test('perps page: carries venue and contract (the page strips them)', () => {
    expect(
      switchDestination('/perps', {
        exchange: 'bitget',
        symbol: 'ETH-USDT-PERP',
      }),
    ).toBe('/perps?ex=bitget&symbol=ETH-USDT-PERP');
  });
  test('elsewhere, or no contract: reload the address as it is', () => {
    expect(
      switchDestination('/', { exchange: 'okx', symbol: 'BTC-USDT-PERP' }),
    ).toBeUndefined();
    expect(switchDestination('/settings', {})).toBeUndefined();
    expect(switchDestination('/perps', { exchange: 'okx' })).toBeUndefined();
  });
});

describe('isPaperApiTarget', () => {
  test('only /api-paper itself and below', () => {
    expect(isPaperApiTarget('/api-paper/perps/positions')).toBe(true);
    expect(isPaperApiTarget('/api-paper?x=1')).toBe(true);
    expect(isPaperApiTarget('/api-paper')).toBe(true);
    expect(isPaperApiTarget('/api/perps')).toBe(false);
    expect(isPaperApiTarget('/api-paperx')).toBe(false);
    expect(isPaperApiTarget('//evil/api-paper/x')).toBe(false);
  });
});

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function text(body: string, status: number, type = 'text/plain'): Response {
  return new Response(body, { status, headers: { 'content-type': type } });
}

describe('classifyPaperResponse', () => {
  test('403 paper_not_allowed: not allowed; any other 403: none', async () => {
    expect(
      await classifyPaperResponse(json({ error: 'paper_not_allowed' }, 403)),
    ).toBe('not_allowed');
    expect(
      await classifyPaperResponse(json({ error: 'forbidden' }, 403)),
    ).toBeNull();
    expect(await classifyPaperResponse(text('nope', 403))).toBeNull();
  });

  test('the 403 body stays readable for the caller', async () => {
    const res = json({ error: 'paper_not_allowed' }, 403);
    await classifyPaperResponse(res);
    expect(await res.json()).toEqual({ error: 'paper_not_allowed' });
  });

  test('backend missing: gateway errors, plain-text 404 / 5xx, the SPA', async () => {
    expect(await classifyPaperResponse(text('Bad Gateway', 502))).toBe(
      'unreachable',
    );
    expect(await classifyPaperResponse(json({ ok: false }, 503))).toBe(
      'unreachable',
    );
    expect(await classifyPaperResponse(text('', 504))).toBe('unreachable');
    expect(await classifyPaperResponse(text('404 Not Found', 404))).toBe(
      'unreachable',
    );
    expect(await classifyPaperResponse(text('proxy error', 500))).toBe(
      'unreachable',
    );
    expect(
      await classifyPaperResponse(text('<!doctype html>', 200, 'text/html')),
    ).toBe('unreachable');
  });

  test("the paper api's own answers: none", async () => {
    expect(await classifyPaperResponse(json([], 200))).toBeNull();
    expect(
      await classifyPaperResponse(json({ error: 'not_found' }, 404)),
    ).toBeNull();
    expect(
      await classifyPaperResponse(json({ error: 'internal' }, 500)),
    ).toBeNull();
    expect(
      await classifyPaperResponse(
        json({ error: 'trade_mode_mismatch', serverMode: 'live' }, 409),
      ),
    ).toBeNull();
    expect(await classifyPaperResponse(json({}, 401))).toBeNull();
  });
});

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

function harness(over: Partial<FallbackEnv> = {}) {
  const storage = memoryStorage();
  const log = {
    switches: 0,
    probes: 0,
    waits: [] as number[],
    notified: [] as PaperProblem[],
  };
  let now = 1_000_000;
  const probeAnswers: (boolean | null)[] = [];
  const env: FallbackEnv = {
    storage,
    now: () => now,
    switchToLive: () => {
      log.switches++;
      return true;
    },
    probe: async () => {
      log.probes++;
      return probeAnswers.length ? (probeAnswers.shift() ?? null) : false;
    },
    wait: async (ms) => {
      log.waits.push(ms);
    },
    notify: (p) => log.notified.push(p),
    ...over,
  };
  return {
    env,
    storage,
    log,
    probeAnswers,
    advance: (ms: number) => {
      now += ms;
    },
    fb: createPaperFallback(env),
  };
}

describe('createPaperFallback', () => {
  test('not allowed: back to live at once, once, reason kept for the live page', async () => {
    const h = harness();
    await h.fb.report('not_allowed');
    await h.fb.report('not_allowed');
    await h.fb.report('unreachable');
    expect(h.log.switches).toBe(1);
    expect(h.log.probes).toBe(0);
    expect(h.log.notified).toEqual([]);
    expect(takeFallbackNotice(h.storage)).toBe('not_allowed');
    // Consumed: shown once
    expect(takeFallbackNotice(h.storage)).toBeNull();
  });

  test('unreachable: confirmed by /health before falling back', async () => {
    const h = harness();
    await h.fb.report('unreachable');
    expect(h.log.waits).toEqual([...PROBE_DELAYS_MS]);
    expect(h.log.probes).toBe(PROBE_DELAYS_MS.length);
    expect(h.log.switches).toBe(1);
    expect(takeFallbackNotice(h.storage)).toBe('unreachable');
  });

  test('a healthy probe (a restart, a route error) keeps the page in paper', async () => {
    const h = harness();
    h.probeAnswers.push(false, true);
    await h.fb.report('unreachable');
    expect(h.log.switches).toBe(0);
    // And the next failure starts over rather than being ignored
    await h.fb.report('unreachable');
    expect(h.log.switches).toBe(1);
  });

  test('no response at all (offline) proves nothing: stays in paper', async () => {
    const h = harness();
    h.probeAnswers.push(null);
    await h.fb.report('unreachable');
    expect(h.log.probes).toBe(1);
    expect(h.log.switches).toBe(0);
  });

  test('concurrent failures share one probe run', async () => {
    const h = harness();
    await Promise.all([
      h.fb.report('unreachable'),
      h.fb.report('unreachable'),
      h.fb.report('unreachable'),
    ]);
    expect(h.log.probes).toBe(PROBE_DELAYS_MS.length);
    expect(h.log.switches).toBe(1);
  });

  test('loop guard: a fresh marker in a paper page means the last reload did not take', async () => {
    const h = harness();
    h.storage.setItem(
      PAPER_FALLBACK_KEY,
      JSON.stringify({ problem: 'not_allowed', at: h.env.now() - 1_000 }),
    );
    await h.fb.report('not_allowed');
    expect(h.log.switches).toBe(0);
    expect(h.log.notified).toEqual(['not_allowed']);
  });

  test('an old marker (a later, separate switch) does not block', async () => {
    const h = harness();
    h.storage.setItem(
      PAPER_FALLBACK_KEY,
      JSON.stringify({
        problem: 'not_allowed',
        at: h.env.now() - FALLBACK_LOOP_WINDOW_MS - 1,
      }),
    );
    await h.fb.report('not_allowed');
    expect(h.log.switches).toBe(1);
  });

  test('switch impossible (flag not writable): toast now, no marker left', async () => {
    const h = harness({ switchToLive: () => false });
    await h.fb.report('not_allowed');
    expect(h.log.notified).toEqual(['not_allowed']);
    expect(h.storage.getItem(PAPER_FALLBACK_KEY)).toBeNull();
  });

  test('no session storage (no loop guard): never reloads, toasts', async () => {
    const h = harness({ storage: null });
    await h.fb.report('not_allowed');
    expect(h.log.switches).toBe(0);
    expect(h.log.notified).toEqual(['not_allowed']);
  });
});

describe('modeChangedElsewhere', () => {
  test('the flag changed to the other mode', () => {
    expect(
      modeChangedElsewhere({ key: TRADE_MODE_KEY, newValue: 'paper' }, 'live'),
    ).toBe(true);
    expect(
      modeChangedElsewhere({ key: TRADE_MODE_KEY, newValue: null }, 'paper'),
    ).toBe(true);
    // storage.clear() drops the flag too
    expect(modeChangedElsewhere({ key: null, newValue: null }, 'paper')).toBe(
      true,
    );
  });
  test('same mode or another key: nothing', () => {
    expect(
      modeChangedElsewhere({ key: TRADE_MODE_KEY, newValue: 'paper' }, 'paper'),
    ).toBe(false);
    expect(
      modeChangedElsewhere({ key: TRADE_MODE_KEY, newValue: 'junk' }, 'live'),
    ).toBe(false);
    expect(
      modeChangedElsewhere({ key: 'hoko-lang', newValue: 'zh' }, 'live'),
    ).toBe(false);
  });
});
