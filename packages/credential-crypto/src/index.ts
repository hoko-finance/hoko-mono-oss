import { createHash } from 'node:crypto';
import {
  keyFor,
  type MasterKeyring,
  open,
  openJson,
  seal,
  sealJson,
} from './envelope';

/**
 * Envelope encryption for exchange API keys (api encrypts and decrypts, engine
 * only decrypts; both share this one copy).
 *
 * Storage format (three columns on exchange_accounts):
 * - `credentialsCiphertext`: the credentials JSON encrypted with a random DEK
 *   (32B) under AES-256-GCM;
 * - `dekCiphertext`: the DEK, in turn encrypted with a **master key**;
 * - `kmsKeyId`: id of the master key that encrypted this DEK.
 * Each segment is `iv:tag:ciphertext`, base64.
 *
 * This package is pure functions: it reads no env vars and registers nothing
 * in the redaction registry — both belong to each app's `lib/crypto.ts` (each
 * app owns its env; the redaction registry is per-process, so what api
 * registers engine can't see). Previously api and engine each had a copy,
 * commented "changes must be synced in both places"; multiple master keys
 * (#675) require both sides to read identically, and two copies would sooner
 * or later diverge so one side decrypts and the other doesn't — hence one copy
 * here.
 *
 * Plaintext credentials live only briefly in the caller's memory; never write
 * them to disk or logs.
 */

// ───────────────────────────── Master keyring ─────────────────────────────

// The keyring type and the "key not found" error live in envelope.ts (next to
// the GCM primitives); re-exported here unchanged
export { type MasterKeyring, UnknownMasterKeyError } from './envelope';
// Market-data source keys (#2282): same envelope, an AAD of their own
export {
  decryptMarketDataCredentials,
  encryptMarketDataCredentials,
  type MarketDataCredentialsOwner,
  type MarketDataCredentialsRow,
  rewrapMarketDataDek,
} from './market-data';

/**
 * Base64 32-byte master key → Buffer; throws on wrong length (`name` is only
 * used in the error message)
 */
export function parseMasterKey(base64: string, name: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) throw new Error(`${name} 必须是 base64 的 32 字节`);
  return key;
}

/**
 * Publicly derivable dev key (the source code is the key). Use **only** when
 * the dev fallback is explicitly enabled and no master key is configured — the
 * caller decides that (each app's `devFallbacksEnabled`).
 */
export function devDerivedMasterKey(): Buffer {
  return createHash('sha256').update('hoko-dev-master-key').digest();
}

const KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Retired-key list: `id:base64,id:base64` (empty string = none). Ids are
 * limited to alphanumerics and `._-` so they can't collide with the
 * separators; duplicate ids throw — with two keys under one id, which one
 * decryption picks is arbitrary.
 */
export function parseRetiredKeys(spec: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const part of spec.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const sep = item.indexOf(':');
    const id = sep > 0 ? item.slice(0, sep).trim() : '';
    if (!KEY_ID_RE.test(id)) {
      throw new Error(
        'CREDENTIALS_RETIRED_KEYS 格式应为 `id:base64,id:base64`，id 限 [A-Za-z0-9._-]',
      );
    }
    if (out.has(id)) {
      throw new Error(`CREDENTIALS_RETIRED_KEYS 里 id "${id}" 重复`);
    }
    out.set(
      id,
      parseMasterKey(
        item.slice(sep + 1).trim(),
        `CREDENTIALS_RETIRED_KEYS[${id}]`,
      ),
    );
  }
  return out;
}

/**
 * Forms of a retired key to register in the redaction registry (#701): the
 * **raw literal** from `.env` and the parsed **canonical form**.
 *
 * Registering only the canonical form is not enough: `Buffer.from(v,
 * 'base64')` accepts unpadded (no `=`) and base64url (`-_`) input, whose
 * re-encoded canonical form differs from the raw literal — and the raw literal
 * is exactly what shows up in logs (it's the copy taken from `.env`). Returns
 * an empty array on malformed input: startup validation
 * (`keyringConfigIssues`) already refuses to start, so no duplicate error here.
 */
export function retiredKeySecretForms(spec: string): string[] {
  let parsed: Map<string, Buffer>;
  try {
    parsed = parseRetiredKeys(spec);
  } catch {
    return [];
  }
  const forms = new Set<string>();
  for (const part of spec.split(',')) {
    const sep = part.indexOf(':');
    if (sep > 0) forms.add(part.slice(sep + 1).trim());
  }
  for (const key of parsed.values()) forms.add(key.toString('base64'));
  forms.delete('');
  return [...forms];
}

export function buildKeyring(opts: {
  currentId: string;
  current: Buffer;
  retired?: ReadonlyMap<string, Buffer>;
}): MasterKeyring {
  if (!KEY_ID_RE.test(opts.currentId)) {
    throw new Error('KMS_KEY_ID 限 [A-Za-z0-9._-]、1–64 位');
  }
  const retired = opts.retired ?? new Map<string, Buffer>();
  // Current id also present in the retired list = one id names two keys, and
  // which one decryption picks is ambiguous
  if (retired.has(opts.currentId)) {
    throw new Error(
      `KMS_KEY_ID "${opts.currentId}" 同时出现在 CREDENTIALS_RETIRED_KEYS 里`,
    );
  }
  return { currentId: opts.currentId, current: opts.current, retired };
}

/**
 * Startup validation (shared by api / engine env superRefine): whether the
 * master key format, `KMS_KEY_ID` and the retired list form a valid keyring.
 * Misconfiguration must blow up at startup, not at the first decryption — by
 * then the process is already serving and every conditional order would
 * silently fail to execute. Not gated on production: a wrong retired list is
 * wrong in every environment. Messages contain no key material.
 */
export function keyringConfigIssues(cfg: {
  CREDENTIALS_MASTER_KEY: string;
  KMS_KEY_ID: string;
  CREDENTIALS_RETIRED_KEYS: string;
}): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  const check = (path: string, fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      issues.push({ path, message: (err as Error).message });
    }
  };
  if (cfg.CREDENTIALS_MASTER_KEY) {
    check('CREDENTIALS_MASTER_KEY', () =>
      parseMasterKey(cfg.CREDENTIALS_MASTER_KEY, 'CREDENTIALS_MASTER_KEY'),
    );
  }
  let retired: Map<string, Buffer> | undefined;
  check('CREDENTIALS_RETIRED_KEYS', () => {
    retired = parseRetiredKeys(cfg.CREDENTIALS_RETIRED_KEYS);
  });
  if (retired) {
    const ids = retired;
    check('KMS_KEY_ID', () =>
      buildKeyring({
        currentId: cfg.KMS_KEY_ID || 'local-dev',
        current: Buffer.alloc(32),
        retired: ids,
      }),
    );
  }
  return issues;
}

// ───────────────────────────── AAD ─────────────────────────────

/**
 * The AAD binds "user + exchange + account row id" (audit L-1 / L7, #828):
 * moving a row's ciphertext into any other row — another user, another
 * exchange of the same user, another account on the same exchange (multi-key,
 * epic #833) — fails GCM authentication, so orders never land on an account
 * the user didn't choose.
 *
 * **Only this one version is accepted** (#689). Historically there were v1
 * (static constant), v2 (userId only) and v3 (plus exchange), and decryption
 * fell back v4 → v3 → v2 → v1 to keep existing rows readable; but the
 * fallback was itself a hole — a v1 row could be moved wholesale under any
 * user, a v2 row between one user's exchanges, a v3 row between accounts on
 * the same exchange. After all production rows were upgraded to v4 on
 * 2026-10-13 (#856) the fallback was removed, along with the upgrade tooling
 * (`upgradeCredentials` / script `--upgrade-aad`).
 *
 * The `v4` in the string is **part of the ciphertext binding**, not a label:
 * changing it makes every existing row undecryptable. To change the AAD
 * structure you must go through "add new version + decryption fallback +
 * upgrade existing rows + remove fallback" again.
 * If an old-version row somehow remains (missed by the production count), that
 * row's decryption throws ("ciphertext can't be decrypted") and the user
 * recovers by re-binding once — it never decrypts onto another account.
 */
const aadFor = (owner: CredentialsOwner): Buffer =>
  Buffer.from(
    `hoko:exchange-credentials:v4:user:${owner.userId}:ex:${owner.exchange}:acct:${owner.accountId}`,
  );

const aadOfRow = (row: EncryptedCredentialsRow): Buffer =>
  aadFor({ userId: row.userId, exchange: row.exchange, accountId: row.id });

/**
 * Unwraps the DEK with the row's AAD and hands it to `use` (the DEK and the
 * credentials ciphertext share one AAD); the DEK is zeroed after use
 */
function withDek<R>(
  key: Buffer,
  row: EncryptedCredentialsRow,
  use: (dek: Buffer, aad: Buffer) => R,
): R {
  const aad = aadOfRow(row);
  const dek = open(key, row.dekCiphertext, aad);
  try {
    return use(dek, aad);
  } finally {
    dek.fill(0);
  }
}

// ───────────────────────────── Public API ─────────────────────────────

export interface EncryptedCredentials {
  credentialsCiphertext: string;
  dekCiphertext: string;
  kmsKeyId: string;
}

export interface EncryptedCredentialsRow {
  credentialsCiphertext: string;
  dekCiphertext: string;
  kmsKeyId: string;
  userId: string;
  exchange: string;
  /**
   * Account row id: part of the AAD (#828). Required — without it nothing
   * decrypts, and callers already hold the whole row anyway.
   */
  id: string;
}

/**
 * The row the ciphertext is bound to: `accountId` must be the id of the row
 * this ciphertext is ultimately stored in
 */
export interface CredentialsOwner {
  userId: string;
  exchange: string;
  accountId: string;
}

/** Encrypts and binds to the `owner` row (AAD: see above) */
export function encryptCredentials(
  keyring: MasterKeyring,
  credentials: unknown,
  owner: CredentialsOwner,
): EncryptedCredentials {
  return sealJson(keyring, credentials, aadFor(owner));
}

/**
 * Picks the master key by the row's `kmsKeyId` to unwrap the DEK, then
 * decrypts the credentials; both layers use this row's AAD. Throws
 * `UnknownMasterKeyError` for an unknown `kmsKeyId` rather than trying other
 * keys.
 */
export function decryptCredentials<T>(
  keyring: MasterKeyring,
  row: EncryptedCredentialsRow,
): T {
  return openJson<T>(keyring, row, aadOfRow(row));
}

/**
 * Step two of master key rotation (#675): unwraps a row's DEK with its
 * original master key and re-wraps it with the **current** master key. The
 * credentials ciphertext and the AAD are untouched — only the outer key
 * changes, so plaintext credentials are never needed (the DEK is zeroed after
 * use).
 *
 * Rows already on the current key return null (idempotent, safe to rerun).
 * Before re-wrapping, the credentials ciphertext is fully decrypted once with
 * the same AAD: a row whose DEK unwraps but whose credentials don't (corrupted
 * / moved) must not have its outer layer "repaired" and written back — it
 * throws.
 */
export function rewrapDek(
  keyring: MasterKeyring,
  row: EncryptedCredentialsRow,
): { dekCiphertext: string; kmsKeyId: string } | null {
  if (row.kmsKeyId === keyring.currentId) return null;
  return withDek(keyFor(keyring, row.kmsKeyId), row, (dek, aad) => {
    open(dek, row.credentialsCiphertext, aad).fill(0);
    return {
      dekCiphertext: seal(keyring.current, dek, aad),
      kmsKeyId: keyring.currentId,
    };
  });
}
