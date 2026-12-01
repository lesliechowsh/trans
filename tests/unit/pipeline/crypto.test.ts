import { describe, expect, it, vi } from "vitest";
import {
  CRYPTO_OVERHEAD_BYTES,
  PBKDF2_ITERATIONS,
  PassphraseRequiredError,
  WrongPassphraseError,
  decryptBytes,
  encryptBytes,
} from "../../../src/core/pipeline/crypto";

describe("pipeline/crypto", () => {
  it("encrypts and decrypts payloads with random salt/IV and exact wire overhead", async () => {
    expect(PBKDF2_ITERATIONS).toBe(100_000);
    expect(CRYPTO_OVERHEAD_BYTES).toBe(44);

    const plaintext = new TextEncoder().encode("Secret SonicDrop message 🔐");
    const c1 = await encryptBytes(plaintext, "correct horse battery staple");
    const c2 = await encryptBytes(plaintext, "correct horse battery staple");

    expect(c1.length).toBe(plaintext.length + CRYPTO_OVERHEAD_BYTES);
    expect(c2.length).toBe(plaintext.length + CRYPTO_OVERHEAD_BYTES);
    // Fresh random salt + IV must produce distinct wire outputs.
    expect(c1).not.toEqual(c2);

    expect(await decryptBytes(c1, "correct horse battery staple")).toEqual(plaintext);
    expect(await decryptBytes(c2, "correct horse battery staple")).toEqual(plaintext);

    // Empty plaintext round-trips cleanly.
    const emptyWire = await encryptBytes(new Uint8Array(0), "pw");
    expect(emptyWire.length).toBe(CRYPTO_OVERHEAD_BYTES);
    expect(await decryptBytes(emptyWire, "pw")).toEqual(new Uint8Array(0));
  });

  it("throws WrongPassphraseError on wrong passphrase, tampering, or truncation", async () => {
    const wire = await encryptBytes(new TextEncoder().encode("top secret"), "pass-A");

    await expect(decryptBytes(wire, "pass-B")).rejects.toBeInstanceOf(WrongPassphraseError);

    // Tamper ciphertext/tag byte.
    const tampered = wire.slice();
    tampered[tampered.length - 1]! ^= 0x01;
    await expect(decryptBytes(tampered, "pass-A")).rejects.toBeInstanceOf(WrongPassphraseError);

    // Tamper IV byte.
    const tamperedIv = wire.slice();
    tamperedIv[20]! ^= 0x80;
    await expect(decryptBytes(tamperedIv, "pass-A")).rejects.toBeInstanceOf(WrongPassphraseError);

    // Truncated below 44-byte overhead.
    await expect(decryptBytes(new Uint8Array(43), "pass-A")).rejects.toBeInstanceOf(
      WrongPassphraseError,
    );
  });

  it("validates passphrase and WebCrypto availability", async () => {
    await expect(encryptBytes(new Uint8Array([1]), "")).rejects.toThrow(RangeError);

    const err = new PassphraseRequiredError();
    expect(err.name).toBe("PassphraseRequiredError");

    vi.stubGlobal("crypto", undefined);
    try {
      await expect(encryptBytes(new Uint8Array([1]), "pw")).rejects.toThrow("SubtleCrypto");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
