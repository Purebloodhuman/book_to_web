import 'server-only';

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  createHash,
} from 'node:crypto';

/**
 * Envelope encryption for third-party API keys held on a user's behalf.
 *
 * These are other people's credentials against paid services, so the database
 * must never hold them in a readable form: a leaked backup, an over-broad
 * policy, or anyone with read access to the table would otherwise be able to
 * spend a user's allowance. Ciphertext is useless without APP_ENCRYPTION_KEY,
 * which lives only in the server environment.
 *
 * AES-256-GCM is authenticated, so tampering is detected on decrypt rather than
 * silently producing a wrong key.
 */

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // GCM standard
const VERSION = 'v1';

function secret(): Buffer {
  const raw = process.env.APP_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error(
      'APP_ENCRYPTION_KEY is not set. Generate one with ' +
        '`node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"` ' +
        'and add it to your environment.',
    );
  }

  // Accept base64 or hex of exactly 32 bytes; anything else is hashed to 32
  // so a passphrase still yields a valid key rather than a crash.
  const asBase64 = Buffer.from(raw, 'base64');
  if (asBase64.length === 32) return asBase64;

  const asHex = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : null;
  if (asHex?.length === 32) return asHex;

  return createHash('sha256').update(raw).digest();
}

/** Encrypt a secret for storage. Output is safe to keep in the database. */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, secret(), iv);

  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return [
    VERSION,
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join('.');
}

/** Reverse of `encryptSecret`. Throws if the payload was altered. */
export function decryptSecret(payload: string): string {
  const [version, iv, tag, ciphertext] = payload.split('.');
  if (version !== VERSION || !iv || !tag || !ciphertext) {
    throw new Error('Stored key is not in a recognised format.');
  }

  const decipher = createDecipheriv(
    ALGORITHM,
    secret(),
    Buffer.from(iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(tag, 'base64'));

  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/** Last four characters, for showing which key is which without revealing it. */
export function keyHint(plaintext: string): string {
  return plaintext.trim().slice(-4);
}

/** True when encryption is usable, so setup problems surface early. */
export function isEncryptionConfigured(): boolean {
  try {
    secret();
    return true;
  } catch {
    return false;
  }
}
