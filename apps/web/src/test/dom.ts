import { afterAll, afterEach, beforeAll } from 'bun:test';
import { createRequire } from 'node:module';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { cleanup, fireEvent } from '@testing-library/react';

/**
 * apps/web's **component test infrastructure** (Issue #304): happy-dom
 * provides the DOM, `@testing-library/react` handles rendering and queries,
 * and the runner is still `bun test` (the AGENTS.md tech stack table; no
 * vitest / jest). How to write them, where to put them and the pitfalls: see
 * the "组件级用例" (Component tests) section of apps/web/AGENTS.md.
 *
 * ## Why not bunfig.toml's `preload`
 *
 * Bun's official approach puts `GlobalRegistrator.register()` in
 * `[test] preload`, but preload applies to **every test file in the repo**,
 * and this repo's api tests break wholesale once they see `window`: the
 * first line of `@privy-io/server-auth`'s entry is
 * `if ("undefined" != typeof window) throw Error(...)` (measured: `bun test`
 * went from 2635 pass to 2 files erroring out entirely).
 *
 * So the DOM exists only for the lifetime of **the file that calls
 * `setupDom()`**: installed in `beforeAll`, removed in `afterAll`. A full
 * `bun test` run **runs files sequentially in one process**, so once cleaned
 * up, later files still see Bun's native environment without a DOM.
 *
 * ## Why a function, not an "effective on import" module side effect
 *
 * The side-effect version only works if `import './test/dom'` comes before
 * RTL, while Biome's `organizeImports` reorders imports (this very file has
 * been reordered by it) — such infrastructure could be silently broken by
 * any `lint:fix`. A function call is independent of import order.
 *
 * The cost is that the DOM isn't installed until `beforeAll`, so **RTL's
 * global `screen` can't be used**: it binds `document.body` at module
 * evaluation. Always query via what `render()` returns or
 * `within(container)`.
 *
 * ## The language is `en`, and **deterministic**
 *
 * `currentLang()` in `i18n/index.ts` is computed once at module evaluation
 * (`readStoredLang() ?? detectLang()`). In Bun's native environment there's
 * no `localStorage` and `navigator.language` is undefined → `detectLang()`
 * lands on `'en'`; under happy-dom localStorage is empty and
 * `navigator.language` is `en-US` → also `'en'`. Both paths give `en`, so the
 * "shared module registry" pitfall (whoever evaluates the module first fixes
 * the constants) doesn't bite for language — but precisely because it's an
 * evaluation-time constant, **don't expect to switch languages in tests**;
 * to assert copy, fetch it with `t('<slug>')` at the time, never hard-code
 * English strings.
 */
export function setupDom(): void {
  beforeAll(() => {
    if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register();
    // React 19's act environment flag. Unset, every render prints
    // "The current testing environment is not configured to support act(...)",
    // drowning real errors in warnings
    actEnvironment(true);
  });
  afterEach(() => {
    // RTL's auto-cleanup hooks into a **global** afterEach, but bun:test's
    // hooks only exist via import, so it can't detect them → the previous
    // render's nodes aren't unmounted, and the next test's screen queries hit
    // both trees ("found multiple elements"). Wired up manually.
    cleanup();
  });
  afterAll(async () => {
    cleanup();
    actEnvironment(false);
    await drainReactScheduler();
    if (GlobalRegistrator.isRegistered) await GlobalRegistrator.unregister();
  });
}

/**
 * The React Scheduler instance react-dom itself uses. `scheduler` is not a
 * dependency of apps/web, so resolve it from react-dom's own location: that
 * is the copy (and the module-registry entry) whose task queue react-dom
 * fills.
 */
const reactScheduler = createRequire(import.meta.resolve('react-dom'))(
  'scheduler',
) as {
  unstable_IdlePriority: number;
  unstable_scheduleCallback(priority: number, callback: () => null): unknown;
};

/**
 * Waits until React's Scheduler has run every task it still holds, so none
 * runs after `unregister()` has removed `window`.
 *
 * Why tasks are left over (release CI 49491394508, PR #2301: "Unhandled
 * error between tests: ReferenceError: window is not defined" after
 * perp-chart-tpsl-cancel.test.tsx; about 1 run in 40 locally under load):
 * RTL's `waitFor` turns the act environment **off** while it polls, so an
 * update that lands then (a mutation settling, a query refetch) goes to the
 * real Scheduler instead of the act queue. The Scheduler posts its work loop
 * with the `setImmediate` it captured at module evaluation, and the tasks
 * React queues there read `window.event` on their first line — including the
 * passive-effect flush, which `cleanup()`'s act-wrapped unmount flushes
 * synchronously but never cancels. Unregistering right after `cleanup()`
 * let such a no-op task run with `window` already gone. Which test leaves one
 * behind is timing, not code, so this is drained here for every file rather
 * than awaited in individual tests.
 *
 * scheduler 0.27 no longer exposes its queue, so the drain is a sentinel:
 * the queue is ordered by expiration time, and an idle-priority task expires
 * after anything queued before it (React's own idle work included: same
 * timeout, earlier start), so when it runs, every leftover task has run.
 */
function drainReactScheduler(): Promise<void> {
  return new Promise((resolve) => {
    reactScheduler.unstable_scheduleCallback(
      reactScheduler.unstable_IdlePriority,
      () => {
        resolve();
        return null;
      },
    );
  });
}

function actEnvironment(on: boolean): void {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = on;
}

/**
 * "Types" a value into a controlled `<input>`, triggering React's
 * `onChange`.
 *
 * **`fireEvent.change` / `fireEvent.input` don't trigger `onChange` under
 * this setup**: react-dom probes "is the input event supported" once at
 * module evaluation (the moment of `import '@testing-library/react'`), when
 * happy-dom isn't installed yet (see above; the DOM only exists from
 * `beforeAll`), so the conclusion is fixed as "unsupported" and text inputs
 * take IE9's fallback path: start watching the value on `focusin`, compare
 * whether it changed on `keyup`. This walks that path — click-type events
 * are unaffected.
 */
export function typeInto(input: HTMLInputElement, value: string): void {
  fireEvent.focusIn(input);
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(input),
    'value',
  )?.set;
  setter?.call(input, value);
  fireEvent.keyUp(input);
}
