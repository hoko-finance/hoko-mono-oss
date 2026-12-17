/**
 * clientOrderId generation is allowed in **only one place repo-wide** (#893).
 *
 * Before consolidation there were four copies: one `generateClientOrderId`
 * each in api's option-order.ts and conditional-orders.ts, one in engine's
 * lib/util.ts, and one built inline in propagation-worker, with the `hk`
 * prefix hard-coded in four places. When the open-source edition swaps the
 * prefix (`HOKO_EDITION=oss`), missing any one means orders from that path
 * go out with the hosted edition's prefix — no error, it just mixes the two
 * editions' orders during fee-share reconciliation / troubleshooting. So two
 * things are guarded here:
 * 1. `generateClientOrderId` / `derivedClientOrderId` have exactly one
 *    definition (both declaration and arrow forms count; see the similar
 *    check in tests/option-tick-single-source.test.ts);
 * 2. Runtime source has no other hand-built prefix like `` `hk${…}` `` /
 *    `'hk' +` — that's how the propagation-worker copy hid; it had no
 *    function name at all.
 *
 * Test cases are excluded by **file name** (`*.test.ts(x)`), not directory:
 * component tests live in apps/, and excluding by directory would let mock
 * definitions in tests whitewash the check or cause false positives.
 */
import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

const CORE = 'packages/exchange-adapters/src/core/client-order-id.ts';

const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

async function scan(
  pick: (rel: string, code: string) => boolean,
  globPattern = '{apps,packages,tests,scripts}/**/*.{ts,tsx}',
): Promise<{ hits: string[]; scanned: number }> {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const glob = new Bun.Glob(globPattern);
  const hits: string[] = [];
  let scanned = 0;
  for await (const rel of glob.scan({ cwd: root })) {
    if (rel.includes('node_modules')) continue;
    if (/\.test\.tsx?$/.test(rel)) continue;
    scanned++;
    const src = await Bun.file(`${root}${rel}`).text();
    if (pick(rel, src)) hits.push(rel);
  }
  return { hits: hits.sort(), scanned };
}

describe('clientOrderId generation has a single source (#893)', () => {
  for (const name of ['generateClientOrderId', 'derivedClientOrderId']) {
    test(`${name} has a single definition (both function and const arrow forms are recognized)`, async () => {
      const decl = new RegExp(
        `(?:function\\s+${name}\\b|(?:const|let|var)\\s+${name}\\s*(?::[^=]*)?=)`,
      );
      const { hits, scanned } = await scan(
        (_rel, src) => src.includes(name) && decl.test(strip(src)),
      );
      // Don't let a wrong glob silently shrink the scan scope to zero files
      expect(scanned).toBeGreaterThan(200);
      expect(hits).toEqual([CORE]);
    });
  }

  test('no other runtime source hand-builds the version prefix', async () => {
    // `hk${` template concatenation, or an 'hk' / "hk" literal followed by +
    // — both are the shape of "bypassing the generator to build a
    // clientOrderId by hand". Only apps/*/src and packages/*/src: probes in
    // scripts deliberately use recognizable ids like `hkprobe…` to find
    // their own orders on the exchange, not the edition prefix.
    const handRolled = /`hk\$\{|['"]hk['"]\s*\+/;
    const { hits, scanned } = await scan(
      (rel, src) => rel !== CORE && handRolled.test(strip(src)),
      '{apps,packages}/*/src/**/*.{ts,tsx}',
    );
    expect(scanned).toBeGreaterThan(200);
    expect(hits).toEqual([]);
  });
});
