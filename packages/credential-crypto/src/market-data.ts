import {
  keyFor,
  type MasterKeyring,
  open,
  openJson,
  type SealedCredentials,
  seal,
  sealJson,
} from './envelope';

/**
 * Envelope encryption for the market-data source keys a user enters in
 * settings (Alpaca / Massive, #2282): the 「行情」 page's stocks, forex and
 * futures windows are fetched with the user's own key, since the free tiers
 * only license personal use (epic #2287).
 *
 * Algorithm, storage format and master keyring are the exchange credentials'
 * (index.ts); **only the AAD differs**:
 * `hoko:market-data-credentials:v1:user:<user>:provider:<provider>:row:<row id>`.
 * The prefix keeps the two kinds apart both ways: a data-source key moved into
 * exchange_accounts fails GCM authentication, so it can never be read as
 * trading credentials, and an exchange key can't be read here. Bound to the
 * row id and the user like #828: moved to another row or user, nothing
 * decrypts.
 *
 * The `v1` is part of the ciphertext binding; changing it makes every existing
 * row undecryptable.
 */

export interface MarketDataCredentialsOwner {
  userId: string;
  provider: string;
  /**
   * Id of the row this ciphertext is stored in: generated before the insert
   * and inserted explicitly, never left to the DB default
   */
  rowId: string;
}

export interface MarketDataCredentialsRow extends SealedCredentials {
  userId: string;
  provider: string;
  id: string;
}

const aadFor = (owner: MarketDataCredentialsOwner): Buffer =>
  Buffer.from(
    `hoko:market-data-credentials:v1:user:${owner.userId}:provider:${owner.provider}:row:${owner.rowId}`,
  );

const aadOfRow = (row: MarketDataCredentialsRow): Buffer =>
  aadFor({ userId: row.userId, provider: row.provider, rowId: row.id });

export function encryptMarketDataCredentials(
  keyring: MasterKeyring,
  credentials: unknown,
  owner: MarketDataCredentialsOwner,
): SealedCredentials {
  return sealJson(keyring, credentials, aadFor(owner));
}

export function decryptMarketDataCredentials<T>(
  keyring: MasterKeyring,
  row: MarketDataCredentialsRow,
): T {
  return openJson<T>(keyring, row, aadOfRow(row));
}

/**
 * Master-key rotation for these rows, as `rewrapDek` is for exchange
 * credentials: re-wraps the DEK onto the current master key, credentials
 * ciphertext and AAD untouched. null = already on the current key. The
 * credentials are fully decrypted once first, so a corrupted or moved row
 * throws instead of getting a repaired outer layer.
 */
export function rewrapMarketDataDek(
  keyring: MasterKeyring,
  row: MarketDataCredentialsRow,
): { dekCiphertext: string; kmsKeyId: string } | null {
  if (row.kmsKeyId === keyring.currentId) return null;
  const aad = aadOfRow(row);
  const dek = open(keyFor(keyring, row.kmsKeyId), row.dekCiphertext, aad);
  try {
    open(dek, row.credentialsCiphertext, aad).fill(0);
    return {
      dekCiphertext: seal(keyring.current, dek, aad),
      kmsKeyId: keyring.currentId,
    };
  } finally {
    dek.fill(0);
  }
}
