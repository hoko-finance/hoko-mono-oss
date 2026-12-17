import { describe, expect, test } from 'bun:test';
import { LEGAL_TERMS_VERSION } from '@hoko/schemas';
import { consentState } from './legal-consent-state';

/**
 * The version that was current before the trading-cashback terms (#1357).
 * Any older acceptance must land on the consent page again.
 */
const PREVIOUS = '2026-10-13';

describe('consentState: a terms version bump re-asks existing users', () => {
  const current = { currentVersion: LEGAL_TERMS_VERSION };

  test('the version in effect is newer than the pre-#1357 one', () => {
    expect(LEGAL_TERMS_VERSION > PREVIOUS).toBe(true);
  });

  test('accepted the previous version → ask, even with a matching local trace', () => {
    // The localStorage trace of a user who ticked the old text says the old
    // version; it must not let them through the new one
    expect(
      consentState({ ...current, acceptedVersion: PREVIOUS }, PREVIOUS),
    ).toBe('ask');
    expect(consentState({ ...current, acceptedVersion: PREVIOUS }, null)).toBe(
      'ask',
    );
  });

  test('never accepted → ask', () => {
    expect(consentState({ ...current, acceptedVersion: null }, null)).toBe(
      'ask',
    );
  });

  test('ticked the current version on the login page → recorded silently', () => {
    expect(
      consentState(
        { ...current, acceptedVersion: PREVIOUS },
        LEGAL_TERMS_VERSION,
      ),
    ).toBe('pre_accepted');
  });

  test('accepted the current version → through', () => {
    expect(
      consentState({ ...current, acceptedVersion: LEGAL_TERMS_VERSION }, null),
    ).toBe('settled');
  });
});
