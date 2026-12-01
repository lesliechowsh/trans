/**
 * SonicDrop 2.0 live Vite `dev:https` browser E2E, driven by ego-browser.
 *
 * Exercises EVERY real dev-mode interactive path against `HTTPS=1 vite`:
 *   1. Receive page mounts (`app-title`, `receive-mode-acoustic`, `btn-listen` visible)
 *   2. Zero-jargon consumer UI gate on Receive & Send tabs
 *   3. No pre-send placeholder QR (`qr-canvas === null` before clicking `btn-send`, even on `channel-optical`)
 *   4. Ultrasonic send (`channel-acoustic` → `btn-send` → `btn-stop` + `send-progress` → `btn-stop`)
 *   5. Optical static QR (`channel-optical`, short URL → `qr-canvas` + `send-progress` → `btn-stop`)
 *   6. Optical multi-frame Fountain QR (high-entropy incompressible >= 1500 B ASCII → `qr-canvas`
 *      + multi-frame progress → `btn-stop`)
 *   7. Password-protected encryption toggle + fill + optical send → `btn-stop`
 *   8. Settings modal (`advanced-diagnostics`) → Acoustic loopback (`PASS` + `leakageDbc <= -70`)
 *      + Optical loopback (`PASS`, real `zxing-wasm` in Vite dev)
 *   9. Receive tab mode switching (`receive-mode-optical` ↔ `receive-mode-acoustic`)
 *  10. Zero runtime errors (`pageerror`, `console.error`, `unhandledrejection`) & zero HTTP >= 400
 *      resource entries in `performance.getEntriesByType("resource")`
 *  11. Screenshot → `.verify/e2e-dev.png`
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_URL =
  globalThis.__SONICDROP_E2E_URL ??
  process.env.SONICDROP_E2E_URL ??
  "https://127.0.0.1:5173/";
const SHOT_PATH = path.join(ROOT, ".verify", "e2e-dev.png");
const FAILURE_HTML = path.join(ROOT, ".verify", "e2e-dev-failure.html");
const LOOPBACK_TIMEOUT_MS = 120_000;
const LOAD_TIMEOUT_MS = 45_000;
const SEND_TIMEOUT_MS = 30_000;
const MAX_AUDIBLE_LEAKAGE_DBC = -70;
const BANNED_JARGON_RE =
  /\b(kHz|dBc|Base45|RaptorQ|ZXing|WASM|AES-256-GCM|SHA-256|dBFS|SNR)\b|水滴|互调失真|发射电平|喷泉容错/i;

const ERROR_CAPTURE_INIT_SCRIPT = `
(() => {
  const store = { consoleErrors: [], pageErrors: [] };
  window.__e2eErrors = store;
  const origError = console.error.bind(console);
  console.error = (...args) => {
    try {
      store.consoleErrors.push(
        args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(" "),
      );
    } catch {}
    origError(...args);
  };
  window.addEventListener("error", (event) => {
    store.pageErrors.push(event?.error?.stack || event?.message || "window.error");
  });
  window.addEventListener("unhandledrejection", (event) => {
    const r = event?.reason;
    store.pageErrors.push("unhandledrejection: " + (r instanceof Error ? r.stack || r.message : String(r)));
  });
})();
`;

/** Deterministic high-entropy ASCII string that `fflate` cannot deflate below ~1200 B. */
function makeIncompressibleText(length = 1800) {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
  let state = 0x9e3779b9;
  let out = "";
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += alphabet[(state >>> 26) & 63];
  }
  return out;
}

/** @type {{name: string, status: "PASS" | "FAIL" | "SKIP", detail: string, durationMs: number}[]} */
const checks = [];
const started = Date.now();
/** @type {any} */
let browserPage = null;
/** @type {string[]} */
const cdpPageErrors = [];
/** @type {string[]} */
const cdpConsoleErrors = [];

function log(line) {
  console.log(`DEV-E2E ${line}`);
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
          // Retry will surface concrete error.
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

async function scrollToTestId(page, testId) {
  await page.evaluate((id) => {
    const node = document.querySelector(`[data-testid="${id}"]`);
    node?.scrollIntoView({ block: "center", inline: "center" });
  }, testId);
  await page.waitForTimeout(120);
}

async function assertNoTechJargon(page, contextLabel) {
  const visibleText = await page.evaluate(() => document.body.innerText ?? "");
  const match = visibleText.match(BANNED_JARGON_RE);
  assert(
    !match,
    `banned technical jargon "${match?.[0]}" found in visible UI (${contextLabel})`,
  );
}

async function stopActiveSend(page) {
  await scrollToTestId(page, "btn-stop");
  await page.click("[data-testid=btn-stop]", { label: "stop active send" });
  await page.waitForFunction(
    () => {
      const stop = document.querySelector("[data-testid=btn-stop]");
      return !stop || Boolean(stop.disabled) || stop.getClientRects().length === 0;
    },
    undefined,
    { timeout: 10_000 },
  );
}

async function openDiagnosticsInSettings(page) {
  await scrollToTestId(page, "settings-button");
  await page.click("[data-testid=settings-button]", { label: "open settings" });
  await page.waitForSelector("[data-testid=advanced-diagnostics]", {
    timeout: 10_000,
    state: "visible",
  });
  await page.evaluate(() => {
    const details = document.querySelector("[data-testid=advanced-diagnostics]");
    if (details && !details.hasAttribute("open")) {
      const summary = details.querySelector("summary");
      if (summary) summary.click();
      else details.setAttribute("open", "");
    }
  });
  await page.waitForSelector("[data-testid=btn-acoustic-loopback]", {
    timeout: 10_000,
    state: "visible",
  });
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
    // Fall through to report diagnostic state.
  }
  const { text, details } = await page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    return {
      text: el?.textContent?.trim() ?? "",
      details: el?.getAttribute("data-details") ?? "",
    };
  }, testId);
  if (!text) throw new Error(`[data-testid=${testId}] stayed empty after ${timeout}ms`);
  if (!text.includes("PASS")) {
    throw new Error(
      `[data-testid=${testId}] did not contain PASS: ${text.slice(0, 400)}` +
        (details ? ` · details=${details.slice(0, 800)}` : ""),
    );
  }
  assert(Boolean(details), `[data-testid=${testId}] missing data-details`);
  const report = JSON.parse(details);
  assert(report?.pass === true, `loopback report pass !== true: ${details.slice(0, 400)}`);
  assert(
    Number.isInteger(report.packetsSent) && report.packetsSent > 0,
    `invalid packetsSent: ${details.slice(0, 400)}`,
  );
  assert(
    report.packetsDecoded === report.packetsSent,
    `decoded ${report.packetsDecoded}/${report.packetsSent}`,
  );
  assert(Number(report.bytes) > 0, "loopback reported zero bytes");
  assert(
    typeof report.sha256 === "string" && /^[0-9a-f]{64}$/.test(report.sha256),
    "invalid sha256",
  );
  if (opts.requireLeakageGate) {
    assert(
      typeof report.leakageDbc === "number" && Number.isFinite(report.leakageDbc),
      `missing numeric leakageDbc: ${details.slice(0, 400)}`,
    );
    assert(
      report.leakageDbc <= MAX_AUDIBLE_LEAKAGE_DBC,
      `leakageDbc ${report.leakageDbc} > ${MAX_AUDIBLE_LEAKAGE_DBC} dBc`,
    );
  }
  return text.length > 140 ? `${text.slice(0, 140)}…` : text;
}

async function run() {
  mkdirSync(path.dirname(SHOT_PATH), { recursive: true });
  rmSync(SHOT_PATH, { force: true });
  const task = await taskSpace(`SonicDrop Dev-HTTPS E2E ${new Date().toISOString()}`);
  let page = null;

  try {
    page = task.page("p1");
    browserPage = page;

    if (typeof page.on === "function") {
      page.on("pageerror", (error) => {
        cdpPageErrors.push(error instanceof Error ? error.message : String(error));
      });
      page.on("console", (msg) => {
        const type = typeof msg?.type === "function" ? msg.type() : msg?.type;
        if (type === "error") {
          const text = typeof msg?.text === "function" ? msg.text() : String(msg);
          cdpConsoleErrors.push(text);
        }
      });
    }

    await page.cdp("Security.setIgnoreCertificateErrors", { ignore: true });
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: ERROR_CAPTURE_INIT_SCRIPT,
    });

    // 1. Receive page mounts on HTTPS Vite dev server.
    const loaded = await check("dev-app-load", async () => {
      await page.goto(APP_URL, { timeout: LOAD_TIMEOUT_MS, waitUntil: "load" });
      await page.waitForSelector("[data-testid=app-title]", { timeout: 20_000, state: "visible" });
      await page.waitForSelector("[data-testid=receive-mode-acoustic]", {
        timeout: 15_000,
        state: "visible",
      });
      const title = (await page.title()).trim();
      assert(title.length > 0, "document.title is empty");
      return `loaded ${APP_URL} (title="${title}")`;
    });
    if (!loaded) throw new Error("dev:https app failed to mount");

    // 2. Hard consumer-UI gates: zero technical jargon & zero pre-send placeholder QR.
    await check("dev-no-tech-jargon-and-no-presend-qr", async () => {
      await assertNoTechJargon(page, "receive-tab");
      await scrollToTestId(page, "tab-send");
      await page.click("[data-testid=tab-send]", { label: "open send tab" });
      await page.waitForSelector("[data-testid=send-textarea]", {
        timeout: 15_000,
        state: "visible",
      });
      await assertNoTechJargon(page, "send-tab-default");
      const preSendQr = await page.evaluate(() =>
        Boolean(document.querySelector("[data-testid=qr-canvas]")),
      );
      assert(!preSendQr, "placeholder qr-canvas rendered on Send tab before clicking btn-send");
      return "0 banned technical terms; qr-canvas absent before sending";
    });

    // 3. Ultrasonic send in dev mode: verify default auto-mode 60 B URL displays「声音发送」
    //    and launches Sound (no QR code!) via acoustic.worker.ts + @vpalmisano/ggwave.
    await check("dev-ultrasonic-send", async () => {
      await page.fill(
        "[data-testid=send-textarea]",
        "https://sonicdrop.local/dev-auto-sound?token=1234567890",
      );
      await page.waitForTimeout(100);
      const btnText = await page.evaluate(
        () => document.querySelector("[data-testid=btn-send]")?.textContent?.trim() ?? "",
      );
      assert(
        btnText.includes("声音发送"),
        `expected default auto-mode btn-send to show 声音发送 for 60 B URL, got: "${btnText}"`,
      );
      await scrollToTestId(page, "btn-send");
      await page.click("[data-testid=btn-send]", { label: "start auto acoustic send" });

      await page.waitForFunction(
        () => {
          const stop = document.querySelector("[data-testid=btn-stop]");
          const progress = document.querySelector("[data-testid=send-progress]")?.textContent ?? "";
          return (
            Boolean(stop && !stop.disabled && stop.getClientRects().length > 0) &&
            progress.trim().length > 0
          );
        },
        undefined,
        { timeout: SEND_TIMEOUT_MS },
      );

      const qrAppeared = await page.evaluate(() =>
        Boolean(document.querySelector("[data-testid=qr-canvas]")),
      );
      assert(!qrAppeared, "clicking 声音发送 unexpectedly rendered a QR code");
      const previewText = await page.evaluate(() => {
        const el = document.querySelector("[data-testid=sending-preview]");
        return el && el.getClientRects().length > 0 ? el.textContent?.trim() ?? "" : "";
      });
      assert(
        previewText.includes("dev-auto-sound"),
        `sending-preview missing active ultrasonic text: "${previewText}"`,
      );
      await assertNoTechJargon(page, "send-tab-acoustic-active");
      const progressText = await page.evaluate(
        () => document.querySelector("[data-testid=send-progress]")?.textContent?.trim() ?? "",
      );
      await stopActiveSend(page);
      return `auto 60 B acoustic worker active & stopped (${progressText.slice(0, 60)})`;
    });

    // 4. Optical static QR fast-path in dev mode (also verify no placeholder QR before btn-send).
    await check("dev-optical-static-qr", async () => {
      await page.fill("[data-testid=send-textarea]", "https://sonicdrop.local/dev-static");
      await scrollToTestId(page, "channel-optical");
      await page.click("[data-testid=channel-optical]", { label: "select optical channel" });
      await page.waitForTimeout(100);
      const preSendOpticalQr = await page.evaluate(() =>
        Boolean(document.querySelector("[data-testid=qr-canvas]")),
      );
      assert(!preSendOpticalQr, "placeholder qr-canvas rendered after selecting channel-optical");
      await assertNoTechJargon(page, "send-tab-optical-idle");
      await scrollToTestId(page, "btn-send");
      await page.click("[data-testid=btn-send]", { label: "start static optical send" });

      await page.waitForFunction(
        () => {
          const stop = document.querySelector("[data-testid=btn-stop]");
          const qr = document.querySelector("[data-testid=qr-canvas]");
          const progress = document.querySelector("[data-testid=send-progress]")?.textContent ?? "";
          return (
            Boolean(stop && !stop.disabled && stop.getClientRects().length > 0) &&
            Boolean(qr && qr.getClientRects().length > 0) &&
            progress.trim().length > 0 &&
            !/\d+\/\d+/.test(progress)
          );
        },
        undefined,
        { timeout: SEND_TIMEOUT_MS },
      );

      const previewText = await page.evaluate(() => {
        const el = document.querySelector("[data-testid=sending-preview]");
        return el && el.getClientRects().length > 0 ? el.textContent?.trim() ?? "" : "";
      });
      assert(
        previewText.includes("dev-static"),
        `sending-preview missing active static QR text: "${previewText}"`,
      );
      await assertNoTechJargon(page, "send-tab-optical-static");
      const progressText = await page.evaluate(
        () => document.querySelector("[data-testid=send-progress]")?.textContent?.trim() ?? "",
      );
      await stopActiveSend(page);
      return `static QR rendered (${progressText})`;
    });

    // 5. Optical multi-frame Fountain QR (high-entropy >= 1500 B ASCII -> proves RaptorQ WASM in Vite dev).
    await check("dev-optical-fountain-qr", async () => {
      const highEntropy = makeIncompressibleText(1800);
      await page.fill("[data-testid=send-textarea]", highEntropy);
      await scrollToTestId(page, "channel-optical");
      await page.click("[data-testid=channel-optical]", { label: "select optical channel" });
      await scrollToTestId(page, "btn-send");
      await page.click("[data-testid=btn-send]", { label: "start fountain optical send" });

      await page.waitForFunction(
        () => {
          const stop = document.querySelector("[data-testid=btn-stop]");
          const qr = document.querySelector("[data-testid=qr-canvas]");
          const progress = document.querySelector("[data-testid=send-progress]")?.textContent ?? "";
          const match = progress.match(/(\d+)\s*\/\s*(\d+)/);
          return (
            Boolean(stop && !stop.disabled && stop.getClientRects().length > 0) &&
            Boolean(qr && qr.getClientRects().length > 0) &&
            Boolean(match && Number(match[2]) > 1)
          );
        },
        undefined,
        { timeout: SEND_TIMEOUT_MS },
      );

      const previewText = await page.evaluate(() => {
        const el = document.querySelector("[data-testid=sending-preview]");
        return el && el.getClientRects().length > 0 ? el.textContent?.trim() ?? "" : "";
      });
      assert(
        previewText.includes(highEntropy.slice(0, 24)),
        `sending-preview missing active fountain QR text: "${previewText.slice(0, 80)}"`,
      );
      await assertNoTechJargon(page, "send-tab-optical-fountain");
      const progressText = await page.evaluate(
        () => document.querySelector("[data-testid=send-progress]")?.textContent?.trim() ?? "",
      );
      await stopActiveSend(page);
      return `multi-frame fountain active (${progressText})`;
    });

    // 6. Password-protected encryption toggle + send in dev mode.
    await check("dev-passphrase-encryption", async () => {
      await page.fill("[data-testid=send-textarea]", "Encrypted dev payload 998877");
      await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll("button"));
        const toggle = buttons.find((b) => /(提取密码|加密口令)/.test(b.textContent ?? ""));
        if (!toggle) throw new Error("password toggle button not found");
        toggle.click();
      });
      await page.waitForSelector("[data-testid=send-passphrase-input]", {
        timeout: 10_000,
        state: "visible",
      });
      await page.fill("[data-testid=send-passphrase-input]", "dev-passphrase-2026");
      await scrollToTestId(page, "btn-send");
      await page.click("[data-testid=btn-send]", { label: "send encrypted optical payload" });

      await page.waitForFunction(
        () => {
          const stop = document.querySelector("[data-testid=btn-stop]");
          const qr = document.querySelector("[data-testid=qr-canvas]");
          return (
            Boolean(stop && !stop.disabled && stop.getClientRects().length > 0) &&
            Boolean(qr && qr.getClientRects().length > 0)
          );
        },
        undefined,
        { timeout: SEND_TIMEOUT_MS },
      );

      await stopActiveSend(page);
      await page.fill("[data-testid=send-passphrase-input]", "");
      return "password-protected send started & stopped cleanly";
    });

    // 7. Settings modal -> offline install guide + toast stacking + collapsed advanced-diagnostics loopbacks.
    await check("dev-loopbacks", async () => {
      await openDiagnosticsInSettings(page);
      try {
        await scrollToTestId(page, "btn-settings-install");
        await page.click("[data-testid=btn-settings-install]", {
          label: "click offline install method in dev",
        });
        await page.waitForSelector("[data-testid=install-guide-card]", {
          timeout: 5_000,
          state: "visible",
        });
        const stack = await page.evaluate(() => {
          const backdrop = document.querySelector("[data-testid=settings-backdrop]");
          const toastLayer = document.querySelector("[data-testid=toast-layer]");
          return {
            backdropZ: backdrop ? Number(getComputedStyle(backdrop).zIndex) : NaN,
            toastZ: toastLayer ? Number(getComputedStyle(toastLayer).zIndex) : NaN,
            toastCount: toastLayer ? toastLayer.children.length : 0,
          };
        });
        assert(
          stack.toastCount > 0 && stack.toastZ > stack.backdropZ,
          `dev install toast stacking invalid: ${JSON.stringify(stack)}`,
        );

        await scrollToTestId(page, "btn-acoustic-loopback");
        await page.click("[data-testid=btn-acoustic-loopback]", { label: "run acoustic loopback" });
        const acousticText = await waitForLoopbackResult(
          page,
          "acoustic-loopback-result",
          LOOPBACK_TIMEOUT_MS,
          { requireLeakageGate: true },
        );

        await scrollToTestId(page, "btn-optical-loopback");
        await page.click("[data-testid=btn-optical-loopback]", { label: "run optical loopback" });
        const opticalText = await waitForLoopbackResult(
          page,
          "optical-loopback-result",
          LOOPBACK_TIMEOUT_MS,
        );
        return `acoustic=[${acousticText}] | optical=[${opticalText}]`;
      } finally {
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          () => !document.querySelector('[role="dialog"]'),
          undefined,
          { timeout: 10_000 },
        );
      }
    });

    // 8. Receive tab mode switching.
    await check("dev-receive-modes", async () => {
      await scrollToTestId(page, "tab-receive");
      await page.click("[data-testid=tab-receive]", { label: "open receive tab" });
      await page.waitForSelector("[data-testid=receive-mode-optical]", {
        timeout: 10_000,
        state: "visible",
      });
      await page.click("[data-testid=receive-mode-optical]", { label: "switch to optical receive" });
      await assertNoTechJargon(page, "receive-tab-optical");
      await page.click("[data-testid=receive-mode-acoustic]", {
        label: "switch back to acoustic receive",
      });
      await assertNoTechJargon(page, "receive-tab-acoustic");
      return "receive-mode-optical <-> receive-mode-acoustic verified (0 jargon)";
    });

    // 9. Zero runtime errors & zero HTTP >= 400 resource fetches.
    await check("dev-no-runtime-or-network-errors", async () => {
      const state = await page.evaluate(() => {
        const captured = window.__e2eErrors ?? { consoleErrors: [], pageErrors: [] };
        const failedResources = performance
          .getEntriesByType("resource")
          .filter((entry) => typeof entry.responseStatus === "number" && entry.responseStatus >= 400)
          .map((entry) => `${entry.responseStatus} ${entry.name}`);
        return {
          consoleErrors: captured.consoleErrors,
          pageErrors: captured.pageErrors,
          failedResources,
        };
      });

      const allPageErrors = [...cdpPageErrors, ...state.pageErrors];
      const allConsoleErrors = [...cdpConsoleErrors, ...state.consoleErrors];
      assert(
        allPageErrors.length === 0,
        `page errors (${allPageErrors.length}): ${allPageErrors.slice(0, 5).join(" | ")}`,
      );
      assert(
        allConsoleErrors.length === 0,
        `console.error (${allConsoleErrors.length}): ${allConsoleErrors.slice(0, 5).join(" | ")}`,
      );
      assert(
        state.failedResources.length === 0,
        `HTTP >= 400 resources: ${state.failedResources.slice(0, 10).join(" | ")}`,
      );
      return "0 page errors, 0 console errors, 0 failed network resources";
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
    console.log(`DEV_E2E_RESULT ${JSON.stringify(result)}`);

    if (failed.length > 0) {
      log(
        `FAIL ${failed.length} required check(s) failed: ${failed.map((entry) => entry.name).join(", ")}`,
      );
    } else {
      log("PASS all required dev:https checks passed");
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
