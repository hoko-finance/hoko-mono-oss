import { describe, expect, test } from 'bun:test';
import type { ConditionalOrderView } from '@hoko/schemas';
import { conditionalFailReason } from '../apps/web/src/lib/conditional-rows';

/**
 * #1571: every soft-retry reason reads as a sentence in both places a user
 * sees it — the notification after the retries are exhausted (engine
 * `FAIL_REASON_TEXT`) and the terminal row in the panel (web
 * `FAIL_REASON_TEXT`). `close_lock_lost` (#1546) was added to the reasons
 * and neither table, so the "protection didn't land" notice went out with
 * no reason.
 */
describe('soft-retry reasons have a text in both tables (#1571)', () => {
  test('engine notifications and web rows', async () => {
    const { SOFT_RETRY_REASONS } = await import(
      '../apps/engine/src/conditional-orders/monitor'
    );
    const { failReasonHasText } = await import(
      '../apps/engine/src/lib/notify-events'
    );
    const missing = [...SOFT_RETRY_REASONS].flatMap((code) => {
      const row = conditionalFailReason({
        status: 'failed',
        error: code,
      } as ConditionalOrderView);
      return [
        ...(failReasonHasText(code) ? [] : [`engine:${code}`]),
        ...(row ? [] : [`web:${code}`]),
      ];
    });
    expect(missing).toEqual([]);
    expect(SOFT_RETRY_REASONS.has('close_lock_lost')).toBe(true);
  });
});
