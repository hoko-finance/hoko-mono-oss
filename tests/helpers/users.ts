import { type SQL, sql } from 'drizzle-orm';
import { userCloudFields } from './cloud-fixtures';

export interface TestUser {
  id: string;
  privyDid: string;
  /**
   * Terms version: most tests need it non-empty, otherwise they can't pass
   * the login consent gate
   */
  termsVersion?: string;
  email?: string;
}

/**
 * The only way for real-DB tests to insert fixture rows into `hoko.users`
 * (#899):
 * `await conn().execute(testUsersInsert({ id: USER, privyDid: 'test:x', termsVersion: '2026-08-10' }))`.
 *
 * Why not let each test write its own insert: the hosted edition's users has
 * extra NOT NULL columns (#898's seam `users-cloud-columns`) that the
 * open-source edition lacks. With column names hand-written in tests, missing
 * one errors NOT NULL in the private repo, and an extra one is "column does
 * not exist" in the public edition — one side is always red. The extra
 * columns are decided by the seam `cloud-fixtures.ts` (replaced by an empty
 * `.oss.ts` in the public edition); tests write only open-source columns.
 *
 * Returns a drizzle `SQL` for each test to execute on whatever connection it
 * already has (tests use both `db` and `conn()`; this doesn't choose for
 * them). With multiple rows, every row must have the same columns (one
 * insert).
 */
export function testUsersInsert(...users: TestUser[]): SQL {
  const rows = users.map((u) => ({
    id: u.id,
    privy_did: u.privyDid,
    ...(u.termsVersion === undefined ? {} : { terms_version: u.termsVersion }),
    ...(u.email === undefined ? {} : { email: u.email }),
    ...userCloudFields(u.id),
  }));
  const first = rows[0];
  if (!first) throw new Error('testUsersInsert: no rows');
  const cols = Object.keys(first) as (keyof typeof first)[];
  for (const r of rows) {
    if (Object.keys(r).join() !== cols.join()) {
      throw new Error('testUsersInsert: rows must share the same columns');
    }
  }
  return sql`insert into hoko.users (${sql.join(
    cols.map((c) => sql.identifier(c)),
    sql`, `,
  )}) values ${sql.join(
    rows.map(
      (r) =>
        sql`(${sql.join(
          cols.map((c) => sql`${r[c]}`),
          sql`, `,
        )})`,
    ),
    sql`, `,
  )}`;
}
