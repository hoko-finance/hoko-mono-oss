/**
 * Credentials for OKX demo-trading probes (#1015): by default fetches an
 * `exchange_accounts` row via `requireScriptAccounts` (`--account`; rules in
 * ./script-accounts.ts); only an explicit `--use-dotenv-okx-key` switches to
 * `OKX_API_KEY` / `OKX_API_SECRET` / `OKX_API_PASSPHRASE` from the repo-root
 * `.env`.
 *
 * Why a second path: switching position mode (long_short_mode) requires
 * **all** positions and resting orders on the account to be cleared (59000),
 * and the shared smoke-test account row often has other people's stuff on it;
 * the .env key is the user's own demo account, where the user can decide to
 * switch modes temporarily. Why it must be opt-in: without the flag the .env
 * key is never read — probes place real orders, and which account they land on
 * must be stated by whoever runs them (the same "must name the account" rule
 * as in the smoke-test conventions).
 *
 * Safety: only accepts `OKX_SIMULATED=1` (if the .env key is ever swapped for
 * a live one, this exits immediately); giving it together with `--account` is
 * ambiguous and exits. Never prints the key.
 */
import { decryptCredentials } from '../../src/lib/crypto';
import { requireScriptAccounts } from './script-accounts';

export const DOTENV_OKX_KEY_FLAG = '--use-dotenv-okx-key';

export interface OkxProbeCredentials {
  /**
   * Credential source for logs (account row id, or `dotenv:OKX_API_KEY`); never
   * the key itself
   */
  label: string;
  cred: { apiKey: string; apiSecret: string; passphrase: string };
}

function fail(message: string, usage: string): never {
  console.error(`${message}\n用法：${usage}`);
  process.exit(2);
}

export async function okxProbeCredentials(
  usage: string,
): Promise<OkxProbeCredentials> {
  if (process.argv.includes(DOTENV_OKX_KEY_FLAG)) {
    if (process.argv.some((a) => a.startsWith('--account'))) {
      fail(`${DOTENV_OKX_KEY_FLAG} 与 --account 只能二选一`, usage);
    }
    if (process.env.OKX_SIMULATED !== '1') {
      fail(
        `${DOTENV_OKX_KEY_FLAG} 只认模拟盘：.env 的 OKX_SIMULATED 必须是 1`,
        usage,
      );
    }
    const apiKey = process.env.OKX_API_KEY ?? '';
    const apiSecret = process.env.OKX_API_SECRET ?? '';
    const passphrase = process.env.OKX_API_PASSPHRASE ?? '';
    if (!apiKey || !apiSecret || !passphrase) {
      fail(
        `${DOTENV_OKX_KEY_FLAG} 需要 .env 里的 OKX_API_KEY / SECRET / PASSPHRASE`,
        usage,
      );
    }
    return {
      label: 'dotenv:OKX_API_KEY',
      cred: { apiKey, apiSecret, passphrase },
    };
  }
  const [account] = await requireScriptAccounts({ usage, exchanges: ['okx'] });
  if (account?.simulated !== true) {
    fail('只在 okx 模拟盘行上运行（本探针会真下单）', usage);
  }
  return {
    label: account.id,
    cred: decryptCredentials<{
      apiKey: string;
      apiSecret: string;
      passphrase: string;
    }>(account),
  };
}
