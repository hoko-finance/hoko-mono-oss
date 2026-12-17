import { z } from 'zod';
import { DEFAULT_EDITION } from './edition';

/**
 * Build edition (epic #891): `cloud` = hosted (commercial) edition, `oss` =
 * source-available open-source edition.
 *
 * The edition decides **the identity visible to exchanges** (currently the
 * clientOrderId prefix, #893), not feature toggles — commercial features are
 * stripped wholesale by removing the `src/cloud/` directories at export, not
 * by checking this value at runtime.
 */
export const HOKO_EDITIONS = ['oss', 'cloud'] as const;
export type HokoEdition = (typeof HOKO_EDITIONS)[number];

/**
 * Env schema of `HOKO_EDITION` (shared by api / engine). Unset or empty
 * string → the default from the seam files `edition.ts` / `edition.oss.ts`:
 * cloud in the private repo, oss in the exported public edition, so neither
 * needs this line in `.env`. Empty string counts as unset because
 * `loadRootDotenv` reads `HOKO_EDITION=` as an empty string, and such a line
 * was most likely copied from the example, not a deliberate edition choice.
 */
export function hokoEditionEnv() {
  return z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.enum(HOKO_EDITIONS).default(DEFAULT_EDITION),
  );
}
