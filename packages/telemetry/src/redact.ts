/**
 * Log-redaction fallback (audit L-5). Three layers, from deterministic to
 * probabilistic:
 * - scrubSecrets: **exact-value scrubbing**. Every piece of credential
 *   material the process sees (apiKey / apiSecret / passphrase / privateKey)
 *   is registered the moment it's decrypted or received, and from then on
 *   replaced wherever it appears in outgoing text. This is the only
 *   deterministic layer — a short user-chosen passphrase (e.g. 8 chars) never
 *   reaches the 24-char threshold of the layer below;
 * - scrubTokens: pattern-based scrubbing; any run of 24+ "token-shaped"
 *   characters is masked — API Key/Secret almost always match (uuid, base64,
 *   hex shapes), at the cost of also masking uuids/long ids in error
 *   messages, acceptable for diagnostic logs;
 * - scrubMeta: recursively filters sensitive key names in structured meta
 *   (key/secret/passphrase/token/password/credential/signature/
 *   authorization…) and applies scrubTokens to all other string values.
 *
 * Three deliberate exceptions, each granted only because "masked, the field
 * might as well not exist" (see their comments):
 * `SNAKE_IDENT_RE` exempts our own snake_case / SCREAMING_SNAKE enum codes,
 * `isSafeProperty` exempts trace_id / error_type, two keys searched by
 * literal value, and `SAFE_FIELD_SET` exempts "our own row id" key-value pairs
 * like `order=<uuid>` in log text.
 *
 * This whole apparatus always fails **silently**: over-scrubbing raises no
 * error, just one more `***` on a dashboard, and you only find out that
 * dimension is long gone when you actually need to debug an incident. So
 * every exemption must be pinned by a regression test — we've been bitten
 * three times already (property_denylist containing token, stacks scrubbed,
 * and this time trace_id/error_type).
 */

/**
 * Runs of 24+ hex / base64 / uuid-shaped characters (including -_+/ and the
 * dot-separated JWT shape).
 *
 * `=` is **not in the body character class**; it's captured separately only
 * as trailing base64 padding.
 *
 * Why split it out: `=` used to share a class with alphanumerics, so
 * `field=value` got glued into one token and **the field name was masked
 * along with it**. A real audit log line:
 *
 *   original `... order=3f8a1c2e-9b4d-… exOrdId=1234567890123456789 symbol=BTC-USDT-SWAP`
 *   reported `... *** *** symbol=BTC-USDT-SWAP`
 *
 * Both field names `order=` and `exOrdId=` vanished with their values,
 * leaving two lonely `***` on the dashboard and the reader no idea what was
 * there. Split, field names survive and values are still masked as needed.
 *
 * Cost: base64 whose body is under 24 chars and only reaches 24 with padding
 * (i.e. 16-byte keys) no longer matches. All key material in this repo has
 * bodies well over 24 chars (OKX/Bitget/Deribit Key and Secret are all ≥32),
 * so trading this gap for readable logs is worth it.
 */
const TOKEN_RE = /([A-Za-z0-9+/_-]{24,})(={0,2})/g;

/**
 * Hoko API Keys (`hk_` + 43 base64url chars, #2182), masked by their prefix
 * before the generic pattern runs.
 *
 * TOKEN_RE alone catches them only probabilistically: the body is
 * `hk_<base64url>`, and a key whose random part happens to be all lowercase
 * (or all uppercase) letters / digits / underscores reads as one of our
 * snake_case codes to `isOwnIdentifier` and passes through. Rare, but a key
 * is a credential and this is the one shape we issue ourselves, so it is
 * matched exactly. 20+ rather than exactly 43: a truncated key in a log is
 * still most of a key. The display `prefix` (12 chars, `hk_` + 9) stays
 * readable — it's what the user sees in their key list.
 */
const HOKO_API_KEY_RE = /\bhk_[A-Za-z0-9_-]{20,}/g;

/**
 * The remote MCP's OAuth credentials (#2201): access tokens `hkoa_`, refresh
 * tokens `hkor_`, authorization codes `hkoc_` (each + 43 base64url chars,
 * prefixes defined in `@hoko/schemas` oauth.ts). Matched exactly for the same
 * reason as API Keys — a random part that happens to look like a snake_case
 * code would slip past TOKEN_RE. Codes matter as much as tokens: one sits in
 * every OAuth callback URL, and a logged URL is a logged code.
 */
const HOKO_OAUTH_TOKEN_RE = /\bhko[acr]_[A-Za-z0-9_-]{20,}/g;

/**
 * snake_case identifier exemption.
 *
 * `_` is in TOKEN_RE's character class, so any business enum over 24 chars
 * was masked as a secret: `inverse_contract_not_supported` (30),
 * `trade_permission_missing` (24) were all reported as `***`, wiping out the
 * "why was it rejected" dimension — which is the entire value of the event.
 *
 * The criterion is "looks like an identifier": **all lowercase or all
 * uppercase** letters/digits in underscore-separated segments. Real key
 * material doesn't look like this — hex strings have no underscores (no
 * match, still masked), base64 mixes case and has +/= (no match, still
 * masked), uuids are `-`-separated (no match, still masked). The exemption is
 * narrow enough to cover only codes we write ourselves.
 *
 * **The uppercase branch was added later** (2026-09-07): exchange reject
 * codes use SCREAMING_SNAKE, just as much "ours, searched by literal value"
 * as the lowercase enums, yet were masked wholesale because only lowercase
 * was exempt. The victims were exactly the longest ones that most need to be
 * legible:
 * `ACCOUNT_MODE_SWITCH_REQUIRES_CLEANUP`(36),
 * `ACCOUNT_MODE_SWITCH_NOT_ELIGIBLE`(32), `PLAN_MARGIN_MODE_UNSUPPORTED`(28),
 * `OPTION_TRADING_NOT_ACTIVATED`(28), `DUPLICATE_CLIENT_ORDER_ID`(25) — both
 * the frontend funnel event's `error_code` and `reject_reason=…` in log text
 * were wiped out, and "why was it rejected" is the entire value of both
 * events. The two branches **must not be merged into a case-insensitive
 * one**: mixed case like `Ab_cD` is normal for base64, not one of our codes.
 */
const SNAKE_IDENT_RE =
  /^([a-z][a-z0-9]*(_[a-z0-9]+)+|[A-Z][A-Z0-9]*(_[A-Z0-9]+)+)$/;

/**
 * One more exclusion within the exemption: any segment that is 12+ chars of
 * pure hex (#681).
 *
 * Bitget's apiKey looks like `bg_<32 lowercase hex>` — all lowercase,
 * underscore-segmented, exactly matching the lowercase branch above, so when
 * unregistered it passed through unmasked (verified). Every segment of our
 * own enum codes is an English word, never a 12-char pure-hex segment; key
 * material almost always has one.
 */
const HEX_SEGMENT_RE = /^[0-9a-fA-F]{12,}$/;

function isOwnIdentifier(body: string): boolean {
  return (
    SNAKE_IDENT_RE.test(body) &&
    !body.split('_').some((seg) => HEX_SEGMENT_RE.test(seg))
  );
}

/**
 * Sensitive key names (case-insensitive, substring match): the value is
 * masked wholesale, regardless of content.
 *
 * Besides credentials themselves, **signatures and auth headers** are
 * included: `OK-ACCESS-SIGN` is computed from the Secret, and
 * `Authorization` / `Cookie` carry session credentials — none belong in
 * observability data, and where they appear (printing a whole headers object)
 * is exactly the kind of code that's easiest to write offhand.
 *
 * `sign` matches only as a **suffix** (`okAccessSign` / `OK-ACCESS-SIGN`), not
 * as a substring: a substring match would also mask `signal`,
 * `signature_version`, `assigned`.
 *
 * `client_id` matches only as the **whole key name** (#681): it's Deribit's
 * apiKey (the `public/auth` parameter name), while our own fields like
 * `clientOrderId` and `client_ref` must stay readable.
 */
const SENSITIVE_KEY_RE =
  /key|secret|passphrase|token|password|credential|signature|sign$|authorization|cookie|bearer|mnemonic|seed_?phrase|^client_id$/i;

/**
 * Key-name allowlist: values under these keys pass through as is, skipping
 * scrubTokens.
 *
 * Why it's indispensable — these two fields are **inherently 24+ char
 * token-shaped**, and their whole value is that literal value:
 *
 * - `trace_id`: a uuid (36 chars) or a 32-char hex idempotency key, both
 *   masked wholesale. Masked, every event's trace_id is the same `***`, so
 *   "search by trace_id to get all events of this operation" actually matches
 *   every event — defeating the sole purpose of api's middleware/trace.ts;
 * - `error_type`: the error class name; it lost exactly the three longest,
 *   which are the three most in need of monitoring:
 *   `ExchangeUnavailableError`(24), `AuthTokenUnavailableError`(25),
 *   `CredentialsUnreadableError`(26).
 *
 * Safe because both are generated by us and contain no user or exchange
 * material — `trace_id` is clamped at the entry point by `TRACE_ID_RE`
 * (`^[A-Za-z0-9_-]{1,64}$`, see api's middleware/trace.ts), and `error_type`
 * is a class name. `SAFE_VALUE_RE` adds a shape check on top: should someone
 * someday put something else under these keys, base64 with `+/=` or overlong
 * strings still fall back to the normal redaction path and get masked.
 */
const SAFE_KEY_SET: ReadonlySet<string> = new Set(['trace_id', 'error_type']);

/**
 * Allowlisted values must still look like "bounded identifiers": same
 * charset and limit as TRACE_ID_RE
 */
const SAFE_VALUE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Whether this key-value pair is on the "masking it makes it useless"
 * allowlist.
 *
 * Exported so the frontend (`before_send` in apps/web/src/lib/telemetry.ts)
 * reuses the **same** criterion: previously each side had its own copy of the
 * regex, and the frontend's hadn't even picked up the snake_case exemption —
 * while trace_id has to stitch frontend and backend events together, so if
 * either side lacks this exemption the stitching still fails.
 */
export function isSafeProperty(key: string, value: unknown): value is string {
  if (typeof value !== 'string') return false;
  // account_id (Issue #411): our exchange_accounts row id, used to view the
  // fault surface per account; masked as *** it's useless. Only standard
  // uuids are accepted — same basis as SAFE_FIELD_SET, see UUID_VALUE_RE
  if (key === 'account_id') return UUID_VALUE_RE.test(value);
  return SAFE_KEY_SET.has(key) && SAFE_VALUE_RE.test(value);
}

/**
 * Field names in audit log text whose "value is the id of one of our own
 * rows".
 *
 * Why this layer is needed: structured properties are covered by
 * `isSafeProperty`, but **log text is not**. The console hook reports the
 * whole log line as a string (`error_message` / `console_message`), and every
 * inline uuid is 36 chars, so all of them become `***`:
 *
 *   original `[order] place failed user=8f14e45f-… order=3f8a1c2e-… outcome=rejected`
 *   reported `[order] place failed user=*** order=*** outcome=rejected`
 *
 * And on this event **they have no second carrier**: the ALS the console
 * hook reads holds only trace_id (see api's middleware/trace.ts), so
 * `captureError`'s distinct_id falls back to `service:api`, "whose order was
 * it" is lost entirely, and the dashboard shows two lonely `***`.
 *
 * The list admits only "row ids / references whose values we generate", never
 * any name that could carry credential material; `SENSITIVE_KEY_RE` is
 * checked again in the decision, so even if someone later adds `apiKey` to
 * the list it won't get through.
 */
const SAFE_FIELD_SET: ReadonlySet<string> = new Set([
  'user',
  'owner',
  'account',
  'order',
  'orderId',
  'localOrder',
  'openOrder',
  'exOrdId',
  'clOrdId',
  'planOrdId',
  'clientRef',
  'conditional',
  'position',
  'template',
  'group',
  'leg',
  'lot',
  'ledger',
  'entry',
  'fill',
  'match',
  'run',
  'id',
  'referrer',
  'referred',
]);

/**
 * Exempted values **accept only standard uuids**, not the broader "bounded
 * identifier" basis.
 *
 * In this repo these fields' values are all Postgres `defaultRandom()`
 * uuids; nothing other than uuids needs saving. And narrowing to uuids blocks
 * exactly the most dangerous false negative: OKX / Bitget Secrets are 32-char
 * hex, so allowing "alphanumerics, underscore, hyphen ≤64" like
 * `SAFE_VALUE_RE` would let one `account=<32-char hex>` carry key material out
 * verbatim.
 *
 * Residual risk, recorded honestly: OKX's **apiKey itself is uuid-shaped**,
 * so the whole safety of this exemption rests on "the field names are the 25
 * we hard-coded" — none of them is, nor should ever be, a credential field
 * name. Before adding a name, ask: could this value someday be a key?
 */
const UUID_VALUE_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * The `fieldName=` immediately left of the token; undefined if absent (not a
 * key-value pair)
 */
const FIELD_NAME_RE = /([A-Za-z][A-Za-z0-9_]{0,39})=$/;
/** Lookbehind window: 40-char field-name limit + one equals sign */
const FIELD_LOOKBEHIND = 41;

/**
 * Whether this token is the value in an "allowlisted field name = our own
 * row id" pair.
 *
 * `pad` must be empty: anything with base64 padding can't be a uuid; that's
 * the shape of key material.
 */
function isSafeFieldValue(
  text: string,
  offset: number,
  body: string,
  pad: string,
): boolean {
  if (pad || !UUID_VALUE_RE.test(body)) return false;
  const field = FIELD_NAME_RE.exec(
    text.slice(Math.max(0, offset - FIELD_LOOKBEHIND), offset),
  )?.[1];
  return (
    field !== undefined &&
    SAFE_FIELD_SET.has(field) &&
    !SENSITIVE_KEY_RE.test(field)
  );
}

/**
 * ---------- Exact-value scrubbing: credentials seen by the process ----------
 *
 * Why the pattern layer isn't enough: `TOKEN_RE`'s threshold is 24
 * consecutive token-shaped chars, but **passphrases are user-chosen**, and a
 * nine-char string like `Hoko2026!` wouldn't have a single char masked.
 * Exchanges do echo it in some cases (OKX's 50105 "incorrect passphrase"
 * family), and once that line is reported through the console hook the
 * plaintext has left the process.
 *
 * So credentials are registered the moment they "become plaintext" (just
 * decrypted, or just submitted by the user), and from then on that literal is
 * replaced wherever it appears in outgoing text. This layer is
 * **deterministic**: it guesses no shapes, it only knows what it has seen.
 *
 * Boundaries:
 * - **Short values are not accepted** (< MIN_SECRET_LEN): a 3-char passphrase
 *   would mask every occurrence of those three letters in the logs, ruining
 *   readability even before any leak; credentials that short shouldn't exist
 *   anyway — every exchange enforces a minimum length;
 * - **Encoded variants are matched too** (#681): the same value is often
 *   already escaped by the time it reaches a log — object arguments through
 *   `JSON.stringify` become `\"`, `\\`; spliced into a URL it becomes `%21`,
 *   `%22`. Matching only the raw literal let both through (verified); OKX's
 *   passphrase rules require symbols, so it's the likeliest to hit this.
 *   Variants don't take their own slots; they come and go with the raw value;
 * - **Capped, evicted by least recent use** (MAX_SECRETS, #681): eviction used
 *   to be by insertion order and re-registration didn't refresh, so
 *   credentials in constant use (engine's long-lived connections decrypt and
 *   register only once at startup) still got pushed out by newcomers; now
 *   re-registering moves a value to the tail — hot ones stay, cold ones age
 *   out;
 * - **Memory only**: the registry is never written to disk or included in any
 *   event.
 */
const MIN_SECRET_LEN = 6;
/**
 * 1024 entries: three per OKX / Bitget account (apiKey / secret / passphrase),
 * two for Deribit; with least-recently-used eviction, one process can hold
 * some three hundred concurrently active accounts. Any larger and the size of
 * the combined regex needs weighing — every outgoing text runs through it.
 */
const MAX_SECRETS = 1024;
/**
 * Set preserves order: head = least recently used, tail = most recently
 * registered / refreshed
 */
const secretValues = new Set<string>();
/**
 * Lazily built combined regex; invalidated whenever the registry's
 * **contents** change (not on position refreshes)
 */
let secretRe: RegExp | undefined;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Forms to match besides the raw value (ones identical to the raw value are
 * dropped)
 */
function variantsOf(value: string): string[] {
  const out = new Set<string>([value]);
  out.add(JSON.stringify(value).slice(1, -1));
  try {
    out.add(encodeURIComponent(value));
  } catch {
    // A lone surrogate can't be encoded — then match the raw value only
  }
  return [...out];
}

/**
 * Registers one piece of credential material. Non-strings and too-short
 * values are ignored; already-registered ones are refreshed to the tail.
 * Returns the raw value **newly added** by this call (undefined if already
 * registered / ignored), so `forgetSecret` can "withdraw only what it added".
 *
 * **Never throws**: every call site is on a critical path like decryption or
 * binding, and a failed redaction registration must never break business
 * logic in turn.
 */
export function registerSecret(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length < MIN_SECRET_LEN) return;
  if (secretValues.has(value)) {
    secretValues.delete(value);
    secretValues.add(value);
    return;
  }
  if (secretValues.size >= MAX_SECRETS) {
    const oldest = secretValues.values().next();
    if (!oldest.done) secretValues.delete(oldest.value);
  }
  secretValues.add(value);
  secretRe = undefined;
  return value;
}

/**
 * Recursively registers every "credential-looking" field in an object (key
 * name criterion same as SENSITIVE_KEY_RE). Returns the values newly added.
 *
 * Used instead of having each call site enumerate fields: credential shapes
 * vary by exchange (OKX's three-piece set, Deribit's two-piece set, on-chain
 * wallets' privateKey), and per-site enumeration would sooner or later miss a
 * newly added one.
 */
export function registerSecretsIn(value: unknown, depth = 0): string[] {
  const added: string[] = [];
  if (depth > 4 || value === null || typeof value !== 'object') return added;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') {
      if (SENSITIVE_KEY_RE.test(k)) {
        const a = registerSecret(v);
        if (a !== undefined) added.push(a);
      }
    } else added.push(...registerSecretsIn(v, depth + 1));
  }
  return added;
}

/**
 * Withdraws a registration. Only for "scoped temporary registration": the
 * binding page's `/check` receives **not-yet-validated** user input, and
 * registering it permanently would let someone who enters `failed` as their
 * passphrase turn every log line in this process containing that word into
 * `***` (#681). That path registers during validation and on completion
 * withdraws only the entries it newly added (if validation passes and the
 * binding goes through, encryption registers them again).
 */
export function forgetSecret(value: string): void {
  if (secretValues.delete(value)) secretRe = undefined;
}

/** Test-only: clears the registry */
export function forgetSecrets(): void {
  secretValues.clear();
  secretRe = undefined;
}

/**
 * Whether the registry is non-empty. Lets the console hook decide whether to
 * format object arguments (zero cost when empty)
 */
export function hasRegisteredSecrets(): boolean {
  return secretValues.size > 0;
}

/**
 * Replaces registered credential material (including encoded variants) found
 * in the text. Zero cost when nothing is registered
 */
export function scrubSecrets(text: string): string {
  if (secretValues.size === 0) return text;
  if (!secretRe) {
    // Longest first: JS alternation is leftmost-first, so a shorter string
    // ahead of a longer one would cut it in two and leave a plaintext tail
    const alts = [...new Set([...secretValues].flatMap(variantsOf))]
      .sort((a, b) => b.length - a.length)
      .map(escapeRe);
    secretRe = new RegExp(alts.join('|'), 'g');
  }
  return text.replace(secretRe, '***');
}

/**
 * Masks long token-shaped substrings; short strings (error codes, field
 * names, etc.) are kept. Exact-value scrubbing runs first (see scrubSecrets):
 * that layer knows "credentials this process has seen" and isn't bound by the
 * 24-char threshold.
 */
export function scrubTokens(raw: string): string {
  const text = scrubSecrets(raw)
    .replace(HOKO_API_KEY_RE, '***')
    .replace(HOKO_OAUTH_TOKEN_RE, '***');
  // The exemption looks only at the body: matching a "long field name +
  // equals sign" like `some_very_long_snake_name=` as a whole, the equals
  // sign would fail the identifier shape and the field name would get
  // swallowed yet again
  return text.replace(
    TOKEN_RE,
    (match, body: string, pad: string, offset: number) => {
      if (isOwnIdentifier(body)) return match;
      if (isSafeFieldValue(text, offset, body, pad)) return match;
      return '***';
    },
  );
}

/**
 * Recursive redaction of structured log meta: values under sensitive key
 * names are replaced with '***' outright, other string values go through
 * scrubTokens; arrays/nested objects recurse. Depth limit guards against
 * circular references.
 */
export function scrubMeta(meta: unknown, depth = 0): unknown {
  if (depth > 6) return '[depth-limit]';
  if (typeof meta === 'string') return scrubTokens(meta);
  if (Array.isArray(meta)) return meta.map((v) => scrubMeta(v, depth + 1));
  if (meta !== null && typeof meta === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(meta)) {
      // Sensitive key names take precedence: the allowlist must get no chance
      // to rescue them
      if (SENSITIVE_KEY_RE.test(k)) out[k] = '***';
      else if (isSafeProperty(k, v)) out[k] = v;
      else out[k] = scrubMeta(v, depth + 1);
    }
    return out;
  }
  return meta;
}
