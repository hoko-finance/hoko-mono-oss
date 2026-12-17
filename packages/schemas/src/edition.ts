/**
 * Open-source implementation of the **seam file**: overwrites `edition.ts` in
 * the same directory on `oss:export` (convention and shape requirements in
 * the comment there). No runtime code in the private repo imports it; it
 * only enters typecheck and `edition.seam.test.ts`.
 */
export const DEFAULT_EDITION: 'oss' | 'cloud' = 'oss';
