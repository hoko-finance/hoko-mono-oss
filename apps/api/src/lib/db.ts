import { createDb } from '@hoko/db';
import { env } from './env';

// max is a **budgeted** quota, not a performance knob to crank up: production
// runs Supavisor session mode, where one client connection holds one backend
// connection exclusively, and the sum across processes exceeding pool_size is
// EMAXCONNSESSION (Issue #382). See the API_POOL_MAX comment in
// packages/db/src/client.ts for the allocation.
export const db = createDb(env.DATABASE_URL, { max: env.API_DB_POOL_MAX });
