/**
 * Mutation-testing engine.
 *
 * Design notes
 * ------------
 * - Mutants are applied IN PLACE to the project's real source files, because the
 *   Vitest suite resolves modules through the project's own config/aliases. A robust
 *   backup is written to disk before the first write (so even SIGKILL can be recovered
 *   on the next run), and the original bytes are restored in a `finally` block plus
 *   SIGINT/SIGTERM/SIGHUP handlers.
 * - Every touched file is hashed before and after. A run fails if any file's SHA-256
 *   is not exactly restored.
 * - A baseline (unmutated) run for each distinct test set is required to pass before
 *   any mutant in that set may be classified KILLED. This prevents "the test suite was
 *   simply broken" from being mistaken for mutation coverage.
 * - A no-op control mutant (append whitespace) must survive. If it is "killed", the
 *   harness or tests are producing false positives.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const MANIFEST_VERSION = 1;

export class HarnessError extends Error {
  constructor(message) {
    super(message);
    this.name = "HarnessError";
  }
}

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function isBunRuntime() {
  return typeof globalThis.Bun !== "undefined" && typeof globalThis.Bun.version === "string";
}

function safeName(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "file";
}

function writeFileAtomic(file, data, mode) {
  const tmp = `${file}.mutate-${process.pid}-${Date.now()}.tmp`;
  writeFileSync(tmp, data);
  if (typeof mode === "number") {
    try {
      chmodSync(tmp, mode);
    } catch {
      // chmod is best effort on platforms/filesystems that do not support it.
    }
  }
  renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Apply one mutant to source text.
 * @returns {{ok: true, text: string} | {ok: false, reason: string}}
 */
export function buildMutatedText(original, mutant) {
  if (typeof original !== "string") {
    return { ok: false, reason: "source was not read as UTF-8 text" };
  }
  if (mutant.kind === "control") {
    // Whitespace-only change: exercises the full apply/run/restore path while
    // leaving program semantics untouched.
    return { ok: true, text: original.endsWith("\n") ? `${original}\n` : `${original}\n\n` };
  }

  const { find, replace } = mutant;
  if (typeof replace !== "string") {
    return { ok: false, reason: "mutant.replace must be a string" };
  }

  if (typeof find === "string") {
    if (find.length === 0) return { ok: false, reason: "mutant.find must not be empty" };
    const first = original.indexOf(find);
    if (first === -1) return { ok: false, reason: "pattern not found" };
    if (original.indexOf(find, first + find.length) !== -1) {
      return { ok: false, reason: "pattern matches more than once (ambiguous mutant)" };
    }
    return {
      ok: true,
      text: original.slice(0, first) + replace + original.slice(first + find.length),
    };
  }

  if (find instanceof RegExp) {
    if (find.global || find.sticky) {
      return { ok: false, reason: "mutant.find regex must not use the g or y flag" };
    }
    const matches = [...original.matchAll(new RegExp(find.source, `${find.flags}g`))];
    if (matches.length === 0) return { ok: false, reason: "regex not found" };
    if (matches.length > 1) {
      return { ok: false, reason: `regex matches ${matches.length} times (ambiguous mutant)` };
    }
    return { ok: true, text: original.replace(find, replace) };
  }

  return { ok: false, reason: "mutant.find must be a string or RegExp" };
}

function restoreEntrySync(entry) {
  const file = entry.absoluteFile;
  const original = Buffer.from(entry.originalBase64, "base64");
  writeFileAtomic(file, original, entry.mode);
  const actual = sha256(readFileSync(file));
  if (actual !== entry.originalSha) {
    throw new HarnessError(`restore hash mismatch for ${file}: ${actual} !== ${entry.originalSha}`);
  }
}

function backupManifestPath(backupDir) {
  return path.join(backupDir, "manifest.json");
}

function readManifest(backupDir) {
  const manifest = readJson(backupManifestPath(backupDir), null);
  if (!manifest || manifest.version !== MANIFEST_VERSION || !Array.isArray(manifest.entries)) {
    return { version: MANIFEST_VERSION, entries: [] };
  }
  return manifest;
}

function saveManifest(backupDir, manifest) {
  if (manifest.entries.length === 0) {
    rmSync(backupManifestPath(backupDir), { force: true });
    return;
  }
  writeJsonAtomic(backupManifestPath(backupDir), manifest);
}

/**
 * Recover mutations left behind by a previous SIGKILL/crash.
 * Returns a list of recovered/conflicting relative paths.
 */
export function recoverInterruptedMutations(backupDir, log = () => {}) {
  const manifestPath = backupManifestPath(backupDir);
  if (!existsSync(manifestPath)) {
    rmSync(path.join(backupDir, "files"), { recursive: true, force: true });
    return { recovered: [], conflicts: [] };
  }
  const manifest = readManifest(backupDir);
  const recovered = [];
  const conflicts = [];
  for (const entry of manifest.entries) {
    const file = entry.absoluteFile;
    if (!existsSync(file)) {
      conflicts.push(`${entry.file} (missing; backup kept at ${entry.backup})`);
      continue;
    }
    const currentSha = sha256(readFileSync(file));
    if (currentSha === entry.originalSha) {
      recovered.push(entry.file);
      continue;
    }
    if (currentSha === entry.mutatedSha) {
      restoreEntrySync(entry);
      recovered.push(entry.file);
      log(`  recovered interrupted mutation: ${entry.file}`);
      continue;
    }
    // Someone else changed the file after the crash. Never clobber their work.
    conflicts.push(`${entry.file} (current hash matches neither original nor mutant; backup kept)`);
  }
  if (conflicts.length > 0) {
    // Keep the manifest and backup bytes for manual recovery. Never clobber a
    // file that someone else changed after the interrupted run.
    throw new HarnessError(
      `cannot safely recover interrupted mutation backups (backups retained in ${backupDir}):\n  ${conflicts.join("\n  ")}`,
    );
  }
  saveManifest(backupDir, { version: MANIFEST_VERSION, entries: [] });
  rmSync(path.join(backupDir, "files"), { recursive: true, force: true });
  return { recovered, conflicts };
}

function initializeBackupDir(backupDir) {
  mkdirSync(path.join(backupDir, "files"), { recursive: true });
  if (!existsSync(backupManifestPath(backupDir))) {
    saveManifest(backupDir, { version: MANIFEST_VERSION, entries: [] });
  }
}

function addBackupEntry(backupDir, entry) {
  const manifest = readManifest(backupDir);
  manifest.entries = manifest.entries.filter((item) => item.absoluteFile !== entry.absoluteFile);
  manifest.entries.push(entry);
  writeJsonAtomic(backupManifestPath(backupDir), manifest);
}

function removeBackupEntry(backupDir, absoluteFile) {
  const manifest = readManifest(backupDir);
  const removed = manifest.entries.filter((item) => item.absoluteFile === absoluteFile);
  manifest.entries = manifest.entries.filter((item) => item.absoluteFile !== absoluteFile);
  for (const item of removed) {
    rmSync(item.backup, { force: true });
  }
  saveManifest(backupDir, manifest);
}

/**
 * @typedef {{
 *   id: string,
 *   file: string,
 *   find?: string | RegExp,
 *   replace?: string,
 *   tests: string[],
 *   description: string,
 *   kind?: "functional" | "control",
 * }} Mutant
 */

/**
 * @param {{
 *   root: string,
 *   mutants: Mutant[],
 *   backupDir: string,
 *   execute: (context: {mutant: Mutant, tests: string[], baseline: boolean}) =>
 *     Promise<{code: number, stdout?: string, stderr?: string, timedOut?: boolean, spawnError?: string | null, durationMs?: number}>,
 *   log?: (line: string) => void,
 *   baselineCache?: Map<string, {ok: boolean, reason?: string}>,
 * }} options
 */
export async function runMutationSuite({
  root,
  mutants,
  backupDir,
  execute,
  log = () => {},
  baselineCache = new Map(),
}) {
  const initialHashes = new Map();
  const touchedFiles = new Set();
  /** @type {ReturnType<typeof buildMutationEntry> | null} */
  let activeEntry = null;
  let signalExitCode = null;

  const recovery = recoverInterruptedMutations(backupDir, log);
  initializeBackupDir(backupDir);
  if (recovery.recovered.length > 0) {
    log(`  verified ${recovery.recovered.length} restored file(s) from a previous interrupted run`);
  }

  const restoreActiveSync = () => {
    if (!activeEntry) return;
    try {
      restoreEntrySync(activeEntry);
      removeBackupEntry(backupDir, activeEntry.absoluteFile);
      log(`  restored ${activeEntry.file} after signal`);
    } catch (error) {
      log(`  WARNING: failed to restore ${activeEntry.file} after signal: ${error.message}`);
    }
    activeEntry = null;
  };

  const handlers = {
    SIGINT: () => {
      signalExitCode = 130;
      restoreActiveSync();
      process.exit(130);
    },
    SIGTERM: () => {
      signalExitCode = 143;
      restoreActiveSync();
      process.exit(143);
    },
    SIGHUP: () => {
      signalExitCode = 129;
      restoreActiveSync();
      process.exit(129);
    },
    exit: () => {
      // Last-resort synchronous cleanup on an unexpected normal exit.
      if (activeEntry) restoreActiveSync();
    },
  };
  for (const [name, handler] of Object.entries(handlers)) {
    if (name === "exit") process.once("exit", handler);
    else process.once(name, handler);
  }

  function buildMutationEntry(mutant) {
    const absoluteFile = path.resolve(root, mutant.file);
    const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (!absoluteFile.startsWith(rootPrefix)) {
      return { invalid: true, reason: `mutant file escapes the project root: ${mutant.file}` };
    }
    if (!existsSync(absoluteFile)) {
      return { pending: true, reason: `source file not found: ${mutant.file}` };
    }
    let originalBuffer;
    let mode;
    try {
      originalBuffer = readFileSync(absoluteFile);
      mode = statSync(absoluteFile).mode;
    } catch (error) {
      return { invalid: true, reason: `cannot read ${mutant.file}: ${error.message}` };
    }
    const originalText = originalBuffer.toString("utf8");
    const originalSha = sha256(originalBuffer);
    initialHashes.set(absoluteFile, originalSha);
    touchedFiles.add(absoluteFile);

    const applied = buildMutatedText(originalText, mutant);
    if (!applied.ok) {
      return { invalid: true, reason: `${mutant.file}: ${applied.reason}` };
    }
    if (applied.text === originalText) {
      return { invalid: true, reason: `${mutant.file}: mutation did not change the file` };
    }
    const mutatedSha = sha256(Buffer.from(applied.text, "utf8"));
    const backup = path.join(
      backupDir,
      "files",
      `${safeName(path.basename(mutant.file))}.${originalSha.slice(0, 12)}.orig`,
    );
    return {
      pending: false,
      absoluteFile,
      file: mutant.file,
      mode,
      originalBuffer,
      originalBase64: originalBuffer.toString("base64"),
      originalSha,
      mutatedSha,
      mutatedText: applied.text,
      backup,
    };
  }

  function writeBackupAndMutate(entry) {
    writeFileSync(entry.backup, entry.originalBuffer);
    addBackupEntry(backupDir, {
      file: entry.file,
      absoluteFile: entry.absoluteFile,
      backup: entry.backup,
      mode: entry.mode,
      originalSha: entry.originalSha,
      originalBase64: entry.originalBase64,
      mutatedSha: entry.mutatedSha,
      createdAt: new Date().toISOString(),
    });
    writeFileAtomic(entry.absoluteFile, entry.mutatedText, entry.mode);
    const onDisk = sha256(readFileSync(entry.absoluteFile));
    if (onDisk !== entry.mutatedSha) {
      throw new HarnessError(`mutated file hash mismatch for ${entry.file}`);
    }
  }

  function restoreEntry(entry) {
    restoreEntrySync(entry);
    removeBackupEntry(backupDir, entry.absoluteFile);
  }

  const results = [];
  const started = performance.now();

  for (const mutant of mutants) {
    const kind = mutant.kind ?? "functional";
    const label = `${kind === "control" ? "control " : ""}${mutant.id}`;
    const entry = buildMutationEntry(mutant);
    if (entry.pending) {
      results.push({
        id: mutant.id,
        kind,
        status: "pending",
        reason: entry.reason,
        description: mutant.description,
        tests: mutant.tests,
        durationMs: 0,
      });
      log(`  [PENDING] ${label} — ${entry.reason}`);
      continue;
    }
    if (entry.invalid) {
      results.push({
        id: mutant.id,
        kind,
        status: "invalid",
        reason: entry.reason,
        description: mutant.description,
        tests: mutant.tests,
        durationMs: 0,
      });
      log(`  [INVALID] ${label} — ${entry.reason}`);
      continue;
    }

    const testKey = mutant.tests.join("\u0000");
    let baseline = baselineCache.get(testKey);
    if (!baseline) {
      log(`  baseline: ${mutant.tests.join(", ") || "(no tests)"}`);
      const startedAt = performance.now();
      const baselineResult = await execute({ mutant, tests: mutant.tests, baseline: true });
      const durationMs = performance.now() - startedAt;
      if (baselineResult.spawnError) {
        baseline = { ok: false, reason: `test runner failed to start: ${baselineResult.spawnError}` };
      } else if (baselineResult.timedOut) {
        baseline = { ok: false, reason: "baseline tests timed out" };
      } else if (baselineResult.code !== 0) {
        baseline = {
          ok: false,
          reason: `baseline tests failed (exit ${baselineResult.code})`,
        };
      } else {
        baseline = { ok: true };
      }
      baseline.durationMs = durationMs;
      baselineCache.set(testKey, baseline);
    }

    if (!baseline.ok) {
      results.push({
        id: mutant.id,
        kind,
        status: "invalid",
        reason: `${baseline.reason}; cannot classify this mutant`,
        description: mutant.description,
        tests: mutant.tests,
        durationMs: 0,
      });
      log(`  [INVALID] ${label} — ${baseline.reason}`);
      continue;
    }

    let outcome;
    let runResult = null;
    let failure = null;
    const runStarted = performance.now();
    try {
      activeEntry = entry;
      writeBackupAndMutate(entry);
      runResult = await execute({ mutant, tests: mutant.tests, baseline: false });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      if (runResult || failure) {
        try {
          restoreEntry(entry);
        } catch (error) {
          failure = `RESTORE FAILED: ${error.message}`;
        }
        activeEntry = null;
      }
    }

    const durationMs = performance.now() - runStarted;
    if (failure) {
      outcome = { status: "error", reason: failure };
    } else if (runResult.spawnError) {
      outcome = {
        status: "error",
        reason: `test runner failed to start: ${runResult.spawnError}`,
      };
    } else if (runResult.timedOut) {
      outcome = {
        status: "error",
        reason: `tests exceeded the per-mutant timeout (exit ${runResult.code}); treat as harness failure, not a kill`,
        timedOut: true,
      };
    } else if (runResult.code === 0) {
      outcome = {
        status: "survived",
        reason:
          kind === "control"
            ? "no-op control survived as expected"
            : "tests still passed with the mutant applied",
      };
    } else {
      const output = `${runResult.stdout ?? ""}\n${runResult.stderr ?? ""}`;
      const looksLikeTestFailure =
        /AssertionError|\bFAIL\b|Tests\s+\d+\s+failed|Test Files\s+\d+\s+failed|×/.test(output);
      outcome = looksLikeTestFailure
        ? { status: "killed", reason: `tests failed (exit ${runResult.code})` }
        : {
            status: "error",
            reason: `non-zero exit ${runResult.code} without a test-failure signal (transform/config/OOM?)`,
          };
    }

    if (outcome.status === "killed" && kind === "control") {
      outcome = {
        status: "error",
        reason: "CONTROL MUTANT WAS KILLED — harness/tests produce false positives",
      };
    }
    if (outcome.status === "survived" && kind === "control") {
      outcome.reason = "control survived (expected)";
    }

    const record = {
      id: mutant.id,
      kind,
      status: outcome.status,
      reason: outcome.reason,
      description: mutant.description,
      tests: mutant.tests,
      durationMs,
      exitCode: runResult?.code ?? null,
      timedOut: Boolean(runResult?.timedOut),
    };
    results.push(record);
    const output = runResult
      ? [runResult.stdout ?? "", runResult.stderr ?? ""].join("\n").trim()
      : failure ?? "";
    if (output) record.outputTail = output.split("\n").slice(-40).join("\n");

    const tag = outcome.status.toUpperCase();
    log(`  [${tag}] ${label} — ${outcome.reason}`);
  }

  for (const [name, handler] of Object.entries(handlers)) {
    if (name === "exit") process.removeListener("exit", handler);
    else process.removeListener(name, handler);
  }

  // Final integrity check over every file we touched, not just the last restore.
  const integrityErrors = [];
  for (const [file, expected] of initialHashes) {
    if (!existsSync(file)) {
      integrityErrors.push(`${file} is missing`);
      continue;
    }
    const actual = sha256(readFileSync(file));
    if (actual !== expected) integrityErrors.push(`${file}: ${actual} !== ${expected}`);
  }

  if (integrityErrors.length > 0) {
    // Keep backups on disk so a human can recover without guessing.
    throw new HarnessError(
      `restore integrity check failed (backups retained in ${backupDir}):\n  ${integrityErrors.join("\n  ")}`,
    );
  }

  saveManifest(backupDir, { version: MANIFEST_VERSION, entries: [] });
  rmSync(path.join(backupDir, "files"), { recursive: true, force: true });

  return {
    results,
    integrityErrors,
    handledSignal: signalExitCode,
    durationMs: performance.now() - started,
    baselineCache,
    touchedFiles: [...touchedFiles],
  };
}

/** Resolve a test pattern (literal file or glob) into an absolute list. */
export function resolveTestPatterns(root, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return [];
  const files = new Set();
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.length === 0) continue;
    const absolute = path.resolve(root, pattern);
    if (!pattern.includes("*") && !pattern.includes("?")) {
      if (existsSync(absolute)) files.add(path.relative(root, absolute));
      continue;
    }
    if (typeof globalThis.Bun === "undefined" || !globalThis.Bun.Glob) {
      throw new HarnessError("glob test patterns require the Bun runtime");
    }
    const glob = new globalThis.Bun.Glob(pattern);
    for (const match of glob.scanSync({ cwd: root, onlyFiles: true })) {
      files.add(match);
    }
  }
  return [...files].sort();
}

/** Best-effort removal of a backup directory after a clean run. */
export function cleanupBackupDir(backupDir) {
  try {
    rmSync(backupDir, { recursive: true, force: true });
  } catch {
    // Non-fatal: the next run recovers/cleans it.
  }
}
