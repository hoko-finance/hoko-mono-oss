import type { PgTableExtraConfigValue } from 'drizzle-orm/pg-core';

/**
 * The open-source edition's exchange_accounts has no master-account column or
 * its index (open-source implementation of the seam
 * `exchange-accounts-cloud-columns.ts`, #898)
 */
export const exchangeAccountsCloudColumns = {};

export function exchangeAccountsCloudExtraConfig(
  _t: unknown,
): PgTableExtraConfigValue[] {
  return [];
}
