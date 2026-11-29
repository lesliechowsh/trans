/**
 * Small, dependency-free child-process helper shared by the verification scripts.
 *
 * Runs with Bun, but uses only Node-compatible APIs so the ego-browser runtime and
 * plain `bun` scripts can reuse it. Output is captured (tail-bounded) and optionally
 * streamed to a per-chunk callback. Timeouts kill the whole process group so a
 * runaway vitest/eslint process cannot outlive the harness.
 */
import { spawn } from "node:child_process";

const DEFAULT_MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

function killTree(child, signal = "SIGKILL") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== "win32" && child.pid) {
      // Negative pid addresses the process group created by `detached: true`.
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // Group may already be gone; fall through to the direct kill.
  }
  try {
    child.kill(signal);
  } catch {
    // Already reaped.
  }
}

function trimCapture(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const marker = `\n… [output truncated to last ${Math.round(maxBytes / 1024)} KiB] …\n`;
  const buf = Buffer.from(text, "utf8");
  return marker + buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8");
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   timeoutMs?: number,
 *   onData?: (chunk: string, stream: "stdout" | "stderr") => void,
 *   maxCaptureBytes?: number,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<{
 *   command: string,
 *   args: string[],
 *   code: number,
 *   signal: NodeJS.Signals | null,
 *   stdout: string,
 *   stderr: string,
 *   durationMs: number,
 *   timedOut: boolean,
 *   spawnError: string | null,
 * }>}
 */
export function runProcess(command, args = [], options = {}) {
  const {
    cwd = process.cwd(),
    env = {},
    timeoutMs = 0,
    onData,
    maxCaptureBytes = DEFAULT_MAX_CAPTURE_BYTES,
    signal,
  } = options;

  return new Promise((resolve) => {
    const started = performance.now();
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolve({
        command,
        args,
        code: 127,
        signal: null,
        stdout: "",
        stderr: "",
        durationMs: performance.now() - started,
        timedOut: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let forceFinish = null;

    const append = (chunk, stream) => {
      const text = chunk.toString("utf8");
      if (stream === "stdout") stdout = trimCapture(stdout + text, maxCaptureBytes);
      else stderr = trimCapture(stderr + text, maxCaptureBytes);
      try {
        onData?.(text, stream);
      } catch {
        // A broken consumer must not break process management.
      }
    };

    child.stdout?.on("data", (chunk) => append(chunk, "stdout"));
    child.stderr?.on("data", (chunk) => append(chunk, "stderr"));

    const finish = (code, sig, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceFinish) clearTimeout(forceFinish);
      resolve({
        command,
        args,
        code: typeof code === "number" ? code : sig ? 128 : 1,
        signal: sig ?? null,
        stdout,
        stderr,
        durationMs: performance.now() - started,
        timedOut,
        spawnError,
      });
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree(child, "SIGTERM");
            forceFinish = setTimeout(() => {
              killTree(child, "SIGKILL");
              finish(124, "SIGKILL");
            }, 2_000);
            forceFinish.unref?.();
          }, timeoutMs)
        : null;
    timer?.unref?.();

    child.on("error", (error) => {
      finish(127, null, error instanceof Error ? error.message : String(error));
    });
    child.on("close", (code, sig) => {
      if (timedOut) finish(124, sig);
      else finish(code ?? (sig ? 128 : 1), sig);
    });

    if (signal) {
      const terminate = () => {
        killTree(child, "SIGTERM");
        const escalate = setTimeout(() => killTree(child, "SIGKILL"), 2_000);
        escalate.unref?.();
      };
      if (signal.aborted) {
        terminate();
      } else {
        signal.addEventListener("abort", terminate, { once: true });
      }
    }
  });
}

export function commandLine(command, args) {
  return [command, ...args]
    .map((part) => (/^[\w./:@%+=,-]+$/.test(part) ? part : JSON.stringify(part)))
    .join(" ");
}

/** Last `lines` lines of a captured output blob, with a truncation note. */
export function tailLines(text, lines = 120) {
  const rows = text.replace(/\r\n/g, "\n").split("\n");
  if (rows.length <= lines) return text;
  return `… ${rows.length - lines} earlier lines omitted …\n` + rows.slice(-lines).join("\n");
}

/** Join stdout/stderr for human consumption, preserving a readable order. */
export function combinedOutput(result) {
  const pieces = [];
  if (result.stdout.trim()) pieces.push(result.stdout.trimEnd());
  if (result.stderr.trim()) {
    pieces.push(`--- stderr ---\n${result.stderr.trimEnd()}`);
  }
  return pieces.join("\n");
}
