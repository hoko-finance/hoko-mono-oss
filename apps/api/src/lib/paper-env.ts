/**
 * Notification channels are forced off in the paper deployment (#1899).
 * The implementation moved to `@hoko/paper-venue/env` when the engine
 * needed the same scrub (#1900); this re-export keeps the api's import
 * sites and tests unchanged.
 */
export {
  PAPER_SCRUBBED_NOTIFICATION_KEYS,
  paperFlagOn,
  scrubPaperNotificationEnv,
} from '@hoko/paper-venue/env';
