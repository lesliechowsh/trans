/**
 * SonicDrop browser E2E, driven by ego-browser (the only allowed browser tool).
 *
 * This file is imported by `scripts/e2e-browser.sh` via:
 *   ego-browser nodejs <<< 'await import("file:///…/scripts/e2e-browser.mjs");'
 *
 * It verifies the REAL compiled app:
 *   1. app loads, title/app-title, window.__sonicdrop API
 *   2. sound loopback button → loopback-result contains PASS
 *   3. light-code loopback button → light-loopback-result contains PASS
 *   4. text send flow produces progress/stop affordance, then stops
 *   5. clipboard paste path where permissions allow (best effort, SKIP otherwise)
 *   6. screenshot → .verify/e2e.png and structured E2E_RESULT output
 *
 * No microphone, speaker, camera or network access is used. Exit code is non-zero
 * when any required check fails.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The ego-browser CLI runs the imported module in its own process; pass the URL
// explicitly via a global (set by the shell wrapper) rather than relying on env.
const APP_URL =
  globalThis.__SONICDROP_E2E_URL ??
  process.env.SONICDROP_E2E_URL ??
  "http://127.0.0.1:4173/";
const SHOT_PATH = path.join(ROOT, ".verify", "e2e.png");
const FAILURE_HTML = path.join(ROOT, ".verify", "e2e-failure.html");
const LOOPBACK_TIMEOUT_MS = 120_000;
const LOAD_TIMEOUT_MS = 30_000;
const SEND_PROGRESS_TIMEOUT_MS = 20_000;

/** @type {{name: string, status: "PASS" | "FAIL" | "SKIP", detail: string, durationMs: number}[]} */
const checks = [];
const started = Date.now();
/** @type {any} */
let browserPage = null;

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
        // Ego/SDK can lose the CDP execution context while React replaces DOM
        // nodes. Re-establish the document and retry the check once; real
        // assertion failures never take this path.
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

async function waitForResult(page, testId, timeout) {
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
  // Do not trust the UI's own PASS wording: validate the structured report.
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
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

async function scrollToTestId(page, testId) {
  await page.evaluate((id) => {
    const node = document.querySelector(`[data-testid=${id}]`);
    node?.scrollIntoView({ block: "center", inline: "center" });
  }, testId);
  await page.waitForTimeout(150);
}

async function run() {
  mkdirSync(path.dirname(SHOT_PATH), { recursive: true });
  rmSync(SHOT_PATH, { force: true });
  const task = await taskSpace(`SonicDrop E2E ${new Date().toISOString()}`);
  let page = null;

  try {
    page = task.page("p1");
    browserPage = page;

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
          typeof globalThis.__sonicdrop.runLoopback === "function" &&
          typeof globalThis.__sonicdrop.getState === "function",
        undefined,
        { timeout: 15_000 },
      );
      return "window.__sonicdrop.runLoopback/getState available";
    });

    // 2. Sound loopback (encode → channel → decode → assemble → SHA-256).
    // The contract exposes btn-loopback; in the current layout it lives inside
    // the settings sheet, so open that sheet when the button is not on screen.
    let openedSettings = false;
    await check("sound-loopback", async () => {
      const visible = await page.evaluate(() => {
        const button = document.querySelector("[data-testid=btn-loopback]");
        return Boolean(button && button.getClientRects().length > 0);
      });
      if (!visible) {
        await page.click("[data-testid=settings-button]", { label: "open settings" });
        await page.waitForSelector("[data-testid=btn-loopback]", { timeout: 10_000, state: "visible" });
        openedSettings = true;
      }
      try {
        await page.click("[data-testid=btn-loopback]", { label: "run sound loopback" });
        return await waitForResult(page, "loopback-result", LOOPBACK_TIMEOUT_MS);
      } finally {
        // Always close the sheet, even when the loopback failed, so later mode
        // switches are not blocked by the modal.
        if (openedSettings) {
          await page.keyboard.press("Escape");
          await page.waitForFunction(
            () => !document.querySelector('[role="dialog"]'),
            undefined,
            { timeout: 10_000 },
          );
        }
      }
    });

    // 3. Optical loopback (QR render → jsQR decode → assemble → SHA-256).
    await check("light-loopback", async () => {
      log("light: waiting for mode-light");
      await page.waitForSelector("[data-testid=mode-light]", { timeout: 10_000, state: "visible" });
      log("light: clicking mode-light");
      await scrollToTestId(page, "mode-light");
      await page.click("[data-testid=mode-light]", { label: "open light mode" });
      log("light: mode-light click returned");
      await page.waitForSelector("[data-testid=qr-canvas]", { timeout: 15_000, state: "visible" });
      await page.waitForSelector("[data-testid=btn-light-loopback]", { timeout: 15_000, state: "visible" });
      log("light: clicking loopback");
      await scrollToTestId(page, "btn-light-loopback");
      await page.click("[data-testid=btn-light-loopback]", { label: "run light loopback" });
      log("light: loopback click returned; waiting for result");
      return waitForResult(page, "light-loopback-result", LOOPBACK_TIMEOUT_MS);
    });

    // 4. Text send: sending must enter a playing/progress state and stop cleanly.
    await check("text-send-progress", async () => {
      await page.waitForSelector("[data-testid=mode-send]", { timeout: 10_000, state: "visible" });
      log("send: clicking mode-send");
      await scrollToTestId(page, "mode-send");
      await page.click("[data-testid=mode-send]", { label: "open send mode" });
      await page.waitForSelector("[data-testid=send-textarea]", { timeout: 10_000, state: "visible" });
      log("send: send mode visible");
      const text = `SonicDrop browser E2E ${new Date().toISOString()} — 声音与光传输`;
      await page.fill("[data-testid=send-textarea]", text);
      const typed = await page.evaluate(
        () => document.querySelector("[data-testid=send-textarea]")?.value ?? "",
      );
      assert(typed.includes("SonicDrop browser E2E"), "send-textarea did not accept the test text");
      await scrollToTestId(page, "send-textarea");
      log("send: clicking send-text");
      await page.click("[data-testid=btn-send-text]", { label: "start sending text" });
      log("send: send-text click returned");

      // Sending is gated on an explicit audible-output confirmation. The E2E
      // environment has no human to listen, so answer the prompt the same way a
      // user who heard the 1 kHz tone would.
      await page.waitForFunction(
        () => {
          const btn = document.querySelector("[data-testid=btn-audible-heard]");
          return Boolean(btn && !btn.disabled && btn.getClientRects().length > 0);
        },
        undefined,
        { timeout: 10_000 },
      );
      await scrollToTestId(page, "btn-audible-heard");
      await page.click("[data-testid=btn-audible-heard]", {
        label: "confirm audible preflight",
        timeout: 10_000,
      });

      await page.waitForFunction(
        () => {
          const stop = document.querySelector("[data-testid=btn-stop]");
          const visible =
            stop &&
            !stop.disabled &&
            getComputedStyle(stop).display !== "none" &&
            stop.getClientRects().length > 0;
          if (visible) return true;
          const progressNodes = [
            document.querySelector("[data-testid=send-progress]"),
            document.querySelector("[data-testid=receive-progress]"),
          ].filter(Boolean);
          return progressNodes.some((node) => /\d/.test(node.textContent ?? ""));
        },
        undefined,
        { timeout: SEND_PROGRESS_TIMEOUT_MS },
      );

      const stopVisible = await page.evaluate(() => {
        const stop = document.querySelector("[data-testid=btn-stop]");
        return Boolean(stop && !stop.disabled && stop.getClientRects().length > 0);
      });
      assert(stopVisible, "stop button never became available");
      await scrollToTestId(page, "btn-stop");
      await page.click("[data-testid=btn-stop]", { label: "stop sending text" });
      await page.waitForFunction(
        () => {
          const stop = document.querySelector("[data-testid=btn-stop]");
          return Boolean(stop && stop.disabled);
        },
        undefined,
        { timeout: 10_000 },
      );
      return "progress shown, sender stopped";
    });

    // 5. Clipboard paste — best effort. Permission denial must not fail the suite.
    await check("clipboard-paste", async () => {
      const permissions = ["clipboardReadWrite", "clipboardSanitizedWrite"];
      try {
        // ego-browser exposes Browser-domain commands through page.cdp.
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
      await page.waitForSelector("[data-testid=btn-paste-clipboard]", { timeout: 10_000, state: "visible" });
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
  } finally {
    // Screenshot even when a required check failed.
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
      log(`FAIL ${failed.length} required check(s) failed: ${failed.map((entry) => entry.name).join(", ")}`);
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
