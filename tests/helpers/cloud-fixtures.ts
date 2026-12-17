/**
 * Open-source implementation of the seam `cloud-fixtures.ts` (#899): the
 * public edition's DB has no extra tables or columns, so test fixtures insert
 * only open-source columns and rebind cleanup has no extra exemptions.
 * Replaces the same-name file on export.
 */
export function userCloudFields(_id: string): Record<string, string> {
  return {};
}

export const CLOUD_REBIND_EXEMPT: Record<string, string> = {};
