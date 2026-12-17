import {
  buildKeyring,
  decryptCredentials as decryptWith,
  devDerivedMasterKey,
  type EncryptedCredentialsRow,
  type MasterKeyring,
  parseMasterKey,
  parseRetiredKeys,
} from '@hoko/credential-crypto';
import { registerSecretsIn } from '@hoko/telemetry';
import { devFallbacksEnabled, env } from './env';

/**
 * The **decrypt side** of API key envelope encryption. engine only decrypts,
 * never encrypts: it decrypts user credentials from the account row before
 * executing a trigger; plaintext lives only briefly in memory and must never
 * hit disk or logs.
 *
 * Algorithm, AAD and master keyring rules live in `@hoko/credential-crypto`
 * (shared with api; before #675 this was a hand-copied mirror of api's). The
 * keyring is assembled the same way as api's `lib/crypto.ts` — same repo-root
 * .env, same set of variables.
 */

export type { EncryptedCredentialsRow };

let ring: MasterKeyring | undefined;

function keyring(): MasterKeyring {
  if (ring) return ring;
  let current: Buffer;
  if (env.CREDENTIALS_MASTER_KEY) {
    current = parseMasterKey(
      env.CREDENTIALS_MASTER_KEY,
      'CREDENTIALS_MASTER_KEY',
    );
  } else if (devFallbacksEnabled) {
    // The derived key is publicly derivable (the source is the key); only
    // usable when dev fallbacks are explicitly enabled
    current = devDerivedMasterKey();
  } else {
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

export function decryptCredentials<T>(row: EncryptedCredentialsRow): T {
  const credentials = decryptWith<T>(keyring(), row);
  // Register plaintext credentials in the redaction table as soon as they
  // appear; same reason as api's crypto.ts
  registerSecretsIn(credentials);
  return credentials;
}
