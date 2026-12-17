import type {
  ApnsEnvironment,
  DevicePushPlatform,
  NotificationPayload,
} from '@hoko/schemas';
import { type ApnsOutcome, apnsConfigured, sendApns } from './apns';

/**
 * The native app push channel (#2342): one entry point over the
 * per-platform senders, so delivery (emit.ts, quiet-digest.ts) deals with
 * "a device row" and never with APNs specifics.
 *
 * iOS / APNs only. Android (FCM, #2386) is another case in the two switches
 * below plus its sender; the outcome shape is already platform-neutral
 * (`dead` = delete the row, `timedOut` = may have been delivered).
 */

export interface NativePushTarget {
  platform: DevicePushPlatform;
  token: string;
  environment: ApnsEnvironment;
}

export type NativePushOutcome = ApnsOutcome;

export type NativePushSender = (
  target: NativePushTarget,
  payload: NotificationPayload,
) => Promise<NativePushOutcome>;

let senderOverride: NativePushSender | null = null;

/** Whether this process can send to the platform (its keys are set) */
export function nativePushConfigured(platform: DevicePushPlatform): boolean {
  switch (platform) {
    case 'ios':
      return apnsConfigured();
  }
}

/** Sends one notification to one device. Never throws */
export const sendNativePush: NativePushSender = async (target, payload) => {
  if (senderOverride) return senderOverride(target, payload);
  switch (target.platform) {
    case 'ios':
      return sendApns(
        { token: target.token, environment: target.environment },
        payload,
      );
  }
};

/**
 * Test-only: route native sends to a stub (null restores the real senders).
 * A hook rather than a parameter for the same reason as the live publisher
 * (live.ts): `emitNotification` is reached from inside this package's event
 * sources, and no test should need an APNs key to see a dead token deleted.
 */
export function installNativePushSender(next: NativePushSender | null): void {
  senderOverride = next;
}
