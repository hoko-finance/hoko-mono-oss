/**
 * Locks down the "稍后" (Later) logic of the PWA "有新版本" (new version
 * available) banner (apps/web/src/lib/pwa-update-policy.ts, used by
 * useServiceWorkerUpdate in lib/pwa.ts).
 *
 * Background: registerType is prompt — once a new version installs it waits
 * in waiting while the page still runs the old bundle, and only takes over
 * when the user clicks "立即更新" (Update now). The cost is "the old bundle
 * stays until the user clicks", so "稍后" (Later) can't dismiss it forever; it
 * snoozes for 30 minutes and asks again.
 *
 * Every exit on this chain fails silently rather than raising errors:
 *  - The banner doesn't come back after the snooze → a user who clicked
 *    "稍后" (Later) once never sees the prompt again and keeps running the old
 *    bundle (this repo has suffered the untraceable "UI behavior doesn't match
 *    the released code" before);
 *  - waiting isn't rechecked when the snooze ends → the update has actually
 *    landed (another tab clicked update, or the waiting SW took over after
 *    all pages closed once), yet a "有新版本可用" (new version available) still
 *    pops up and clicking it does nothing;
 *  - Misjudging while not snoozed → the banner vanishes for no reason;
 *  - Recognizing waiting as the only source → a hard-refreshed page (not
 *    controlled by the SW; the new version doesn't queue and takes over
 *    directly) never receives any update prompt again.
 *
 * All of these only show up when a real Service Worker update is staged,
 * which is nearly impossible locally. So the decisions are laid out as pure
 * functions independent of React and the browser, and mechanized here.
 *
 * Lives in the repo-root tests/ rather than apps/web: web has no test setup;
 * the module under test is deliberately dependency-free and doesn't import a
 * vite virtual module like `virtual:pwa-register/react` (which bun can't
 * resolve).
 */
import { expect, test } from 'bun:test';
import {
  SNOOZE_MS,
  settleSnooze,
  shouldPromptUpdate,
  type UpdatePromptState,
} from '../apps/web/src/lib/pwa-update-policy';

/** Initial state: the new version is waiting and the banner is showing */
const PROMPTING: UpdatePromptState = {
  needRefresh: true,
  claimedByNewSw: false,
  alreadyApplied: false,
  snoozedUntil: 0,
};

/**
 * Another initial state: the page was hard-refreshed (not controlled by the
 * SW), and the new version took over this page without going through waiting.
 * On this path needRefresh is always false — the library only flips it on the
 * waiting event.
 */
const CLAIMED: UpdatePromptState = {
  needRefresh: false,
  claimedByNewSw: true,
  alreadyApplied: false,
  snoozedUntil: 0,
};

const T0 = 1_800_000_000_000;

test('the "later" interval is 30 minutes', () => {
  // Changing this number means changing the button's title and the two
  // comments along with it
  expect(SNOOZE_MS).toBe(30 * 60 * 1000);
});

test('no prompt before the time is up after clicking "later"', () => {
  const snoozed = { ...PROMPTING, snoozedUntil: T0 + SNOOZE_MS };
  expect(shouldPromptUpdate(snoozed)).toBe(false);
  expect(
    settleSnooze({
      now: T0 + SNOOZE_MS - 1,
      snoozedUntil: snoozed.snoozedUntil,
      hasWaitingWorker: true,
      claimedByNewSw: false,
    }),
  ).toBe('pending');
});

test('new version still waiting when the time is up → prompts again', () => {
  const snoozedUntil = T0 + SNOOZE_MS;
  expect(
    settleSnooze({
      now: snoozedUntil,
      snoozedUntil,
      hasWaitingWorker: true,
      claimedByNewSw: false,
    }),
  ).toBe('prompt');
  // When time is up the snooze ends and the banner returns
  expect(shouldPromptUpdate({ ...PROMPTING, snoozedUntil: 0 })).toBe(true);
});

test('the update already landed during the snooze (waiting empty) → no prompt at the time either', () => {
  const snoozedUntil = T0 + SNOOZE_MS;
  expect(
    settleSnooze({
      now: snoozedUntil,
      snoozedUntil,
      hasWaitingWorker: false,
      claimedByNewSw: false,
    }),
  ).toBe('drop');
  // drop is recorded as alreadyApplied: even if the library's needRefresh
  // stays true (once true it never reverts by itself), it must not pop up
  // again
  expect(
    shouldPromptUpdate({
      needRefresh: true,
      claimedByNewSw: false,
      alreadyApplied: true,
      snoozedUntil: 0,
    }),
  ).toBe(false);
});

test('another new version released after drop → the prompt must come back', () => {
  // When a newer version installs, onNeedRefresh resets alreadyApplied;
  // otherwise this device would never get an update prompt for any version
  // again
  expect(shouldPromptUpdate({ ...PROMPTING, alreadyApplied: false })).toBe(
    true,
  );
});

test('no wrap-up decision when not snoozing', () => {
  // With snoozedUntil at 0, drop must not be decided whether or not waiting
  // is empty: that would wrongly close a normally showing banner (waiting is
  // empty in the timing right after first install, before entering waiting)
  expect(
    settleSnooze({
      now: T0,
      snoozedUntil: 0,
      hasWaitingWorker: false,
      claimedByNewSw: false,
    }),
  ).toBe('pending');
});

test('no prompt when there is no new version', () => {
  // Only both sources being false counts as "no new version" — looking only
  // at needRefresh misses the hard-refresh path
  expect(
    shouldPromptUpdate({
      ...PROMPTING,
      needRefresh: false,
      claimedByNewSw: false,
    }),
  ).toBe(false);
});

test('a hard-refreshed page taken over directly by the new version → must still prompt', () => {
  // Must pop up even with needRefresh false: on this path the new version
  // never enters waiting (the page isn't SW-controlled, nothing blocks its
  // activate), so the library's needRefresh never flips. Missing this path
  // shows up as "after one hard refresh, this tab never gets another update
  // prompt", with no error at all.
  expect(shouldPromptUpdate(CLAIMED)).toBe(true);
});

test('clicking "later" after takeover must prompt again when the time is up (no waiting to check)', () => {
  const snoozedUntil = T0 + SNOOZE_MS;
  expect(shouldPromptUpdate({ ...CLAIMED, snoozedUntil })).toBe(false);
  // hasWaitingWorker false means "update landed" on the normal path, but on
  // this path it's always false: the new version has long been active.
  // Settling with drop would close the prompt forever, while the old bundle
  // in the page can never be replaced without a reload
  expect(
    settleSnooze({
      now: snoozedUntil,
      snoozedUntil,
      hasWaitingWorker: false,
      claimedByNewSw: true,
    }),
  ).toBe('prompt');
});

test('a full round: prompt → later → half an hour → prompt again → update', () => {
  let state: UpdatePromptState = { ...PROMPTING };
  expect(shouldPromptUpdate(state)).toBe(true);

  // Click "稍后" (Later)
  state = { ...state, snoozedUntil: T0 + SNOOZE_MS };
  expect(shouldPromptUpdate(state)).toBe(false);

  // The page goes to the background and back, before the time is up
  expect(
    settleSnooze({
      now: T0 + 10 * 60 * 1000,
      snoozedUntil: state.snoozedUntil,
      hasWaitingWorker: true,
      claimedByNewSw: false,
    }),
  ).toBe('pending');

  // Time is up, waiting is still there
  const outcome = settleSnooze({
    now: T0 + SNOOZE_MS + 5_000,
    snoozedUntil: state.snoozedUntil,
    hasWaitingWorker: true,
    claimedByNewSw: false,
  });
  expect(outcome).toBe('prompt');
  state = { ...state, snoozedUntil: 0 };
  expect(shouldPromptUpdate(state)).toBe(true);
});
