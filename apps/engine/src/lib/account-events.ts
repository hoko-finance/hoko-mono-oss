import { type AccountEvent, accountEventsChannel } from '@hoko/schemas';
import { publisher } from './redis';
import { privyDidOf } from './telemetry-context';

/**
 * Pushes an account event to the user's browser tabs (#2060, Discussion
 * #2059): `acct:{did}:events` on Redis, which api's WS hub fans out as
 * `acct:me:events`. The channel and payload are a cross-process contract,
 * defined once in `@hoko/schemas` (account-events.ts).
 *
 * Best effort, like the notification it rides on: an unreadable DID or a
 * failed publish only warns — a missed sound must never touch the trading
 * path. Callers fire it only after their notification row was inserted, so
 * the same fill isn't pushed twice (by this process or by api).
 */
export async function publishAccountEvent(
  userId: string,
  event: AccountEvent,
): Promise<void> {
  try {
    const did = await privyDidOf(userId);
    if (!did) return;
    await publisher.publish(accountEventsChannel(did), JSON.stringify(event));
  } catch (error) {
    console.warn(
      `[account-events] publish failed type=${event.type} id=${event.id}: ${
        error instanceof Error ? error.message : error
      }`,
    );
  }
}
