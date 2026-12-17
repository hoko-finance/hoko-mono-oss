import { schema } from '@hoko/db';
import {
  AuthError,
  type ExchangeCredentials,
  getAdapter,
  type Logger,
  NetworkError,
  PermissionError,
  type PrivateTradingClient,
  RateLimitError,
  UnsupportedError,
} from '@hoko/exchange-adapters';
import { endAccountPositionRounds } from '@hoko/notifications';
import {
  type AccountEquity,
  type ApiKeyCheckResult,
  accountLimitInfo,
  accountLimits,
  apiKeyCheckResult,
  type BindExchangeAccountRequest,
  bindExchangeAccountRequest,
  type EquityErrorCode,
  type ExchangeAccount,
  type ExchangeId,
  exchangeAccount,
  hasBlockedPermissions,
  isIpRejection,
  MULTI_ACCOUNTS_PER_EXCHANGE,
  missingEgressIps,
  portfolioSummary,
  positionsSummary,
  reasonDetail,
  updateExchangeAccountRequest,
} from '@hoko/schemas';
import {
  forgetSecret,
  registerSecretsIn,
  scrubMeta,
  scrubTokens,
} from '@hoko/telemetry';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  bindRefusal,
  bindRefusalLocked,
  boundAccountValues,
  collectUserSignals,
  enrichBindCheck,
  enrichRefreshedCheck,
  onAccountBoundLocked,
  refreshedAccountValues,
} from '../cloud-hooks';
import { countBoundAccounts, lockUserBinding } from '../lib/account-bind-guard';
import { noteSyncFailure, noteSyncSuccess } from '../lib/account-fault-hooks';
import { writeBoundAccount } from '../lib/account-row-write';
import {
  dropAccountMirrors,
  reconcileBeforeCredentialLoss,
  unboundCredentialValues,
} from '../lib/account-teardown';
import { authFailureCode } from '../lib/auth-failure';
import { decryptCredentials } from '../lib/crypto';
import { db } from '../lib/db';
import { configuredEgressIps, getEgressIps } from '../lib/egress';
import { env } from '../lib/env';
import { resetPositionHistorySync } from '../lib/exchange-position-history';
import { OPEN_STATUSES } from '../lib/option-order';
import {
  listLocalPositions,
  syncAllIfStale,
  toAccountPositions,
} from '../lib/portfolio-positions';
import { accountLimitHit, planAddsRow, planRebind } from '../lib/rebind-plan';
import { canBindSimulated } from '../lib/simulated-access';
import {
  cachedTransfers,
  computeTodayPnl,
  loadTodayBaseline,
  type TransfersOutcome,
  transfersNetUsd,
} from '../lib/today-pnl';
import { inAccountContext } from '../lib/user-identity';
import { accountDeletedException, ensureUser } from '../lib/users';
import { type AuthEnv, requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';

const {
  exchangeAccounts,
  users,
  orders,
  fills,
  optionPositions,
  optionSettlements,
  fundingPayments,
  exchangePositionHistory,
  conditionalOrders,
  perpPositions,
  perpPlanOrders,
  perpPlanOrderRequests,
  perpTpslAmendments,
  perpTpslLegSightings,
  positionLots,
  positionLotCloses,
} = schema;

const errorBody = z.object({
  error: z.enum([
    'passphrase_required',
    'exchange_not_supported',
    'invalid_credentials',
    'withdraw_permission',
    'ip_whitelist_incomplete',
    'classic_account_unsupported',
    'exchange_unavailable',
    'pending_activity',
    'clear_confirm_required',
    'live_to_sim_forbidden',
    'master_key_required',
    'simulated_not_allowed',
    'master_account_taken',
    'account_limit',
    'account_id_unavailable',
    'read_permission_required',
    'concurrent_bind',
    'not_found',
  ]),
  check: apiKeyCheckResult.optional(),
  /** On account_limit: which tier was hit and what the cap is (#831) */
  limit: accountLimitInfo.optional(),
});

/**
 * Server-side internal error (typically: the account credential ciphertext
 * can't be decrypted with the current master key). Externally only a generic
 * internal_error is returned; locating info such as account/exchange goes to
 * server logs only.
 */
const internalErrorResponse = {
  description: '服务端内部错误（如账户凭证解密失败），定位信息见服务端日志',
  content: {
    'application/json': {
      schema: z.object({ error: z.literal('internal_error') }),
    },
  },
};

const listRoute = createRoute({
  method: 'get',
  path: '/',
  responses: {
    200: {
      description: '已绑定的交易所账户（资产、仓位、连接状态入口）',
      content: { 'application/json': { schema: z.array(exchangeAccount) } },
    },
  },
});

const portfolioRoute = createRoute({
  method: 'get',
  path: '/portfolio',
  responses: {
    200: {
      description:
        '已绑定账户的资产汇总（逐账户拉交易所权益，失败的账户 equityUsd 缺省）',
      content: { 'application/json': { schema: portfolioSummary } },
    },
    500: internalErrorResponse,
  },
});

const positionsRoute = createRoute({
  method: 'get',
  path: '/positions',
  responses: {
    200: {
      description:
        '已绑定账户的持仓汇总（逐账户拉交易所在仓合约，失败的账户 positions 为空并带 error）',
      content: { 'application/json': { schema: positionsSummary } },
    },
    500: internalErrorResponse,
  },
});

/**
 * Which capabilities this user "can use" on the binding page. Currently just
 * one: whether simulated (demo trading) Keys can be bound.
 *
 * Why an endpoint rather than compiling the allowlist into the frontend: the
 * list is two real email addresses, and shipping it in the build artifact
 * means publishing it. The frontend gets only the verdict (true/false); the
 * criterion stays in one place on the server (lib/simulated-access.ts), and
 * the bind and check write endpoints use the same function, so there is no
 * "UI allows it, submit gets rejected" gap.
 */
const capabilitiesRoute = createRoute({
  method: 'get',
  path: '/capabilities',
  responses: {
    200: {
      description:
        '当前用户的绑定能力：模拟盘是否开放；绑定条数上限（环境变量可调，#832）',
      content: {
        'application/json': {
          schema: z.object({ simulated: z.boolean(), limits: accountLimits }),
        },
      },
    },
  },
});

const checkRoute = createRoute({
  method: 'post',
  path: '/check',
  request: {
    body: {
      content: { 'application/json': { schema: bindExchangeAccountRequest } },
    },
  },
  responses: {
    200: {
      description: '凭证权限检测结果（不落库；绑定向导失焦自动检测用）',
      content: { 'application/json': { schema: apiKeyCheckResult } },
    },
    403: {
      description: '模拟盘未对该账号开放（simulated_not_allowed）',
      content: { 'application/json': { schema: errorBody } },
    },
    422: {
      description: '请求不完整（如 OKX/Bitget 缺 passphrase）',
      content: { 'application/json': { schema: errorBody } },
    },
    501: {
      description: '该交易所私有接口尚未接入',
      content: { 'application/json': { schema: errorBody } },
    },
    502: {
      description: '交易所不可达',
      content: { 'application/json': { schema: errorBody } },
    },
  },
});

const bindRoute = createRoute({
  method: 'post',
  path: '/',
  request: {
    body: {
      content: { 'application/json': { schema: bindExchangeAccountRequest } },
    },
  },
  responses: {
    200: {
      description: '绑定成功，返回权限检测结果',
      content: { 'application/json': { schema: exchangeAccount } },
    },
    409: {
      description:
        '重绑冲突：换绑其他账户但旧账户仍有在途委托/持仓（pending_activity），' +
        '模拟盘 → 实盘切换未带用户确认（clear_confirm_required），' +
        '已绑实盘的交易所试图改绑模拟盘（live_to_sim_forbidden，须先解绑），' +
        '或母账户当前被其他用户绑着（master_account_taken，#820），' +
        '或绑定条数已达上限（account_limit，limit 说明是每交易所还是合计，#831），' +
        '或同一用户并发绑定撞车（concurrent_bind，单 Key 模式下，重试即可）',
      content: { 'application/json': { schema: errorBody } },
    },
    403: {
      description:
        '模拟盘未对该账号开放（simulated_not_allowed）：模拟盘仅供内部账号联调，' +
        '对外只开放实盘 Key 绑定',
      content: { 'application/json': { schema: errorBody } },
    },
    422: {
      description:
        '权限检测未通过（Key 无效，或具备提现权限 → block 绑定，PRD P0），' +
        '或 Key 已配 IP 白名单却漏了我方出口 IP（ip_whitelist_incomplete），' +
        '或实盘凭证在无主密钥环境被拒绝落库（master_key_required，审计 M-4），' +
        '或交易所没回账户 uid（account_id_unavailable：账户按 uid 去重，取不到无法判定是不是同一个账户，#831；' +
        'Key 没有读取权限时取不到 uid，回 read_permission_required）',
      content: { 'application/json': { schema: errorBody } },
    },
    501: {
      description: '该交易所私有接口尚未接入',
      content: { 'application/json': { schema: errorBody } },
    },
    502: {
      description:
        '交易所不可达（含审计 L8：重绑守卫因限流/网络/超时判不出旧账户有无在途数据，' +
        '按不可判定拒绝换绑，稍后重试）',
      content: { 'application/json': { schema: errorBody } },
    },
  },
});

/**
 * Rename an account's display name (#831): once one exchange has several
 * bound accounts, the trading page's account dropdown relies on it to tell
 * "which is which" — the masked Key shows only the first 5 chars, which users
 * can't remember. Renames only; never touches credentials.
 */
const updateRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  request: {
    params: z.object({ id: z.uuid() }),
    body: {
      content: {
        'application/json': { schema: updateExchangeAccountRequest },
      },
    },
  },
  responses: {
    200: {
      description: '已更新，返回更新后的账户',
      content: { 'application/json': { schema: exchangeAccount } },
    },
    404: {
      description: '账户不存在、不属于当前用户，或已解绑',
      content: { 'application/json': { schema: errorBody } },
    },
  },
});

const unbindRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  // id is validated with z.uuid() (audit L-4): the old hand-written route sent
  // the raw string straight into a uuid cast, so a non-uuid threw in Postgres
  // and became an uncaught 500; now a 400, same as templates' idParam
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: {
      description: '一键解绑：立即销毁密文（应急机制），保留行用于审计',
      content: {
        'application/json': { schema: z.object({ ok: z.boolean() }) },
      },
    },
    404: {
      description: '账户不存在或不属于当前用户',
      content: { 'application/json': { schema: errorBody } },
    },
  },
});

/**
 * Inventory of in-flight data for the unbind confirmation dialog: unbinding has
 * no guard (it's the emergency mechanism and must always go through), so the
 * consequences can only be spelled out before the button is pressed — how many
 * resting orders and positions will be left unmanaged after unbinding.
 * When it can't be determined, return 502 and the frontend falls back to a
 * generic warning without numbers; it must not pretend there are "none".
 */
const pendingActivityRoute = createRoute({
  method: 'get',
  path: '/{id}/pending-activity',
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: {
      description:
        '该账户在交易所侧的在途数据（未成交委托数 / 持仓数），供解绑确认弹窗点名',
      content: {
        'application/json': {
          schema: z.object({
            openOrders: z.number().int(),
            positions: z.number().int(),
          }),
        },
      },
    },
    404: {
      description: '账户不存在、不属于当前用户，或已解绑（无凭证可查）',
      content: { 'application/json': { schema: errorBody } },
    },
    502: {
      description:
        '判不出在途数据（限流/网络/超时/Key 失效/该交易所暂不支持读取委托）',
      content: { 'application/json': { schema: errorBody } },
    },
  },
});

/** Builds the per-exchange credentials union; unsupported exchanges → null */
function toCredentials(
  req: BindExchangeAccountRequest,
): ExchangeCredentials | null {
  switch (req.exchange) {
    case 'okx':
    case 'bitget':
      if (!req.passphrase) return null;
      return {
        exchange: req.exchange,
        apiKey: req.apiKey,
        apiSecret: req.apiSecret,
        passphrase: req.passphrase,
        simulated: req.simulated ?? false,
      };
    case 'binance':
    case 'bybit':
    case 'deribit':
      return {
        exchange: req.exchange,
        apiKey: req.apiKey,
        apiSecret: req.apiSecret,
        simulated: req.simulated ?? false,
      };
    default:
      return null; // hyperliquid: wallet-signature binding, implemented separately
  }
}

/**
 * On a whitelist rejection, set ipRejected and attach the server's measured
 * egress IPs so the user can paste them straight into the whitelist.
 * The only criterion is isIpRejection (Deribit needs reason.detail; a code
 * table lookup alone can't recognize it — before Issue #407 only the two
 * OKX/Bitget codes were here); the frontend branches on ipRejected and does
 * not look up the table itself.
 */
async function withEgressHint(
  exchange: ExchangeId,
  check: ApiKeyCheckResult,
): Promise<ApiKeyCheckResult> {
  if (
    check.valid ||
    !check.reason ||
    !isIpRejection(exchange, check.reason.code, check.reason.detail)
  ) {
    return check;
  }
  const egressIps = await getEgressIps().catch(() => []);
  return {
    ...check,
    reason: {
      ...check.reason,
      ipRejected: true,
      ...(egressIps.length ? { egressIps } : {}),
    },
  };
}

/**
 * Server-side diagnostic log for verification failures. The frontend only
 * ever gets the vague exchange_unavailable code; the real cause (network
 * down / rate limited / non-auth business code) can only be located from this
 * log line. Exchange messages may echo Key material (e.g. OKX 50110's text),
 * so each secret is erased before logging.
 */
function logVerifyFailure(
  exchange: ExchangeId,
  credentials: ExchangeCredentials,
  err: unknown,
): void {
  const secrets =
    'apiKey' in credentials
      ? [
          credentials.apiKey,
          credentials.apiSecret,
          'passphrase' in credentials ? credentials.passphrase : '',
        ]
      : [credentials.walletAddress, credentials.privateKey];
  let text = reasonText(err);
  for (const secret of secrets)
    if (secret) text = text.replaceAll(secret, '***');
  // Pattern-based scrub after the exact replacement (audit L-5): a fallback
  // mask for Key material echoed in encoded variants or truncated
  console.warn(
    `[bind] verify failed exchange=${exchange} error=${err instanceof Error ? err.name : typeof err}: ${scrubTokens(text)}`,
  );
}

/**
 * Injected into the bind path only: lets the adapter emit account metadata
 * (e.g. Bitget's account mode and permission codes) for troubleshooting
 * per-exchange differences. The polling path (fetchAccountEquity)
 * deliberately doesn't inject it — printing the same content every round is
 * noise. Adapters must never write key material into it by contract; meta
 * still goes through scrubMeta before logging as a programmatic fallback
 * (audit L-5): sensitive key names are masked whole, string values are
 * pattern-scrubbed.
 */
const fmtMeta = (meta: unknown): string =>
  meta ? JSON.stringify(scrubMeta(meta)) : '';
const bindLogger: Logger = {
  debug: () => {},
  info: (msg, meta) => console.log(`[bind] ${msg} ${fmtMeta(meta)}`),
  warn: (msg, meta) => console.warn(`[bind] ${msg} ${fmtMeta(meta)}`),
  error: (msg, meta) => console.error(`[bind] ${msg} ${fmtMeta(meta)}`),
};

type VerifyResult =
  | { ok: true; check: ApiKeyCheckResult }
  | {
      ok: false;
      status: 422 | 501 | 502;
      error: z.infer<typeof errorBody>['error'];
    };

/**
 * Calls the adapter to verify credentials. Plaintext credentials exist only
 * in this request's memory.
 *
 * During verification this credential is **temporarily** registered in the
 * redaction table (#681): previously it was registered only when
 * verification passed and it was encrypted to the DB, so `/check` and failed
 * binds were never registered at all — yet automatic reporting of adapter
 * construction errors and bindLogger were still running during that window,
 * and a short passphrase can only be caught by exact erasure.
 *
 * Why temporary: what arrives here is **not yet verified** user input. If
 * registered permanently, someone could set the passphrase to `failed` and
 * turn every log line in this process containing that word into `***`. So on
 * exit only the entries **newly added** by this call are withdrawn; a
 * credential that actually gets bound is registered again when encrypted to
 * the DB (crypto.ts). Cost: if a concurrent request happened to register the
 * same value, it gets withdrawn here too until its next decrypt registers it
 * again — same-value concurrency is very rare and only affects erasure for
 * those few seconds.
 */
/**
 * Exported only for tests (exchange-accounts.test.ts); in the product path
 * only the two routes below call it
 */
export async function verify(
  req: BindExchangeAccountRequest,
): Promise<VerifyResult> {
  const credentials = toCredentials(req);
  if (!credentials) {
    return req.exchange === 'okx' || req.exchange === 'bitget'
      ? { ok: false, status: 422, error: 'passphrase_required' }
      : { ok: false, status: 501, error: 'exchange_not_supported' };
  }
  const scoped = registerSecretsIn(credentials);
  try {
    return await verifyWith(req, credentials);
  } finally {
    for (const v of scoped) forgetSecret(v);
  }
}

async function verifyWith(
  req: BindExchangeAccountRequest,
  credentials: ExchangeCredentials,
): Promise<VerifyResult> {
  let client: PrivateTradingClient;
  try {
    client = getAdapter(req.exchange).createPrivateClient(credentials, {
      logger: bindLogger,
    });
  } catch {
    return { ok: false, status: 501, error: 'exchange_not_supported' };
  }

  try {
    // Edition hook (#899): the hosted edition enriches the check result here
    // (fail-open); the open-source edition returns it unchanged
    const check = await enrichBindCheck(req, await client.verifyCredentials());
    return { ok: true, check: await withEgressHint(req.exchange, check) };
  } catch (err) {
    if (err instanceof AuthError) {
      // Safety net: by contract the adapter returns valid=false for an
      // invalid Key rather than throwing
      return {
        ok: true,
        check: await withEgressHint(req.exchange, {
          valid: false,
          reason: {
            code: err.raw?.code,
            message: err.raw?.message,
            detail: reasonDetail(err.raw?.reason),
          },
          permissions: { read: false, trade: false, withdraw: false },
          ipWhitelisted: 'unknown',
        }),
      };
    }
    if (err instanceof NetworkError || err instanceof RateLimitError) {
      logVerifyFailure(req.exchange, credentials, err);
      return { ok: false, status: 502, error: 'exchange_unavailable' };
    }
    // Unimplemented exchanges (e.g. Deribit private client TODO) and all
    // other unknown errors
    if (err instanceof Error && err.message.startsWith('TODO')) {
      return { ok: false, status: 501, error: 'exchange_not_supported' };
    }
    logVerifyFailure(req.exchange, credentials, err);
    return { ok: false, status: 502, error: 'exchange_unavailable' };
  } finally {
    await client?.close().catch(() => {});
  }
}

/**
 * The account credential ciphertext can't be decrypted with the current
 * master key (master key rotation / mismatch / corrupted ciphertext).
 * This is a server fault, not an invalid user Key: the aggregate endpoint
 * reports 500 + a generic code as a whole, rather than per-account
 * invalid_key (which would send the user off to rebind for nothing).
 */
class CredentialsUnreadableError extends Error {
  constructor(accountId: string, exchange: string, cause: unknown) {
    super(
      `credentials undecryptable account=${accountId} exchange=${exchange}: ${reasonText(cause)}`,
    );
    this.name = 'CredentialsUnreadableError';
  }
}

/**
 * Timeout fallback for fetching exchange equity: one hung account doesn't
 * drag down the whole card.
 * Audit L25: if the timeout only rejects without cancelling the underlying
 * fetch, the request keeps running in the background until it ends naturally
 * (wasting connections and concurrency quota). When a controller is passed,
 * abort first, then reject; adapters already pass the signal through to
 * fetch, and AbortError is normalized to NetworkError.
 */
function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  controller?: AbortController,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      controller?.abort();
      reject(new Error(`timeout after ${ms}ms`));
    }, ms);
    p.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Classifies a fetch error into a code the UI can turn into "what to do
 * next". Coarse categories only: raw exchange messages may echo the API Key
 * (e.g. OKX 50110's text) and must not reach the frontend.
 */
function classifyEquityError(reason: unknown): EquityErrorCode {
  // An IP rejection is also an AuthError but the Key is fine; split by
  // authFailureCode (Issue #407)
  if (reason instanceof AuthError) return authFailureCode(reason);
  if (reason instanceof Error && reason.message.startsWith('TODO'))
    return 'unsupported';
  // NetworkError / RateLimitError / timeout / exchange 5xx: mostly
  // transient; the next polling round may self-heal
  return 'unavailable';
}

/**
 * Fetches one bound account's total USD equity; not integrated / unreachable
 * / timed out → equityUsd omitted with equityError set.
 * Also re-checks permissions (verifyCredentials) and writes back last_check
 * when the result is valid and changed, closing the drift window between the
 * "snapshot at bind time" and the exchange's actual permissions.
 */
/**
 * Single-account equity (live exchange call). **Exported** for the daily
 * equity snapshot task (lib/equity-snapshots.ts) — that path needs exactly
 * this definition: the same failure classification, the same 8s timeout,
 * and the same rule of writing back the permission snapshot only on a valid
 * result. Copy it out and sooner or later the "dashboard total assets" and
 * the "equity curve baseline" stop matching.
 */
export function fetchAccountEquity(
  row: typeof exchangeAccounts.$inferSelect,
): Promise<AccountEquity> {
  return fetchAccountEquityDetail(row).then((d) => d.equity);
}

/**
 * Equity + (on demand) transfer records from the same moment. portfolio uses
 * it to compute today's PnL (#230)
 */
interface AccountEquityDetail {
  equity: AccountEquity;
  /** Omitted when transfers weren't requested */
  transfers?: TransfersOutcome;
}

function fetchAccountEquityDetail(
  row: typeof exchangeAccounts.$inferSelect,
  opts: {
    /**
     * Given when transfer records should be fetched alongside: snapshot time
     * and currencies with a balance at the daily cutoff (see
     * getAccountTransfers)
     */
    transfers?: { since: number; currencies?: readonly string[] };
  } = {},
): Promise<AccountEquityDetail> {
  // Per-account reporting context (Issue #411): the equity summary runs
  // accounts concurrently, each opening its own nested context
  return inAccountContext(row, () => fetchAccountEquityInner(row, opts));
}

async function fetchAccountEquityInner(
  row: typeof exchangeAccounts.$inferSelect,
  opts: { transfers?: { since: number; currencies?: readonly string[] } },
): Promise<AccountEquityDetail> {
  let check = row.lastCheck;
  let transfers: TransfersOutcome | undefined;
  let equityUsd: string | undefined;
  let coinBalances: AccountEquity['coinBalances'];
  let balances: AccountEquity['balances'];
  let equityError: EquityErrorCode | undefined;

  const result = (): AccountEquityDetail => ({
    equity: {
      accountId: row.id,
      exchange: row.exchange,
      simulated: row.simulated,
      apiKeyMasked: row.apiKeyMasked ?? undefined,
      ...(check ? { readOnly: !check.permissions.trade } : {}),
      ...(equityUsd !== undefined ? { equityUsd } : {}),
      ...(coinBalances ? { coinBalances } : {}),
      ...(balances ? { balances } : {}),
      ...(equityError ? { equityError } : {}),
    },
    // Requested but never reached (threw after decrypt, before getting a
    // client): record failed truthfully
    ...(opts.transfers
      ? { transfers: transfers ?? { status: 'unknown', reason: 'failed' } }
      : {}),
  });

  let credentials: ExchangeCredentials;
  try {
    credentials = decryptCredentials<ExchangeCredentials>(row);
  } catch (err) {
    console.error(
      `[portfolio] credentials undecryptable account=${row.id} exchange=${row.exchange}: ${reasonText(err)}`,
    );
    throw new CredentialsUnreadableError(row.id, row.exchange, err);
  }

  // Audit L25: cancel the underlying fetch along with the timeout so hung
  // requests don't hold connections in the background
  const controller = new AbortController();
  let client: PrivateTradingClient | undefined;
  try {
    client = getAdapter(row.exchange).createPrivateClient(credentials, {
      signal: controller.signal,
    });
    const want = opts.transfers;
    const getTransfers = client.getAccountTransfers?.bind(client);
    const [balancesRes, checkRes, transfersRes] = await Promise.allSettled([
      withTimeout(client.getBalances(), 8_000, controller),
      withTimeout(client.verifyCredentials(), 8_000, controller),
      /**
       * Fetched at the **same moment** as balances (reason in the header of
       * lib/today-pnl.ts). The timeout **doesn't get the controller**: it's
       * shared with balances, and slow transfers shouldn't kill the balances
       * call too — this one is aborted in the finally below, so it won't
       * linger in the background.
       */
      want && getTransfers
        ? withTimeout(
            cachedTransfers(row.id, want.since, () =>
              getTransfers({
                since: want.since,
                ...(want.currencies ? { currencies: want.currencies } : {}),
              }),
            ),
            8_000,
          )
        : Promise.resolve(undefined),
    ]);

    if (want) {
      if (!getTransfers) {
        transfers = { status: 'unknown', reason: 'unsupported' };
      } else if (
        transfersRes.status === 'fulfilled' &&
        transfersRes.value &&
        balancesRes.status === 'fulfilled'
      ) {
        transfers = transfersNetUsd(transfersRes.value, balancesRes.value);
      } else {
        transfers = { status: 'unknown', reason: 'failed' };
        if (transfersRes.status === 'rejected') {
          console.warn(
            `[portfolio] transfers fetch failed account=${row.id} exchange=${row.exchange}: ${reasonText(transfersRes.reason)}`,
          );
        }
      }
    }

    if (balancesRes.status === 'fulfilled') {
      const equity = balancesRes.value.reduce(
        (sum, b) => sum + Number(b.usdValue ?? 0),
        0,
      );
      equityUsd = equity.toFixed(2);
      // Per-currency available balance (currencies > 0): used by the simple
      // order page's coin-margined budget check
      coinBalances = balancesRes.value
        .filter((b) => Number(b.available) > 0)
        .map((b) => ({ currency: b.currency, available: b.available }));
      // Asset page detail: filter by total (a coin fully locked by resting
      // orders has available 0 but is still the user's money)
      balances = balancesRes.value.filter((b) => Number(b.total) > 0);
      // Private API reachable = auth recovered (#416): end the fault period so
      // the next automatic sync resumes immediately without waiting for the
      // backoff window — after adding the whitelist, a dashboard refresh is
      // enough
      noteSyncSuccess(row);
    } else {
      // During dashboard polling the user is present (the banner shows in
      // place), so only record, don't notify
      noteSyncFailure(row.id, balancesRes.reason, false);
      // Records the cause only, never any key material
      equityError = classifyEquityError(balancesRes.reason);
      console.warn(
        `[portfolio] equity fetch failed account=${row.id} exchange=${row.exchange} reason=${equityError}: ${reasonText(balancesRes.reason)}`,
      );
    }

    // Trust and write back only a valid result: valid=false may be transient
    // (e.g. an egress IP change triggering a whitelist rejection) and must
    // not overwrite the valid snapshot from bind time
    if (checkRes.status === 'fulfilled' && checkRes.value.valid) {
      // Same reading as the bind check (#1380 review): written back raw, the
      // first refresh undid the bind-time attribution in last_check (what
      // the account page reads) while the column kept it
      const fresh = enrichRefreshedCheck(
        row.exchange,
        checkRes.value,
        // Rows bound before the column existed have it only in last_check
        row.brokerAffiliation ?? row.lastCheck?.brokerAffiliation ?? null,
      );
      // Refresh basis, like refreshedAccountValues: 'unknown' is "the Key
      // can't tell", never a reason to erase a known attribution
      const affiliation =
        fresh.brokerAffiliation && fresh.brokerAffiliation !== 'unknown'
          ? fresh.brokerAffiliation
          : undefined;
      if (
        JSON.stringify(fresh) !== JSON.stringify(check) ||
        (affiliation !== undefined && affiliation !== row.brokerAffiliation)
      ) {
        await db
          .update(exchangeAccounts)
          .set({
            lastCheck: fresh,
            ipWhitelisted:
              fresh.ipWhitelisted === 'unknown' ? null : fresh.ipWhitelisted,
            // Written at bind only, until #1380 review: rows bound before a
            // change in how attribution is read (#1373) kept the old value
            // until a rebind
            ...(affiliation !== undefined
              ? { brokerAffiliation: affiliation }
              : {}),
            // Commercial columns via the seam (#899): legacy rows (bound
            // before #820) get the master account uid backfilled here
            // without a rebind; when unavailable, don't overwrite — a
            // transiently missing field shouldn't erase a known value
            ...refreshedAccountValues(fresh),
          })
          .where(eq(exchangeAccounts.id, row.id));
        console.log(
          `[portfolio] permissions refreshed account=${row.id} exchange=${row.exchange} trade=${fresh.permissions.trade}`,
        );
      }
      check = fresh;
    }
  } catch (err) {
    equityError = classifyEquityError(err);
    console.warn(
      `[portfolio] equity fetch failed account=${row.id} exchange=${row.exchange} reason=${equityError}: ${reasonText(err)}`,
    );
  } finally {
    // Audit L25: fallback cancel of every request still in flight
    // (including one that hasn't timed out but nobody awaits anymore)
    controller.abort();
    await client?.close().catch(() => {});
  }
  return result();
}

function reasonText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * Display mask: first 5 chars + 5 asterisks, fixed length 10 (fixed so the
 * real Key length isn't leaked)
 */
function maskApiKey(apiKey: string): string {
  return `${apiKey.slice(0, 5)}${'*'.repeat(5)}`;
}

function toApiShape(
  row: typeof exchangeAccounts.$inferSelect,
): ExchangeAccount {
  return {
    id: row.id,
    exchange: row.exchange,
    label: row.label ?? undefined,
    status: row.status,
    simulated: row.simulated,
    apiKeyMasked: row.apiKeyMasked ?? undefined,
    check: row.lastCheck ?? undefined,
    ...(row.authFaultCode && row.authFaultSince
      ? {
          authFault: {
            code: row.authFaultCode,
            since: row.authFaultSince.getTime(),
          },
        }
      : {}),
  };
}

/**
 * Finds the existing row a rebind should overwrite (inserts a new one if
 * none).
 * Multi-account mode (MULTI_ACCOUNTS_PER_EXCHANGE=true, #831): match on the
 * account uid returned by the exchange **and environment** — rebinding the
 * same account (uid + demo/live) for the same user and exchange → overwrite
 * with the new Key; a different uid (or the same uid in the other
 * environment: OKX demo and live can share a uid but are two data domains)
 * → insert. Prefer the in-use row; failing that, revive the most recent
 * unbound row for the same account (so history and sync cursors carry on).
 * Single-Key mode (current default): only one binding per exchange,
 * overwritten regardless of uid — prefer the in-use row, else revive the
 * most recent unbound row (keeps audit history, no piling up duplicates).
 */
async function findRebindTarget(
  conn: Pick<typeof db, 'query'>,
  userId: string,
  exchange: ExchangeId,
  accountRef: string,
  simulated: boolean,
): Promise<typeof exchangeAccounts.$inferSelect | undefined> {
  if (MULTI_ACCOUNTS_PER_EXCHANGE) {
    const sameAccount = and(
      eq(exchangeAccounts.userId, userId),
      eq(exchangeAccounts.exchange, exchange),
      eq(exchangeAccounts.exchangeAccountRef, accountRef),
      eq(exchangeAccounts.simulated, simulated),
    );
    return (
      (await conn.query.exchangeAccounts.findFirst({
        where: and(sameAccount, ne(exchangeAccounts.status, 'unbound')),
      })) ??
      conn.query.exchangeAccounts.findFirst({
        where: sameAccount,
        orderBy: (t, { desc }) => desc(t.createdAt),
      })
    );
  }
  const byExchange = and(
    eq(exchangeAccounts.userId, userId),
    eq(exchangeAccounts.exchange, exchange),
  );
  return (
    (await conn.query.exchangeAccounts.findFirst({
      where: and(byExchange, ne(exchangeAccounts.status, 'unbound')),
      orderBy: (t, { desc }) => desc(t.createdAt),
    })) ??
    conn.query.exchangeAccounts.findFirst({
      where: byExchange,
      orderBy: (t, { desc }) => desc(t.createdAt),
    })
  );
}

/**
 * In-flight data inventory result: only 'counted' carries numbers; the
 * other two states mean the same as in hasPendingActivity.
 */
type PendingActivity =
  | { verdict: 'counted'; openOrders: number; positions: number }
  | { verdict: 'no' | 'unknown' };

/**
 * Statuses in the platform-side in-flight conditional orders (engine's work
 * queue conditional_orders) that will still act. pending/active are entry /
 * tp / sl / timed_close still being monitored; triggered is being executed
 * on our behalf — all three mean engine will later send real orders **with
 * this account**.
 */
const LOCAL_PENDING_CONDITIONAL_STATUSES = [
  'pending',
  'active',
  'triggered',
] as const;

/**
 * Number of platform-side conditional orders under this account that will
 * still act (cross-cutting audit §5).
 *
 * The exchange inventory can't see them: before triggering, entry /
 * timed_close have **no order at all** on the exchange; they live only in
 * the local conditional_orders queue. After a rebind, when price is hit,
 * engine places the entry order with the **new account's** credentials —
 * hitting an account entirely different from the one the user confirmed. So
 * they count as "in-flight data" just like exchange-side resting orders. The
 * local DB query is not fail-open: if it can't be read, let the error throw
 * (500); this isn't the "exchange state can't be determined" case that needs
 * tri-state semantics.
 */
async function countLocalPendingConditionalOrders(
  exchangeAccountId: string,
): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(conditionalOrders)
    .where(
      and(
        eq(conditionalOrders.exchangeAccountId, exchangeAccountId),
        inArray(conditionalOrders.status, [
          ...LOCAL_PENDING_CONDITIONAL_STATUSES,
        ]),
      ),
    );
  return row?.n ?? 0;
}

/**
 * Inventories the account's in-flight data on the exchange (all-market
 * unfilled orders + positions + in-flight plan/conditional orders), and folds
 * **platform-side** pending conditional orders into the order count (the
 * exchange can't see them; see countLocalPendingConditionalOrders).
 * Two callers: the rebind guard only cares whether there is any (see
 * hasPendingActivity); the unbind confirmation dialog reads the numbers out
 * to the user.
 *
 * Audit L8: tri-state rather than boolean — fail-open with 'no' only for
 * scenarios that **won't self-heal**: "old Key invalid / insufficient
 * permission / adapter not integrated / ciphertext undecryptable" (the user
 * couldn't manage the old data anyway, and blocking would deadlock the
 * rebind). Transient errors such as rate limits / network / timeouts /
 * upstream 5xx can't tell whether in-flight data exists, so return 'unknown'
 * and let the caller handle it (rebind rejects with 502
 * exchange_unavailable; the unbind dialog falls back to a generic warning
 * without numbers), so the user retries later.
 */
async function countPendingActivity(
  row: typeof exchangeAccounts.$inferSelect,
): Promise<PendingActivity> {
  let credentials: ExchangeCredentials;
  try {
    credentials = decryptCredentials<ExchangeCredentials>(row);
  } catch (err) {
    console.warn(
      `[bind] pending-activity skipped (credentials unreadable) account=${row.id}: ${reasonText(err)}`,
    );
    return { verdict: 'no' };
  }
  // Audit L25: on timeout the underlying fetch must be cancelled too, or the
  // request runs to completion in the background before releasing the
  // connection
  const controller = new AbortController();
  let client: PrivateTradingClient | undefined;
  try {
    const c = getAdapter(row.exchange).createPrivateClient(credentials, {
      signal: controller.signal,
    });
    client = c;
    const [ordersRes, positionsRes, conditionalRes] = await Promise.all([
      // All-market basis (audit M10 closure): no instType — OKX returns
      // SWAP+OPTION, Bitget goes through UTA perps, Deribit has only options.
      // Back when 'option' was hard-coded, an account with "a resting perp
      // limit order but no position" wasn't stopped from rebinding.
      withTimeout(c.getOpenOrders(), 8_000, controller),
      withTimeout(c.getPositions(), 8_000, controller),
      // Plan/conditional orders are in-flight data too: after a rebind they
      // likewise lose their management entry point entirely.
      // Caught separately rather than in the main Promise.all failure path:
      // Deribit's support is still a TODO (and a **synchronous throw**, so it
      // must be wrapped in then to land as a rejection); letting it sink the
      // whole inventory would also mark accounts "with orders and positions"
      // as unreadable. Error classification reuses the main path's: non-
      // self-healing (not integrated / no permission) counts as 0, transient
      // errors as unknown.
      withTimeout(
        Promise.resolve().then(() => c.getOpenConditionalOrders()),
        8_000,
        controller,
      ).then(
        (rows) => ({ ok: true as const, count: rows.length }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
    ]);
    let conditionalCount = 0;
    if (conditionalRes.ok) {
      conditionalCount = conditionalRes.count;
    } else {
      const verdict = classifyPendingActivityError(conditionalRes.err);
      console.warn(
        `[bind] pending-activity conditional orders ${verdict === 'no' ? 'skipped' : 'indecisive'} account=${row.id} exchange=${row.exchange}: ${reasonText(conditionalRes.err)}`,
      );
      // A transient error can't tell whether in-flight conditional orders
      // exist, so the whole inventory is unknown — "couldn't read" must not
      // pass as "none" and let the rebind through
      if (verdict === 'unknown') return { verdict: 'unknown' };
    }
    // Fold platform-side pending conditional orders into the order count.
    // Note a triggered row's placed order may also appear in the exchange's
    // in-flight list (slight double counting) — the dialog's numbers should
    // err high; guard semantics are unaffected
    const localConditionals = await countLocalPendingConditionalOrders(row.id);
    return {
      verdict: 'counted',
      // Conditional orders fold into the order count: for the "in-flight
      // data" question they're the same kind of thing (lost on rebind); the
      // output shape stays two numbers (the unbind dialog's contract)
      openOrders: ordersRes.length + conditionalCount + localConditionals,
      positions: positionsRes.length,
    };
  } catch (err) {
    const verdict = classifyPendingActivityError(err);
    console.warn(
      `[bind] pending-activity ${verdict === 'no' ? 'skipped' : 'indecisive'} (fetch failed) account=${row.id} exchange=${row.exchange}: ${reasonText(err)}`,
    );
    return { verdict };
  } finally {
    controller.abort();
    await client?.close().catch(() => {});
  }
}

/**
 * Rebind guard: does the old bound account still have in-flight orders
 * (options + perps, all markets, incl. plan/conditional orders) or
 * positions? After rebinding to another exchange account, the old account's
 * resting orders/positions lose their management entry point in the panel
 * entirely, so a rebind is refused while in-flight data exists.
 */
async function hasPendingActivity(
  row: typeof exchangeAccounts.$inferSelect,
): Promise<'yes' | 'no' | 'unknown'> {
  // Platform-side pending conditional orders are checked first and can
  // short-circuit (cross-cutting audit §5): they don't depend on whether the
  // old Key is valid — even if the exchange inventory fails open because the
  // Key is invalid, engine will still place the entry order with the new
  // account when price is hit. If there are any, that's that; no need to hit
  // the exchange.
  if ((await countLocalPendingConditionalOrders(row.id)) > 0) return 'yes';
  const activity = await countPendingActivity(row);
  if (activity.verdict !== 'counted') return activity.verdict;
  return activity.openOrders > 0 || activity.positions > 0 ? 'yes' : 'no';
}

/**
 * Audit L8: error classification for the rebind guard (same pattern as
 * classifyEquityError).
 * 'no' = definitely can't manage the old data, allow the rebind;
 * 'unknown' = can't tell, caller treats it as unreachable.
 */
function classifyPendingActivityError(err: unknown): 'no' | 'unknown' {
  // Key invalid / insufficient permission: the old account had no management
  // entry point on this platform anyway
  if (err instanceof AuthError || err instanceof PermissionError) return 'no';
  // Adapter doesn't implement the capability: UnsupportedError, or a
  // placeholder method throwing `TODO: …`.
  // All three exchanges implement getOpenOrders / getPositions (Bitget's was
  // wired up long ago, tested in #235); what still reaches the TODO path
  // right now is Deribit's getOpenConditionalOrders (see the separately
  // caught branch in countPendingActivity). A newly integrated exchange's
  // first version will likely have TODO placeholders too; this branch stays
  // for them.
  if (err instanceof UnsupportedError) return 'no';
  if (err instanceof Error && err.message.startsWith('TODO')) return 'no';
  // NetworkError / RateLimitError / ExchangeUnavailableError / withTimeout
  // timeout: mostly transient; in-flight data can't be determined right now
  // and must not pass as "none"
  return 'unknown';
}

/**
 * Type of the tx handle passed to the db.transaction callback (drizzle
 * doesn't export it; inferred from db)
 */
type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Demo ⇄ live rebind (user has confirmed): clear the account row's local
 * order history, conditional orders and position snapshots.
 * Both directions must be cleared (audit M9): in single-Key mode a rebind is
 * an in-place UPDATE of the same row, and orders/fills/option_positions/
 * conditional_orders all FK onto it — without clearing, demo data mixes into
 * live history, and in reverse real fills land in place under a
 * simulated=true account.
 *
 * Delete order follows FK dependencies: conditional_orders.source_order_id /
 * triggered_order_id reference orders.id without onDelete (audit M9 knock-on
 * defect: without deleting conditional orders first, the whole cleanup
 * transaction hits an FK violation and rolls back); the lot ledger
 * references fills.id and orders.id, and fills.order_id references
 * orders.id, hence conditional orders → lot closes → lots → fills → orders →
 * positions.
 * The three perp tables (perp_positions / perp_plan_orders /
 * perp_plan_order_requests) don't reference each other or orders, so they
 * don't take part in the ordering.
 *
 * The cleanup must cover **every kind of local data hanging off this account
 * row** (perp audit H-2: the three perp tables added in 0018 were once
 * missed):
 * - Two mirror snapshots (perp_positions / perp_plan_orders) — uncleared,
 *   the old environment's positions and conditional orders keep showing
 *   under the flipped account flag until the next sync replaces them, and
 *   never self-heal if the new Key is invalid;
 * - The plan order idempotency ledger (perp_plan_order_requests) —
 *   uncleared, replaying an old Idempotency-Key after the environment switch
 *   returns the **other environment's** "placed" ack;
 * - Two sync cursors (perps_synced_at / perps_fills_cursor_at) — uncleared,
 *   the new environment's first read takes the old environment's sync time
 *   as evidence that "data isn't stale", and incremental fill fetching
 *   continues from the old environment's cursor;
 * - The two lot ledger tables (position_lots / position_lot_closes) and
 *   their watermark (lots_cursor_ts / lots_cursor_fill_id) — the ledger is a
 *   projection of fills; with upstream cleared but the ledger kept, it's an
 *   orphan ledger pointing at deleted fills; an uncleared watermark makes the
 *   new environment's first projection continue from the old environment's
 *   position, skipping the new account's first batch of fills entirely;
 * - Option settlement records (option_settlements) — like fills, an
 *   **append-only log + onConflictDoNothing dedupe**, keyed on
 *   (exchange_account_id, exchange_record_id). Uncleared, the old
 *   environment's settlement rows stay in the DB under the flipped account
 *   flag, while the two environments' billId sequences are unrelated: when
 *   the new environment backfills a real settlement record with the **same
 *   number**, onConflictDoNothing silently drops it as a duplicate, and the
 *   backfill window is only 7 days, after which it can never be recovered
 *   (the same class of incident as the OKX cross-contract tradeId collision
 *   fixed in 0019).
 *
 * Filter on the account row id (exchange_account_id) rather than
 * userId+exchange (audit M9 knock-on defect): prepares for enabling
 * MULTI_ACCOUNTS_PER_EXCHANGE, avoiding deleting other accounts' data under
 * the same exchange.
 *
 * Takes only a tx handle and never opens its own transaction: cleanup must
 * live and die with "writing the new credentials"; otherwise an upsert
 * failure after the cleanup leaves an intermediate state of "data cleared
 * but binding still on the old Key", and the cleared data can't be
 * recovered.
 */
async function clearExchangeOrderData(
  tx: DbTx,
  exchangeAccountId: string,
): Promise<void> {
  // Lock the account row **before** the deletes. Background writers that
  // read with the old Key (exchange-position-history's unawaited pull,
  // funding's coverage update) guard their write by reading this row `for
  // share` / `for update` in their own transaction and comparing the
  // ciphertext. Without this lock the guard has a hole: a writer whose
  // guard read lands between our deletes and our final update of the row
  // sees the old ciphertext, our update then waits for it, and its rows —
  // inserted after our delete ran — survive the rebind under the new Key.
  // Taken first, the writer either commits before us (and we delete its
  // rows) or waits for us (and sees the new ciphertext and drops its batch).
  await tx
    .select({ id: exchangeAccounts.id })
    .from(exchangeAccounts)
    .where(eq(exchangeAccounts.id, exchangeAccountId))
    .for('update');
  await tx
    .delete(conditionalOrders)
    .where(eq(conditionalOrders.exchangeAccountId, exchangeAccountId));
  await tx
    .delete(positionLotCloses)
    .where(eq(positionLotCloses.exchangeAccountId, exchangeAccountId));
  await tx
    .delete(positionLots)
    .where(eq(positionLots.exchangeAccountId, exchangeAccountId));
  // Delete by **account**, not by "fills of these orders": fills from other
  // clients have an empty order_id; a subquery filter would leave them all
  // in the DB, mixed into the new environment's history under the flipped
  // account flag, and the next ledger projection would build lots from the
  // old environment's fills
  await tx.delete(fills).where(eq(fills.exchangeAccountId, exchangeAccountId));
  await tx
    .delete(orders)
    .where(eq(orders.exchangeAccountId, exchangeAccountId));
  await tx
    .delete(optionPositions)
    .where(eq(optionPositions.exchangeAccountId, exchangeAccountId));
  await tx
    .delete(perpPositions)
    .where(eq(perpPositions.exchangeAccountId, exchangeAccountId));
  // The rounds of those positions go with them (see endAccountPositionRounds)
  await endAccountPositionRounds(tx, exchangeAccountId);
  await tx
    .delete(perpPlanOrders)
    .where(eq(perpPlanOrders.exchangeAccountId, exchangeAccountId));
  await tx
    .delete(perpPlanOrderRequests)
    .where(eq(perpPlanOrderRequests.exchangeAccountId, exchangeAccountId));
  await tx
    .delete(optionSettlements)
    .where(eq(optionSettlements.exchangeAccountId, exchangeAccountId));
  // Same shape as option_settlements (append-only log + onConflictDoNothing,
  // keyed on (exchange_account_id, exchange_record_id)): the two
  // environments' billId sequences are unrelated; on a collision a real
  // funding fee record is silently dropped as a duplicate, and the backfill
  // window is only 7 days
  await tx
    .delete(fundingPayments)
    .where(eq(fundingPayments.exchangeAccountId, exchangeAccountId));
  // Exchange position lifecycles (#1284), keyed on (account, record_key):
  // the two environments' OKX posIds / Bitget positionIds are unrelated, and
  // a collision would let the upsert overwrite one environment's lifecycle
  // with the other's — the old rows would also pair demo funding onto live
  // positions
  await tx
    .delete(exchangePositionHistory)
    .where(eq(exchangePositionHistory.exchangeAccountId, exchangeAccountId));
  // …and forget its in-process sync window, or the new environment would
  // only get "since the old Key's last success" instead of a full pull.
  // Runs inside the transaction, so a pull that committed just before our
  // row lock above may still be about to record its success: the reset
  // also bumps the account's generation, and the pull checks it before
  // recording (see syncExchangePositionHistory)
  resetPositionHistorySync(exchangeAccountId);
  // The amend audit (#390) records the old environment's protective-leg
  // params: kept, they'd sit under the flipped account flag and during
  // reconciliation a demo price amendment would be taken as "the params
  // resting when it triggered" for the live stop-loss
  await tx
    .delete(perpTpslAmendments)
    .where(eq(perpTpslAmendments.exchangeAccountId, exchangeAccountId));
  // Same for protective-leg sightings (#422): they're the fingerprint source
  // for claims; leg prices seen in the old environment would be taken as
  // "the price resting before trigger" for the new environment's protection
  await tx
    .delete(perpTpslLegSightings)
    .where(eq(perpTpslLegSightings.exchangeAccountId, exchangeAccountId));
  await tx
    .update(exchangeAccounts)
    .set({
      // All three synced-at columns, same reason as dropAccountMirrors: the
      // fills refetched from scratch rebuild lots before the snapshots are
      // rebuilt, and reconcile must not read the deleted ones as flat
      perpsSyncedAt: null,
      perpsPositionsSyncedAt: null,
      optionsSyncedAt: null,
      perpsFillsCursorAt: null,
      optionsFillsCursorAt: null,
      lotsCursorTs: null,
      lotsCursorFillId: null,
      // The funding ledger was just deleted: its coverage goes with it
      fundingCoveredFrom: null,
      fundingCoveredTo: null,
    })
    .where(eq(exchangeAccounts.id, exchangeAccountId));
}

/**
 * Budget for the last reconcile before credentials are destroyed (for the
 * account-switch cutover). The bind request has already spent one credential
 * check and one in-flight inventory, so this step can only be best effort:
 * stop when time's up and leave the rest to the closeOutOpenOrders fallback.
 */
const CUTOVER_RECONCILE_BUDGET_MS = 12_000;

/**
 * Reconcile budget before one-click unbind, much tighter than for rebind:
 * unbind is the emergency path (see the comment on unbindRoute); a user
 * pressing it is most likely handling a security incident — better to
 * reconcile a bit less than ever stop them from unbinding.
 */
const UNBIND_RECONCILE_BUDGET_MS = 4_000;

/**
 * On an account-switch cutover, closes out the old account's leftover
 * in-flight rows; returns how many were closed.
 *
 * The reconcile above already settled everything it could; this closes what
 * it didn't cover (over budget, old Key invalid, exchange can't look it up).
 * Leaving them isn't "harmless": the order panel reads filter only by userId,
 * not by account, so these rows keep showing under "open orders", and a user
 * clicking cancel would hit the **new account's** exchange.
 *
 * Safety comes from the rebind guard: reaching here means the old account
 * is confirmed to have no in-flight orders/positions on the exchange, or the
 * old Key is invalid (so it was unmanageable anyway). The reason is recorded
 * honestly as a local inference, **never claiming the exchange cancelled
 * it** (same basis as closeStaleOpenOrders' stale_beyond_lookup_window).
 *
 * The condition includes OPEN_STATUSES: if a late write from the reconcile
 * above already landed a true final state, it must not be overwritten here.
 *
 * **Unbind doesn't do this step**: unbinding is reversible (rebinding the
 * same account reuses the same row, and those rows re-enter the reconcile
 * set); closing them out early would kill states that can still be rescued.
 */
async function closeOutOpenOrders(
  tx: DbTx,
  exchangeAccountId: string,
): Promise<number> {
  const closed = await tx
    .update(orders)
    .set({
      status: 'canceled',
      rejectReason: 'account_rebound',
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(orders.exchangeAccountId, exchangeAccountId),
        inArray(orders.status, [...OPEN_STATUSES]),
      ),
    )
    .returning({ id: orders.id });
  return closed.length;
}

const router = new OpenAPIHono<AuthEnv>();
router.use('*', requireAuth);
// Rate limit writes (check/bind hit the exchange and could be used as a
// credential-verification oracle); the GET list isn't limited.
// Rename (PATCH) doesn't hit the exchange, but it's also a write and sharing
// this tier is enough
router.use(
  '*',
  rateLimit({
    windowMs: 60_000,
    max: 10,
    methods: ['POST', 'DELETE', 'PATCH'],
  }),
);
// The in-flight inventory also hits the exchange (and takes an accountId, so
// it can be called repeatedly), so GET gets its own rate-limit tier; other
// GETs (list/portfolio/positions) follow their own caching and polling
// cadence and stay out of this bucket
router.use(
  '/:id/pending-activity',
  rateLimit({ windowMs: 60_000, max: 20, methods: ['GET'] }),
);

export const exchangeAccountsRoutes = router
  .openapi(listRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const rows = await db.query.exchangeAccounts.findMany({
      where: and(
        eq(exchangeAccounts.userId, user.id),
        ne(exchangeAccounts.status, 'unbound'),
      ),
      orderBy: (t, { desc }) => desc(t.createdAt),
    });
    return c.json(rows.map(toApiShape), 200);
  })
  .openapi(portfolioRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const rows = await db.query.exchangeAccounts.findMany({
      where: and(
        eq(exchangeAccounts.userId, user.id),
        ne(exchangeAccounts.status, 'unbound'),
      ),
      orderBy: (t, { desc }) => desc(t.createdAt),
    });
    const baseline = await loadTodayBaseline(user.id);
    const baselineById = new Map(
      (baseline?.accounts ?? []).map((a) => [a.accountId, a]),
    );
    const details = await Promise.all(
      rows.map((row) => {
        // Transfers are fetched only for accounts that "take part in the
        // subtraction": live, and in the baseline (rows without detail from
        // before #230 fall back to subtracting the total, when all live
        // accounts took part)
        const inBaseline =
          baseline !== undefined &&
          !row.simulated &&
          (!baseline.accounts || baselineById.has(row.id));
        const currencies = baselineById.get(row.id)?.currencies;
        return fetchAccountEquityDetail(
          row,
          inBaseline && baseline
            ? {
                transfers: {
                  since: baseline.capturedAt,
                  ...(currencies ? { currencies } : {}),
                },
              }
            : {},
        );
      }),
    ).catch((err) => {
      if (err instanceof CredentialsUnreadableError) return null;
      throw err;
    });
    if (!details) return c.json({ error: 'internal_error' as const }, 500);
    const accounts = details.map((d) => d.equity);
    const todayPnl = computeTodayPnl(
      baseline,
      details.map((d) => ({
        accountId: d.equity.accountId,
        simulated: d.equity.simulated,
        ...(d.equity.equityUsd !== undefined
          ? { equityUsd: Number(d.equity.equityUsd) }
          : {}),
        ...(d.transfers ? { transfers: d.transfers } : {}),
      })),
    );
    // Failed accounts aren't counted in the total; the frontend uses
    // equityError to decide between "—" and "partially not included"
    const totalUsd = accounts
      .reduce((sum, a) => sum + Number(a.equityUsd ?? 0), 0)
      .toFixed(2);
    // Probe egress IPs only when some account was actually rejected by a
    // whitelist (external request; getEgressIps caches for 60s internally)
    const egressIps = accounts.some((a) => a.equityError === 'ip_rejected')
      ? await getEgressIps().catch(() => [])
      : [];
    return c.json(
      {
        totalUsd,
        accounts,
        todayPnl,
        ...(egressIps.length ? { egressIps } : {}),
      },
      200,
    );
  })
  /**
   * Position summary. **Reads the local snapshot instead of hitting each
   * exchange live per account** (Phase 0: consolidating read sources).
   *
   * The output shape is unchanged (frontend usePositions / usePositionRows
   * untouched); what changed is the data source: the same source as
   * `/perps/positions`, `/options/positions` and engine's liquidation alerts.
   * The old live path made the dashboard and trading page forever show two
   * sets of mismatched numbers; the reasons and the motivation for the whole
   * consolidation are in the header of lib/portfolio-positions.ts.
   */
  .openapi(positionsRoute, async (c) => {
    const user = await ensureUser(c.get('privyDid'));
    const result = await listLocalPositions(user.id);
    // When data is stale / never synced, kick off a background round; the
    // read request itself doesn't wait for it (same basis as the two sync
    // pipelines)
    syncAllIfStale(user.id);
    return c.json({ accounts: toAccountPositions(result) }, 200);
  })
  .openapi(capabilitiesRoute, async (c) => {
    return c.json(
      {
        simulated: await canBindSimulated(c.get('privyDid')),
        // Same numbers (env) the bind endpoint uses for its cap check; the
        // frontend greys out "bind another" based on it
        limits: {
          perExchange: env.MAX_ACCOUNTS_PER_EXCHANGE,
          perUser: env.MAX_ACCOUNTS_PER_USER,
        },
      },
      200,
    );
  })
  .openapi(checkRoute, async (c) => {
    const body = c.req.valid('json');
    // Same gate as bind: the check endpoint doesn't persist, but it still
    // hits the exchange with the demo Key, and it's the binding page's only
    // other entry point — gating only bind would still return a "demo Key
    // check passed" ack on this path, telling the user it works
    if (body.simulated && !(await canBindSimulated(c.get('privyDid')))) {
      return c.json({ error: 'simulated_not_allowed' as const }, 403);
    }
    const result = await verify(body);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json(result.check, 200);
  })
  .openapi(bindRoute, async (c) => {
    const body = c.req.valid('json');
    // Demo trading is open to internal accounts only (reasons in
    // lib/simulated-access.ts). Placed first: this has nothing to do with the
    // credentials themselves, no point hitting the exchange before refusing
    if (body.simulated && !(await canBindSimulated(c.get('privyDid')))) {
      return c.json({ error: 'simulated_not_allowed' as const }, 403);
    }
    // Audit M-4: the key derived when the master key is missing is publicly
    // derivable from source (this path is reachable only in dev fallback);
    // "live" credentials must never be encrypted with it — a dev DB leak
    // would equal a live Key leak. To bind a live Key locally, set a real
    // CREDENTIALS_MASTER_KEY (base64, 32 bytes) in .env; demo Keys are
    // unaffected. Placed before verify: rejected credentials needn't even
    // hit exchange verification
    if (!env.CREDENTIALS_MASTER_KEY && !(body.simulated ?? false)) {
      return c.json({ error: 'master_key_required' as const }, 422);
    }
    const result = await verify(body);
    if (!result.ok) return c.json({ error: result.error }, result.status);

    const { check } = result;
    if (!check.valid)
      return c.json({ error: 'invalid_credentials' as const, check }, 422);
    // Only unified accounts (UTA) are allowed for now: classic accounts fetch
    // data / place orders via /api/v2, a different API set from UTA, and only
    // the UTA side has been verified by testing. The adapter's classic-account
    // branch is kept for direct reuse once enabled.
    // Deliberately no check in the response: an error with check goes through
    // the frontend's applyCheck, where valid=true would read as "check passed".
    if (check.accountMode === 'classic') {
      return c.json({ error: 'classic_account_unsupported' as const }, 422);
    }
    // PRD P0: Keys with withdraw permission / unknown permission codes are
    // always rejected
    if (hasBlockedPermissions(check)) {
      return c.json({ error: 'withdraw_permission' as const, check }, 422);
    }
    // The user configured a whitelist but left out one of our egress IPs:
    // binding and manual orders may work fine, but trigger/chase orders sent
    // from the engine box get rejected, and it only blows up on an actual
    // trigger → stop it right here.
    // With no whitelist / undeterminable (incomplete list or contains CIDR
    // ranges) missingEgressIps returns empty and nothing is blocked.
    if (missingEgressIps(check, configuredEgressIps()).length > 0) {
      return c.json({ error: 'ip_whitelist_incomplete' as const, check }, 422);
    }
    /**
     * Accounts are deduplicated on the exchange-side uid (#831; the unique
     * index is built on it): without a uid we can't tell "is this the same
     * account", and multi-account mode would bind the same account as two
     * rows. All three exchanges' checks return the uid, so reaching here
     * means something's off on the exchange side — better to refuse.
     * Deliberately no check in the response (as above).
     */
    const accountRef = check.accountId;
    if (!accountRef) {
      // Deribit's uid is only available from account:read-scoped endpoints:
      // without read permission on the Key it's never available, so "retry
      // later" is meaningless; a separate code says to add the permission
      // (found in review)
      return c.json(
        {
          error: check.permissions.read
            ? ('account_id_unavailable' as const)
            : ('read_permission_required' as const),
        },
        422,
      );
    }

    const user = await ensureUser(c.get('privyDid'));
    // The three ciphertext columns aren't here: audit L7 / #828's AAD v4
    // binds the account row id, so encryption waits until the target row is
    // settled inside the transaction (writeBoundAccount)
    const values = {
      label: body.label ?? null,
      simulated: body.simulated ?? false,
      apiKeyMasked: maskApiKey(body.apiKey),
      status: 'active' as const,
      lastCheck: check,
      exchangeAccountRef: check.accountId ?? null,
      // Commercial column (master account uid, #820) via the seam; the
      // open-source edition has no such column and returns an empty object
      ...boundAccountValues(check),
      brokerAffiliation: check.brokerAffiliation ?? null,
      ipWhitelisted:
        check.ipWhitelisted === 'unknown' ? null : check.ipWhitelisted,
      // Reaching bind = the new credentials just passed verification: the
      // old Key's auth fault period ends with it (#416). If not cleared when
      // reusing the old row, backoff would also block this good Key's
      // automatic sync for up to 1 hour
      authFaultCode: null,
      authFaultSince: null,
      authFaultLastAt: null,
      authFaultCount: 0,
      authFaultNotice: null,
    };

    /**
     * The hosted edition's bind gate (#820, injected via the seam; the
     * open-source edition always allows — basis in cloud-hooks.ts).
     * This is the fail-fast check — placed before the rebind reconcile so a
     * refused request doesn't touch the old account first; the real decision
     * is the locked recheck inside the transaction below.
     * Deliberately no check in the response: an error with check would be
     * rendered by the frontend as a check result.
     */
    const guardArgs = {
      userId: user.id,
      exchange: body.exchange,
      simulated: body.simulated ?? false,
      check,
    };
    const refused = await bindRefusal(db, guardArgs);
    if (refused) {
      console.log(
        `[audit] exchange-account bind refused ${refused} user=${user.id} exchange=${body.exchange} ref=${check.accountId ?? '-'} master=${check.masterAccountId ?? '-'}`,
      );
      return c.json({ error: refused }, 409);
    }

    const simulated = body.simulated ?? false;
    const existing = await findRebindTarget(
      db,
      user.id,
      body.exchange,
      accountRef,
      simulated,
    );

    /**
     * Target-row decision (pure function; branch table and reasons in
     * lib/rebind-plan.ts): reuse the old row, switch accounts, or refuse
     * outright. The actual cleanup and writes happen in the transaction
     * below.
     */
    const plan = planRebind({
      ...(existing
        ? {
            existing: {
              status: existing.status,
              exchangeAccountRef: existing.exchangeAccountRef,
              simulated: existing.simulated,
            },
          }
        : {}),
      checkAccountId: accountRef,
      simulated,
      confirmClear: body.confirmClear ?? false,
      multi: MULTI_ACCOUNTS_PER_EXCHANGE,
    });
    if ('reject' in plan) return c.json({ error: plan.reject }, 409);

    /**
     * Account-count cap (#831): checked only when a row would be added
     * (overwriting the in-use row or a single-Key cutover handover doesn't
     * change the count). This is the fail-fast check — placed before the
     * rebind reconcile so a refused request doesn't touch the old account
     * first; the real decision is the locked recheck in the transaction
     * (lockUserBinding).
     */
    const addsRow = planAddsRow(plan, existing);
    const limitOf = async (conn: Parameters<typeof countBoundAccounts>[0]) =>
      accountLimitHit(
        await countBoundAccounts(conn, {
          userId: user.id,
          exchange: body.exchange,
        }),
        {
          perExchange: env.MAX_ACCOUNTS_PER_EXCHANGE,
          perUser: env.MAX_ACCOUNTS_PER_USER,
        },
        addsRow,
      );
    const preLimit = await limitOf(db);
    if (preLimit) {
      return c.json({ error: 'account_limit' as const, limit: preLimit }, 409);
    }

    const cutover = plan.action === 'cutover';
    const clearReason = plan.action === 'reuse' ? plan.clearReason : null;

    // Rebinding to another account: refuse while the old account has in-flight
    // orders/positions — after the rebind that data loses its management
    // entry point; cancel/close first. An old row already unbound has no
    // credentials to inventory and lost its management entry point long ago.
    if (cutover && plan.displaces === 'active' && existing) {
      // Audit L8: a transient error can't determine in-flight data
      // ('unknown'); treat it as exchange unreachable rather than allowing
      const pending = await hasPendingActivity(existing);
      if (pending === 'yes')
        return c.json({ error: 'pending_activity' as const }, 409);
      if (pending === 'unknown')
        return c.json({ error: 'exchange_unavailable' as const }, 502);

      /**
       * The last reconcile before the switch: right now the old row is still
       * active and the ciphertext still exists — the last chance to learn
       * the true final state of those in-flight rows (see
       * reconcileBeforeCredentialLoss).
       */
      await reconcileBeforeCredentialLoss(
        existing,
        CUTOVER_RECONCILE_BUDGET_MS,
      );
    }

    /**
     * Target row for an account switch: prefer reviving **this account's own**
     * unbound row — when switching A↔B back and forth (master/sub-account
     * rotation), A's history and sync cursors shouldn't scatter into a new row
     * each time.
     * The environment must match too, or we're back to the old "one row, two
     * environments" problem; in that case better to start a new row.
     */
    const revivable =
      cutover && check.accountId
        ? await db.query.exchangeAccounts.findFirst({
            where: and(
              eq(exchangeAccounts.userId, user.id),
              eq(exchangeAccounts.exchange, body.exchange),
              eq(exchangeAccounts.status, 'unbound'),
              eq(exchangeAccounts.exchangeAccountRef, check.accountId),
              eq(exchangeAccounts.simulated, body.simulated ?? false),
            ),
          })
        : undefined;

    // Cleanup and write in one transaction: done separately, an upsert failure
    // after the cleanup (DB hiccup / process crash) leaves an intermediate
    // state of "demo data cleared, but the binding still on the old Key", and
    // the deleted records can't be recovered.
    // For the concurrent-bind TOCTOU fallback see writeBoundAccount
    let closedOut = 0;
    const written = await db.transaction(async (tx) => {
      // Locked recheck (#820): when two accounts concurrently bind the same
      // master account, the precheck lets both through.
      // Ordered before any write (and before the user-level bind lock below);
      // on a hit return immediately with nothing written in the transaction
      const lockedRefusal = await bindRefusalLocked(tx, guardArgs);
      if (lockedRefusal) return { refused: lockedRefusal } as const;
      /**
       * Recheck after serializing the same user's binds (#831). **All placed
       * before any write**: a refusal here is a normal return and the
       * transaction commits as usual — placed after the clear / cutover, a
       * refused request would already have cleared the old account's records
       * and set the old row to unbound (a regression found in review:
       * previously a unique-index throw rolled it back; after the index
       * changed, that safety net was gone).
       */
      await lockUserBinding(tx, user.id);
      // Account deletion (#2333) holds the same lock: a bind that waited on
      // it must not land a fresh key on the deleted shell
      const owner = await tx.query.users.findFirst({
        where: eq(users.id, user.id),
        columns: { deletedAt: true },
      });
      if (!owner || owner.deletedAt) return 'account_deleted' as const;
      /**
       * The target-row decision was made outside the lock: if it was changed
       * by a concurrent request meanwhile (unbind / environment switch /
       * different account), or there was no target outside the lock but one
       * appeared inside it (the same account clicked twice, the first just
       * inserted), the plan no longer holds; have the user retry (a retry
       * re-decides on the new state).
       * Must come before the count recheck: in the latter case the old plan is
       * "add a row", and counting the cap with it would falsely report
       * account_limit for a user one row from full — when it would really only
       * overwrite the previous request's row.
       */
      const fresh = await findRebindTarget(
        tx,
        user.id,
        body.exchange,
        accountRef,
        simulated,
      );
      if (
        fresh?.id !== existing?.id ||
        (fresh &&
          existing &&
          (fresh.status !== existing.status ||
            fresh.simulated !== existing.simulated ||
            fresh.exchangeAccountRef !== existing.exchangeAccountRef))
      )
        return 'concurrent_bind' as const;
      const lockedLimit = await limitOf(tx);
      if (lockedLimit) return { limit: lockedLimit } as const;
      const target = cutover ? revivable : existing;
      /**
       * Single-Key mode's "at most one row per exchange" used to be backed by
       * the (user_id, exchange) unique index; since the index now dedupes by
       * account, it's rechecked here under the lock instead: apart from this
       * target row and the old row a cutover displaces, no other in-use row
       * may exist — if one does, a concurrent bind landed first.
       */
      if (!MULTI_ACCOUNTS_PER_EXCHANGE) {
        const others = await countBoundAccounts(tx, {
          userId: user.id,
          exchange: body.exchange,
          excludeIds: [
            target?.id,
            cutover && plan.displaces === 'active' ? existing?.id : undefined,
          ],
        });
        if (others.sameExchange > 0) return 'concurrent_bind' as const;
      }
      if (existing && clearReason)
        await clearExchangeOrderData(tx, existing.id);
      // The old row steps aside: same basis as one-click unbind (destroy the
      // ciphertext, delete mirror snapshots), but **keep**
      // orders / fills / option_settlements — that's the old account's
      // history, still correctly attributed to it, and the panel still reads
      // it (reads filter by userId, not account).
      // Must come before writing the new row: the partial unique index on
      // (user_id, exchange) allows only one non-unbound row; free the slot
      // first so the newcomer fits.
      // Only for an **in-use** old row: when existing is already unbound
      // (rebinding another account after unbinding), this action doesn't
      // displace it at all and shouldn't touch its mirrors or in-flight rows.
      if (cutover && plan.displaces === 'active' && existing) {
        await tx
          .update(exchangeAccounts)
          .set(unboundCredentialValues(new Date()))
          .where(eq(exchangeAccounts.id, existing.id));
        await dropAccountMirrors(tx, existing.id);
        closedOut = await closeOutOpenOrders(tx, existing.id);
      }
      // On cutover, land on "this account's own unbound row", or insert a new
      // one if none; non-cutover keeps the original basis (reuse existing in
      // place)
      const writtenRows = await writeBoundAccount(tx, {
        target,
        userId: user.id,
        exchange: body.exchange,
        credentials: toCredentials(body),
        values,
      });
      // Edition hook (hosted: revokes this user's own fee share claim on the
      // same account, #905; open-source: no-op).
      // Done inside the transaction: if the bind rolls back, the claim should
      // stay as it was
      await onAccountBoundLocked(tx, {
        userId: user.id,
        exchange: body.exchange,
        simulated,
        accountRef: values.exchangeAccountRef,
        now: new Date(),
      });
      return writtenRows;
    });
    if (written === 'concurrent_bind') {
      return c.json({ error: 'concurrent_bind' as const }, 409);
    }
    if (written === 'account_deleted') throw accountDeletedException();
    if (!Array.isArray(written) && typeof written === 'object') {
      if (written.refused) {
        console.log(
          `[audit] exchange-account bind refused ${written.refused} (locked recheck) user=${user.id} exchange=${body.exchange} ref=${check.accountId ?? '-'} master=${check.masterAccountId ?? '-'}`,
        );
        return c.json({ error: written.refused }, 409);
      }
      return c.json(
        { error: 'account_limit' as const, limit: written.limit },
        409,
      );
    }
    const [row] = written;
    if (!row) throw new Error('bind: upsert returned no row');
    // The cleanup audit log goes after the commit: on rollback nothing
    // happened, so no cleanup record should be left
    if (existing && clearReason) {
      console.log(
        `[audit] exchange-account ${clearReason} order data cleared user=${user.id} exchange=${body.exchange} account=${existing.id}`,
      );
    }
    if (cutover && existing) {
      console.log(
        `[audit] exchange-account cutover user=${user.id} exchange=${body.exchange} from=${existing.id} (ref=${existing.exchangeAccountRef ?? '-'}) to=${row.id} (ref=${row.exchangeAccountRef ?? '-'}) revived=${revivable ? 'yes' : 'no'} closedOpenOrders=${closedOut}`,
      );
    }
    // Audit: bind events record only ownership and account identifiers,
    // never key material
    console.log(
      `[audit] exchange-account ${existing ? 'rebind' : 'bind'} user=${user.id} exchange=${row.exchange} ref=${row.exchangeAccountRef ?? '-'} simulated=${row.simulated}`,
    );
    // Side-channel signal collection (#869, edition hook; open-source no-op):
    // binding is a key step, so collect once without throttling; fire and
    // forget
    void collectUserSignals(c, user.id);
    return c.json(toApiShape(row), 200);
  })
  .openapi(pendingActivityRoute, async (c) => {
    const { id } = c.req.valid('param');
    const user = await ensureUser(c.get('privyDid'));
    const row = await db.query.exchangeAccounts.findFirst({
      where: and(
        eq(exchangeAccounts.id, id),
        eq(exchangeAccounts.userId, user.id),
      ),
    });
    if (!row || row.status === 'unbound')
      return c.json({ error: 'not_found' as const }, 404);
    const activity = await countPendingActivity(row);
    // 'no' (Key invalid / exchange can't read orders yet / ciphertext
    // undecryptable) means fail-open allow in the guard, but here it can't be
    // reported as "no in-flight data" — that would present not-checked as
    // checked-and-zero.
    if (activity.verdict !== 'counted')
      return c.json({ error: 'exchange_unavailable' as const }, 502);
    return c.json(
      { openOrders: activity.openOrders, positions: activity.positions },
      200,
    );
  })
  .openapi(updateRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { label } = c.req.valid('json');
    const user = await ensureUser(c.get('privyDid'));
    const [row] = await db
      .update(exchangeAccounts)
      // Empty string = clear the name (UI falls back to the masked Key); store
      // NULL rather than '': readers branch on "has a name or not"
      .set({ label: label === '' ? null : label })
      .where(
        and(
          eq(exchangeAccounts.id, id),
          eq(exchangeAccounts.userId, user.id),
          ne(exchangeAccounts.status, 'unbound'),
        ),
      )
      .returning();
    if (!row) return c.json({ error: 'not_found' as const }, 404);
    return c.json(toApiShape(row), 200);
  })
  .openapi(unbindRoute, async (c) => {
    // One-click unbind: destroy the ciphertext immediately (emergency
    // mechanism); keep the row for auditing
    const { id } = c.req.valid('param');
    const user = await ensureUser(c.get('privyDid'));
    /**
     * Grab one reconcile before destroying the ciphertext (best effort, with
     * a far tighter budget than rebind; see UNBIND_RECONCILE_BUDGET_MS): the
     * local in-flight rows that haven't converged, and the fills and
     * settlement records the cursor hasn't reached, can never be asked about
     * once the ciphertext is destroyed.
     *
     * But closeOutOpenOrders is **not** done here: unbinding is reversible —
     * rebinding the same account reuses the same row and those rows re-enter
     * the reconcile set; closing out early would kill states that can still
     * be rescued.
     *
     * Failures and timeouts always continue the unbind: a user pressing this
     * button is most likely handling a security incident, and it must go
     * through in every case (see the note on unbindRoute).
     */
    const target = await db.query.exchangeAccounts.findFirst({
      where: and(
        eq(exchangeAccounts.id, id),
        eq(exchangeAccounts.userId, user.id),
        eq(exchangeAccounts.status, 'active'),
      ),
    });
    if (target) {
      await reconcileBeforeCredentialLoss(target, UNBIND_RECONCILE_BUDGET_MS);
    }
    const row = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(exchangeAccounts)
        .set(unboundCredentialValues(new Date()))
        .where(
          and(
            eq(exchangeAccounts.id, id),
            eq(exchangeAccounts.userId, user.id),
          ),
        )
        .returning();
      if (!updated) return undefined;
      // Mirror snapshots are deleted along with the unbind (perp audit H-1):
      // an unbound account never syncs again, these three tables' rows have
      // no other cleanup path, and kept they're permanent garbage. orders /
      // fills / option_settlements are history logs that should stay visible
      // after unbinding, so they're kept. The idempotency ledger
      // (perp_plan_order_requests) is kept too — it's the factual record of
      // "has this key been processed", cleared only when a rebind clears data
      // (see clearExchangeOrderData).
      await dropAccountMirrors(tx, updated.id);
      return updated;
    });
    if (!row) return c.json({ error: 'not_found' as const }, 404);
    console.log(
      `[audit] exchange-account unbind user=${user.id} exchange=${row.exchange} ref=${row.exchangeAccountRef ?? '-'}`,
    );
    return c.json({ ok: true }, 200);
  });
