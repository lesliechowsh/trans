/**
 * SonicDrop 2.0 browser E2E, driven by ego-browser (the only allowed browser tool).
 *
 * This file is imported by `scripts/e2e-browser.sh` via:
 *   ego-browser nodejs <<< 'await import("file:///…/scripts/e2e-browser.mjs");'
 *
 * It verifies the REAL compiled app:
 *   1. app loads, title/app-title, window.__sonicdrop API
 *   2. acoustic loopback button → acoustic-loopback-result PASS + leakageDbc <= -70
 *   3. optical loopback button → optical-loopback-result PASS
 *   4. 2-tab Send flow (composer → btn-send → send-progress/qr-canvas → btn-stop)
 *   5. 2-tab Receive mode switcher (receive-mode-acoustic / receive-mode-optical)
 *   6. clipboard paste path where permissions allow (best effort, SKIP otherwise)
 *   7. zero uncaught page errors / console errors
 *   8. screenshot → .verify/e2e.png and structured E2E_RESULT output
 *
 * No microphone, speaker, camera or network access is used. Exit code is non-zero
 * when any required check fails.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_URL =
  globalThis.__SONICDROP_E2E_URL ??
  process.env.SONICDROP_E2E_URL ??
  "http://127.0.0.1:4173/";
const SHOT_PATH = path.join(ROOT, ".verify", "e2e.png");
const FAILURE_HTML = path.join(ROOT, ".verify", "e2e-failure.html");
const LOOPBACK_TIMEOUT_MS = 120_000;
const LOAD_TIMEOUT_MS = 30_000;
const SEND_PROGRESS_TIMEOUT_MS = 20_000;
const MAX_AUDIBLE_LEAKAGE_DBC = -70;

/** @type {{name: string, status: "PASS" | "FAIL" | "SKIP", detail: string, durationMs: number}[]} */
const checks = [];
const started = Date.now();
/** @type {any} */
let browserPage = null;
/** @type {string[]} */
const pageErrors = [];
/** @type {string[]} */
const consoleErrors = [];

function log(line) {
  console.log(`E2E ${line}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function isTransientContextError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /Cannot find context with specified id|Execution context was destroyed|Target closed/i.test(
    message,
  );
}

async function check(name, fn) {
  const start = Date.now();
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const detail = await fn();
      if (typeof detail === "string" && detail.startsWith("SKIP:")) {
        const reason = detail.slice("SKIP:".length).trim();
        checks.push({ name, status: "SKIP", detail: reason, durationMs: Date.now() - start });
        log(`SKIP ${name} — ${reason}`);
        return true;
      }
      checks.push({ name, status: "PASS", detail: detail ?? "", durationMs: Date.now() - start });
      log(`PASS ${name}${detail ? ` — ${detail}` : ""}${attempt > 1 ? " (after retry)" : ""}`);
      return true;
    } catch (error) {
      if (attempt === 1 && isTransientContextError(error)) {
        log(`RETRY ${name} — transient browser context error`);
        try {
          await browserPage?.waitForTimeout(300);
          await browserPage?.waitForSelector("[data-testid=app-title]", {
            timeout: 10_000,
            state: "visible",
          });
        } catch {
          // The retry attempt will report the concrete failure.
        }
        continue;
      }
      checks.push({
        name,
        status: "FAIL",
        detail: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - start,
      });
      log(`FAIL ${name} — ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
  return false;
}

async function readTestId(page, testId) {
  return page.evaluate(
    (id) => document.querySelector(`[data-testid="${id}"]`)?.textContent?.trim() ?? "",
    testId,
  );
}

async function waitForLoopbackResult(page, testId, timeout, opts = {}) {
  try {
    await page.waitForFunction(
      (id) => {
        const text = document.querySelector(`[data-testid="${id}"]`)?.textContent ?? "";
        return text.includes("PASS") || text.includes("FAIL");
      },
      testId,
      { timeout },
    );
  } catch {
    // Fall through: read the actual content for a useful failure message.
  }
  const { text, details } = await page.evaluate((id) => {
    const element = document.querySelector(`[data-testid="${id}"]`);
    return {
      text: element?.textContent?.trim() ?? "",
      details: element?.getAttribute("data-details") ?? "",
    };
  }, testId);
  if (!text) throw new Error(`[data-testid=${testId}] stayed empty after ${timeout}ms`);
  if (!text.includes("PASS")) {
    throw new Error(
      `[data-testid=${testId}] did not contain PASS: ${text.slice(0, 500)}` +
        (details ? ` · details=${details.slice(0, 1000)}` : ""),
    );
  }
  if (!details) throw new Error(`[data-testid=${testId}] has no data-details report`);
  let report;
  try {
    report = JSON.parse(details);
  } catch {
    throw new Error(`[data-testid=${testId}] data-details is not JSON`);
  }
  assert(report?.pass === true, `loopback report pass !== true: ${details.slice(0, 500)}`);
  assert(
    Number.isInteger(report.packetsSent) && report.packetsSent > 0,
    `loopback packetsSent invalid: ${details.slice(0, 500)}`,
  );
  assert(
    report.packetsDecoded === report.packetsSent,
    `loopback decoded ${report.packetsDecoded}/${report.packetsSent} packets`,
  );
  assert(Number(report.bytes) > 0, "loopback reports zero bytes");
  assert(
    typeof report.sha256 === "string" && /^[0-9a-f]{64}$/.test(report.sha256),
    "loopback reports an invalid SHA-256",
  );
  if (opts.requireLeakageGate) {
    assert(
      typeof report.leakageDbc === "number" && Number.isFinite(report.leakageDbc),
      `acoustic loopback missing numeric leakageDbc: ${details.slice(0, 500)}`,
    );
    assert(
      report.leakageDbc <= MAX_AUDIBLE_LEAKAGE_DBC,
      `acoustic leakageDbc ${report.leakageDbc.toFixed(1)} > ${MAX_AUDIBLE_LEAKAGE_DBC} dBc`,
    );
  }
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

async function scrollToTestId(page, testId) {
  await page.evaluate((id) => {
    const node = document.querySelector(`[data-testid="${id}"]`);
    node?.scrollIntoView({ block: "center", inline: "center" });
  }, testId);
  await page.waitForTimeout(150);
}

async function ensureSettingsOpen(page, targetButtonTestId) {
  const alreadyVisible = await page.evaluate((id) => {
    const button = document.querySelector(`[data-testid="${id}"]`);
    return Boolean(button && button.getClientRects().length > 0);
  }, targetButtonTestId);
  if (alreadyVisible) return false;

  await scrollToTestId(page, "settings-button");
  await page.click("[data-testid=settings-button]", { label: "open settings" });
  await page.waitForSelector(`[data-testid=${targetButtonTestId}]`, {
    timeout: 10_000,
    state: "visible",
  });
  return true;
}

async function closeSettingsIfOpen(page) {
  const hasDialog = await page.evaluate(() => Boolean(document.querySelector('[role="dialog"]')));
  if (!hasDialog) return;
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () => !document.querySelector('[role="dialog"]'),
    undefined,
    { timeout: 10_000 },
  );
}

async function run() {
  mkdirSync(path.dirname(SHOT_PATH), { recursive: true });
  rmSync(SHOT_PATH, { force: true });
  const task = await taskSpace(`SonicDrop E2E ${new Date().toISOString()}`);
  let page = null;

  try {
    page = task.page("p1");
    browserPage = page;

    await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__sonicdropE2eErrors = { pageErrors: [], consoleErrors: [] };
        const origErr = console.error.bind(console);
        console.error = (...args) => {
          window.__sonicdropE2eErrors.consoleErrors.push(args.map((a) => String(a)).join(" "));
          origErr(...args);
        };
        window.addEventListener("error", (event) => {
          window.__sonicdropE2eErrors.pageErrors.push(String(event.message || event.error || "unknown error"));
        });
        window.addEventListener("unhandledrejection", (event) => {
          window.__sonicdropE2eErrors.pageErrors.push("unhandledrejection: " + String(event.reason));
        });
      `,
    });

    // 1. Load the real production build.
    const loaded = await check("app-load", async () => {
      await page.goto(APP_URL, { timeout: LOAD_TIMEOUT_MS, waitUntil: "load" });
      await page.waitForSelector("[data-testid=app-title]", { timeout: 15_000, state: "visible" });
      const title = (await page.title()).trim();
      const appTitle = (await readTestId(page, "app-title")).trim();
      assert(title.length > 0, "document.title is empty");
      assert(appTitle.length > 0, "[data-testid=app-title] text is empty");
      return `title="${title}", app-title="${appTitle}"`;
    });
    if (!loaded) throw new Error("app did not load; skipping dependent checks");

    await check("sonicdrop-api", async () => {
      await page.waitForFunction(
        () =>
          Boolean(globalThis.__sonicdrop) &&
          typeof globalThis.__sonicdrop.runAcousticLoopback === "function" &&
          typeof globalThis.__sonicdrop.runOpticalLoopback === "function" &&
          typeof globalThis.__sonicdrop.getState === "function",
        undefined,
        { timeout: 15_000 },
      );
      return "window.__sonicdrop.{runAcousticLoopback,runOpticalLoopback,getState} available";
    });

    // 2. Ultrasonic loopback (pack → ggwave MT/DT → <= -70 dBc check → RX → unpack + SHA-256).
    await check("acoustic-loopback", async () => {
      await ensureSettingsOpen(page, "btn-acoustic-loopback");
      await scrollToTestId(page, "btn-acoustic-loopback");
      await page.click("[data-testid=btn-acoustic-loopback]", { label: "run acoustic loopback" });
      return waitForLoopbackResult(page, "acoustic-loopback-result", LOOPBACK_TIMEOUT_MS, {
        requireLeakageGate: true,
      });
    });

    // 3. Optical loopback (pack → RaptorQ → SD2 Base45 → uqr → RGBA → decode → unpack + SHA-256).
    await check("optical-loopback", async () => {
      try {
        await ensureSettingsOpen(page, "btn-optical-loopback");
        await scrollToTestId(page, "btn-optical-loopback");
        await page.click("[data-testid=btn-optical-loopback]", { label: "run optical loopback" });
        return await waitForLoopbackResult(page, "optical-loopback-result", LOOPBACK_TIMEOUT_MS);
      } finally {
        await closeSettingsIfOpen(page);
      }
    });

    // 4. Unified Send flow: no audible preflight; optical/acoustic send shows progress & stops cleanly.
    await check("text-send-progress", async () => {
      await page.waitForSelector("[data-testid=tab-send]", { timeout: 10_000, state: "visible" });
      await scrollToTestId(page, "tab-send");
      await page.click("[data-testid=tab-send]", { label: "open send tab" });
      await page.waitForSelector("[data-testid=send-textarea]", {
        timeout: 10_000,
        state: "visible",
      });

      const text = `SonicDrop 2.0 E2E ${new Date().toISOString()} — 无声声波与极速光码`;
      await page.fill("[data-testid=send-textarea]", text);
      const typed = await page.evaluate(
        () => document.querySelector("[data-testid=send-textarea]")?.value ?? "",
      );
      assert(typed.includes("SonicDrop 2.0 E2E"), "send-textarea did not accept the test text");

      // Select optical channel explicitly so QR canvas renders deterministically without audio hardware.
      await page.waitForSelector("[data-testid=channel-optical]", {
        timeout: 10_000,
        state: "visible",
      });
      await scrollToTestId(page, "channel-optical");
      await page.click("[data-testid=channel-optical]", { label: "select optical channel" });

      await scrollToTestId(page, "btn-send");
      await page.click("[data-testid=btn-send]", { label: "start sending" });

      await page.waitForFunction(
        () => {
          const stop = document.querySelector("[data-testid=btn-stop]");
          const stopActive = Boolean(
            stop &&
              !stop.disabled &&
              getComputedStyle(stop).display !== "none" &&
              stop.getClientRects().length > 0,
          );
          const qrVisible = Boolean(
            document.querySelector("[data-testid=qr-canvas]")?.getClientRects().length,
          );
          const progressText =
            document.querySelector("[data-testid=send-progress]")?.textContent ?? "";
          return stopActive && (qrVisible || progressText.trim().length > 0);
        },
        undefined,
        { timeout: SEND_PROGRESS_TIMEOUT_MS },
      );

      await scrollToTestId(page, "btn-stop");
      await page.click("[data-testid=btn-stop]", { label: "stop sending" });
      await page.waitForFunction(
        () => {
          const stop = document.querySelector("[data-testid=btn-stop]");
          return !stop || Boolean(stop.disabled) || stop.getClientRects().length === 0;
        },
        undefined,
        { timeout: 10_000 },
      );
      return "send started (no audible preflight), QR/progress rendered, stopped cleanly";
    });

    // 5. Receive tab mode switcher (acoustic spectrum & optical viewfinder tabs present).
    await check("receive-modes", async () => {
      await page.waitForSelector("[data-testid=tab-receive]", { timeout: 10_000, state: "visible" });
      await scrollToTestId(page, "tab-receive");
      await page.click("[data-testid=tab-receive]", { label: "open receive tab" });
      await page.waitForSelector("[data-testid=receive-mode-acoustic]", {
        timeout: 10_000,
        state: "visible",
      });
      await page.waitForSelector("[data-testid=receive-mode-optical]", {
        timeout: 10_000,
        state: "visible",
      });
      await page.click("[data-testid=receive-mode-optical]", { label: "switch to optical receive" });
      await page.click("[data-testid=receive-mode-acoustic]", {
        label: "switch back to acoustic receive",
      });
      return "receive-mode-acoustic and receive-mode-optical verified";
    });

    // 6. Clipboard paste — best effort. Permission denial must not fail the suite.
    await check("clipboard-paste", async () => {
      await page.click("[data-testid=tab-send]", { label: "return to send tab" });
      const permissions = ["clipboardReadWrite", "clipboardSanitizedWrite"];
      try {
        await page.cdp("Browser.grantPermissions", { permissions, origin: APP_URL });
      } catch (error) {
        return `SKIP: clipboard permission unavailable (${error.message})`;
      }
      try {
        await page.evaluate(async (marker) => {
          await navigator.clipboard.writeText(marker);
        }, "SonicDrop clipboard E2E marker");
      } catch (error) {
        return `SKIP: cannot seed clipboard (${error.message})`;
      }
      await page.waitForSelector("[data-testid=btn-paste-clipboard]", {
        timeout: 10_000,
        state: "visible",
      });
      await scrollToTestId(page, "btn-paste-clipboard");
      await page.click("[data-testid=btn-paste-clipboard]", { label: "paste clipboard" });
      await page.waitForTimeout(1_000);
      const value = await page.evaluate(
        () => document.querySelector("[data-testid=send-textarea]")?.value ?? "",
      );
      if (!value.includes("SonicDrop clipboard E2E marker")) {
        return `SKIP: clipboard read blocked (textarea=${JSON.stringify(value.slice(0, 80))})`;
      }
      return "clipboard text pasted into composer";
    });

    // 7. Strict runtime error gate.
    await check("no-runtime-errors", async () => {
      const captured = await page.evaluate(
        () => window.__sonicdropE2eErrors ?? { pageErrors: [], consoleErrors: [] },
      );
      const allPageErrors = [...pageErrors, ...(captured.pageErrors ?? [])];
      const allConsoleErrors = [...consoleErrors, ...(captured.consoleErrors ?? [])];
      assert(
        allPageErrors.length === 0,
        `uncaught pageerror(s): ${allPageErrors.slice(0, 5).join(" | ")}`,
      );
      assert(
        allConsoleErrors.length === 0,
        `console.error(s): ${allConsoleErrors.slice(0, 5).join(" | ")}`,
      );
      return "0 page errors, 0 console errors";
    });
  } finally {
    try {
      if (page) {
        const shot = await page.screenshot({ path: SHOT_PATH });
        log(`Screenshot saved: ${shot}`);
      }
    } catch (error) {
      log(`WARNING: screenshot failed — ${error instanceof Error ? error.message : String(error)}`);
    }
    const failed = checks.filter((entry) => entry.status === "FAIL");
    if (failed.length > 0 && page) {
      try {
        const html = await page.evaluate(() => document.documentElement.outerHTML);
        writeFileSync(FAILURE_HTML, html);
        log(`Failure DOM saved: ${FAILURE_HTML}`);
      } catch {
        // Best effort only.
      }
    }

    const result = {
      status: failed.length === 0 ? "pass" : "fail",
      url: APP_URL,
      durationMs: Date.now() - started,
      screenshot: SHOT_PATH,
      checks,
    };
    console.log(`E2E_RESULT ${JSON.stringify(result)}`);

    if (failed.length > 0) {
      log(
        `FAIL ${failed.length} required check(s) failed: ${failed.map((entry) => entry.name).join(", ")}`,
      );
    } else {
      log("PASS all required checks passed");
    }

    try {
      await task.finish({ keep: [] });
    } catch (error) {
      log(`WARNING: task.finish failed — ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exitCode = failed.length === 0 ? 0 : 1;
  }
}

await run();
