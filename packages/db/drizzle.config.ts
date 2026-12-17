import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  // paper.ts is deliberately outside the main barrel (only reachable via
  // `@hoko/db/paper`, see its header) but its tables are migrated like any
  // other, so drizzle-kit has to be pointed at it explicitly
  schema: ['./src/schema/index.ts', './src/schema/paper.ts'],
  out: './drizzle',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://hoko:hoko@localhost:5432/hoko',
  },
  // All database objects live in the dedicated schema `hoko`, not the default
  // public
  schemaFilter: ['hoko'],
});
