/**
 * .env text → key/value map (first occurrence of a key wins, same rule as
 * "existing values aren't overridden").
 *
 * Its own module, with no imports, so code that only parses a dotenv-shaped
 * file (the cashback payout key file) can use it without importing env.ts —
 * which loads the root .env into process.env and validates the whole api
 * config the moment it is imported.
 *
 * Re-exported by env.ts for root tests/env-example.test.ts: that test reads
 * .env.example with **this** parser and runs it through envSchema, so its
 * criteria match real startup — copying the regex wouldn't test this.
 * Note `KEY=` parses as an empty string rather than "unset", so numeric keys
 * get coerced to 0.
 */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(
      line,
    );
    if (!m?.[1] || m[2] === undefined || m[1] in out) continue;
    // Strip paired wrapping quotes; no escape/variable expansion (this
    // project's .env doesn't use them)
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}
