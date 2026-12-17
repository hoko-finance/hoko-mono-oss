import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Envelope-encryption internals: the master keyring, key selection by id,
 * AES-256-GCM primitives, and "seal / open one credentials JSON under a given
 * AAD". **Not part of the package exports** (package.json `exports` has only
 * `.` and `./cloud`): how the AAD is built is each ciphertext kind's own
 * business, so the exports offer only functions that build their AAD
 * themselves (index.ts, for exchange credentials) and no "arbitrary AAD"
 * entry point — otherwise a caller could casually pass a constant AAD and
 * ciphertexts could be moved between rows.
 *
 * Split out of index.ts so another ciphertext kind can reuse the same
 * primitives without another copy (two copies eventually drift — same reason
 * as in index.ts's file header).
 */

// ───────────────────────────── Master keyring ─────────────────────────────

/**
 * Master keyring: one **current** key (the only one used for new encryption)
 * plus any number of decrypt-only **retired** keys.
 *
 * Why select keys by id (#675): decryption used to always use the single
 * master key and never looked at the row's `kmsKeyId`, so changing the key =
 * every existing row undecryptable, i.e. the master key effectively couldn't
 * be rotated — and that very master key was shared between dev machines and
 * production. Now each row looks up its key by its own `kmsKeyId`, and
 * rotation is: set the new key as current, move the old key to the retired
 * list → re-wrap existing DEKs (`rewrapDek`) → remove the old key.
 */
export interface MasterKeyring {
  readonly currentId: string;
  readonly current: Buffer;
  readonly retired: ReadonlyMap<string, Buffer>;
}

/**
 * The row's `kmsKeyId` isn't in the keyring: the config is missing that
 * retired key — not an invalid API key
 */
export class UnknownMasterKeyError extends Error {
  constructor(readonly kmsKeyId: string) {
    super(`master key "${kmsKeyId}" is not configured (current or retired)`);
    this.name = 'UnknownMasterKeyError';
  }
}

export function keyFor(keyring: MasterKeyring, kmsKeyId: string): Buffer {
  if (kmsKeyId === keyring.currentId) return keyring.current;
  const key = keyring.retired.get(kmsKeyId);
  if (!key) throw new UnknownMasterKeyError(kmsKeyId);
  return key;
}

// ───────────────────────────── GCM primitives ─────────────────────────────

const IV_LEN = 12;
/**
 * GCM auth tag is fixed at 16 bytes (#680). Without `authTagLength`,
 * `createDecipheriv` accepts truncated tags (down to 4 bytes) — the shorter
 * the tag, the cheaper it is to forge a ciphertext that passes
 * authentication. Everything we write is 16 bytes, so reads accept only 16.
 */
const TAG_LEN = 16;

/** iv:tag:ciphertext, each segment base64 */
export function seal(key: Buffer, plaintext: Buffer, aad: Buffer): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: TAG_LEN,
  }).setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return [iv, cipher.getAuthTag(), ct]
    .map((b) => b.toString('base64'))
    .join(':');
}

export function open(key: Buffer, sealed: string, aad: Buffer): Buffer {
  const [iv, tag, ct] = sealed.split(':').map((s) => Buffer.from(s, 'base64'));
  if (!iv || !tag || !ct) throw new Error('malformed ciphertext');
  if (iv.length !== IV_LEN || tag.length !== TAG_LEN) {
    throw new Error('malformed ciphertext: unexpected iv / tag length');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv, {
    authTagLength: TAG_LEN,
  })
    .setAAD(aad)
    .setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

// ──────────────────────── Seal / open one credentials ────────────────────────

/** The three storage-format columns (each `iv:tag:ciphertext`, base64) */
export interface SealedCredentials {
  credentialsCiphertext: string;
  dekCiphertext: string;
  kmsKeyId: string;
}

/**
 * Encrypts the credentials JSON with a random DEK, then encrypts the DEK with
 * the **current** master key; both layers use the same AAD. The DEK is zeroed
 * after use. The caller builds `aad` per its own ciphertext kind's rules (see
 * file header).
 */
export function sealJson(
  keyring: MasterKeyring,
  credentials: unknown,
  aad: Buffer,
): SealedCredentials {
  const dek = randomBytes(32);
  try {
    return {
      credentialsCiphertext: seal(
        dek,
        Buffer.from(JSON.stringify(credentials)),
        aad,
      ),
      dekCiphertext: seal(keyring.current, dek, aad),
      kmsKeyId: keyring.currentId,
    };
  } finally {
    dek.fill(0);
  }
}

/**
 * Picks the master key by the row's `kmsKeyId` to unwrap the DEK, then
 * decrypts the credentials; both layers use `aad`. Throws
 * `UnknownMasterKeyError` for an unknown `kmsKeyId` rather than trying other
 * keys.
 */
export function openJson<T>(
  keyring: MasterKeyring,
  row: SealedCredentials,
  aad: Buffer,
): T {
  const dek = open(keyFor(keyring, row.kmsKeyId), row.dekCiphertext, aad);
  try {
    return JSON.parse(
      open(dek, row.credentialsCiphertext, aad).toString('utf8'),
    ) as T;
  } finally {
    dek.fill(0);
  }
}
