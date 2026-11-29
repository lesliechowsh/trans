/**
 * Semantic mutants for SonicDrop.
 *
 * Contract:
 *   { id, file, find, replace, tests, description }
 *
 * - `find` is an exact string (preferred) or a non-global RegExp. It must match
 *   EXACTLY ONCE; ambiguity is a configuration error, not a mutation.
 * - `replace` is the replacement text (string or `$1`-style for regex).
 * - `tests` are file paths or Bun globs. Mutants run only those tests, with
 *   `vitest run --bail=1`, after a passing baseline for the same set.
 * - `fallbackTests` (optional) is used only when `tests` resolves to no files,
 *   e.g. integration transports until dedicated FEC/modem unit tests exist.
 * - A mutant is only added when the current source actually contains the target
 *   expression. Source files that do not exist yet are reported as PENDING by the
 *   harness (exit 2), never silently skipped.
 *
 * Mutation policy (see scripts/README.md):
 *   - Each functional mutant must be KILLED by its listed tests.
 *   - The harness adds a whitespace-only control mutant that must SURVIVE.
 *   - Prefer mutations that preserve types (runtime behaviour changes only), so
 *     Vitest exercises the behaviour rather than failing on a syntax error.
 */

export const MUTANTS = [
  {
    id: "protocol-crc-validation-bypassed",
    file: "src/core/protocol/packet.ts",
    find: "if (storedCrc !== computedCrc) return null;",
    replace: "if (storedCrc !== computedCrc) { /* mutant: CRC validation bypassed */ }",
    tests: ["tests/unit/protocol/packet.test.ts"],
    description: "parsePacket accepts a packet whose stored CRC does not match (corruption goes undetected)",
  },
  {
    id: "protocol-crc-written-little-endian",
    file: "src/core/protocol/packet.ts",
    find: "  writeU32(out, 16, crc);",
    replace:
      "  // mutant: CRC serialized little-endian instead of big-endian\n" +
      "  out[16] = crc & 0xff;\n" +
      "  out[17] = (crc >>> 8) & 0xff;\n" +
      "  out[18] = (crc >>> 16) & 0xff;\n" +
      "  out[19] = (crc >>> 24) & 0xff;",
    tests: ["tests/unit/protocol/packet.test.ts"],
    description: "buildPacket writes the CRC32 field little-endian instead of big-endian",
  },
  {
    id: "protocol-chunk-seq-off-by-one",
    file: "src/core/protocol/message.ts",
    find:
      "      buildPacket({\n" +
      "        msgId: manifest.msgId,\n" +
      "        seq,\n" +
      "        total: manifest.chunks,",
    replace:
      "      buildPacket({\n" +
      "        msgId: manifest.msgId,\n" +
      "        seq: seq + 1,\n" +
      "        total: manifest.chunks,",
    tests: ["tests/unit/protocol/message.test.ts"],
    description: "first data chunk is labelled seq=1 instead of seq=0 (assembler loses chunk 0)",
  },
  {
    id: "protocol-payload-capacity-check-removed",
    file: "src/core/protocol/packet.ts",
    find:
      "  if (p.payload.length > PROTOCOL.maxPayload) {\n" +
      "    throw new RangeError(\n" +
      "      `payload is ${p.payload.length} bytes; maximum is ${PROTOCOL.maxPayload}`,\n" +
      "    );\n" +
      "  }",
    replace: "  // mutant: payload capacity check removed",
    tests: ["tests/unit/protocol/packet.test.ts"],
    description: "buildPacket no longer rejects payloads larger than 1317 bytes",
  },

  {
    id: "protocol-assembler-hash-comparison-inverted",
    file: "src/core/protocol/assembler.ts",
    find:
      "    if (sha256Hex(data) !== manifest.sha256) {\n" +
      "      this.clearChunks(state);\n" +
      "      return errorEvent(manifest.msgId, \"hash-mismatch\");\n" +
      "    }",
    replace:
      "    if (sha256Hex(data) === manifest.sha256) {\n" +
      "      this.clearChunks(state);\n" +
      "      return errorEvent(manifest.msgId, \"hash-mismatch\");\n" +
      "    }",
    tests: ["tests/unit/protocol/assembler.test.ts"],
    description:
      "finalize() rejects matching content and completes on a SHA-256 mismatch",
  },
  {
    id: "fec-deinterleave-not-inverse",
    file: "src/core/fec/index.ts",
    find: "  for (let i = 0; i < CODED_BYTES; i++) out[i] = bytes[PERM[i]!]!;",
    replace: "  for (let i = 0; i < CODED_BYTES; i++) out[PERM[i]!] = bytes[i]!;",
    tests: ["tests/unit/fec/**/*.test.ts"],
    fallbackTests: ["tests/unit/integration/transports.test.ts"],
    description:
      "deinterleave() uses the forward permutation, so it is not the inverse of interleave()",
  },
  {
    id: "modem-frame-capacity-check-truncates",
    file: "src/core/modem/tx.ts",
    find:
      "  if (payload.length > PHY_CAPACITY) {\n" +
      "    throw new RangeError(\n" +
      "      `encodeFrame: payload ${payload.length} > ${PHY_CAPACITY} bytes`,\n" +
      "    );\n" +
      "  }",
    replace:
      "  // mutant: oversized payload silently truncated instead of rejected\n" +
      "  if (payload.length > PHY_CAPACITY) payload = payload.subarray(0, PHY_CAPACITY);",
    tests: ["tests/unit/modem/**/*.test.ts"],
    fallbackTests: ["tests/unit/integration/transports.test.ts"],
    description:
      "encodeFrame truncates an oversized payload instead of throwing, so callers silently lose data",
  },
  {
    id: "modem-qpsk-bit-mapping-flipped",
    file: "src/core/modem/rx.ts",
    find:
      "        const bitA = q < 0 ? 1 : 0;\n" +
      "        const bitB = i < 0 ? 1 : 0;",
    replace:
      "        const bitA = i < 0 ? 1 : 0;\n" +
      "        const bitB = q < 0 ? 1 : 0;",
    tests: ["tests/unit/modem/**/*.test.ts"],
    fallbackTests: ["tests/unit/integration/transports.test.ts"],
    description:
      "QPSK demapper swaps I/Q bit assignment, decoding a different bit pair than was transmitted",
  },
  {
    id: "app-sound-loopback-verification-skipped",
    file: "src/app/loopback-actions.ts",
    find: "    const report = await engine.runLoopback();",
    replace: "    const report = { ...(await engine.runLoopback()), pass: true };",
    tests: ["tests/unit/app/loopback.test.tsx"],
    description:
      "sound loopback result is forced to pass, so a failing self-test is shown as PASS",
  },
  {
    id: "protocol-packet-magic-check-removed",
    file: "src/core/protocol/packet.ts",
    find: "  if (bytes[0] !== MAGIC_0 || bytes[1] !== MAGIC_1) return null;",
    replace: "  // mutant: magic validation removed",
    tests: ["tests/unit/protocol/packet.test.ts"],
    description: "parsePacket accepts packets with a corrupt 'SD' magic (only CRC gates them)",
  },
  {
    id: "protocol-packet-version-check-removed",
    file: "src/core/protocol/packet.ts",
    find: "  if (bytes[2] !== PROTOCOL_VERSION) return null;",
    replace: "  // mutant: version validation removed",
    tests: ["tests/unit/protocol/packet.test.ts"],
    description: "parsePacket accepts unknown protocol versions when the CRC is valid",
  },
  {
    id: "protocol-packet-reserved-check-removed",
    file: "src/core/protocol/packet.ts",
    find: "  if (reserved !== 0) return null;",
    replace: "  // mutant: reserved-field validation removed",
    tests: ["tests/unit/protocol/packet.test.ts"],
    description: "parsePacket accepts non-zero reserved header bytes",
  },
  {
    id: "message-inline-manifest-overflow-not-chunked",
    file: "src/core/protocol/message.ts",
    find:
      "      } catch (error) {\n" +
      "        if (!(error instanceof RangeError)) throw error;\n" +
      "        inline = false;\n" +
      "        manifest = buildManifest(false);\n" +
      "      }",
    replace:
      "      } catch (error) {\n" +
      "        if (!(error instanceof RangeError)) throw error;\n" +
      "        // mutant: oversized inline manifest still throws\n" +
      "        throw error;\n" +
      "      }",
    tests: ["tests/unit/protocol/message.test.ts"],
    description:
      "JSON-escaped text that overflows the inline manifest throws instead of falling back to chunks",
  },
  {
    id: "assembler-inline-manifest-keeps-pending",
    file: "src/core/protocol/assembler.ts",
    find:
      "    if (manifest.chunks === 0) {\n" +
      "      const stale = this.pending.get(packet.msgId);\n" +
      "      if (stale !== undefined) {\n" +
      "        this.pending.delete(packet.msgId);\n" +
      "        // Data packets announced a chunked message, but this manifest claims\n" +
      "        // inline/empty content. Inconsistent pair: reject rather than complete\n" +
      "        // and leak the buffered state.\n" +
      "        if (stale.total > 0) return errorEvent(packet.msgId, \"bad-packet\");\n" +
      "      }\n" +
      "      return this.completeWithoutChunks(manifest);\n" +
      "    }",
    replace:
      "    // mutant: pending data is left behind and the inconsistency is accepted\n" +
      "    if (manifest.chunks === 0) return this.completeWithoutChunks(manifest);",
    tests: ["tests/unit/protocol/assembler.test.ts"],
    description:
      "an inline manifest completes while data-before-manifest state leaks for the same msgId",
  },
  {
    id: "app-complete-without-manifest-not-upserted",
    file: "src/app/useIncoming.ts",
    find: "  state.addIncoming(item);\n  state.addHistory(historyItemFrom(item));",
    replace: "  state.patchIncoming(item.id, { ...item });\n  state.addHistory(historyItemFrom(item));",
    tests: ["tests/unit/app/receive.test.tsx"],
    description:
      "a message completed before its manifest is patched into a nonexistent card and stays invisible",
  },
  {
    id: "app-light-scan-error-keeps-camera",
    file: "src/app/engine.ts",
    find: "      stopped = true;\n      release();\n      handlers.onError?.(",
    replace: "      stopped = true;\n      handlers.onError?.(",
    tests: ["tests/unit/app/engine-io.test.ts"],
    description:
      "a scan-loop exception leaves the camera track live with no way to stop it",
  },
  {
    id: "app-send-restart-button-noop",
    file: "src/app/components/SendPanel.tsx",
    find:
      "                onClick={() => {\n" +
      "                  if (pending) startPlayback(pending);\n" +
      "                }}",
    replace: "                onClick={() => undefined}",
    tests: ["tests/unit/app/app.test.tsx"],
    description: "the stopped-send card's restart button does nothing, stranding prepared content",
  },
  {
    id: "fountain-inline-hash-not-verified",
    file: "src/core/fountain/index.ts",
    find: "    if (data.length !== manifest.size || sha256Hex(data) !== manifest.sha256) {\n      return { kind: \"error\", msgId: manifest.msgId, reason: \"hash-mismatch\" };\n    }",
    replace: "    if (false) {\n      return { kind: \"error\", msgId: manifest.msgId, reason: \"hash-mismatch\" };\n    }",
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
      "an mtu below raptorq's alignment lets a 28-byte packet trap the wasm decoder",
  },
  {
    id: "fountain-symbol-length-not-checked",
    file: "src/core/fountain/index.ts",
    find: "    if (packet.payload.length !== packet.mtu + 4) {\n      return { kind: \"error\", msgId: packet.msgId, reason: \"bad-packet\" };\n    }",
    replace: "    if (false) {\n      return { kind: \"error\", msgId: packet.msgId, reason: \"bad-packet\" };\n    }",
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
  {
    id: "fec-interleaver-loses-subcarrier-spread",
    file: "src/core/fec/index.ts",
    // Disable the Fisher-Yates shuffle: PERM stays the identity, so a burst (or
    // one dead subcarrier) stays inside a single RS block.
    find: "  for (let i = n - 1; i > 0; i--) {",
    replace: "  for (let i = 0; i > 0; i--) {",
    tests: ["tests/unit/fec/interleaver.test.ts"],
    description:
      "a no-op interleaver leaves a burst (or one dead subcarrier) inside a single RS block",
  },
  {
    id: "app-progress-unknown-total-shown-as-complete",
    file: "src/app/useIncoming.ts",
    find: "  const total = progress.total > 0 ? progress.total : (existing?.total ?? 0);",
    replace: "  const total = Math.max(progress.total, 1);",
    tests: ["tests/unit/app/receive.test.tsx"],
    description:
      "a progress event with unknown total is rendered as 100% and overwrites a correct total",
  },
];
