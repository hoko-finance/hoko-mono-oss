import { describe, expect, test } from 'bun:test';
import { perpTifBadge } from '../apps/web/src/lib/perp-format';

/**
 * The advanced limit badge: the little snippet in open/historical orders
 * saying "what this order's time-in-force is".
 *
 * Only two checks, but both are the kind that silently go wrong: a plain limit
 * order shows **no** badge (otherwise every row carries a gtc nobody needs),
 * and "missing" must not be filled in as gtc.
 */
describe('perpTifBadge', () => {
  test('each of the three advanced limit types gets a short badge (terms verbatim, written the same in both languages)', () => {
    expect(perpTifBadge('postOnly')).toBe('Post Only');
    expect(perpTifBadge('ioc')).toBe('IOC');
    expect(perpTifBadge('fok')).toBe('FOK');
  });

  test('neither gtc nor default shows a badge', () => {
    // "No badge" itself means "good till canceled"; no need to print a gtc
    expect(perpTifBadge('gtc')).toBeUndefined();
    // Missing = historical rows from before this column launched ("unknown"),
    // also no badge — but don't fill in gtc for it elsewhere either
    expect(perpTifBadge(undefined)).toBeUndefined();
  });
});
