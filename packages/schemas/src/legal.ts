import { z } from 'zod';

/**
 * Version of the terms of service + risk disclaimer + privacy policy (defined
 * in one place for api and web; the three share one number, and the privacy
 * policy joined the login checkbox since #869).
 *
 * When the terms text changes enough to require users to reconfirm, bump the
 * version here — logged-in users are stopped at the consent page again on
 * their next visit (`termsVersion !== current version` counts as not
 * accepted). The text lives on the website (in the hosted edition's website
 * app; this app only links out), and both must be updated together.
 */
export const LEGAL_TERMS_VERSION = '2026-11-04';

/** The user's consent status for the terms (GET /onboarding/consent) */
export const legalConsentStatus = z.object({
  /** Accepted terms version; null if never accepted */
  acceptedVersion: z.string().nullable(),
  acceptedAt: z.iso.datetime().nullable(),
  /**
   * The current version in effect (the frontend uses it to decide whether
   * reconsent is needed, without hardcoding it)
   */
  currentVersion: z.string(),
});
export type LegalConsentStatus = z.infer<typeof legalConsentStatus>;

/** Submit consent (POST /onboarding/consent) */
export const acceptLegalConsentRequest = z.object({
  /**
   * The version the user actually saw and checked; rejected if it doesn't
   * match the current version
   */
  version: z.string().min(1).max(32),
});
export type AcceptLegalConsentRequest = z.infer<
  typeof acceptLegalConsentRequest
>;
