import type {
  NotificationDeliveredEvent,
  NotificationPayload,
} from '@hoko/schemas';

/**
 * The live copy of a delivered notification (#2336): the desktop app shows
 * it as a system notification while it runs, because Electron has no push
 * service and Web Push never reaches it.
 *
 * The event goes out on the user's `acct:{did}:events` channel (contract in
 * `@hoko/schemas` account-events.ts). This package has no Redis client and
 * no DID lookup, and both differ per process (api: `user-identity`, engine:
 * its telemetry context), so each process installs its own
 * `publishAccountEvent` here at startup. Not installed (scripts, jobs,
 * tests that don't care) = nothing is published, which is exactly the
 * pre-#2336 behaviour.
 *
 * A hook rather than a parameter: `emitNotification` is reached from inside
 * this package too (order-fill.ts, account-fault.ts), and threading a
 * publisher through every event source would touch all of them for one
 * transport detail.
 */
export type LiveNotificationPublisher = (
  userId: string,
  event: NotificationDeliveredEvent,
) => Promise<void>;

let publisher: LiveNotificationPublisher | null = null;

/** Called once at process start by api / engine; null uninstalls (tests) */
export function installLiveNotificationPublisher(
  next: LiveNotificationPublisher | null,
): void {
  publisher = next;
}

/**
 * The event for one delivery. `payload` is passed through **as is** — the
 * same object `fanoutPush` hands to Web Push — so the desktop shows exactly
 * what a browser would (title / body / url / tag), with no second
 * formatter to drift. Exported for the payload-reuse test.
 */
export function notificationDeliveredEventOf(params: {
  id: string;
  payload: NotificationPayload;
  bypassQuietHours: boolean;
  ignorePreferences: boolean;
  now: number;
}): NotificationDeliveredEvent {
  return {
    type: 'notification',
    id: params.id,
    payload: params.payload,
    bypassQuietHours: params.bypassQuietHours,
    ignorePreferences: params.ignorePreferences,
    ts: params.now,
  };
}

/**
 * Publishes one live copy. Never throws, never waits on a slow publisher
 * longer than the publish itself: the installed publishers already swallow
 * and log their own failures, the catch here only guards a publisher that
 * doesn't.
 */
export async function publishLiveNotification(
  userId: string,
  event: NotificationDeliveredEvent,
): Promise<void> {
  if (!publisher) return;
  try {
    await publisher(userId, event);
  } catch (error) {
    console.warn(
      `[notify] live publish failed user=${userId} id=${event.id}: ${
        error instanceof Error ? error.message : error
      }`,
    );
  }
}
