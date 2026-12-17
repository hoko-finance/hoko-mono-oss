import { TPSL_LEGACY_FORMAT_RETIRED } from '@hoko/schemas';
import { z } from '@hono/zod-openapi';
import type { Context } from 'hono';

/**
 * Unified response for request body / query **validation failures**.
 *
 * ## Why this must exist
 *
 * Without a `defaultHook`, zod-openapi responds to validation failures with
 * the framework default body `{ success: false, error: <ZodError> }`. That
 * `error` is an **object**, while the frontend order layer (`unwrapOrder` in
 * `apps/web/src/lib/option-orders.tsx`, the same-named logic in
 * `lib/perp-orders.ts`) always uses `body.error` as a **reject-code string**:
 *
 * 1. `ORDER_ERROR_TEXT[code]` looks up `"[object Object]"`, which always
 *    misses;
 * 2. so it falls through to the fallback copy "交易所暂时不可用（{code}）"
 *    (Exchange temporarily unavailable ({code})) — the request never left
 *    our site, yet the exchange gets blamed, and users following that message
 *    just keep retrying;
 * 3. the non-string code also flows into `OrderError.code` and error
 *    reporting, scattering one class of failure into an unaggregatable pile
 *    in PostHog.
 *
 * So **every router whose `error` the frontend reads as a code must attach
 * this hook**: `error` is always the string `'validation_failed'`; which
 * field failed goes in `message` only.
 *
 * ## Why the status is still 400
 *
 * Same as the framework default body it replaces, so everything that
 * branches on status (frontend `isExpectedFailure`, rate-limit and retry
 * decisions) behaves exactly the same — this only changes "what's said", not
 * "whether it's a failure". 400 is also the right meaning: the request body
 * itself is invalid, not a business rejection.
 * **Don't casually change it to 422**: in this repo 422 means "business
 * rejection" (insufficient balance, contract expired, ...), where the server
 * understands the request but declines it; the two must stay distinguishable
 * in error reporting.
 */
export const validationErrorBody = z.object({
  /**
   * `validation_failed`, or a **stable reject code** a schema attached to one
   * of its issues (`params.code`, see `STABLE_ISSUE_CODES`)
   */
  error: z.enum(['validation_failed', TPSL_LEGACY_FORMAT_RETIRED]),
  /**
   * Human-readable version of the first issue (with field name); see
   * describeZodIssue
   */
  message: z.string(),
});

/**
 * For routers with the hook attached: their routes' 400 response declarations
 * all reference this
 */
export const validationErrorResponse = {
  description:
    '请求参数校验未通过（`error` 恒为 `validation_failed`，`message` 指出是哪个字段）',
  content: { 'application/json': { schema: validationErrorBody } },
};

/**
 * zod issue → human-readable text. `labels` is **each route's own** field
 * vocabulary (path segment → Chinese name), falling back to the raw path
 * segment.
 *
 * The vocabulary isn't one repo-wide table: the same key means different
 * things under different routes (`value` in a template is "trigger value",
 * elsewhere maybe something else); a global table would sooner or later
 * mistranslate some route's field, and a mistranslated field name misleads
 * more than an untranslated one.
 *
 * `issue.message` keeps zod's original (English) text: it gives "why it
 * failed" (value not in enum, missing required field, wrong type); rewriting
 * it in Chinese would mean maintaining a translation table of zod error codes
 * here, which, once it lags behind the zod version, prints new error types as
 * empty phrases. Field names are our domain knowledge; that part is worth
 * translating.
 */
export function describeZodIssue(
  issue: { path: PropertyKey[]; message: string },
  labels: Record<string, string> = {},
): string {
  const label = issue.path
    .filter((p) => typeof p === 'string')
    .map((p) => labels[p as string] ?? String(p))
    .join(' · ');
  return label ? `${label}：${issue.message}` : issue.message;
}

/**
 * Reject codes a schema may attach to an issue (`params: { code }`) to be
 * surfaced as `error` instead of `validation_failed`. Only codes listed here
 * pass through: the response schema enumerates them, and an arbitrary
 * `params.code` from a library issue must not leak out as an API code.
 *
 * - `tpsl_legacy_format_retired`: a TP/SL strategy body in the single-leg
 *   format (#1491 phase ④). Still a 400 (the body itself is invalid), but
 *   one code a stale client can be found by, whichever field it tripped.
 */
const STABLE_ISSUE_CODES: ReadonlySet<string> = new Set([
  TPSL_LEGACY_FORMAT_RETIRED,
]);

function stableIssueCode(issue: {
  params?: unknown;
}): typeof TPSL_LEGACY_FORMAT_RETIRED | undefined {
  const code = (issue.params as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && STABLE_ISSUE_CODES.has(code)
    ? (code as typeof TPSL_LEGACY_FORMAT_RETIRED)
    : undefined;
}

/**
 * The hook used by `new OpenAPIHono({ defaultHook })`.
 *
 * Names only the **first** issue: one request usually has a chain of errors
 * on the same field; listing them all can't be read in one toast, and the
 * user sees the second after fixing the first and retrying.
 *
 * The parameter is deliberately loose (structurally
 * `{ success, error: { issues } }`) rather than pinned to `ZodError`: this
 * hook attaches to several routers with different `Env`s; pinning the type
 * would just force assertions at call sites, and assertions would also mask
 * "the hook signature changed in the future".
 */
export function validationDefaultHook(labels: Record<string, string> = {}) {
  return (
    result:
      | { success: true }
      | {
          success: false;
          error: {
            issues: readonly {
              path: PropertyKey[];
              message: string;
              params?: unknown;
            }[];
          };
        },
    c: Context,
  ): Response | undefined => {
    if (result.success) return;
    // A stable code wins over the first issue: the base shape may report
    // something on another field first, and the code is what callers key on
    const coded = result.error.issues.find((i) => stableIssueCode(i));
    const first = coded ?? result.error.issues[0];
    return c.json(
      {
        error: (coded && stableIssueCode(coded)) ?? 'validation_failed',
        message: first ? describeZodIssue(first, labels) : '参数校验未通过',
      },
      400,
    );
  };
}
