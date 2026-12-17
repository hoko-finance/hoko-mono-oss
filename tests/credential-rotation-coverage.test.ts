/**
 * Every open-source table holding master-key-sealed ciphertext must be
 * rewrapped by `scripts/rewrap-credential-deks.ts` (#2282). A table the
 * script misses rotates silently wrong: step 3 reports "0 rows left", the old
 * key is destroyed in step 4, and every row of that table stops decrypting —
 * found only when a user next needs the key.
 *
 * Judged on the schema (a `credentials_ciphertext` column) rather than a
 * hand-kept list, so a new encrypted table fails here until the script
 * covers it.
 */
import { describe, expect, test } from 'bun:test';
import { schema } from '@hoko/db';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
// The commercial-tables seam (empty in the public edition): those tables
// have their own lifecycle and are judged by the hosted edition's tests
import * as hostedOnly from '../packages/db/src/schema/cloud-tables';

const SCRIPT = await Bun.file(
  new URL('../apps/api/scripts/rewrap-credential-deks.ts', import.meta.url),
).text();

const hostedTables = new Set<unknown>(Object.values(hostedOnly));

const sealedTables = Object.entries(schema).filter(
  ([, v]) =>
    v instanceof PgTable &&
    !hostedTables.has(v) &&
    getTableConfig(v).columns.some((c) => c.name === 'credentials_ciphertext'),
);

describe('master-key rotation covers every sealed table', () => {
  test('the open-source schema has sealed tables to check', () => {
    const names = sealedTables.map(
      ([, v]) => getTableConfig(v as PgTable).name,
    );
    expect(names).toContain('exchange_accounts');
    expect(names).toContain('market_data_credentials');
  });

  test.each(
    sealedTables.map(([exportName, v]) => [
      exportName,
      getTableConfig(v as PgTable).name,
    ]),
  )('%s (%s) is read by the rotation script', (exportName) => {
    expect(SCRIPT).toContain(`schema.${exportName}`);
  });
});
