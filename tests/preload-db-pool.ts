/**
 * `bun test` preload (bunfig.toml): real-database test pools return idle
 * connections after 1s instead of the production 30s.
 *
 * `bun test` runs every file in one process, and ~110 real-database test
 * files each `createDb` their own pool and never close it. With the 30s
 * production timeout, every file run in the last 30 seconds still holds its
 * connections: on 2026-12-10 the release CI (#2159) hit postgres's default
 * `max_connections = 100` ("sorry, too many clients already") and seven
 * files' infra probes failed at once. File order differs between runs, so it
 * was latent — a local full run of the same commit peaked at 77 connections;
 * with 1s it peaks at 13 and takes the same time. A test idle for longer
 * than a second just reconnects on its next query.
 *
 * Applies to pools created after it runs, i.e. all of them: preloads run
 * before any test file is loaded. Both import paths tests use
 * (`../packages/db/src/client` and `@hoko/db`) resolve to this one module.
 *
 * Keep it to this: the preload runs for every test file in the repo (see
 * apps/web/AGENTS.md on why the DOM must not be registered here).
 */
import { setDefaultPoolIdleTimeoutSec } from '../packages/db/src/client';

setDefaultPoolIdleTimeoutSec(1);
