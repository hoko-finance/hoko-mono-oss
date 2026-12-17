import {
  buildKeyring,
  type CredentialsOwner,
  decryptMarketDataCredentials as decryptMarketDataWith,
  decryptCredentials as decryptWith,
  devDerivedMasterKey,
  type EncryptedCredentials,
  type EncryptedCredentialsRow,
  encryptMarketDataCredentials as encryptMarketDataWith,
  encryptCredentials as encryptWith,
  type MarketDataCredentialsOwner,
  type MarketDataCredentialsRow,
  type MasterKeyring,
  parseMasterKey,
  parseRetiredKeys,
  rewrapDek,
  rewrapMarketDataDek,
} from '@hoko/credential-crypto';
import { registerSecretsIn } from '@hoko/telemetry';
import { devFallbacksEnabled, env } from './env';

/**
 * api-side entry for API Key envelope encryption: rules for the algorithm,
 * storage format, AAD and master key ring are all in
 * `@hoko/credential-crypto` (one copy shared with engine); this does only two
 * in-process things — assemble the key ring from env, and register the redact
 * table where credentials become plaintext.
 * Plaintext credentials exist only briefly in memory; never written to disk
 * or logs.
 */

export type { EncryptedCredentials };

let ring: MasterKeyring | undefined;

/**
 * Current master key `CREDENTIALS_MASTER_KEY` (id = `KMS_KEY_ID`, or
 * `local-dev` if empty — every row before #675 was written with this id, and
 * keeping it unchanged is what keeps existing rows decryptable) + the
 * decrypt-only `CREDENTIALS_RETIRED_KEYS` (old keys kept during rotation; see
 * the package's `MasterKeyring`).
 * env doesn't change within the process, so assemble once; failures aren't
 * cached, so the next call reports the same error again.
 */
function keyring(): MasterKeyring {
  if (ring) return ring;
  let current: Buffer;
  if (env.CREDENTIALS_MASTER_KEY) {
    current = parseMasterKey(
      env.CREDENTIALS_MASTER_KEY,
      'CREDENTIALS_MASTER_KEY',
    );
  } else if (devFallbacksEnabled) {
    // The derived key is publicly derivable (the source is the key), usable
    // only with the dev fallback explicitly enabled; the binding entry has
    // another gate: live Keys may not be stored with it (audit M-4,
    // exchange-accounts)
    current = devDerivedMasterKey();
  } else {
    // In every other environment a missing master key fails closed, so real
    // credentials are never encrypted and stored under this public key
    throw new Error(
      'CREDENTIALS_MASTER_KEY 未配置（派生密钥仅限 ALLOW_DEV_FALLBACKS=1 的本地开发）',
    );
  }
  ring = buildKeyring({
    currentId: env.KMS_KEY_ID || 'local-dev',
    current,
    retired: parseRetiredKeys(env.CREDENTIALS_RETIRED_KEYS),
  });
  return ring;
}

/**
 * Ciphertext is bound to "user + exchange + account row id" (AAD, #828).
 * `owner.accountId` must be the id of the row this ciphertext is finally
 * stored in — new rows must have their id generated before insert and
 * inserted explicitly, not left to the DB default.
 */
export function encryptCredentials(
  credentials: unknown,
  owner: CredentialsOwner,
): EncryptedCredentials {
  // Registration point for the inbound direction (bind/rebind: credentials
  // are plaintext the user just submitted, never yet in the DB).
  // Paired with the decryption side; only registering both directions
  // gives full redact-table coverage
  registerSecretsIn(credentials);
  return encryptWith(keyring(), credentials, owner);
}

/**
 * Register plaintext credentials in the redact table (`registerSecretsIn`)
 * the moment they appear.
 *
 * Here rather than at each call site: this is the **only entry where
 * credentials become plaintext**, so registering here misses nothing — and
 * missing one place means plaintext leaving the process in some log line.
 * Once registered, this literal is replaced in any outbound text (including
 * whole log lines reported by the console hook, and exchange-echoed
 * payloads).
 *
 * Why pattern-based redaction alone isn't enough: the passphrase is chosen by
 * the user, too short to reach the 24-character threshold, and exchanges do
 * echo it in some cases (the OKX 50105 family).
 */
export function decryptCredentials<T>(row: EncryptedCredentialsRow): T {
  const credentials = decryptWith<T>(keyring(), row);
  registerSecretsIn(credentials);
  return credentials;
}

/**
 * This process's master key ring, for reusing the same master key with
 * **another kind** of ciphertext (each builds its own AAD; see envelope.ts in
 * `@hoko/credential-crypto`). Assembly and fail-closed rules live only in the
 * one place above; other modules must not build a key ring from env
 * themselves. Callers that decrypt to plaintext must register the redact
 * table themselves.
 */
export function masterKeyring(): MasterKeyring {
  return keyring();
}

/**
 * Id of the current master key (the one new encryptions write into
 * kms_key_id). Lets the rotation script tell "how many rows are left"
 */
export function currentMasterKeyId(): string {
  return keyring().currentId;
}

/**
 * Rotation step two: rewrap a row's DEK to the current master key (returns
 * null if already on the current key). Never touches plaintext credentials,
 * so doesn't register the redact table. Only for
 * `scripts/rewrap-credential-deks.ts`.
 */
export function rewrapCredentialsDek(
  row: EncryptedCredentialsRow,
): { dekCiphertext: string; kmsKeyId: string } | null {
  return rewrapDek(keyring(), row);
}

/**
 * A user's market-data source key (Alpaca / Massive, #2282): same envelope
 * and master key, an AAD of its own. Registered in the redact table in both
 * directions, as exchange credentials are: the key rides in request headers
 * to the vendor, and an echo of it must never reach a log.
 */
export function encryptMarketDataCredentials(
  credentials: unknown,
  owner: MarketDataCredentialsOwner,
): EncryptedCredentials {
  registerSecretsIn(credentials);
  return encryptMarketDataWith(keyring(), credentials, owner);
}

export function decryptMarketDataCredentials<T>(
  row: MarketDataCredentialsRow,
): T {
  const credentials = decryptMarketDataWith<T>(keyring(), row);
  registerSecretsIn(credentials);
  return credentials;
}

/** Rotation step two for `market_data_credentials` rows (script only) */
export function rewrapMarketDataCredentialsDek(
  row: MarketDataCredentialsRow,
): { dekCiphertext: string; kmsKeyId: string } | null {
  return rewrapMarketDataDek(keyring(), row);
}
