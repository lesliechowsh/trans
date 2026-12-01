import { utf8Encode } from "../protocol/codec";

export const PBKDF2_ITERATIONS = 100_000;
export const CRYPTO_SALT_BYTES = 16;
export const CRYPTO_IV_BYTES = 12;
export const CRYPTO_TAG_BYTES = 16;
export const CRYPTO_OVERHEAD_BYTES = CRYPTO_SALT_BYTES + CRYPTO_IV_BYTES + CRYPTO_TAG_BYTES;

/** Thrown when AES-GCM authentication fails (wrong passphrase or tampered ciphertext). */
export class WrongPassphraseError extends Error {
  constructor(message = "Wrong passphrase or corrupted encrypted payload") {
    super(message);
    this.name = "WrongPassphraseError";
  }
}

/** Thrown when unpacking an encrypted envelope without supplying a passphrase. */
export class PassphraseRequiredError extends Error {
  constructor(message = "Passphrase is required to decrypt this payload") {
    super(message);
    this.name = "PassphraseRequiredError";
  }
}

function getCrypto(): Crypto {
  const c = globalThis.crypto;
  if (!c || !c.subtle) {
    throw new Error("WebCrypto SubtleCrypto API is unavailable in this environment");
  }
  return c;
}

/** Copy bytes into a fresh ArrayBuffer so WebCrypto BufferSource typing is strict and unaliased. */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array,
  usage: KeyUsage,
): Promise<CryptoKey> {
  if (passphrase.length === 0) {
    throw new RangeError("Passphrase must not be empty");
  }
  const subtle = getCrypto().subtle;
  const baseKey = await subtle.importKey(
    "raw",
    toArrayBuffer(utf8Encode(passphrase)),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: toArrayBuffer(salt),
      iterations: PBKDF2_ITERATIONS,
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

/**
 * Encrypt `plaintext` using PBKDF2-SHA256 (100k iterations) + AES-256-GCM.
 * Wire layout: `[16B random salt][12B random IV][ciphertext + 16B GCM auth tag]`.
 */
export async function encryptBytes(
  plaintext: Uint8Array,
  passphrase: string,
): Promise<Uint8Array> {
  const c = getCrypto();
  const salt = new Uint8Array(CRYPTO_SALT_BYTES);
  const iv = new Uint8Array(CRYPTO_IV_BYTES);
  c.getRandomValues(salt);
  c.getRandomValues(iv);

  const key = await deriveAesKey(passphrase, salt, "encrypt");
  const encrypted = new Uint8Array(
    await c.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(plaintext),
    ),
  );

  const wire = new Uint8Array(CRYPTO_SALT_BYTES + CRYPTO_IV_BYTES + encrypted.length);
  wire.set(salt, 0);
  wire.set(iv, CRYPTO_SALT_BYTES);
  wire.set(encrypted, CRYPTO_SALT_BYTES + CRYPTO_IV_BYTES);
  return wire;
}

/**
 * Decrypt wire bytes produced by `encryptBytes`.
 * Throws `WrongPassphraseError` if decryption or authentication fails.
 */
export async function decryptBytes(
  wire: Uint8Array,
  passphrase: string,
): Promise<Uint8Array> {
  if (wire.length < CRYPTO_OVERHEAD_BYTES) {
    throw new WrongPassphraseError("Encrypted payload is truncated");
  }
  const salt = wire.subarray(0, CRYPTO_SALT_BYTES);
  const iv = wire.subarray(CRYPTO_SALT_BYTES, CRYPTO_SALT_BYTES + CRYPTO_IV_BYTES);
  const ciphertext = wire.subarray(CRYPTO_SALT_BYTES + CRYPTO_IV_BYTES);

  const key = await deriveAesKey(passphrase, salt, "decrypt");
  try {
    const plaintext = await getCrypto().subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv) },
      key,
      toArrayBuffer(ciphertext),
    );
    return new Uint8Array(plaintext);
  } catch {
    throw new WrongPassphraseError();
  }
}
