import { type AccountEvent, accountEventsChannel } from '@hoko/schemas';
import { redis } from './redis';
import { privyDidOf } from './user-identity';

/**
 * Pushes an account event to the user's browser tabs (#2060, Discussion
 * #2059): `acct:{did}:events`, fanned out by ws/hub.ts as
 * `acct:me:events`. Channel and payload are the cross-process contract in
 * `@hoko/schemas` (account-events.ts); engine has the same helper.
 *
 * Best effort: an unreadable DID or a failed publish only warns — a missed
 * sound must never touch the sync / claim path it rides on. Callers fire
 * it only after their notification row was inserted (no double push, by
 * this process or by engine).
 */
export async function publishAccountEvent(
  userId: string,
  event: AccountEvent,
): Promise<void> {
  try {
    const did = await privyDidOf(userId);
    if (!did) return;
    await redis.publish(accountEventsChannel(did), JSON.stringify(event));
  } catch (error) {
    console.warn(
      `[account-events] publish failed type=${event.type} id=${event.id}: ${
        error instanceof Error ? error.message : error
      }`,
    );
  }
}
