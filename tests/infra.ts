/**
 * The "is the infrastructure there" decision for real-DB / Redis integration
 * tests, **consolidated in one place**.
 *
 * Previously 10 test files each copied a 3-second probe, with two
 * consequences:
 *
 * **False red.** A postgres cold connection (container just started, laptop
 * just woke) a beat slow was judged unreachable, and the pure-function cases
 * riding along became `undefined?.f()`, reported as a failure unrelated to
 * the logic under test. That half is fixed (pure-function cases now import
 * on their own; see the comment at the top of claim-exchange-orders), and the
 * timeout goes up to 10 seconds here too — the probe runs only once per
 * file, a few seconds slower doesn't affect total time, and 3 seconds really
 * isn't enough.
 *
 * **False green.** Once judged unreachable, dozens of real-DB cases **skip
 * silently and the whole run is still green**. "All tests pass" therefore
 * means nothing on a machine without the database up — and that is exactly
 * the moment most easily taken as "it passed" (especially before a merge).
 * Hence an explicit hard-fail switch:
 *
 *     REQUIRE_TEST_INFRA=1 bun test
 *
 * With it on, a failed probe throws and the whole run goes red. CI and local
 * full runs meant to "confirm it really ran" should set it. The default is
 * still skip + warning, so people without docker can run the pure-function
 * part — both usages are right; what's wrong is not knowing which one you're
 * running.
 */

/**
 * Probe timeout. Runs only once per file load, so 10 seconds is affordable
 */
export const INFRA_PROBE_TIMEOUT_MS = 10_000;

/**
 * Whether to fail outright (instead of skipping) when infrastructure is
 * unreachable. CI and local confirmatory full runs should turn it on
 */
export function infraRequired(): boolean {
  return process.env.REQUIRE_TEST_INFRA === '1';
}

/**
 * Probe whether the infrastructure is there.
 *
 * `probe` given as `undefined` means "there's not even an address" (e.g.
 * DATABASE_URL unset), taking the same exit as "there's an address but it
 * can't connect": to the caller both mean "this group can't run".
 */
export async function infraUp(params: {
  /** Log prefix, usually the test file name */
  tag: string;
  /**
   * Probe action; undefined = no connection info at all (e.g. DATABASE_URL
   * unset)
   */
  probe: (() => Promise<unknown>) | undefined;
  /** What is probed (e.g. 'DATABASE_URL' / 'Redis') */
  what: string;
  /**
   * What this group tests ("跳过 …" (skipping …) / "… 无法运行" (… can't run)
   * are completed from here; don't include a verb)
   */
  group: string;
}): Promise<boolean> {
  const { tag, probe, what, group } = params;
  /**
   * Collapse the reason to **one line**: driver errors are often multi-line
   * (`Failed query: select 1\nparams: `), and inserted verbatim into a
   * sentence they push the second half onto the next line, reading like two
   * unrelated log entries.
   */
  const firstLine = (e: unknown): string => {
    const raw = e instanceof Error ? e.message : String(e);
    return raw.split('\n')[0]?.trim() ?? '';
  };
  /**
   * Drizzle wraps the driver error: the message is only `Failed query:
   * select 1`, the reason (`sorry, too many clients already`, refused…) is in
   * `cause`. Without it the 2026-12-10 CI log (#2159) said only "unreachable"
   * and the cause had to be dug out of the postgres service log.
   */
  /** A refused connection's cause has an empty message and only `code` */
  const causeOf = (e: unknown): string => {
    if (!(e instanceof Error) || !e.cause) return '';
    const text = firstLine(e.cause);
    const code = (e.cause as { code?: unknown }).code;
    return text || (typeof code === 'string' ? code : '');
  };
  const oneLine = (e: unknown): string => {
    const cause = causeOf(e);
    const text = cause ? `${firstLine(e)}: ${cause}` : firstLine(e);
    return text.length > 160 ? `${text.slice(0, 157)}…` : text;
  };
  /** "DATABASE_URL 未配置" (unset) / "DATABASE_URL 不可达（…）" (unreachable) */
  let why: string;
  if (!probe) {
    why = `${what} 未配置`;
  } else {
    try {
      await Promise.race([
        probe(),
        new Promise((_, rej) =>
          setTimeout(
            () => rej(new Error(`探测超时（${INFRA_PROBE_TIMEOUT_MS}ms）`)),
            INFRA_PROBE_TIMEOUT_MS,
          ),
        ),
      ]);
      return true;
    } catch (e) {
      why = `${what} 不可达（${oneLine(e)}）`;
    }
  }
  if (infraRequired()) {
    // Throw at module load: the whole file goes red, rather than becoming a
    // string of "skipped" mixed into the green
    throw new Error(
      `[${tag}] REQUIRE_TEST_INFRA=1，但 ${why}，${group}无法运行。` +
        '请先起 docker-compose 的 postgres / redis，或去掉 REQUIRE_TEST_INFRA 以跳过。',
    );
  }
  console.warn(
    `[${tag}] ${why}，跳过${group}（起 docker-compose 的 postgres / redis 后重跑）。` +
      '要让这种情况直接失败而不是静默跳过：REQUIRE_TEST_INFRA=1 bun test。',
  );
  return false;
}
