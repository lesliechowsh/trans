#!/usr/bin/env bun
/**
 * Mutation testing for SonicDrop.
 *
 *   bun scripts/mutation-check.mjs                # run the real mutant suite
 *   bun scripts/mutation-check.mjs --self-test   # prove the harness distinguishes
 *                                                # weak tests (mutant SURVIVES) from
 *                                                # strong tests (mutant KILLED)
 *
 * Exit codes:
 *   0  every ready mutant killed and the control survived
 *   1  a mutant survived / harness error / stale mutant pattern
 *   2  mutant wiring is incomplete (source or tests not present yet)
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runProcess } from "./lib/exec.mjs";
import {
  HarnessError,
  buildMutatedText,
  cleanupBackupDir,
  isBunRuntime,
  resolveTestPatterns,
  runMutationSuite,
  sha256,
} from "./lib/mutation-engine.mjs";
import { SELF_TEST_CONTROL, SELF_TEST_FIXTURES } from "../tests/meta/fixtures/cases.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const VERIFY_DIR = path.join(ROOT, ".verify");
const DEFAULT_TIMEOUT_MS = 90_000;

function usage() {
  console.log(`Usage: bun scripts/mutation-check.mjs [options]

Options:
  --self-test          Verify the harness against weak/strong fixtures (no Vitest).
  --allow-pending      Exit 0 when some mutants are not wired yet (default exit 2).
  --timeout=<ms>       Per-mutant test timeout (default ${DEFAULT_TIMEOUT_MS}).
  -h, --help           Show this help.`);
}

function parseArgs(argv) {
  const options = { selfTest: false, allowPending: false, timeoutMs: DEFAULT_TIMEOUT_MS, help: false };
  for (const arg of argv) {
    if (arg === "--self-test") options.selfTest = true;
    else if (arg === "--allow-pending") options.allowPending = true;
    else if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg.startsWith("--timeout=")) {
      const value = Number(arg.slice("--timeout=".length));
      if (!Number.isFinite(value) || value < 1_000) {
        throw new Error(`invalid --timeout value: ${arg}`);
      }
      options.timeoutMs = Math.floor(value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function color(code, text, enabled = process.stdout.isTTY) {
  return enabled ? `\u001b[${code}m${text}\u001b[0m` : text;
}

const palette = {
  green: (text) => color("32", text),
  red: (text) => color("31", text),
  yellow: (text) => color("33", text),
  cyan: (text) => color("36", text),
  dim: (text) => color("2", text),
  bold: (text) => color("1", text),
};

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Copy the project into a unique `.verify/mutation-sandbox-*` directory and
 * share node_modules via a symlink. Unique names make parallel verification
 * runs safe. Mutants never touch the developer's real source.
 */
function prepareSandbox() {
  mkdirSync(VERIFY_DIR, { recursive: true });
  const sandbox = mkdtempSync(path.join(VERIFY_DIR, "mutation-sandbox-"));
  const entries = [
    "src",
    "tests",
    "package.json",
    "vitest.config.ts",
    "vite.config.ts",
    "tsconfig.json",
    "public",
    "index.html",
  ];
  for (const entry of entries) {
    const source = path.join(ROOT, entry);
    if (!existsSync(source)) continue;
    cpSync(source, path.join(sandbox, entry), { recursive: true });
  }
  symlinkSync(path.join(ROOT, "node_modules"), path.join(sandbox, "node_modules"), "dir");
  return sandbox;
}

function validateMutantShape(mutant) {
  const problems = [];
  if (!mutant || typeof mutant !== "object") return ["mutant is not an object"];
  if (typeof mutant.id !== "string" || mutant.id.length === 0) problems.push("missing id");
  if (typeof mutant.file !== "string" || mutant.file.length === 0) problems.push("missing file");
  if (!Array.isArray(mutant.tests) || mutant.tests.length === 0) {
    problems.push("tests must be a non-empty array of file paths/globs");
  }
  if (typeof mutant.description !== "string" || mutant.description.length === 0) {
    problems.push("missing description");
  }
  if (mutant.kind === "control") {
    // Control mutants intentionally omit find/replace.
  } else {
    if (!("find" in mutant)) problems.push("missing find");
    if (typeof mutant.replace !== "string") problems.push("replace must be a string");
  }
  return problems;
}

/**
 * Split mutants into ready (source + tests + unambiguous pattern) versus
 * pending/invalid. This must happen before the engine runs: Vitest with an empty
 * file list would otherwise run the entire suite by accident.
 */
function inspectMutants(root, mutants) {
  const seenIds = new Set();
  const ready = [];
  const pending = [];
  const invalid = [];

  for (const mutant of mutants) {
    const problems = validateMutantShape(mutant);
    if (seenIds.has(mutant?.id)) problems.push("duplicate id");
    if (mutant?.id) seenIds.add(mutant.id);
    if (problems.length > 0) {
      invalid.push({ mutant, reason: problems.join("; ") });
      continue;
    }

    const file = path.resolve(root, mutant.file);
    const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (!file.startsWith(rootPrefix)) {
      invalid.push({ mutant, reason: `file escapes the project root: ${mutant.file}` });
      continue;
    }
    if (!existsSync(file)) {
      pending.push({ mutant, reason: `source file not found: ${mutant.file}` });
      continue;
    }
    let source;
    try {
      source = readFileSync(file, "utf8");
    } catch (error) {
      invalid.push({ mutant, reason: `cannot read ${mutant.file}: ${error.message}` });
      continue;
    }
    const applied = buildMutatedText(source, mutant);
    if (!applied.ok) {
      invalid.push({ mutant, reason: `${mutant.file}: ${applied.reason}` });
      continue;
    }
    for (const testPattern of mutant.tests) {
      if (
        !testPattern.includes("*") &&
        !testPattern.includes("?") &&
        !existsSync(path.resolve(root, testPattern))
      ) {
        pending.push({ mutant, reason: `test file not found: ${testPattern}` });
        break;
      }
    }
    if (pending.some((entry) => entry.mutant === mutant)) continue;

    let resolvedTests;
    try {
      resolvedTests = resolveTestPatterns(root, mutant.tests);
      if (resolvedTests.length === 0 && Array.isArray(mutant.fallbackTests)) {
        resolvedTests = resolveTestPatterns(root, mutant.fallbackTests);
      }
    } catch (error) {
      invalid.push({ mutant, reason: error.message });
      continue;
    }
    if (resolvedTests.length === 0) {
      pending.push({
        mutant,
        reason: `no test files match: ${mutant.tests.join(", ")}${
          mutant.fallbackTests ? ` (fallback: ${mutant.fallbackTests.join(", ")})` : ""
        }`,
      });
      continue;
    }
    ready.push({ ...mutant, tests: resolvedTests });
  }
  return { ready, pending, invalid };
}

async function runSelfTest() {
  console.log(palette.bold("Verifier self-test (mutation harness)"));
  console.log(palette.dim("  weak fixture => breaking mutant must SURVIVE"));
  console.log(palette.dim("  strong fixture => breaking mutant must be KILLED"));
  console.log(palette.dim("  control mutant (whitespace) must SURVIVE in both"));
  console.log("");

  const failures = [];
  const fixtureReports = [];

  for (const fixture of SELF_TEST_FIXTURES) {
    // Run the fixture from a disposable copy. The real fixture is never mutated,
    // so a SIGKILL cannot leave tests/meta/fixtures/*/src/calc.mjs broken.
    mkdirSync(VERIFY_DIR, { recursive: true });
    const tempRoot = mkdtempSync(path.join(VERIFY_DIR, `selftest-${fixture.name}-`));
    cpSync(fixture.root, tempRoot, { recursive: true });
    const backupDir = path.join(tempRoot, ".mutation-backup");
    const sourceFile = path.join(tempRoot, "src", "calc.mjs");
    const checkScript = path.isAbsolute(fixture.check)
      ? path.join(tempRoot, path.relative(fixture.root, fixture.check))
      : path.join(tempRoot, fixture.check);
    const shapeBefore = sha256(readFileSync(sourceFile));
    const suite = [...fixture.mutants, { ...SELF_TEST_CONTROL }];

    console.log(palette.cyan(`  ${fixture.name} fixture: ${path.relative(ROOT, fixture.root)}`));
    let suiteResult;
    let shapeAfter;
    try {
      suiteResult = await runMutationSuite({
        root: tempRoot,
        mutants: suite,
        backupDir,
        baselineCache: new Map(),
        log: (line) => console.log(line),
        execute: async () =>
          runProcess("bun", [checkScript], {
            cwd: tempRoot,
            timeoutMs: 20_000,
            env: { SONICDROP_SELFTEST: "1" },
          }),
      });

      const shapeAfterRun = sha256(readFileSync(sourceFile));
      shapeAfter = shapeAfterRun;
      if (shapeBefore !== shapeAfterRun) {
        failures.push(`${fixture.name}: fixture source file was not restored`);
      }
    } finally {
      cleanupBackupDir(backupDir);
      rmSync(tempRoot, { recursive: true, force: true });
    }

    const byId = new Map(suiteResult.results.map((result) => [result.id, result]));
    const breakingId = fixture.mutants[0].id;
    const breaking = byId.get(breakingId);
    const control = byId.get(SELF_TEST_CONTROL.id);
    const expectedBreaking = fixture.name === "weak" ? "survived" : "killed";

    if (!breaking) failures.push(`${fixture.name}: breaking mutant result missing`);
    else if (breaking.status !== expectedBreaking) {
      failures.push(
        `${fixture.name}: expected breaking mutant ${expectedBreaking.toUpperCase()}, got ${breaking.status.toUpperCase()}`,
      );
      if (breaking.outputTail) console.log(breaking.outputTail);
    }
    if (!control) failures.push(`${fixture.name}: control mutant result missing`);
    else if (control.status !== "survived") {
      failures.push(`${fixture.name}: control mutant status ${control.status.toUpperCase()} (must SURVIVE)`);
      if (control.outputTail) console.log(control.outputTail);
    }

    fixtureReports.push({
      name: fixture.name,
      expectedBreaking,
      breaking: breaking
        ? { id: breaking.id, status: breaking.status, reason: breaking.reason }
        : null,
      control: control ? { id: control.id, status: control.status, reason: control.reason } : null,
      restored: shapeBefore === shapeAfter,
      durationMs: suiteResult.durationMs,
    });
    console.log("");
  }

  const passed = failures.length === 0;
  writeJson(path.join(VERIFY_DIR, "selftest.json"), {
    generatedAt: new Date().toISOString(),
    passed,
    failures,
    fixtures: fixtureReports,
  });

  if (!passed) {
    console.log(palette.red("SELF-TEST FAILED: the mutation harness cannot distinguish weak from strong tests."));
    for (const failure of failures) console.log(palette.red(`  - ${failure}`));
    return 1;
  }
  console.log(palette.green("SELF-TEST PASS: weak tests survive the mutant; strong tests kill it; control survives."));
  console.log(palette.dim("  (report: .verify/selftest.json)"));
  return 0;
}

async function runRealMutants(options) {
  const { MUTANTS } = await import("./mutants.mjs");
  if (!Array.isArray(MUTANTS)) {
    throw new HarnessError("scripts/mutants.mjs must export an array named MUTANTS");
  }

  let sandboxRoot = null;
  try {
    sandboxRoot = prepareSandbox();
  } catch (error) {
    console.error(
      palette.red(
        `  [FAIL] cannot create mutation sandbox: ${error.message}. Refusing to mutate the real source tree.`,
      ),
    );
    return 1;
  }
  const projectRoot = sandboxRoot;

  const { ready, pending, invalid } = inspectMutants(projectRoot, MUTANTS);
  console.log(palette.bold("Mutation testing"));
  console.log(
    palette.dim(
      `  defined ${MUTANTS.length} · ready ${ready.length} · pending ${pending.length} · invalid ${invalid.length}`,
    ),
  );
  for (const entry of pending) {
    console.log(palette.yellow(`  [PENDING] ${entry.mutant.id} — ${entry.reason}`));
  }
  for (const entry of invalid) {
    console.log(palette.red(`  [INVALID] ${entry.mutant.id} — ${entry.reason}`));
  }

  /** @type {Awaited<ReturnType<typeof runMutationSuite>> | null} */
  let suiteResult = null;
  let controlResult = null;
  let harnessFailure = null;
  const backupDir = path.join(projectRoot, ".mutation-backup");

  if (ready.length > 0) {
    const control = {
      id: "control-whitespace",
      kind: "control",
      file: ready[0].file,
      tests: ready[0].tests,
      description: `no-op whitespace insertion in ${ready[0].file}`,
    };
    console.log(
      palette.dim(
        `  baseline + targeted Vitest per mutant (--bail=1), timeout ${Math.round(options.timeoutMs / 1000)}s`,
      ),
    );
    console.log("");
    try {
      suiteResult = await runMutationSuite({
        root: projectRoot,
        mutants: [...ready, control],
        backupDir,
        baselineCache: new Map(),
        log: (line) => console.log(line),
        execute: async ({ tests }) => {
          const args = [
            "x",
            "vitest",
            "run",
            "--bail=1",
            "--reporter=dot",
            ...tests,
          ];
          return runProcess("bun", args, {
            cwd: projectRoot,
            timeoutMs: options.timeoutMs,
            env: { CI: "1", SONICDROP_MUTATION: "1" },
          });
        },
      });
      controlResult = suiteResult.results.find((entry) => entry.kind === "control") ?? null;
      cleanupBackupDir(backupDir);
    } catch (error) {
      harnessFailure = error instanceof Error ? error.message : String(error);
    }
    if (sandboxRoot) {
      rmSync(sandboxRoot, { recursive: true, force: true });
      sandboxRoot = null;
    }
  } else if (sandboxRoot) {
    rmSync(sandboxRoot, { recursive: true, force: true });
    sandboxRoot = null;
  }

  const allResults = suiteResult?.results ?? [];
  const functional = allResults.filter((entry) => entry.kind !== "control");
  const killed = functional.filter((entry) => entry.status === "killed");
  const survived = functional.filter((entry) => entry.status === "survived");
  const baselineInvalid = functional.filter((entry) => entry.status === "invalid");
  const errored = functional.filter((entry) => entry.status === "error");
  const invalidCount = invalid.length + baselineInvalid.length;

  const report = {
    generatedAt: new Date().toISOString(),
    status: null,
    sandbox: Boolean(projectRoot !== ROOT),
    durationMs: suiteResult?.durationMs ?? 0,
    counts: {
      defined: MUTANTS.length,
      ready: ready.length,
      killed: killed.length,
      survived: survived.length,
      pending: pending.length,
      invalid: invalidCount,
      error: errored.length,
    },
    control: controlResult
      ? { id: controlResult.id, status: controlResult.status, reason: controlResult.reason }
      : null,
    mutants: [
      ...allResults.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        status: entry.status,
        reason: entry.reason,
        description: entry.description,
        tests: entry.tests,
        durationMs: entry.durationMs,
        exitCode: entry.exitCode ?? null,
        timedOut: entry.timedOut ?? false,
        outputTail: entry.outputTail ?? undefined,
      })),
      ...pending.map((entry) => ({
        id: entry.mutant.id,
        kind: entry.mutant.kind ?? "functional",
        status: "pending",
        reason: entry.reason,
        description: entry.mutant.description,
      })),
      ...invalid.map((entry) => ({
        id: entry.mutant.id,
        kind: entry.mutant.kind ?? "functional",
        status: "invalid",
        reason: entry.reason,
        description: entry.mutant.description,
      })),
    ],
    harnessFailure,
  };

  console.log("");
  const durationText = (report.durationMs / 1000).toFixed(1);
  console.log(
    `${palette.bold("Summary:")} ${killed.length} killed, ${survived.length} survived, ` +
      `${pending.length} pending, ${invalidCount} invalid, ${errored.length} error ` +
      `· control ${controlResult ? controlResult.status : "not run"} · ${durationText}s`,
  );

  let exitCode = 0;
  let status = "pass";
  const problems = [];
  if (harnessFailure) {
    problems.push(`harness failure: ${harnessFailure}`);
    exitCode = 1;
  }
  if (survived.length > 0) {
    problems.push(`survived mutant(s): ${survived.map((entry) => entry.id).join(", ")}`);
    exitCode = 1;
  }
  if (errored.length > 0) {
    problems.push(`mutant runner error(s): ${errored.map((entry) => entry.id).join(", ")}`);
    exitCode = 1;
  }
  if (baselineInvalid.length > 0) {
    problems.push(
      `baseline tests failed, so these mutants could not be classified: ${baselineInvalid
        .map((entry) => entry.id)
        .join(", ")}`,
    );
    exitCode = 1;
  }
  if (invalid.length > 0) {
    problems.push(`invalid mutant definition(s): ${invalid.map((entry) => entry.mutant.id).join(", ")}`);
    exitCode = 1;
  }
  if (controlResult && controlResult.status !== "survived") {
    problems.push("no-op control mutant did not survive (false-positive harness)");
    exitCode = 1;
  }
  if (ready.length === 0 && exitCode === 0) {
    problems.push(
      "no mutants are wired yet (core source/tests not present); run the verifier self-test for harness proof",
    );
    exitCode = 2;
  } else if (pending.length > 0 && exitCode === 0 && !options.allowPending) {
    problems.push(
      `${pending.length} mutant(s) pending wiring (${pending
        .map((entry) => entry.mutant.id)
        .join(", ")}); use --allow-pending to tolerate this state`,
    );
    exitCode = 2;
  }

  status = exitCode === 0 ? "pass" : exitCode === 2 ? "pending" : "fail";
  report.status = status;
  writeJson(path.join(VERIFY_DIR, "mutation.json"), report);

  if (problems.length > 0) {
    console.log("");
    for (const problem of problems) {
      console.log(exitCode === 2 ? palette.yellow(`PENDING: ${problem}`) : palette.red(`FAIL: ${problem}`));
    }
  }
  if (exitCode === 0) {
    console.log(palette.green(`PASS: all ${killed.length} mutants killed; control survived.`));
  }
  console.log(palette.dim("  (report: .verify/mutation.json)"));

  if (exitCode === 1 && survived.length > 0) {
    for (const entry of survived) {
      console.log("");
      console.log(palette.red(`Surviving mutant: ${entry.id}`));
      console.log(palette.dim(`  ${entry.description}`));
      console.log(palette.dim(`  tests: ${(entry.tests ?? []).join(", ")}`));
      if (entry.outputTail) console.log(entry.outputTail);
    }
  }
  return exitCode;
}

async function main() {
  if (!isBunRuntime()) {
    console.error("mutation-check.mjs must run under Bun (bun scripts/mutation-check.mjs).");
    return 1;
  }
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    usage();
    return 1;
  }
  if (options.help) {
    usage();
    return 0;
  }
  mkdirSync(VERIFY_DIR, { recursive: true });
  if (options.selfTest) return runSelfTest();
  return runRealMutants(options);
}

try {
  const code = await main();
  process.exit(code);
} catch (error) {
  console.error(error instanceof HarnessError ? error.message : error);
  process.exit(1);
}
