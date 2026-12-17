import { createDb } from '@hoko/db';
import { env } from './env';

// Quota rationale same as apps/api/src/lib/db.ts: see the ENGINE_POOL_MAX
// comment in packages/db/src/client.ts; don't raise it independently of api's
export const db = createDb(env.DATABASE_URL, { max: env.ENGINE_DB_POOL_MAX });
