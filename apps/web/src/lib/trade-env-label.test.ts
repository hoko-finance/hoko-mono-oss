import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { PAPER_ONLY_BUILD } from '@hoko/schemas';
import { t } from '@/i18n';
import { tradeEnvLabel, tradeEnvSuffix } from './trade-env-label';

/**
 * The environment suffix on confirmation dialogs (#1930): paper host says
 * paper whatever the account flag, the live host is unchanged — demo
 * accounts keep the demo label, live accounts get nothing.
 */
describe('tradeEnvSuffix', () => {
  test('paper host: the paper label, for any account', () => {
    const paper = t('paper-confirm-suffix');
    expect(paper).not.toBe('');
    expect(tradeEnvSuffix(false, true)).toBe(paper);
    expect(tradeEnvSuffix(undefined, true)).toBe(paper);
    expect(tradeEnvSuffix(true, true)).toBe(paper);
  });

  test('live host, exchange demo account: the demo label as before', () => {
    expect(tradeEnvSuffix(true, false)).toBe(t('perp-demo'));
  });

  test('live host, live account: nothing', () => {
    expect(tradeEnvSuffix(false, false)).toBe('');
    expect(tradeEnvSuffix(undefined, false)).toBe('');
  });

  test.skipIf(PAPER_ONLY_BUILD)(
    'this process is the live host by default',
    () => {
      expect(tradeEnvSuffix(true)).toBe(t('perp-demo'));
      expect(tradeEnvSuffix(false)).toBe('');
    },
  );

  // Epic #2346: by trading mode — a live host switched to paper passes
  // `paper` = true here (module default IS_PAPER_MODE)
  test('tradeEnvLabel: paper mode says paper, live mode as before', () => {
    expect(tradeEnvLabel(false, true)).toBe(t('paper-entry'));
    expect(tradeEnvLabel(true, true)).toBe(t('paper-entry'));
    expect(tradeEnvLabel(true, false)).toBe(t('shell-demo'));
    expect(tradeEnvLabel(false, false)).toBe(t('perp-quick-live'));
    expect(tradeEnvLabel(undefined, false)).toBe(t('perp-quick-live'));
  });

  test.skipIf(PAPER_ONLY_BUILD)(
    'tradeEnvLabel: this process is live mode by default',
    () => {
      expect(tradeEnvLabel(false)).toBe(t('perp-quick-live'));
    },
  );

  // The order confirmation (perp-order-panel) and the close-all / flip /
  // cancel confirmations (perp-positions-panel) are too heavy to render
  // here; what matters is that none of them decides the suffix on its own
  // again, which is how paper confirmations ended up unmarked
  test('confirmation dialogs take the suffix from here only', () => {
    const root = path.resolve(import.meta.dir, '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) {
          if (name !== 'i18n') walk(p);
          continue;
        }
        if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
        if (p.endsWith(path.join('lib', 'trade-env-label.ts'))) continue;
        if (readFileSync(p, 'utf8').includes("t('perp-demo')"))
          offenders.push(path.relative(root, p));
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
    for (const f of [
      'components/perp-order-panel.tsx',
      'components/perp-positions-panel.tsx',
    ]) {
      expect(readFileSync(path.join(root, f), 'utf8')).toContain(
        'tradeEnvSuffix(',
      );
    }
  });
});
