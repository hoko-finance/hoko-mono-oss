import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { isSimulatedAllowedEmail } from './simulated-access';

const ORIGINAL = process.env.SIMULATED_ALLOWED_EMAILS;

function setAllowlist(raw: string | undefined): void {
  if (raw === undefined) delete process.env.SIMULATED_ALLOWED_EMAILS;
  else process.env.SIMULATED_ALLOWED_EMAILS = raw;
}

describe('isSimulatedAllowedEmail', () => {
  // The allowlist comes from an env var and is read lazily: changing
  // process.env here swaps the list, independent of the load order of this
  // module and env.ts (in a full run it has likely been loaded by another file)
  beforeAll(() => {
    setAllowlist(' Balcony.Six@gmail.com , nftvictor@gmail.com ,, ');
  });
  afterAll(() => setAllowlist(ORIGINAL));

  it('internal accounts on the allowlist pass (multiple emails comma-separated, empty items ignored)', () => {
    expect(isSimulatedAllowedEmail('balcony.six@gmail.com')).toBe(true);
    expect(isSimulatedAllowedEmail('nftvictor@gmail.com')).toBe(true);
  });

  // Email casing from Privy isn't under our control; don't let it decide
  // permissions — same for however it's written in config
  it('case and leading/trailing whitespace do not affect the decision', () => {
    expect(isSimulatedAllowedEmail(' NFTVictor@Gmail.com ')).toBe(true);
  });

  it('anything off the list is rejected (including substrings / lookalike domains)', () => {
    expect(isSimulatedAllowedEmail('someone@gmail.com')).toBe(false);
    expect(isSimulatedAllowedEmail('nftvictor@gmail.com.evil.io')).toBe(false);
    expect(isSimulatedAllowedEmail('')).toBe(false);
  });

  it('config changes take effect immediately (the list is memoized by raw string, not fixed at evaluation time)', () => {
    setAllowlist('someone@gmail.com');
    expect(isSimulatedAllowedEmail('someone@gmail.com')).toBe(true);
    expect(isSimulatedAllowedEmail('nftvictor@gmail.com')).toBe(false);
  });

  // fail-closed: missing / empty config must not degrade into "anyone can
  // bind demo trading"
  it('unset or empty = empty list; every email is rejected', () => {
    for (const raw of [undefined, '', '   ', ',,']) {
      setAllowlist(raw);
      expect(isSimulatedAllowedEmail('nftvictor@gmail.com')).toBe(false);
      expect(isSimulatedAllowedEmail('')).toBe(false);
    }
  });
});
