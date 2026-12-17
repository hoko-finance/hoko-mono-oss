import {
  type ApiKeyCheckResult,
  hasBlockedPermissions,
  MULTI_ACCOUNTS_PER_EXCHANGE,
  missingEgressIps,
} from '@hoko/schemas';
import { registerSecretsIn } from '@hoko/telemetry/redact';
import { cn } from '@hoko/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Check, CheckCircle2, Copy, Eye, EyeOff, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'react-toastify';
import { MODAL_BODY, ModalSheet } from '@/components/modal-sheet';
import { RegisterExchangePicker } from '@/components/register-exchange-picker';
import { EDITION_BIND_CHECK_ROWS, EDITION_BIND_CLAIM } from '@/edition';
import type { BindCheckRow, BindCheckTone } from '@/edition-types';
import { useMediaQuery } from '@/hooks/use-media-query';
import { joinSep, t } from '@/i18n';
import { tNodes } from '@/i18n/trans';
import { api } from '@/lib/api';
import { EGRESS_IPS } from '@/lib/egress';
import {
  useAccountLimits,
  useExchangeAccounts,
  useSimulatedAccess,
} from '@/lib/exchange-accounts';
import { EXCHANGES, exchangeFull } from '@/lib/exchanges';
import { SECRET_INPUT_ATTRS, SECRET_MASK } from '@/lib/secret-input';
import { trackEvent } from '@/lib/telemetry';

/**
 * API Key binding guide · 3-step wizard (artboard 4e):
 * pick exchange → create and enter API Key → binding complete.
 * The "检测并绑定" (Check and bind) button is disabled by default and becomes
 * clickable once required fields are filled; one click does permission
 * check + binding (POST /exchange-accounts: once the server's check passes,
 * it's stored with KMS envelope encryption).
 * The right-hand card shows states such as pending / checking / blocked
 * (withdrawal permission detected) / key invalid.
 * Entering with ?exchange=<name> (from the exchange API management list)
 * skips step 1 and goes straight to entering the key.
 *
 * There's also a "只认领" (claim-only) mode provided by the edition seam
 * (`EDITION_BIND_CLAIM`; null in the open-source edition, where the page is
 * unchanged): no trading account is bound; the user only hands over a
 * read-only key to claim an exchange account. Exchange selection, credential
 * inputs, show/hide, IP whitelist notes, submit state and error cards reuse
 * this page's set; only the guide, the check card's preview rows and the
 * submit are swapped out.
 * Entering with ?mode=claim pre-checks it and lands directly on step 2 (step
 * 2 also has the checkbox; switching exchange goes through "返回：选择其他交易所"
 * (Back: choose another exchange) at the bottom, so passing step 1 first only
 * costs one extra "下一步" (Next) click).
 */

const STEPS = [
  t('exchange-pick-exchange'),
  t('exchange-create-enter-api-key'),
  t('exchange-finish'),
] as const;

/**
 * Error codes for "key doesn't match the selected environment": OKX 50101,
 * Bitget 40099
 */
const ENV_MISMATCH_CODES = new Set(['50101', '40099']);

// Our egress IPs and the "which are missing from the whitelist" check live in
// lib/egress (shared by the exchange management page and the top bar
// connection status light); this file only handles display
const IP_WHITELIST_HINT =
  EGRESS_IPS.length > 1
    ? t('exchange-put-every-ip-above-allowlist-when')
    : t('exchange-put-ip-allowlist-when-create-key');
/**
 * The last reassuring line before submitting. The original copy was
 * "Key 采用 KMS 信封加密存储" (Keys are stored with KMS envelope encryption) —
 * an implementation detail for engineers; what the user really wants to know
 * at this moment is "is my key safe, and can I take it back", hence the
 * rewrite into these two sentences.
 */
const FOOTNOTE = t('exchange-api-keys-stored-strongly-encrypted-disconnect');

/**
 * Check rows (shape: `BindCheckRow` in edition-types.ts): expect is the
 * preview copy before checking, result maps the check result to the inline
 * display. available absent = always shown; rows returning false aren't
 * rendered at all (e.g. "账户设置" (Account settings) appears only when that
 * exchange can report this permission).
 *
 * The rows from the edition seam (`EDITION_BIND_CHECK_ROWS`, #900) are
 * appended at the end: an empty list in the open-source edition.
 */
const OSS_PERM_CHECKS: BindCheckRow[] = [
  {
    label: t('exchange-read-balances-positions-orders'),
    expect: t('exchange-required'),
    result: (c) =>
      c.permissions.read
        ? { text: t('exchange-enabled'), tone: 'ok' }
        : { text: t('exchange-not-enabled'), tone: 'down' },
  },
  {
    label: t('exchange-trade-place-cancel-orders'),
    expect: t('exchange-required'),
    result: (c) =>
      c.permissions.trade
        ? { text: t('exchange-enabled'), tone: 'ok' }
        : {
            text: t('exchange-not-enabled-read-only-cannot-place'),
            tone: 'warn',
          },
  },
  {
    // Setting leverage uses the "account management" permission, not
    // "trade" (Bitget UTA's set-leverage is officially marked uta_mgt
    // read&write). The order path sets leverage before placing and rejects on
    // failure, so without it every order carrying leverage gets rejected —
    // this must be made clear at binding time, not at order time.
    label: t('exchange-account-settings-leverage'),
    expect: t('exchange-required-perps'),
    available: ({ check }) => check?.permissions.manageAccount !== undefined,
    result: (c) =>
      c.permissions.manageAccount
        ? { text: t('exchange-enabled'), tone: 'ok' }
        : {
            text: t('exchange-not-enabled-orders-work-but-leverage'),
            tone: 'warn',
          },
  },
  {
    label: t('exchange-withdrawal'),
    expect: t('exchange-must-off'),
    result: (c) =>
      c.permissions.withdraw
        ? { text: t('exchange-enabled-connection-blocked'), tone: 'down' }
        : c.unknownScopes?.length
          ? {
              text: t('exchange-contains-unrecognized-permissions-v0', {
                v0: c.unknownScopes.join(joinSep()),
              }),
              tone: 'down',
            }
          : c.permissions.transfer
            ? // Transfers can only move between the user's own master/sub/
              // sibling accounts: not blocking, but the user should know
              {
                text: t('exchange-off-including-internal-transfers'),
                tone: 'ok',
              }
            : { text: t('exchange-off-safe'), tone: 'ok' },
  },
  {
    label: t('exchange-ip-allowlist'),
    expect: t('exchange-recommended'),
    // A whitelist that's configured but misses our egress IP is the worst
    // case: more dangerous than none (with none, the exchange doesn't block
    // and everything works; with a partial one, only the trigger orders the
    // engine sends are rejected, exposed only at the moment of triggering) →
    // block
    result: (c) => {
      const missing = missingEgressIps(c, EGRESS_IPS);
      if (missing.length)
        return {
          text: t('exchange-missing-v0-connection-blocked', {
            v0: missing.join(joinSep()),
          }),
          tone: 'down' as const,
        };
      return c.ipWhitelisted === true
        ? { text: t('exchange-configured'), tone: 'ok' as const }
        : c.ipWhitelisted === false
          ? {
              text: t('exchange-not-configured-recommended'),
              tone: 'warn' as const,
            }
          : { text: '—', tone: 'faint' as const };
    },
  },
  {
    label: t('exchange-account-type'),
    expect: t('exchange-sub-account-recommended'),
    result: (c) =>
      c.accountKind === 'sub'
        ? {
            text: t('exchange-sub-account-assets-isolated-from-main'),
            tone: 'ok',
          }
        : c.accountKind === 'master'
          ? {
              text: t('exchange-main-account-sub-account-recommended'),
              tone: 'warn',
            }
          : { text: '—', tone: 'faint' },
  },
];

const PERM_CHECKS: readonly BindCheckRow[] = [
  ...OSS_PERM_CHECKS,
  ...EDITION_BIND_CHECK_ROWS,
];

const TONE_CLS: Record<BindCheckTone, string> = {
  ok: 'text-success',
  warn: 'text-warning',
  down: 'text-destructive',
  faint: 'text-faint',
};

type DetectState =
  | 'idle'
  | 'checking'
  | 'passed'
  | 'blocked'
  | 'invalid'
  | 'error';

const DETECT_HINTS: Record<DetectState, string> = {
  idle: t('exchange-fill-required-fields-left-then-hit'),
  checking: t('exchange-verifying-keys-permissions-exchange'),
  passed: t('exchange-check-passed-connected'),
  blocked: t('exchange-check-did-not-pass-follow-guidance'),
  invalid: t('exchange-invalid-key-check-enter-again'),
  error: t('exchange-check-failed'),
};

/**
 * Local passphrase format validation: input that breaks the exchange's rules
 * is stopped right away, saving a wasted exchange check
 */
const PASSPHRASE_RULES: Record<
  string,
  { hint: string; validate: (v: string) => boolean }
> = {
  okx: {
    hint: t('exchange-okx-passphrase-8-32-characters-must'),
    validate: (v) =>
      v.length >= 8 &&
      v.length <= 32 &&
      /[a-z]/.test(v) &&
      /[A-Z]/.test(v) &&
      /\d/.test(v) &&
      /[^a-zA-Z0-9]/.test(v),
  },
  bitget: {
    hint: t('exchange-bitget-passphrase-8-32-letters-digits'),
    validate: (v) => /^[A-Za-z0-9]{8,32}$/.test(v),
  },
};

/**
 * Each exchange words its key creation UI differently, so the generic
 * "只勾选 读取 + 交易" (Only check Read + Trade) doesn't match the actual
 * options.
 * Here each exchange gets a guide you can follow against its UI; exchanges
 * without an entry use the generic copy.
 */
const KEY_CREATE_GUIDE: Record<
  string,
  { intro: string; steps: { label: string; text: string; tone?: 'warn' }[] }
> = {
  deribit: {
    intro: t('exchange-create-key-under-account-api-deribit'),
    steps: [
      {
        label: 'Account',
        text: t('exchange-choose-read-balances-positions-read-through'),
      },
      {
        label: 'Trade',
        text: t('exchange-choose-read-write-read-still-connects'),
      },
      {
        // Wallet's read_write includes withdrawal, and keys with withdrawal
        // are rejected by the binding gateway;
        // Hoko doesn't use the other groups (Block Trade, etc.), so keep them
        // at none to minimize the permission surface.
        label: t('exchange-every-other-group'),
        tone: 'warn',
        text: t('exchange-leave-wallet-block-trade-rest-none'),
      },
    ],
  },
  bitget: {
    intro: t('exchange-only-unified-account-mode-supported-upgrade'),
    steps: [
      {
        label: t('exchange-permissions'),
        text: t('exchange-choose-read-write-read-only-still'),
      },
      {
        // "管理" (Management) can't be skipped: the unified account files
        // "查询账户资产" (Query account assets) under it, so leaving it
        // unchecked means balances can't be read.
        // Don't select all: the "钱包" (Wallet) group includes withdrawal, and
        // keys with withdrawal are rejected by the binding gateway.
        label: t('exchange-business-type'),
        tone: 'warn',
        text: t('exchange-tick-only-manage-trade-under-unified'),
      },
    ],
  },
};

/**
 * API key shapes differ per exchange (Bitget always has a bg_ prefix), so the
 * placeholder gives a per-exchange sample
 */
const API_KEY_PLACEHOLDER: Record<string, string> = {
  bitget: 'bg_a1b2c3d4****************',
  deribit: 'hz8E****',
};
const DEFAULT_API_KEY_PLACEHOLDER = '8f2d-41ac-****-****';

/**
 * Credential field names differ per exchange: Deribit's creation page shows
 * Client ID / Client Secret, and with "API Key / Secret Key" users can't
 * match the UI. The stored fields are unchanged; only the display copy
 * changes.
 */
const CREDENTIAL_LABELS: Record<string, { apiKey: string; secretKey: string }> =
  {
    deribit: { apiKey: 'Client ID', secretKey: 'Client Secret' },
  };
const DEFAULT_CREDENTIAL_LABELS = {
  apiKey: 'API Key',
  secretKey: 'Secret Key',
};

/**
 * Title of the demo trading checkbox: exchanges name their simulated
 * environment differently (OKX/Bitget call it "模拟交易 / Demo Trading",
 * Deribit has a Test environment on a separate domain); if the copy doesn't
 * match, users won't dare check it.
 */
const SIMULATED_TITLE: Record<string, string> = {
  deribit: t('exchange-test-environment-api-key-test-deribit'),
};
const defaultSimulatedTitle = (name: string) =>
  t('exchange-demo-api-key-name-demo-trading', { name });
/**
 * Short form of the same name, used in body text like "已绑实盘不能改绑 X"
 * (live is bound, can't rebind to X)
 */
const SIMULATED_ENV_NAME: Record<string, string> = {
  deribit: t('exchange-test-environment'),
};

const SERVER_ERROR_TEXT: Record<string, string> = {
  passphrase_required: t('exchange-exchange-requires-passphrase-please-fill'),
  exchange_not_supported: t(
    'exchange-connecting-exchange-not-available-yet-okx',
  ),
  exchange_unavailable: t(
    'exchange-exchange-temporarily-unreachable-please-try-again',
  ),
  ip_whitelist_incomplete: t('exchange-keys-ip-allowlist-missing-hokos-egress'),
  classic_account_unsupported: t('exchange-classic-account-api-key-which-not'),
  master_key_required: t('exchange-environment-has-no-credential-master-key'),
  simulated_not_allowed: t(
    'exchange-demo-accounts-not-available-account-please',
  ),
  master_account_taken: t('exchange-master-account-api-key-belongs-one'),
  live_to_sim_forbidden: t(
    'exchange-exchange-already-has-live-account-connected',
  ),
  account_id_unavailable: t('exchange-exchange-didnt-return-account-uid-key'),
  concurrent_bind: t(
    'exchange-another-connection-request-just-finished-refresh',
  ),
  read_permission_required: t(
    'exchange-key-doesnt-have-account-read-permission',
  ),
};

/**
 * Binding count over the limit (#831): say which limit was hit, so the user
 * knows which side to unbind
 */
function accountLimitText(limit: { scope: 'exchange' | 'user'; max: number }) {
  return limit.scope === 'exchange'
    ? t('exchange-can-connect-up-max-accounts-per', {
        max: limit.max,
      })
    : t('exchange-each-hoko-account-can-connect-up', {
        max: limit.max,
      });
}

/** Step indicator (22px dots + 60px connectors, 12px font) */
function StepIndicator({ current }: { current: number }) {
  return (
    // No step bar on small screens: at 375px the three labels get truncated
    // into fragments like "选择交…", and the wizard is linear anyway — users
    // just click "下一步" (Next) and go, no map needed
    <div className='mb-5 hidden items-center text-[12px] md:flex'>
      {STEPS.map((label, i) => (
        <div key={label} className='flex min-w-0 items-center'>
          {i > 0 && (
            <span className='mx-3 h-px w-4 shrink-0 bg-input md:w-15' />
          )}
          <span
            className={cn(
              'flex items-center gap-2',
              i < current
                ? 'text-success'
                : i === current
                  ? 'font-semibold text-primary'
                  : 'text-faint',
            )}
          >
            <span
              className={cn(
                'inline-flex size-5.5 shrink-0 items-center justify-center rounded-full border text-[11px]',
                i < current
                  ? 'border-success bg-success-muted'
                  : i === current
                    ? 'border-primary bg-accent'
                    : 'border-input',
              )}
            >
              {i < current ? <Check size={12} /> : i + 1}
            </span>
            <span className='truncate'>{label}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * Permission summary of a connected key: e.g. "只读 + 交易" (Read-only +
 * Trade)
 */
function permissionsText(p: {
  read: boolean;
  trade: boolean;
  withdraw: boolean;
}): string {
  const parts = [
    p.read && t('exchange-read-only'),
    p.trade && t('exchange-trade'),
    p.withdraw && t('exchange-withdrawal'),
  ].filter(Boolean);
  return parts.length ? parts.join(' + ') : t('exchange-no-permissions');
}

export function ApiBindingPage() {
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  // Entered from the exchange API management list with ?exchange=: preselect
  // that exchange and skip step 1
  const preset = EXCHANGES.find((e) => e.name === searchParams.get('exchange'));
  const claim = EDITION_BIND_CLAIM;
  // The "只认领" (claim-only) mode checkbox (only when the seam provides it);
  // pre-checked when entered with ?mode=claim
  const [claimMode, setClaimMode] = useState(
    () => claim !== null && searchParams.get('mode') === 'claim',
  );
  /**
   * The claim failure's rejection reason (the seam's error code); the error
   * card takes its title and description from it
   */
  const [claimError, setClaimError] = useState<{
    error: string;
    egressIps?: string[];
  } | null>(null);
  // With a preset (an exchange clicked on the management page) or
  // ?mode=claim (from the invite page entry), land directly on step 2
  const [step, setStep] = useState(preset || claimMode ? 1 : 0);
  const [exchange, setExchange] = useState<(typeof EXCHANGES)[number]>(
    preset ?? EXCHANGES[0],
  );
  // Controlled inputs: plaintext lives only in component memory and is
  // submitted over TLS to the api for validation and envelope encryption;
  // never persisted on the frontend
  const [apiKey, setApiKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [simulated, setSimulated] = useState(false);
  const [detect, setDetect] = useState<DetectState>('idle');
  const [check, setCheck] = useState<ApiKeyCheckResult | null>(null);
  const [errorText, setErrorText] = useState('');
  // Request sequence number: input changes invalidate in-flight requests'
  // results
  const seqRef = useRef(0);
  const [copiedIp, setCopiedIp] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Plaintext reveal toggles for sensitive fields (keyed by field name)
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  // Demo trading → live rebind confirmation dialog: once confirmed, resubmit
  // with confirmClear (the server clears the local order ledger)
  const [simToLiveOpen, setSimToLiveOpen] = useState(false);
  // Dialog for a rejected rebind to another account (the old account still
  // has in-flight orders/positions)
  const [pendingActivityOpen, setPendingActivityOpen] = useState(false);
  /**
   * Small screens put the "权限检测" (Permission check) into a ModalSheet:
   * the wide-screen column gets pushed to the bottom of the form on narrow
   * screens, and after clicking "检测并绑定" (Check and bind) users would have
   * to scroll down themselves to see the result. It pops up on click, spins
   * inside the dialog while checking, shows the result (success / blocked /
   * invalid) in the same place, with a single "关闭" (Close) exit.
   * useMediaQuery rather than a CSS breakpoint: the two breakpoints render
   * different trees; hiding one with hidden would leave wide screens with an
   * open, CSS-hidden dialog mounted (with focus and scroll locks still in
   * effect).
   */
  const isMobile = useMediaQuery('(max-width: 767px)');
  const [checkSheetOpen, setCheckSheetOpen] = useState(false);
  /**
   * Actually bound (≠ merely passing the check): the small-screen dialog
   * shows its success state and exit based on this
   */
  const [bound, setBound] = useState(false);

  // This page is entered directly only by first-time users who have "never
  // bound"; users with existing bindings visiting without ?exchange=
  // (bookmark / typed URL) are sent to the "交易所 API 管理" (Exchange API
  // management) list to pick an exchange. Only intercepted on step 1: going
  // straight to step 2 with a preset is unaffected, and a first-time user
  // isn't kicked out when the list refreshes after binding succeeds (on to
  // step 3)
  const navigate = useNavigate();
  const { data: boundAccounts } = useExchangeAccounts();
  const accountLimits = useAccountLimits();
  // Claim mode isn't intercepted: people claiming have most likely bound a
  // trading account already, and the entry (?mode=claim) leads straight here
  // anyway
  useEffect(() => {
    if (
      !preset &&
      !claimMode &&
      step === 0 &&
      boundAccounts &&
      boundAccounts.length > 0
    ) {
      void navigate('/exchange-api', { replace: true });
    }
  }, [preset, claimMode, step, boundAccounts, navigate]);

  // Existing bindings for the current exchange: step 2 shows the masked key
  // and permissions at the top, explaining rebind behavior
  const boundForExchange = (boundAccounts ?? []).filter(
    (a) => a.exchange === exchange.id,
  );
  // Live already bound on this exchange: the demo trading checkbox is hidden
  // entirely (the server's live_to_sim_forbidden enforces the same rule as a
  // fallback); switching to the practice environment requires unbinding
  // first. Not affected when only demo trading is bound; demo trading → live
  // still goes through the confirmation dialog.
  // This doesn't apply in multi-account mode (#831): another environment is
  // another account, added as a new row, overwriting nothing
  const liveBound =
    !MULTI_ACCOUNTS_PER_EXCHANGE && boundForExchange.some((a) => !a.simulated);
  /**
   * This exchange is fully bound (multi-account: per-exchange / total limit
   * reached; not checked for single key, where binding again replaces it)
   */
  const limitReached =
    MULTI_ACCOUNTS_PER_EXCHANGE &&
    exchangeFull(
      (boundAccounts ?? []).map((a) => a.exchange),
      exchange.id,
      accountLimits,
    );
  /**
   * Whether the demo trading path is open to this account (server-side
   * allowlist, see the api's lib/simulated-access.ts).
   * Unknown (loading / failed) renders as not open: the binding endpoint is
   * the same gate, and drawing the checkbox first only to be rejected by the
   * server is harder to understand. Every branch on the page that mentions
   * "模拟盘" (demo trading) hangs on this check; otherwise you'd get
   * self-contradictory guidance like "no checkbox, yet the error tells the
   * user to check it".
   */
  const simulatedAllowed = useSimulatedAccess();
  /**
   * Whether claim mode is in effect right now: checked, and the selected
   * exchange is on the seam's list. When not on the list (Deribit) the
   * checkbox is grayed out with an explanation, and the checked state is kept
   * — switching back to OKX / Bitget doesn't require checking it again.
   */
  const claimSupported = claim?.exchanges.includes(exchange.id) ?? false;
  const claiming = claim !== null && claimMode && claimSupported;
  // Claims accept live keys only: the demo trading checkbox isn't shown at
  // all
  const simulatedOffered =
    exchange.supportsSimulated && simulatedAllowed === true && !claiming;
  const keyGuide = claiming
    ? claim.guide[exchange.id]
    : KEY_CREATE_GUIDE[exchange.id];
  const apiKeyPlaceholder =
    API_KEY_PLACEHOLDER[exchange.id] ?? DEFAULT_API_KEY_PLACEHOLDER;
  const credLabels =
    CREDENTIAL_LABELS[exchange.id] ?? DEFAULT_CREDENTIAL_LABELS;

  const busy = detect === 'checking';
  // The request's egress IP isn't in this key's whitelist (≠ the key itself
  // being wrong). The check lives on the server (isIpRejection in
  // @hoko/schemas): this used to recognize only OKX 50110, and Bitget 40018
  // and Deribit 13009+bad_ip all fell into "Key 无效" (Key invalid) (Issue
  // #407)
  const isIpRejected = check?.reason?.ipRejected === true;
  // Key doesn't match the selected environment (both ways: demo trading not
  // checked but a demo trading key entered, or vice versa)
  // OKX 50101; Bitget 40099 (paptrading header missing / extra)
  const isEnvMismatch = ENV_MISMATCH_CODES.has(check?.reason?.code ?? '');
  // Passphrase format error: when the input is non-empty and breaks the
  // exchange's rules, show a hint and disable submit
  const passphraseRule = exchange.needPassphrase
    ? PASSPHRASE_RULES[exchange.id]
    : undefined;
  const passphraseError =
    passphraseRule &&
    passphrase.trim() !== '' &&
    !passphraseRule.validate(passphrase.trim())
      ? passphraseRule.hint
      : '';
  const allFilled =
    apiKey.trim() !== '' &&
    secretKey.trim() !== '' &&
    (!exchange.needPassphrase ||
      (passphrase.trim() !== '' && !passphraseError));

  useEffect(
    () => () => {
      seqRef.current++; // after unmount, drop in-flight check results
    },
    [],
  );

  // When the checkbox disappears, reset its checked state too; otherwise
  // simulated stays true → the submission is sure to be rejected by the
  // server.
  // Both disappearance paths must be handled: liveBound determined after the
  // bound list arrives asynchronously (the user may already have checked it),
  // and switching to an exchange without demo trading / the capability
  // verdict flipping to not open.
  useEffect(() => {
    if ((liveBound || !simulatedOffered) && simulated) setSimulated(false);
  }, [liveBound, simulatedOffered, simulated]);

  // Any input change invalidates old check results (including in-flight
  // requests)
  const invalidateDetect = () => {
    seqRef.current++;
    setDetect('idle');
    setCheck(null);
    setErrorText('');
    setClaimError(null);
  };

  const credentialsPayload = (
    simulatedValue: boolean,
    confirmClear: boolean,
  ) => {
    const payload = {
      exchange: exchange.id,
      apiKey: apiKey.trim(),
      apiSecret: secretKey.trim(),
      ...(exchange.needPassphrase ? { passphrase: passphrase.trim() } : {}),
      ...(simulatedOffered && simulatedValue ? { simulated: true } : {}),
      ...(confirmClear ? { confirmClear: true } : {}),
    };
    // This is the only place plaintext credentials exist in the browser.
    // Once registered in the redaction table, this literal is replaced in any
    // event leaving the browser (exception messages, analytics properties) —
    // the frontend posthog-js has capture_exceptions on, and exception
    // messages aren't under our control.
    // Registered at submit time, not on every keystroke: registering per
    // character would fill the table with partial keys.
    registerSecretsIn(payload);
    return payload;
  };

  const applyCheck = (result: ApiKeyCheckResult) => {
    setCheck(result);
    if (!result.valid) setDetect('invalid');
    // A whitelist missing our IP is a blocker just like withdrawal
    // permission: the server's ip_whitelist_incomplete also returns the check
    // and comes through here; both sides use the same missingEgressIps check,
    // so one side can't block while the other shows "检测通过" (Check passed)
    else if (
      hasBlockedPermissions(result) ||
      missingEgressIps(result, EGRESS_IPS).length
    )
      setDetect('blocked');
    else setDetect('passed');
  };

  const fail = (error?: string) => {
    // The single funnel for binding failures: all branches (check failed,
    // network failure, server rejection) end up here, so tracking it in this
    // one place can't miss any
    trackEvent('exchange_binding_failed', {
      exchange,
      error_code: error ?? 'unknown',
    });
    setErrorText(
      SERVER_ERROR_TEXT[error ?? ''] ??
        t('exchange-check-failed-please-try-again-shortly'),
    );
    setDetect('error');
  };

  // With multiple IPs, copy one at a time: remember which one was just copied
  // (not a boolean), otherwise both rows would show a checkmark.
  // The timer lives in a ref: clicking a second IP right after cancels the
  // previous reset first, so the new checkmark doesn't vanish early.
  const copyIp = (ip: string) => {
    void navigator.clipboard?.writeText(ip).catch(() => {});
    setCopiedIp(ip);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedIp(null), 3000);
  };

  // Check and bind: one click does the permission check and binding (once
  // the server's check passes it's stored with envelope encryption; invalid
  // key / withdrawal permission blocks are intercepted by the server and
  // returned with the check result for the right-hand card)
  const detectAndBind = async (opts?: {
    simulated?: boolean;
    confirmClear?: boolean;
  }) => {
    if (!allFilled || busy) return;
    if (claiming) {
      await submitClaim();
      return;
    }
    const nextSimulated = opts?.simulated ?? simulated;
    // Demo trading → live: show the confirmation dialog first (after binding,
    // the old demo trading orders/positions data is cleared); once confirmed,
    // re-enter with confirmClear; the server has the same guard as a fallback
    // (clear_confirm_required)
    if (
      !MULTI_ACCOUNTS_PER_EXCHANGE &&
      !opts?.confirmClear &&
      !nextSimulated &&
      boundForExchange.some((a) => a.simulated)
    ) {
      setSimToLiveOpen(true);
      return;
    }
    const seq = ++seqRef.current;
    trackEvent('exchange_binding_submitted', {
      exchange,
      simulated: nextSimulated,
    });
    if (isMobile) setCheckSheetOpen(true);
    setDetect('checking');
    setCheck(null);
    setErrorText('');
    try {
      const res = await api['exchange-accounts'].$post({
        json: credentialsPayload(nextSimulated, opts?.confirmClear ?? false),
      });
      const body = await res.json();
      if (seq !== seqRef.current) return; // input changed, drop stale result
      if (res.ok && 'id' in body) {
        if (body.check) setCheck(body.check);
        setDetect('passed');
        // Refresh the bound list: the top connection status, trading page
        // guards and exchange management page all depend on this query
        void queryClient.invalidateQueries({ queryKey: ['exchange-accounts'] });
        trackEvent('exchange_binding_succeeded', {
          exchange,
          simulated: nextSimulated,
        });
        setBound(true);
        // Small screens skip step 3: the success receipt is in the dialog,
        // and closing it returns to "交易所 API 管理" (Exchange API
        // management)
        if (!isMobile) setStep(2);
      } else if ('error' in body) {
        if (body.error === 'pending_activity') {
          // Rebind to another account rejected: the old account still has
          // in-flight orders/positions; show a dialog rather than an error card
          setDetect('idle');
          setPendingActivityOpen(true);
        } else if (body.error === 'live_to_sim_forbidden') {
          // Fallback: the local bound list is stale (the checkbox should
          // already have been hidden). Reset the checkbox and refresh the
          // list, returning the page to its "live only" shape, then write the
          // reason into the error card
          setSimulated(false);
          void queryClient.invalidateQueries({
            queryKey: ['exchange-accounts'],
          });
          fail(body.error);
        } else if (body.error === 'account_limit' && body.limit) {
          trackEvent('exchange_binding_failed', {
            exchange,
            error_code: `account_limit:${body.limit.scope}`,
          });
          setErrorText(accountLimitText(body.limit));
          setDetect('error');
        } else if (body.error === 'clear_confirm_required') {
          // The server's fallback hit (local bound list stale, etc.): show
          // the confirmation dialog belatedly
          setDetect('idle');
          setSimToLiveOpen(true);
        } else if (body.check) applyCheck(body.check);
        else fail(body.error);
      }
    } catch {
      if (seq === seqRef.current) fail('exchange_unavailable');
    }
  };

  /**
   * Submit for the "只认领" (claim-only) mode: goes through the seam's submit
   * (the implementation isn't on the open-source path); on success return to
   * the exchange API management page (where claimed accounts are listed), on
   * failure land on the same error card.
   */
  const submitClaim = async () => {
    if (!claiming) return;
    const seq = ++seqRef.current;
    if (isMobile) setCheckSheetOpen(true);
    setDetect('checking');
    setClaimError(null);
    setErrorText('');
    const payload = {
      exchange: exchange.id,
      apiKey: apiKey.trim(),
      apiSecret: secretKey.trim(),
      passphrase: passphrase.trim(),
    };
    // Same as credentialsPayload: a place where plaintext credentials appear
    // in the browser; register in the redaction table at submit time
    registerSecretsIn(payload);
    const result = await claim.submit(payload, queryClient);
    if (seq !== seqRef.current) return;
    if (result.ok) {
      setCheckSheetOpen(false);
      toast.success(claim.successToast);
      void navigate('/exchange-api', { replace: true });
      return;
    }
    setClaimError(result);
    setDetect('error');
  };

  // On environment mismatch, toggle the demo trading checkbox and recheck in
  // one click (setState is async, so check parameters are passed directly)
  const retryWithSimulated = (next: boolean) => {
    setSimulated(next);
    void detectAndBind({ simulated: next });
  };

  /**
   * The single exit of the small-screen check dialog. If binding already
   * succeeded, go back to "交易所 API 管理" (Exchange API management) — the
   * key-filled form behind it is meaningless by then (on wide screens the
   * step 3 receipt does this job).
   */
  const closeCheckSheet = () => {
    if (busy) return;
    setCheckSheetOpen(false);
    if (bound) void navigate('/exchange-api', { replace: true });
  };

  /**
   * Our egress IPs missing from the whitelist (non-empty → binding blocked;
   * rationale at missingEgressIps in schemas)
   */
  const missingIps = check ? missingEgressIps(check, EGRESS_IPS) : [];

  /**
   * The check rows actually shown for the current exchange / check result
   * (rows whose available returns false take no row)
   */
  const visibleChecks = PERM_CHECKS.filter(
    (r) => r.available?.({ exchange, check }) ?? true,
  );

  /** A check row's inline display in the current state */
  const checkRow = (r: (typeof PERM_CHECKS)[number]) => {
    if (detect === 'checking')
      return {
        text: t('exchange-checking'),
        cls: 'animate-pulse text-faint',
        box: '',
      };
    if (detect === 'invalid') return { text: '—', cls: 'text-faint', box: '' };
    if ((detect === 'passed' || detect === 'blocked') && check) {
      const { text, tone } = r.result(check, exchange.id);
      const { ResultText } = r;
      return {
        text: ResultText ? (
          <ResultText check={check} exchangeId={exchange.id} />
        ) : (
          text
        ),
        cls: TONE_CLS[tone],
        box:
          tone === 'down'
            ? 'border-destructive/30 bg-destructive-muted'
            : tone === 'ok'
              ? 'border-success/30 bg-success-muted'
              : '',
      };
    }
    return { text: r.expect, cls: 'text-faint', box: '' }; // idle / error
  };

  /**
   * Permission check panel (check rows + remedies for blocked/invalid). On
   * wide screens it's the column right of the form; on small screens it goes
   * into a ModalSheet — the same JSX, only mounted in different places.
   */
  const checkPanel = (
    <div className='flex flex-col gap-3'>
      <div className='rounded-lg border border-input bg-card p-4.5'>
        <div className='mb-1 font-semibold text-[13px]'>
          {t('exchange-permission-check')}
        </div>
        <div
          className={cn(
            'mb-3 text-[11px]',
            detect === 'invalid' || detect === 'error'
              ? 'text-destructive'
              : 'text-faint',
          )}
        >
          {detect === 'error'
            ? errorText
            : detect === 'invalid' && isIpRejected
              ? t('exchange-requests-ip-not-keys-allowlist')
              : detect === 'invalid' && isEnvMismatch
                ? simulated
                  ? t('exchange-key-belongs-live-environment-clear-demo')
                  : simulatedOffered
                    ? t('exchange-key-belongs-demo-environment-tick-demo')
                    : t('exchange-key-belongs-demo-environment-only-live')
                : DETECT_HINTS[detect]}
        </div>
        <div className='flex flex-col gap-2 text-[12px]'>
          {visibleChecks.map((r) => {
            const row = checkRow(r);
            return (
              <div
                key={r.label}
                className={cn(
                  'flex items-center justify-between gap-3 rounded-md border px-3 py-2',
                  row.box || 'border-input bg-background',
                )}
              >
                <span>{r.label}</span>
                <span className={row.cls}>{row.text}</span>
              </div>
            );
          })}
        </div>
      </div>

      {detect === 'blocked' && (
        <div className='rounded-lg border border-destructive/30 bg-destructive-muted p-4.5'>
          <div className='mb-2 font-bold text-[13px] text-destructive'>
            {tNodes('exchange-v0-connecting-blocked', {
              v0: missingIps.length
                ? t('exchange-hokos-egress-ip-missing-from-allowlist')
                : check?.permissions.withdraw
                  ? t('exchange-withdrawal-permission-detected')
                  : t('exchange-unrecognized-permissions-detected'),
            })}
          </div>
          <div className='text-[12px] text-muted-foreground'>
            {missingIps.length
              ? tNodes('exchange-configured-ip-allowlist-key-but-hokos', {
                  v0: (
                    <strong className='font-mono'>
                      {missingIps.join(joinSep())}
                    </strong>
                  ),
                  v1: <strong>{t('exchange-moment-actually-fires')}</strong>,
                  v2: exchange.name,
                })
              : check?.permissions.withdraw
                ? tNodes('exchange-keep-assets-safe-hoko-does-not', {
                    v0: exchange.name,
                  })
                : tNodes('exchange-key-carries-permissions-hoko-does-not', {
                    v0: (
                      <strong>{check?.unknownScopes?.join(joinSep())}</strong>
                    ),
                  })}
          </div>
          <button
            type='button'
            className='mt-3 min-h-11 w-full rounded-md border border-destructive py-2 text-center font-semibold text-[12px] text-destructive'
          >
            {missingIps.length
              ? t('exchange-how-configure-ip-allowlist')
              : t('exchange-how-change-key-permissions')}
          </button>
        </div>
      )}

      {detect === 'invalid' && (
        <div className='rounded-lg border border-destructive/30 bg-destructive-muted p-4.5'>
          <div className='mb-2 font-bold text-[13px] text-destructive'>
            {isIpRejected
              ? t('exchange-ip-not-allowlist')
              : isEnvMismatch
                ? t('exchange-key-does-not-match-selected-environment')
                : t('exchange-invalid-key')}
          </div>
          <div className='text-[12px] text-muted-foreground'>
            {isIpRejected ? (
              tNodes('exchange-key-has-ip-allowlist-requests-egress', {
                v0: check?.reason?.egressIps?.length
                  ? t('exchange-add-each-measured-egress-ips-below')
                  : t('exchange-note-if-machine-running-proxy-vpn'),
              })
            ) : isEnvMismatch ? (
              simulated ? (
                tNodes('exchange-ticked-demo-but-v0-says-key', {
                  v0: exchange.name,
                })
              ) : !simulatedOffered ? (
                tNodes('exchange-key-created-v0-demo-trading-only', {
                  v0: exchange.name,
                })
              ) : liveBound ? (
                tNodes('exchange-key-created-v0-demo-trading-live', {
                  v0: exchange.name,
                })
              ) : (
                tNodes('exchange-key-created-v0-demo-trading-tick', {
                  v0: exchange.name,
                })
              )
            ) : (
              <>
                {t(
                  'exchange-exchange-rejected-these-credentials-apikey-secretkey',
                  {
                    exchange: exchange.name,
                    apiKey: credLabels.apiKey,
                    secretKey: credLabels.secretKey,
                    passphrase: exchange.needPassphrase
                      ? t('exchange-passphrase')
                      : '',
                  },
                )}
                {/* Deribit's live/Test account systems are separate, and a
                          cross-environment check only reports
                          invalid_credentials, so "environment mismatch" can't
                          be detected → the hint can only go here */}
                {exchange.id === 'deribit' &&
                  (simulated
                    ? t('exchange-if-key-created-live-www-deribit')
                    : !simulatedOffered
                      ? t('exchange-only-keys-created-live-www-deribit')
                      : liveBound
                        ? t('exchange-live-account-already-connected-so-only')
                        : t('exchange-if-key-created-test-environment-test'))}
              </>
            )}
          </div>
          {isEnvMismatch && simulatedOffered && !(liveBound && !simulated) && (
            <button
              type='button'
              onClick={() => retryWithSimulated(!simulated)}
              className='mt-3 min-h-11 w-full rounded-md border border-destructive py-2 text-center font-semibold text-[12px] text-destructive'
            >
              {simulated
                ? t('exchange-clear-demo-checkbox-check-again')
                : t('exchange-tick-demo-checkbox-check-again')}
            </button>
          )}
          {isIpRejected && !!check?.reason?.egressIps?.length && (
            <div className='mt-2.5 flex flex-col gap-1.5'>
              {check.reason.egressIps.map((ip) => (
                <div
                  key={ip}
                  className='break-all rounded border border-input bg-background/60 px-2.5 py-1.5 font-mono font-semibold text-[12px]'
                >
                  {ip}
                </div>
              ))}
              <div className='text-[11px] text-faint'>
                {tNodes('exchange-behind-proxy-ips-above-may-still', {
                  v0: exchange.name,
                  v1: exchange.name,
                })}
              </div>
            </div>
          )}
          {check?.reason?.message && (
            <div className='mt-2.5 rounded bg-background/60 px-2.5 py-1.5 font-mono text-[11px] text-faint'>
              {exchange.name}: {check.reason.message}
              {check.reason.code ? ` (${check.reason.code})` : ''}
            </div>
          )}
        </div>
      )}
    </div>
  );

  /**
   * Check panel for the "只认领" (claim-only) mode: card and error card
   * styles match checkPanel above, only the check rows are replaced with the
   * seam's preview rows (read-only / live), and the rejection copy also comes
   * from the seam.
   */
  const claimPanel = claiming ? (
    <div className='flex flex-col gap-3'>
      <div className='rounded-lg border border-input bg-card p-4.5'>
        <div className='mb-1 font-semibold text-[13px]'>{claim.panelTitle}</div>
        <div
          className={cn(
            'mb-3 text-[11px]',
            detect === 'error' ? 'text-destructive' : 'text-faint',
          )}
        >
          {detect === 'error' && claimError
            ? claim.errorTitle(claimError.error)
            : detect === 'checking'
              ? claim.checkingHint
              : claim.idleHint}
        </div>
        <div className='flex flex-col gap-2 text-[12px]'>
          {claim.checkRows.map((r) => (
            <div
              key={r.label}
              className='flex items-center justify-between gap-3 rounded-md border border-input bg-background px-3 py-2'
            >
              <span>{r.label}</span>
              <span
                className={
                  detect === 'checking'
                    ? 'animate-pulse text-faint'
                    : 'text-faint'
                }
              >
                {detect === 'checking' ? t('exchange-checking') : r.expect}
              </span>
            </div>
          ))}
        </div>
      </div>
      {detect === 'error' && claimError && (
        <div className='rounded-lg border border-destructive/30 bg-destructive-muted p-4.5'>
          <div className='mb-2 font-bold text-[13px] text-destructive'>
            {claim.errorTitle(claimError.error)}
          </div>
          <div className='text-[12px] text-muted-foreground'>
            {claim.errorText(claimError.error)}
          </div>
          {!!claimError.egressIps?.length && (
            <div className='mt-2.5 flex flex-col gap-1.5'>
              {claimError.egressIps.map((ip) => (
                <div
                  key={ip}
                  className='break-all rounded border border-input bg-background/60 px-2.5 py-1.5 font-mono font-semibold text-[12px]'
                >
                  {ip}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  ) : null;
  const panel = claimPanel ?? checkPanel;

  /**
   * The "只认领" (claim-only) mode checkbox (one below the exchange picker in
   * step 1, one at the top of the step 2 form). Not rendered at all when the
   * seam doesn't provide it or the selected exchange doesn't support claiming
   * (Deribit), see BindClaimMode.exchanges
   */
  const claimOption = claim && claimSupported && (
    <label className='flex cursor-pointer items-start gap-2.5 rounded-md border border-input bg-background px-3 py-2.5 text-[12px]'>
      <input
        type='checkbox'
        checked={claiming}
        disabled={busy}
        onChange={(e) => {
          setClaimMode(e.target.checked);
          invalidateDetect();
        }}
        className='mt-0.5 size-3.5 shrink-0 accent-primary'
      />
      <span className='min-w-0'>
        <span className='block font-medium'>{claim.optionLabel}</span>
        <span className='mt-0.5 block text-[11px] text-faint'>
          {claim.optionDesc}
        </span>
      </span>
    </label>
  );

  return (
    <section className='mx-auto max-w-5xl px-4 py-4 md:px-6 md:py-6'>
      <div className='mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1'>
        {/* Small screens don't say "3 步" (3 steps): the step bar is already
            hidden on narrow screens, so a title saying "3 步" would be a
            promise nobody can count */}
        <h1 className='font-semibold text-[18px]'>
          {claiming ? (
            claim.heading
          ) : (
            <>
              <span className='md:hidden'>{t('exchange-connect-api-key')}</span>
              <span className='hidden md:inline'>
                {t('exchange-connect-api-key-3-steps')}
              </span>
            </>
          )}
        </h1>
      </div>

      <StepIndicator current={step} />

      {/* Step 1: pick an exchange */}
      {step === 0 && (
        <div>
          <div className='grid grid-cols-1 gap-3 md:grid-cols-3'>
            {EXCHANGES.map((ex) => {
              const selected = ex.name === exchange.name;
              return (
                <button
                  key={ex.name}
                  type='button'
                  onClick={() => {
                    setExchange(ex);
                    setSimulated(false);
                    invalidateDetect();
                  }}
                  className={cn(
                    'flex min-h-11 items-center gap-3 rounded-lg border p-4 text-left hover:border-primary',
                    selected
                      ? 'border-primary bg-accent text-accent-foreground'
                      : 'border-input bg-card',
                  )}
                >
                  <img
                    src={ex.logo}
                    alt={ex.name}
                    className='size-8.5 shrink-0 rounded-lg'
                  />
                  <span className='min-w-0'>
                    <span className='block font-bold text-[14px]'>
                      {ex.name}
                    </span>
                    <span
                      className={cn(
                        'block text-[11px]',
                        selected
                          ? 'text-accent-foreground/80'
                          : 'text-muted-foreground',
                      )}
                    >
                      {ex.desc}
                    </span>
                  </span>
                  {selected && (
                    <Check
                      size={16}
                      className='ml-auto shrink-0 text-primary'
                    />
                  )}
                </button>
              );
            })}
          </div>
          {claimOption && <div className='mt-3'>{claimOption}</div>}
          <button
            type='button'
            onClick={() => {
              trackEvent('exchange_binding_started', { exchange });
              setStep(1);
            }}
            className='mt-4 min-h-11 w-full rounded-md bg-primary py-3 text-center font-bold text-[14px] text-primary-foreground hover:brightness-108 md:w-60'
          >
            {t('exchange-next')}
          </button>
          {/* For a user with no exchange account at all this is a dead end:
              the only way out, "下一步" (Next), leads into a form they can't
              fill a key into. Same component as the empty state, so the way
              out converges in one place.
              Not shown in claim mode: people claiming already have an
              exchange account they trade on, and "还没有账户？" (No account
              yet?) is noise to them. Width follows the text (md:w-auto); a
              fixed width would wrap English into four lines */}
          {!claiming && <RegisterExchangePicker className='mt-3 md:w-auto' />}
        </div>
      )}

      {/* Step 2: create and enter the API Key (permissions checked
          automatically on blur) */}
      {step === 1 && (
        <div className='grid grid-cols-1 gap-4 md:grid-cols-[1fr_420px]'>
          <div className='rounded-lg border border-input bg-card p-5'>
            <div className='mb-3.5 flex flex-wrap items-center gap-2.5'>
              <img
                src={exchange.logo}
                alt={exchange.name}
                className='size-8.5 shrink-0 rounded-lg'
              />
              {/* basis-0: with the outer flex-wrap, an auto basis
                  (=max-content) would push this whole block to the next line,
                  leaving the logo alone on its own line */}
              <div className='min-w-0 flex-1 basis-0'>
                <div className='font-bold text-[14px]'>
                  {exchange.name} · {claiming ? claim.keyTitle : 'API Key'}
                </div>
                <div className='text-[11px] text-muted-foreground'>
                  {keyGuide
                    ? keyGuide.intro
                    : tNodes('exchange-create-under-api-management-v0-tick', {
                        v0: exchange.name,
                        v1: (
                          <b className='text-success'>
                            {t('exchange-read-trade')}
                          </b>
                        ),
                        v2: <b>{t('exchange-sub-account')}</b>,
                      })}
                </div>
              </div>
              {/* "Step-by-step guide →" removed for now (2026-10-14): it never
                  had a click handler and was a button that did nothing; add it
                  back at the right end of the title row once a tutorial page
                  exists */}
            </div>

            {claimOption && <div className='mb-3.5'>{claimOption}</div>}

            {/* Exchange-specific checkbox guide: explains item by item using
                the field names on that exchange's creation page */}
            {keyGuide && (
              <ol className='mb-3.5 flex flex-col gap-1.5 rounded-md border border-input bg-background px-3 py-2.5 text-[12px]'>
                {keyGuide.steps.map((s, i) => (
                  <li key={s.label} className='flex gap-2'>
                    <span className='shrink-0 text-faint'>{i + 1}.</span>
                    <span className='min-w-0'>
                      <b
                        className={
                          s.tone === 'warn' ? 'text-warning' : 'text-success'
                        }
                      >
                        {s.label}
                      </b>
                      <span className='text-muted-foreground'>
                        {tNodes('exchange-colon-v0', { v0: s.text })}
                      </span>
                    </span>
                  </li>
                ))}
              </ol>
            )}

            {/* Existing binding on this exchange → show the masked key and
                permissions, explaining rebind behavior */}
            {!claiming && boundForExchange.length > 0 && (
              <div className='mb-3.5 rounded-md border border-success/30 bg-success-muted px-3 py-2.5 text-[12px]'>
                {boundForExchange.map((a) => (
                  <div
                    key={a.id}
                    className='flex flex-wrap items-center gap-x-2 gap-y-1'
                  >
                    <span className='flex items-center gap-1 font-medium text-success'>
                      {tNodes('exchange-v0-api-key-connected', {
                        v0: <CheckCircle2 size={13} />,
                      })}
                    </span>
                    <span className='font-mono'>
                      {a.apiKeyMasked ?? t('exchange-masked-secret')}
                    </span>
                    {a.check && (
                      <span className='text-muted-foreground'>
                        {tNodes('exchange-paren-v0', {
                          v0: permissionsText(a.check.permissions),
                        })}
                      </span>
                    )}
                    {a.simulated && (
                      <span className='rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 font-medium text-[10px] text-warning'>
                        {t('shell-demo')}
                      </span>
                    )}
                  </div>
                ))}
                <div className='mt-1.5 text-[11px] text-faint'>
                  {MULTI_ACCOUNTS_PER_EXCHANGE
                    ? t('exchange-reconnecting-same-account-same-uid-replaces')
                    : t('exchange-only-one-api-key-per-exchange')}
                </div>
                {limitReached && (
                  // Submit isn't disabled: replacing the key of a bound
                  // account isn't subject to the limit; only new accounts are
                  // rejected
                  <div className='mt-1 text-[11px] text-warning'>
                    {t('exchange-limit-reached-connecting-new-account-refused')}
                  </div>
                )}
              </div>
            )}

            <div className='mb-3.5 flex flex-col gap-2.5 text-[12px]'>
              {(
                [
                  {
                    label: credLabels.apiKey,
                    value: apiKey,
                    set: setApiKey,
                    ph: apiKeyPlaceholder,
                    mask: false,
                  },
                  {
                    label: credLabels.secretKey,
                    value: secretKey,
                    set: setSecretKey,
                    ph: '••••••••••••••••••••',
                    mask: true,
                  },
                  ...(exchange.needPassphrase
                    ? [
                        {
                          label: 'Passphrase',
                          value: passphrase,
                          set: setPassphrase,
                          ph: '••••••••',
                          mask: true,
                          error: passphraseError,
                        },
                      ]
                    : []),
                ] as {
                  label: string;
                  value: string;
                  set: (v: string) => void;
                  ph: string;
                  mask: boolean;
                  error?: string;
                }[]
              ).map((f) => {
                const shown = !f.mask || !!revealed[f.label];
                return (
                  <label
                    key={f.label}
                    className={cn(
                      'block rounded-md border bg-background px-3 py-3',
                      f.error ? 'border-destructive/50' : 'border-input',
                    )}
                  >
                    <span className='text-faint'>{f.label}</span>
                    <span className='mt-1.5 flex items-center gap-2'>
                      {/* Not type=password: a key is no login
                          (lib/secret-input.ts) */}
                      <input
                        {...SECRET_INPUT_ATTRS}
                        value={f.value}
                        onChange={(e) => {
                          f.set(e.target.value);
                          invalidateDetect();
                        }}
                        placeholder={f.ph}
                        className={cn(
                          'block w-full bg-transparent font-medium font-mono text-[12px] outline-none placeholder:text-faint',
                          !shown && SECRET_MASK,
                        )}
                      />
                      {f.mask && (
                        <button
                          type='button'
                          disabled={busy}
                          onClick={() =>
                            setRevealed((r) => ({
                              ...r,
                              [f.label]: !r[f.label],
                            }))
                          }
                          aria-label={
                            shown
                              ? t('exchange-hide-label', { label: f.label })
                              : t('exchange-show-label', { label: f.label })
                          }
                          className='shrink-0 text-faint hover:text-foreground disabled:opacity-50'
                        >
                          {shown ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      )}
                    </span>
                    {f.error && (
                      <span className='mt-1 block text-[11px] text-destructive'>
                        {f.error}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>

            {simulatedOffered && liveBound && (
              <div className='mb-3.5 rounded-md border border-input bg-background px-3 py-2.5 text-[12px] text-muted-foreground'>
                {tNodes('exchange-v0-v1-disconnect-current-live-account', {
                  v0: t('exchange-live-account-already-connected-so-can'),
                  v1: SIMULATED_ENV_NAME[exchange.id] ?? t('shell-demo'),
                  v2: (
                    <Link to='/exchange-api' className='mx-0.5 text-primary'>
                      {t('shell-exchange-api')}
                    </Link>
                  ),
                })}
              </div>
            )}

            {simulatedOffered && !liveBound && (
              <label className='mb-3.5 flex cursor-pointer items-start gap-2.5 rounded-md border border-input bg-background px-3 py-2.5 text-[12px]'>
                <input
                  type='checkbox'
                  checked={simulated}
                  disabled={busy}
                  onChange={(e) => {
                    setSimulated(e.target.checked);
                    invalidateDetect();
                  }}
                  className='mt-0.5 size-3.5 shrink-0 accent-primary'
                />
                <span className='min-w-0'>
                  <span className='block font-medium'>
                    {SIMULATED_TITLE[exchange.id] ??
                      defaultSimulatedTitle(exchange.name)}
                  </span>
                  <span className='mt-0.5 block text-[11px] text-faint'>
                    {t(
                      'exchange-demo-balances-orders-simulated-once-connected',
                    )}
                  </span>
                </span>
              </label>
            )}

            {EGRESS_IPS.length > 0 && (
              <div className='mb-3.5 rounded-md border border-accent-border bg-accent px-3 py-2.5 text-[12px]'>
                <span className='text-muted-foreground'>
                  {tNodes('exchange-ip-allowlist-recommended-add-v1-key', {
                    v0: exchange.name,
                    v1:
                      EGRESS_IPS.length > 1
                        ? t('exchange-all-fixed-egress-ips-below')
                        : t('exchange-fixed-egress-ip'),
                  })}
                </span>
                {/* One per line + individual copy: multiple IPs squeezed on
                    one line are hard to read, and you couldn't copy just one */}
                <div className='mt-1.5 flex flex-col gap-1'>
                  {EGRESS_IPS.map((ip) => (
                    <button
                      key={ip}
                      type='button'
                      onClick={() => copyIp(ip)}
                      disabled={busy}
                      aria-label={
                        copiedIp === ip
                          ? t('exchange-copied-ip', { ip })
                          : t('exchange-copy-ip', { ip })
                      }
                      className='flex w-full items-center justify-between gap-2 font-mono font-semibold text-[12px] text-primary disabled:opacity-50'
                    >
                      {ip}
                      {copiedIp === ip ? (
                        <Check size={13} className='text-success' />
                      ) : (
                        <Copy size={13} />
                      )}
                    </button>
                  ))}
                </div>
                <div className='mt-1.5 text-[11px] text-faint'>
                  {IP_WHITELIST_HINT}
                </div>
              </div>
            )}

            <div className='mb-3.5 text-[11px] text-faint'>
              {claiming ? claim.footnote : FOOTNOTE}
            </div>

            <button
              type='button'
              onClick={() => void detectAndBind()}
              disabled={!allFilled || busy}
              className='min-h-11 w-full rounded-md bg-primary py-3 text-center font-bold text-[14px] text-primary-foreground hover:brightness-108 disabled:cursor-not-allowed disabled:opacity-70'
            >
              {claiming
                ? busy
                  ? claim.submittingLabel
                  : claim.submitLabel
                : busy
                  ? t('exchange-checking-permissions')
                  : t('exchange-check-connect')}
            </button>
            {/* Back to the "交易所 API 管理" (Exchange API management) list to
                pick again, not wizard step 1.
                Claim mode is the exception and goes back to step 1: the
                management page has no claim entry (its "绑定" (Bind) goes
                through trading accounts), so going there loses the claim
                state; and arriving from the invite page entry lands directly
                on step 2, so this is the only way to switch to Bitget.
                Switching exchange means a different key, so entered
                credentials are cleared too */}
            <button
              type='button'
              onClick={() => {
                if (!claiming) {
                  void navigate('/exchange-api');
                  return;
                }
                setApiKey('');
                setSecretKey('');
                setPassphrase('');
                invalidateDetect();
                setStep(0);
              }}
              disabled={busy}
              className='mt-2 min-h-11 w-full rounded-md border border-input py-2.5 text-[12px] text-muted-foreground hover:text-foreground disabled:opacity-50'
            >
              {t('exchange-back-pick-different-exchange')}
            </button>
          </div>

          {!isMobile && panel}
        </div>
      )}

      {/* Step 3: binding complete */}
      {step === 2 && (
        <div className='mx-auto max-w-140'>
          <div className='rounded-lg border border-input bg-card p-5'>
            <div className='mb-4 flex items-center gap-3'>
              <span className='flex size-8.5 items-center justify-center rounded-full border border-success bg-success-muted text-success'>
                <Check size={16} />
              </span>
              <div>
                <div className='flex items-center gap-2 font-bold text-[14px]'>
                  {tNodes('exchange-connected-v0', {
                    v0: simulated && (
                      <span className='rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 font-medium text-[10px] text-warning'>
                        {t('shell-demo')}
                      </span>
                    ),
                  })}
                </div>
                <div className='text-[11px] text-muted-foreground'>
                  {tNodes('exchange-v0-account-connected-hoko-api-key', {
                    v0: exchange.name,
                  })}
                </div>
              </div>
            </div>
            <div className='flex flex-col gap-2 text-[12px]'>
              {check &&
                visibleChecks.map((r) => {
                  const { text, tone } = r.result(check, exchange.id);
                  const { ResultText } = r;
                  return (
                    <div
                      key={r.label}
                      className={cn(
                        'flex items-center justify-between gap-3 rounded-md border px-3 py-2',
                        tone === 'ok'
                          ? 'border-success/30 bg-success-muted'
                          : 'border-input bg-background',
                      )}
                    >
                      <span>{r.label}</span>
                      <span className={TONE_CLS[tone]}>
                        {ResultText ? (
                          <ResultText check={check} exchangeId={exchange.id} />
                        ) : (
                          text
                        )}
                      </span>
                    </div>
                  );
                })}
            </div>
            <div className='mt-4 flex flex-col gap-2 md:flex-row'>
              <Link
                to='/'
                className='min-h-11 flex-1 rounded-md bg-primary py-3 text-center font-bold text-[14px] text-primary-foreground hover:brightness-108'
              >
                {t('exchange-go-dashboard')}
              </Link>
              {/* Go to the "交易所 API 管理" (Exchange API management) list to
                  pick the next exchange, rather than redoing the 3-step
                  wizard */}
              <Link
                to='/exchange-api'
                className='min-h-11 flex-1 rounded-md border border-input py-3 text-center text-[12px] text-muted-foreground hover:text-foreground'
              >
                {t('exchange-connect-another-exchange')}
              </Link>
            </div>
          </div>
        </div>
      )}

      {/* Small screens: the permission check dialog that pops up on "检测并绑定"
          (Check and bind) (checking / result / bound).
          While checking, even the ✕ is locked (closable=false), so users
          don't think dismissing it cancels the request */}
      {isMobile && checkSheetOpen && (
        <ModalSheet onClose={closeCheckSheet} closable={!busy}>
          {/* The top needs one more step than MODAL_BODY's default: the
              shell's ✕ is absolutely positioned and takes no space, while this
              dialog's first content is a full-width card (check result / bound
              receipt); starting at the default pt it would run under the ✕,
              with the card's top-right corner covered by that icon.
              Other dialogs start with a short title, which sits level with
              the ✕ harmlessly, so this is added only here. */}
          <div className={`${MODAL_BODY} flex flex-col gap-3 max-md:pt-6`}>
            {bound && (
              <div className='flex items-center gap-2.5 rounded-lg border border-success/30 bg-success-muted px-3.5 py-3'>
                <span className='flex size-7 shrink-0 items-center justify-center rounded-full border border-success text-success'>
                  <Check size={15} />
                </span>
                <div className='min-w-0'>
                  <div className='flex items-center gap-2 font-bold text-[14px]'>
                    {tNodes('exchange-connected-v0', {
                      v0: simulated && (
                        <span className='rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 font-medium text-[10px] text-warning'>
                          {t('shell-demo')}
                        </span>
                      ),
                    })}
                  </div>
                  <div className='text-[11px] text-muted-foreground'>
                    {tNodes('exchange-v0-account-connected-hoko-api-key', {
                      v0: exchange.name,
                    })}
                  </div>
                </div>
              </div>
            )}
            {panel}
            <button
              type='button'
              onClick={closeCheckSheet}
              disabled={busy}
              className='flex min-h-11 w-full items-center justify-center gap-1.5 rounded-md bg-primary py-3 font-bold text-[14px] text-primary-foreground hover:brightness-108 disabled:opacity-70'
            >
              {busy ? (
                <>
                  <Loader2 size={14} className='animate-spin' />
                  {t('exchange-checking-permissions')}
                </>
              ) : (
                t('order-close')
              )}
            </button>
          </div>
        </ModalSheet>
      )}

      {/* Demo trading → live rebind confirmation: once confirmed, resubmit
          with confirmClear */}
      {simToLiveOpen && (
        <ModalSheet
          onClose={() => setSimToLiveOpen(false)}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('exchange-switch-live-account')}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {tNodes('exchange-v0-demo-api-key-connected-right', {
                v0: exchange.name,
              })}
            </div>
            <div className='flex gap-2.5'>
              <button
                type='button'
                onClick={() => setSimToLiveOpen(false)}
                className='basis-24 rounded-lg border border-input py-2.5 text-muted-foreground text-sm'
              >
                {t('order-cancel')}
              </button>
              <button
                type='button'
                onClick={() => {
                  setSimToLiveOpen(false);
                  void detectAndBind({ confirmClear: true });
                }}
                className='flex-1 rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108'
              >
                {t('exchange-connect-live-account')}
              </button>
            </div>
          </div>
        </ModalSheet>
      )}

      {/* Rebind to another account rejected: the old account still has
          in-flight orders/positions */}
      {pendingActivityOpen && (
        <ModalSheet
          onClose={() => setPendingActivityOpen(false)}
          className='md:w-100'
        >
          <div className='flex flex-col gap-3 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-4'>
            <div className='font-semibold text-sm'>
              {t('exchange-current-account-still-has-open-orders')}
            </div>
            <div className='text-[11px] text-muted-foreground'>
              {tNodes('exchange-key-belongs-different-v0-account-after', {
                v0: exchange.name,
              })}
            </div>
            <button
              type='button'
              onClick={() => setPendingActivityOpen(false)}
              className='rounded-lg bg-primary py-2.5 font-bold text-primary-foreground text-sm hover:brightness-108'
            >
              {t('exchange-got')}
            </button>
          </div>
        </ModalSheet>
      )}
    </section>
  );
}
