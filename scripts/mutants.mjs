/**
 * Semantic mutants for SonicDrop 2.0.
 *
 * Contract:
 *   { id, file, find, replace, tests, description }
 *
 * - `find` is an exact string (preferred) or a non-global RegExp. It must match
 *   EXACTLY ONCE; ambiguity is a configuration error, not a mutation.
 * - `replace` is the replacement text (string or `$1`-style for regex).
 * - `tests` are file paths or Bun globs. Mutants run only those tests, with
 *   `vitest run --bail=1`, after a passing baseline for the same set.
 * - Mutation policy:
 *   - Each functional mutant must be KILLED by its listed tests.
 *   - `scripts/mutation-check.mjs` appends a whitespace-only control mutant
 *     that must SURVIVE.
 *   - Prefer mutations that preserve types (runtime behaviour changes only), so
 *     Vitest exercises the behaviour rather than failing on a syntax error.
 */

export const MUTANTS = [
  /* ------------------------------------------------------------------ *
   * Acoustic true-inaudibility & framing invariants (5)
   * ------------------------------------------------------------------ */
  {
    id: "acoustic-burst-envelope-fades-silence-instead-of-burst",
    file: "src/core/acoustic/conditioning.ts",
    find:
      "  for (let i = 0; i < out.length; i++) {\n" +
      "    if (Math.abs(out[i]!) > ACTIVE_SAMPLE_EPS) {\n" +
      "      firstActive = i;\n" +
      "      break;\n" +
      "    }\n" +
      "  }",
    replace:
      "  firstActive = 0; // mutant: fade leading silence instead of actual burst onset",
    tests: ["tests/unit/acoustic/conditioning.test.ts"],
    description:
      "applyBurstEnvelope fades index 0 instead of locating the real non-zero burst edge, leaving an audible onset click",
  },
  {
    id: "acoustic-highpass-filter-bypassed",
    file: "src/core/acoustic/conditioning.ts",
    find:
      "  let buf = padded;\n" +
      "  for (const q of BUTTERWORTH_4TH_Q) {\n" +
      "    const coeffs = designHighPassBiquad(clampedCutoff, sampleRate, q);\n" +
      "    buf = runBiquadBackward(runBiquadForward(buf, coeffs), coeffs);\n" +
      "  }",
    replace: "  const buf = padded; // mutant: 4th-order Butterworth HPF bypassed",
    tests: ["tests/unit/acoustic/conditioning.test.ts"],
    description:
      "applyUltrasonicHighPass skips the cascaded Butterworth filter, allowing audible sub-17.5 kHz energy through",
  },
  {
    id: "acoustic-linear-ceiling-removed",
    file: "src/core/acoustic/conditioning.ts",
    find:
      "    if (peak > ceiling) {\n" +
      "      const scale = ceiling / peak;\n" +
      "      for (let i = 0; i < out.length; i++) {\n" +
      "        out[i] = out[i]! * scale;\n" +
      "      }\n" +
      "    }",
    replace: "    if (peak > ceiling) { /* mutant: linear peak ceiling disabled */ }",
    tests: ["tests/unit/acoustic/conditioning.test.ts"],
    description:
      "applyUltrasonicHighPass does not enforce the linear peak ceiling, allowing speaker clipping and audible IMD",
  },
  {
    id: "acoustic-volume-cap-removed",
    file: "src/core/acoustic/profiles.ts",
    find: "  return Math.min(MAX_SAFE_VOLUME, Math.max(MIN_SAFE_VOLUME, Math.round(volume)));",
    replace:
      "  return Math.max(MIN_SAFE_VOLUME, Math.round(volume)); // mutant: MAX_SAFE_VOLUME cap removed",
    tests: ["tests/unit/acoustic/profiles.test.ts"],
    description:
      "clampSafeVolume allows drive levels above MAX_SAFE_VOLUME (25), causing speaker nonlinearity",
  },
  {
    id: "acoustic-frame-crc-check-bypassed",
    file: "src/core/acoustic/framing.ts",
    find: "  if (expectedCrc !== actualCrc) {\n    return null;\n  }",
    replace: "  if (expectedCrc !== actualCrc) { /* mutant: acoustic frame CRC32 bypassed */ }",
    tests: ["tests/unit/acoustic/framing.test.ts"],
    description:
      "decodeAcousticFrame accepts corrupted ultrasonic frames whose CRC32 does not match",
  },
  {
    id: "acoustic-rx-fan-hpf-bypassed",
    file: "src/core/acoustic/conditioning.ts",
    find: "      out[i] = y0;",
    replace: "      out[i] = x0; // mutant: RX 17.5 kHz fan-noise Butterworth HPF bypassed",
    tests: ["tests/unit/acoustic/conditioning.test.ts"],
    description:
      "UltrasonicRxFilter passes unfiltered audio instead of high-passing out ambient fan/speech noise",
  },
  {
    id: "acoustic-chunk-xor-peeling-disabled",
    file: "src/core/acoustic/framing.ts",
    find:
      "    let recoveredAny = true;\n" +
      "    while (recoveredAny && state.receivedCount < state.total) {",
    replace:
      "    let recoveredAny = false;\n" +
      "    while (recoveredAny && state.receivedCount < state.total) { // mutant: XOR parity peeling disabled",
    tests: ["tests/unit/acoustic/framing.test.ts"],
    description:
      "AcousticChunkAssembler skips iterative XOR parity recovery, leaving dropped chunks unrecovered",
  },
  {
    id: "acoustic-ack-crc8-bypassed",
    file: "src/core/acoustic/framing.ts",
    find: "  if (raw[3] !== expectedCrc8) {\n    return null;\n  }",
    replace: "  if (raw[3] !== expectedCrc8) { /* mutant: 4-byte ACK CRC8 bypassed */ }",
    tests: ["tests/unit/acoustic/framing.test.ts"],
    description:
      "decodeAcousticAckFrame accepts corrupted 4-byte ACK frames whose CRC8 checksum fails",
  },

  /* ------------------------------------------------------------------ *
   * Optical Base45, SD2 framing & density invariants (4)
   * ------------------------------------------------------------------ */
  {
    id: "optical-base45-canonical-check-removed",
    file: "src/core/optical/base45.ts",
    find:
      "  if (rawBase45Encode(decoded) !== text) {\n" +
      "    throw new Error(\"non-canonical base45 sequence (value overflow)\");\n" +
      "  }",
    replace: "  // mutant: canonical RFC 9285 Base45 round-trip check removed",
    tests: ["tests/unit/optical/codec.test.ts"],
    description:
      "fromBase45 silently accepts non-canonical overflow triplets like 'ZZZ' instead of throwing",
  },
  {
    id: "optical-single-frame-crc-bypassed",
    file: "src/core/optical/framing.ts",
    find: "    if (storedCrc !== computedCrc) return null;",
    replace: "    if (storedCrc !== computedCrc) { /* mutant: SD2S CRC32 bypassed */ }",
    tests: ["tests/unit/optical/codec.test.ts"],
    description:
      "decodeOpticalText accepts a corrupted SD2S single-frame QR payload whose CRC32 fails",
  },
  {
    id: "optical-foreign-qr-prefix-accepted",
    file: "src/core/optical/framing.ts",
    find: "  } else {\n    return null;\n  }",
    replace:
      "  } else {\n    kind = \"fountain\";\n    body = text;\n  } // mutant: foreign QR accepted without SD2 prefix",
    tests: ["tests/unit/optical/codec.test.ts"],
    description:
      "decodeOpticalText attempts to decode foreign QR strings lacking the SD2S:/SD2F: prefix",
  },
  {
    id: "optical-turbo-mtu-misaligned",
    file: "src/core/optical/presets.ts",
    find: "    mtu: 1096,",
    replace: "    mtu: 1100, // mutant: turbo MTU not 8-byte aligned for RaptorQ",
    tests: ["tests/unit/optical/presets.test.ts"],
    description:
      "optical turbo preset uses an unaligned 1100-byte MTU instead of 8-byte-aligned 1096",
  },

  /* ------------------------------------------------------------------ *
   * Unified v3 payload pipeline security & integrity invariants (9)
   * ------------------------------------------------------------------ */
  {
    id: "pipeline-deflate-bomb-guard-disabled",
    file: "src/core/pipeline/compress.ts",
    find:
      "    if (totalBytes > maxBytes) {\n" +
      "      throw new DecompressionLimitError(totalBytes, maxBytes);\n" +
      "    }",
    replace:
      "    if (false) {\n" +
      "      throw new DecompressionLimitError(totalBytes, maxBytes);\n" +
      "    }",
    tests: ["tests/unit/pipeline/compress.test.ts"],
    description:
      "safeInflate disables its max-decompressed-size ceiling, exposing the decoder to deflate bombs",
  },
  {
    id: "pipeline-incompressible-mime-ignored",
    file: "src/core/pipeline/compress.ts",
    find: "  if (data.length === 0 || opts.forceNone || isIncompressibleMime(opts.mime)) {",
    replace:
      "  if (data.length === 0 || opts.forceNone) { // mutant: incompressible MIME check removed",
    tests: ["tests/unit/pipeline/compress.test.ts"],
    description:
      "smartCompress wastes CPU trying to deflate already-compressed MIME types such as image/jpeg",
  },
  {
    id: "pipeline-bundle-traversal-not-stripped",
    file: "src/core/pipeline/bundle.ts",
    find: "    if (stripped.length === 0 || /^\\.+$/.test(stripped)) {\n      continue;\n    }",
    replace:
      "    if (stripped.length === 0) {\n      continue;\n    } // mutant: path traversal segments (..) kept",
    tests: ["tests/unit/pipeline/bundle.test.ts"],
    description:
      "safeFileName fails to strip '..' path-traversal segments from untrusted archive entries",
  },
  {
    id: "pipeline-bundle-zip-bomb-guard-disabled",
    file: "src/core/pipeline/bundle.ts",
    find: "  const maxTotalBytes = opts.maxTotalBytes ?? MAX_BUNDLE_EXTRACTED_BYTES;",
    replace:
      "  const maxTotalBytes = Number.MAX_SAFE_INTEGER; // mutant: bundle extracted byte cap disabled",
    tests: ["tests/unit/pipeline/bundle.test.ts"],
    description:
      "unbundleFiles ignores maxTotalBytes, allowing ZIP bombs to expand without bound",
  },
  {
    id: "pipeline-bundle-file-limit-disabled",
    file: "src/core/pipeline/bundle.ts",
    find:
      "      if (declaredCount > maxFiles) {\n" +
      "        throw new BundleLimitError(`Bundle exceeds file limit (${declaredCount} > ${maxFiles})`);\n" +
      "      }",
    replace:
      "      if (false) {\n" +
      "        throw new BundleLimitError(\"disabled\");\n" +
      "      }",
    tests: ["tests/unit/pipeline/bundle.test.ts"],
    description:
      "unbundleFiles disables maxFiles enforcement, allowing archives with unbounded entry counts",
  },
  {
    id: "pipeline-crypto-wrong-passphrase-masked",
    file: "src/core/pipeline/crypto.ts",
    find: "  } catch {\n    throw new WrongPassphraseError();\n  }",
    replace:
      "  } catch {\n    return new Uint8Array(0); // mutant: wrong passphrase silently returns empty",
    tests: ["tests/unit/pipeline/crypto.test.ts", "tests/unit/pipeline/pipeline.test.ts"],
    description:
      "decryptBytes swallows AES-GCM auth failures instead of throwing WrongPassphraseError",
  },
  {
    id: "pipeline-brotli-bomb-guard-disabled",
    file: "src/core/pipeline/wasm-codecs.ts",
    find:
      "        if (totalBytes > maxBytes) {\n" +
      "          throw new DecompressionLimitError(totalBytes, maxBytes);\n" +
      "        }",
    replace:
      "        if (false) {\n" +
      "          throw new DecompressionLimitError(totalBytes, maxBytes);\n" +
      "        }",
    tests: ["tests/unit/pipeline/wasm-codecs.test.ts"],
    description:
      "safeDecompressBrotli disables its max-decompressed-size ceiling, exposing the decoder to Brotli bombs",
  },
  {
    id: "pipeline-envelope-multi-compression-ignored",
    file: "src/core/pipeline/envelope.ts",
    find:
      "  if (compressionBits > 1) {\n" +
      "    throw new EnvelopeError(\"Invalid envelope flags: multiple compression bits set\");\n" +
      "  }",
    replace:
      "  if (false) {\n" +
      "    throw new EnvelopeError(\"disabled\");\n" +
      "  }",
    tests: ["tests/unit/pipeline/envelope.test.ts"],
    description:
      "decodeEnvelope accepts malformed envelopes with conflicting compression flags set simultaneously",
  },
  {
    id: "pipeline-envelope-reserved-flags-ignored",
    file: "src/core/pipeline/envelope.ts",
    find:
      "  if ((flags & FLAG_RESERVED_MASK) !== 0) {\n" +
      "    throw new EnvelopeError(\"Invalid envelope flags: reserved bits set\");\n" +
      "  }",
    replace:
      "  if (false) {\n" +
      "    throw new EnvelopeError(\"disabled\");\n" +
      "  }",
    tests: ["tests/unit/pipeline/envelope.test.ts"],
    description:
      "decodeEnvelope accepts envelopes with non-zero reserved flag bits",
  },
  {
    id: "pipeline-unpack-sha256-check-bypassed",
    file: "src/core/pipeline/index.ts",
    find:
      "  if (!constantTimeEqual(actualDigest, env.sha256)) {\n" +
      "    throw new EnvelopeIntegrityError();\n" +
      "  }",
    replace:
      "  if (false) {\n" +
      "    throw new EnvelopeIntegrityError();\n" +
      "  }",
    tests: ["tests/unit/pipeline/pipeline.test.ts"],
    description:
      "unpackPayload skips end-to-end SHA-256 verification of the trailing envelope digest",
  },
  {
    id: "pipeline-advisor-hard-cap-bypassed",
    file: "src/core/pipeline/advisor.ts",
    find: "  const acousticAllowed = compressedBytes <= ACOUSTIC_HARD_CAP_BYTES;",
    replace: "  const acousticAllowed = true; // mutant: 4096 B ultrasonic hard cap disabled",
    tests: ["tests/unit/pipeline/advisor.test.ts"],
    description:
      "adviseTransport allows silent ultrasound above the 4096-byte compressed hard cap",
  },

  /* ------------------------------------------------------------------ *
   * Unified core decision engine invariants (2)
   * ------------------------------------------------------------------ */
  {
    id: "decision-lossy-confirm-bypassed",
    file: "src/core/decision/rules.ts",
    find: "      if (ctx.input.autoCompressLossy || ctx.input.lossyConfirmed) {",
    replace:
      "      if (true) { // mutant: oversized raster image silently approved without explicit user consent",
    tests: ["tests/unit/decision/engine.test.ts"],
    description:
      "raster-over-message-cap silently allows lossy image sending without explicit user confirmation",
  },
  {
    id: "decision-acoustic-cap-bypassed",
    file: "src/core/decision/rules.ts",
    find: "      const selected: TransportKind = !acousticAllowed",
    replace:
      "      const selected: TransportKind = false // mutant: acoustic hard cap bypassed",
    tests: ["tests/unit/decision/engine.test.ts"],
    description:
      "default-airgap-transport lets preferredChannel='acoustic' bypass the 512 B acoustic hard cap",
  },

  /* ------------------------------------------------------------------ *
   * RFC 6330 RaptorQ fountain link-layer invariants (5)
   * ------------------------------------------------------------------ */
  {
    id: "fountain-crc-validation-bypassed",
    file: "src/core/fountain/index.ts",
    find: "  if (storedCrc !== computedCrc) return null;",
    replace: "  if (storedCrc !== computedCrc) { /* mutant: fountain packet CRC32 bypassed */ }",
    tests: ["tests/unit/fountain/fountain.test.ts"],
    description:
      "parseFountainPacket accepts a corrupted fountain packet whose CRC32 fails",
  },
  {
    id: "fountain-inline-hash-not-verified",
    file: "src/core/fountain/index.ts",
    find:
      "    if (data.length !== manifest.size || sha256Hex(data) !== manifest.sha256) {\n" +
      "      return { kind: \"error\", msgId: manifest.msgId, reason: \"hash-mismatch\" };\n" +
      "    }",
    replace:
      "    if (false) {\n" +
      "      return { kind: \"error\", msgId: manifest.msgId, reason: \"hash-mismatch\" };\n" +
      "    }",
    tests: ["tests/unit/fountain/integrity.test.ts"],
    description:
      "inline text and empty payloads skip SHA-256, so the UI's integrity badge is a lie",
  },
  {
    id: "fountain-symbol-mtu-floor-removed",
    file: "src/core/fountain/index.ts",
    find: "mtu < MIN_FOUNTAIN_MTU || mtu > FOUNTAIN_MTU",
    replace: "mtu < 1 || mtu > FOUNTAIN_MTU",
    tests: ["tests/unit/fountain/integrity.test.ts"],
    description:
      "an mtu below raptorq's alignment lets a small packet trap the wasm decoder",
  },
  {
    id: "fountain-symbol-length-not-checked",
    file: "src/core/fountain/index.ts",
    find:
      "    if (packet.payload.length !== packet.mtu + 4) {\n" +
      "      return { kind: \"error\", msgId: packet.msgId, reason: \"bad-packet\" };\n" +
      "    }",
    replace:
      "    if (false) {\n" +
      "      return { kind: \"error\", msgId: packet.msgId, reason: \"bad-packet\" };\n" +
      "    }",
    tests: ["tests/unit/fountain/integrity.test.ts"],
    description:
      "a symbol whose payload disagrees with mtu panics wasm and kills that msgId for good",
  },
  {
    id: "fountain-live-state-unbounded",
    file: "src/core/fountain/index.ts",
    find: "    while (this.states.size > MAX_ACTIVE_MESSAGES) {",
    replace: "    while (this.states.size > Number.MAX_SAFE_INTEGER) {",
    tests: ["tests/unit/fountain/integrity.test.ts"],
    description:
      "every msgId a scanner sees keeps a live decoder, so memory grows without bound",
  },
];
