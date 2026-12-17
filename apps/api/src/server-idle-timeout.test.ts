import { describe, expect, test } from 'bun:test';

/**
 * `Bun.serve`'s idleTimeout (#863): unset means the 10-second default, and
 * requests past it are silently cut by Bun (empty response to the client /
 * 502 from the reverse proxy, no server log). index.ts has startup side
 * effects and can't be imported, so this can only pin the source: it's set,
 * it covers the longest in-request budget, and it doesn't exceed Bun's cap.
 */
const src = (rel: string) => Bun.file(new URL(rel, import.meta.url)).text();

/** The numeric value of `const NAME = 12_345;` in source */
function constOf(text: string, name: string): number {
  const m = new RegExp(`const ${name} = ([0-9_]+);`).exec(text);
  if (!m?.[1]) throw new Error(`${name} not found`);
  return Number(m[1].replaceAll('_', ''));
}

describe('api HTTP idleTimeout', () => {
  test('Bun.serve is given idleTimeout explicitly', async () => {
    const index = await src('./index.ts');
    const serve = index.slice(index.indexOf('Bun.serve({'));
    expect(serve.slice(0, serve.indexOf('});'))).toContain(
      'idleTimeout: HTTP_IDLE_TIMEOUT_S',
    );
  });

  test('covers the longest in-request budget (cancel all TP/SL) and does not exceed the Bun limit of 255', async () => {
    const idleS = constOf(await src('./index.ts'), 'HTTP_IDLE_TIMEOUT_S');
    const cancelAllMs = constOf(
      await src('./lib/perp-position-tpsl.ts'),
      'CANCEL_ALL_BUDGET_MS',
    );
    // After the budget expires there's still one last call in flight (read
    // timeout on the order of ~10s); leave 30s of headroom
    expect(idleS * 1000).toBeGreaterThanOrEqual(cancelAllMs + 30_000);
    expect(idleS).toBeLessThanOrEqual(255);
  });
});
