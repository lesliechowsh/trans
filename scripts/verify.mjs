#!/usr/bin/env bun
/**
 * SonicDrop verification entry point.
 *
 *   bun scripts/verify.mjs                    # full gate
 *   bun scripts/verify.mjs --fast             # skip E2E + mutation + verifier self-test
 *   bun scripts/verify.mjs --only=unit        # one gate
 *   bun scripts/verify.mjs --skip=build,e2e   # skip some gates
 *
 * Gates run sequentially and stop at the first failure. A machine-readable
 * report lands in `.verify/report.json`; complete per-gate output is written to
 * `.verify/logs/<step>.log`. Exit code is non-zero on any failure.
 *
 * This script deliberately does NOT invoke itself (directly or indirectly).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { commandLine, combinedOutput, runProcess, tailLines } from "./lib/exec.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const VERIFY_DIR = path.join(ROOT, ".verify");
const LOG_DIR = path.join(VERIFY_DIR, "logs");

/** @typedef {{
 *   id: string,
 *   title: string,
 *   command: string,
 *   args: string[],
 *   timeoutMs: number,
 *   skipInFast?: boolean,
 * }} Step */

/** @type {Step[]} */
const STEPS = [
  {
    id: "typecheck",
    title: "Typecheck",
    command: "bun",
    args: ["run", "typecheck"],
    timeoutMs: 120_000,
  },
  {
    id: "lint",
    title: "Lint",
    command: "bun",
    args: ["run", "lint"],
    timeoutMs: 180_000,
  },
  {
    id: "unit",
    title: "Unit + property tests (coverage)",
    command: "bun",
    args: ["x", "vitest", "run", "--coverage"],
    timeoutMs: 300_000,
  },
  {
    id: "build",
    title: "Production build",
    command: "bun",
    // The E2E suite drives `dist` and needs the `window.__sonicdrop` test hook,
    // which the app only installs when this flag is set. Every gate that reads
    // `dist` (build + artifacts) shares the flag so they inspect one artefact.
    args: ["run", "build"],
    env: { VITE_E2E: "1" },
    timeoutMs: 300_000,
  },
  {
    id: "artifacts",
    title: "PWA artifact checks",
    command: "bun",
    args: ["scripts/check-artifacts.mjs"],
    env: { VITE_E2E: "1" },
    timeoutMs: 120_000,
  },
  {
    id: "dev-e2e",
    title: "Dev HTTPS E2E (ego-browser)",
    command: "bash",
    args: ["scripts/e2e-dev.sh"],
    timeoutMs: 480_000,
    skipInFast: true,
  },
  {
    id: "e2e",
    title: "Browser E2E (ego-browser)",
    command: "bash",
    args: ["scripts/e2e-browser.sh"],
    timeoutMs: 480_000,
    skipInFast: true,
  },
  {
    id: "mutation",
    title: "Mutation testing",
    command: "bun",
    args: ["scripts/mutation-check.mjs"],
    timeoutMs: 600_000,
    skipInFast: true,
  },
  {
    id: "self-test",
    title: "Verifier self-test",
    command: "bun",
    args: ["scripts/mutation-check.mjs", "--self-test"],
    timeoutMs: 120_000,
    skipInFast: true,
  },
  {
    id: "shipping",
    title: "Shipping build excludes debug hook",
    command: "bun",
    args: ["scripts/check-shipping-build.mjs"],
    timeoutMs: 300_000,
  },
];

const STEP_IDS = STEPS.map((step) => step.id);

function usage() {
  console.log(`Usage: bun scripts/verify.mjs [options]

Sequential gates: ${STEP_IDS.join(" → ")}

Options:
  --fast              Skip E2E, mutation testing and verifier self-test.
  --only=<a,b>        Run only the listed gates (repeatable / comma-separated).
  --skip=<a,b>        Skip the listed gates (repeatable / comma-separated).
  --verbose           Stream gate output while it runs.
  --no-color          Disable ANSI colors.
  -h, --help          Show this help.

Reports: .verify/report.json · logs: .verify/logs/<gate>.log`);
}

function parseArgs(argv) {
  const options = {
    fast: false,
    only: null,
    skip: new Set(),
    verbose: false,
    color: true,
    help: false,
  };
  const addList = (value, label) => {
    for (const raw of value.split(",")) {
      const id = raw.trim();
      if (!id) continue;
      if (!STEP_IDS.includes(id)) {
        throw new Error(`unknown gate in ${label}: ${id} (choose from ${STEP_IDS.join(", ")})`);
      }
      if (label === "--only") {
        if (!options.only) options.only = new Set();
        options.only.add(id);
      } else {
        options.skip.add(id);
      }
    }
  };

  for (const arg of argv) {
    if (arg === "--fast") options.fast = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--no-color") options.color = false;
    else if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg.startsWith("--only=")) addList(arg.slice("--only=".length), "--only");
    else if (arg.startsWith("--skip=")) addList(arg.slice("--skip=".length), "--skip");
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function makePainter(enabled) {
  const color = (code, text) => (enabled ? `\u001b[${code}m${text}\u001b[0m` : text);
  return {
    green: (text) => color("32", text),
    red: (text) => color("31", text),
    yellow: (text) => color("33", text),
    cyan: (text) => color("36", text),
    dim: (text) => color("2", text),
    bold: (text) => color("1", text),
  };
}

const paint = makePainter(
  Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && !process.env.CI,
);

function formatDuration(ms) {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = ((ms % 60_000) / 1_000).toFixed(0);
  return `${minutes}m${seconds}s`;
}

function statusCell(status) {
  switch (status) {
    case "pass":
      return paint.green("PASS");
    case "fail":
      return paint.red("FAIL");
    case "interrupted":
      return paint.red("STOP");
    default:
      return paint.dim("SKIP");
  }
}

function plainStatus(status) {
  switch (status) {
    case "pass":
      return "PASS";
    case "fail":
      return "FAIL";
    case "interrupted":
      return "STOP";
    default:
      return "SKIP";
  }
}

function writeReport(report) {
  mkdirSync(VERIFY_DIR, { recursive: true });
  writeFileSync(path.join(VERIFY_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}

function writeStepLog(step, result, reason) {
  mkdirSync(LOG_DIR, { recursive: true });
  const logPath = path.join(LOG_DIR, `${step.id}.log`);
  const header = [
    `# ${step.title}`,
    `command: ${commandLine(step.command, step.args)}`,
    `cwd: ${ROOT}`,
    `duration: ${result ? formatDuration(result.durationMs) : "n/a"}`,
    `exit: ${result ? (result.timedOut ? "timeout" : result.code) : "not run"}`,
    reason ? `reason: ${reason}` : null,
    `started: ${new Date().toISOString()}`,
    "",
  ]
    .filter((line) => line !== null)
    .join("\n");
  writeFileSync(logPath, `${header}${result ? combinedOutput(result) : ""}\n`);
  return path.relative(ROOT, logPath);
}

function printSummary(report, options) {
  console.log("");
  console.log(paint.bold("Verification summary"));
  const idWidth = Math.max(4, ...STEPS.map((step) => step.id.length));
  console.log(paint.dim(`  ${"GATE".padEnd(idWidth)}  STATUS  ${"TIME".padStart(7)}  TITLE`));
  for (const row of report.steps) {
    const note = row.reason ? paint.dim(` (${row.reason})`) : "";
    const status = statusCell(row.status) + " ".repeat(6 - plainStatus(row.status).length);
    console.log(
      `  ${row.id.padEnd(idWidth)}  ${status}  ${formatDuration(row.durationMs).padStart(7)}  ${row.title}${note}`,
    );
  }
  console.log("");
  const tag = options.fast ? " (fast)" : "";
  if (report.status === "pass") {
    console.log(paint.green(`VERIFY PASS${tag}: all gates passed in ${formatDuration(report.durationMs)}.`));
  } else if (report.status === "interrupted") {
    console.log(paint.red(`VERIFY INTERRUPTED${tag} after ${formatDuration(report.durationMs)}.`));
  } else {
    console.log(paint.red(`VERIFY FAIL${tag}: ${report.failedStep ?? "unknown"} in ${formatDuration(report.durationMs)}.`));
  }
  console.log(paint.dim(`  report: ${path.relative(ROOT, path.join(VERIFY_DIR, "report.json"))}`));
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    usage();
    return 2;
  }
  if (options.help) {
    usage();
    return 0;
  }
  if (!existsSync(path.join(ROOT, "package.json"))) {
    console.error(`Not a SonicDrop checkout: package.json missing in ${ROOT}`);
    return 2;
  }

  const fastSkips = (step) =>
    Boolean(options.fast && step.skipInFast && !(options.only && options.only.has(step.id)));

  const runnable = STEPS.filter((step) => {
    if (options.only && !options.only.has(step.id)) return false;
    if (options.skip.has(step.id)) return false;
    if (fastSkips(step)) return false;
    return true;
  });
  const skippedReason = (step) => {
    if (options.only && !options.only.has(step.id)) return "--only";
    if (options.skip.has(step.id)) return "--skip";
    if (fastSkips(step)) return "fast";
    return null;
  };

  if (runnable.length === 0) {
    console.error(
      "VERIFY FAIL: no gates selected. Refusing to report PASS for an empty run.",
    );
    return 2;
  }

  const startedAt = new Date();
  const started = performance.now();
  const report = {
    generatedAt: startedAt.toISOString(),
    status: "running",
    fast: options.fast,
    only: options.only ? [...options.only] : null,
    skip: [...options.skip],
    failedStep: null,
    durationMs: 0,
    steps: [],
  };

  console.log(paint.bold("SonicDrop verification"));
  console.log(
    paint.dim(
      `  ${runnable.length}/${STEPS.length} gates · ${options.fast ? "fast mode · " : ""}${ROOT}`,
    ),
  );
  console.log("");

  const controller = new AbortController();
  let interruptedBy = null;
  const onSignal = (signal) => {
    if (interruptedBy) return;
    interruptedBy = signal;
    controller.abort();
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  try {
    for (const step of STEPS) {
      const reason = skippedReason(step);
      if (reason) {
        report.steps.push({
          id: step.id,
          title: step.title,
          status: "skipped",
          reason,
          durationMs: 0,
        });
        continue;
      }

      const commandText = commandLine(step.command, step.args);
      process.stdout.write(`▸ ${paint.bold(step.title)} ${paint.dim(`(${commandText})`)} `);
      const stepStarted = performance.now();
      let heartbeat = null;
      if (process.stdout.isTTY) {
        let elapsed = 0;
        heartbeat = setInterval(() => {
          elapsed += 5;
          process.stdout.write(paint.dim(`·${elapsed}s `));
        }, 5_000);
        heartbeat.unref?.();
      }

      const live = options.verbose
        ? (chunk, stream) => {
            const target = stream === "stderr" ? process.stderr : process.stdout;
            target.write(
              chunk
                .split("\n")
                .map((line) => (line ? `    ${line}` : line))
                .join("\n"),
            );
          }
        : undefined;

      const result = await runProcess(step.command, step.args, {
        cwd: ROOT,
        timeoutMs: step.timeoutMs,
        onData: live,
        signal: controller.signal,
        // Per-step environment (e.g. VITE_E2E for the build that E2E drives).
        ...(step.env ? { env: step.env } : {}),
      });
      if (heartbeat) clearInterval(heartbeat);
      const durationMs = performance.now() - stepStarted;

      const passed = !result.timedOut && !result.spawnError && result.code === 0;
      let status = passed ? "pass" : interruptedBy ? "interrupted" : "fail";
      let failureReason = null;
      if (result.spawnError) failureReason = `could not start: ${result.spawnError}`;
      else if (result.timedOut) failureReason = `timed out after ${formatDuration(step.timeoutMs)}`;
      else if (interruptedBy) failureReason = `interrupted by ${interruptedBy}`;
      else if (!passed) failureReason = `exit ${result.code}`;

      const logPath = writeStepLog(step, result, failureReason ?? undefined);
      const row = {
        id: step.id,
        title: step.title,
        command: commandText,
        status,
        reason: failureReason,
        durationMs,
        exitCode: result.code,
        timedOut: result.timedOut,
        log: logPath,
      };
      report.steps.push(row);

      if (passed) {
        console.log(paint.green(`✓ ${formatDuration(durationMs)}`));
      } else {
        console.log(paint.red(`✗ ${formatDuration(durationMs)} — ${failureReason}`));
        const output = combinedOutput(result);
        if (output.trim()) {
          console.log("");
          console.log(paint.red("── failing output ─────────────────────────────────────────"));
          console.log(tailLines(output, 160));
          console.log(paint.red("──────────────────────────────────────────────────────────"));
        }
        console.log(paint.dim(`  full log: ${logPath}`));
        report.failedStep = step.id;
        break;
      }
    }
  } finally {
    process.removeAllListeners("SIGINT");
    process.removeAllListeners("SIGTERM");
  }

  // Anything after the first failure is explicitly marked as not run.
  const recorded = new Set(report.steps.map((row) => row.id));
  for (const step of STEPS) {
    if (recorded.has(step.id)) continue;
    const configuredSkip = skippedReason(step);
    report.steps.push({
      id: step.id,
      title: step.title,
      status: "skipped",
      reason:
        configuredSkip ??
        (report.failedStep ? `not run after ${report.failedStep} failed` : "not run"),
      durationMs: 0,
    });
  }

  report.durationMs = performance.now() - started;
  report.status = interruptedBy ? "interrupted" : report.failedStep ? "fail" : "pass";
  report.interruptedBy = interruptedBy;
  // Keep the report in canonical gate order for humans and machines.
  report.steps.sort((a, b) => STEP_IDS.indexOf(a.id) - STEP_IDS.indexOf(b.id));
  writeReport(report);
  printSummary(report, options);

  if (interruptedBy) return 130;
  return report.status === "pass" ? 0 : 1;
}

try {
  process.exit(await main());
} catch (error) {
  console.error(error);
  process.exit(1);
}
