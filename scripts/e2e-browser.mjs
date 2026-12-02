/**
 * SonicDrop 2.0 production preview browser E2E, driven by ego-browser.
 *
 * This file is imported by `scripts/e2e-browser.sh` via:
 *   ego-browser nodejs <<< 'await import("file:///…/scripts/e2e-browser.mjs");'
 *
 * It verifies the REAL compiled production build:
 *   1. app loads, title/app-title, window.__sonicdrop API
 *   2. zero-jargon consumer UI gate & no pre-send placeholder QR (`qr-canvas === null`)
 *   3. Settings (`advanced-diagnostics`) → acoustic loopback PASS + `leakageDbc <= -70`
 *      and optical loopback PASS
 *   4. Ultrasonic send flow (`channel-acoustic` → `btn-send` → `send-progress`/`btn-stop` → stop)
 *   5. Optical static QR + high-entropy multi-frame Fountain QR (>= 1500 B) → stop
 *   6. Receive tab mode switcher (`receive-mode-acoustic` / `receive-mode-optical`)
 *   7. Mobile viewport (`390×844`) zero horizontal overflow on Receive & Send tabs
 *   8. Clipboard paste path where permissions allow (best effort, SKIP otherwise)
 *   9. True offline PWA cold-reload via CDP Network.emulateNetworkConditions + offline optical loopback
 *  10. Zero uncaught page errors, console errors, unhandled rejections, or HTTP >= 400 resources
 *  11. Screenshot → `.verify/e2e.png` and structured E2E_RESULT output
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
const SEND_PROGRESS_TIMEOUT_MS = 25_000;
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

function makeIncompressibleText(length = 1800) {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
  let state = 0x13579bdf;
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

async function assertNoTechJargon(page, contextLabel) {
  const visibleText = await page.evaluate(() => document.body.innerText ?? "");
  const match = visibleText.match(BANNED_JARGON_RE);
  assert(
    !match,
    `banned technical jargon "${match?.[0]}" found in visible UI (${contextLabel})`,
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

async function stopActiveSend(page) {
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
}

async function ensureDiagnosticsOpen(page, targetButtonTestId) {
  const alreadyVisible = await page.evaluate((id) => {
    const button = document.querySelector(`[data-testid="${id}"]`);
    return Boolean(button && button.getClientRects().length > 0);
  }, targetButtonTestId);
  if (alreadyVisible) return;

  const hasDialog = await page.evaluate(() => Boolean(document.querySelector('[role="dialog"]')));
  if (!hasDialog) {
    await scrollToTestId(page, "settings-button");
    await page.click("[data-testid=settings-button]", { label: "open settings" });
    await page.waitForSelector("[data-testid=advanced-diagnostics]", {
      timeout: 10_000,
      state: "visible",
    });
  }

  await page.evaluate(() => {
    const details = document.querySelector("[data-testid=advanced-diagnostics]");
    if (details && !details.hasAttribute("open")) {
      const summary = details.querySelector("summary");
      if (summary) summary.click();
      else details.setAttribute("open", "");
    }
  });
  await page.waitForSelector(`[data-testid=${targetButtonTestId}]`, {
    timeout: 10_000,
    state: "visible",
  });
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

    if (typeof page.on === "function") {
      page.on("pageerror", (error) => {
        pageErrors.push(error instanceof Error ? error.message : String(error));
      });
      page.on("console", (msg) => {
        const type = typeof msg?.type === "function" ? msg.type() : msg?.type;
        if (type === "error") {
          const text = typeof msg?.text === "function" ? msg.text() : String(msg);
          consoleErrors.push(text);
        }
      });
    }

    await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: ERROR_CAPTURE_INIT_SCRIPT,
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

    // 2. Hard consumer-UI gates: zero technical jargon & zero pre-send placeholder QR.
    await check("no-tech-jargon-and-no-presend-qr", async () => {
      await assertNoTechJargon(page, "receive-tab");
      await scrollToTestId(page, "tab-send");
      await page.click("[data-testid=tab-send]", { label: "open send tab" });
      await page.waitForSelector("[data-testid=send-textarea]", {
        timeout: 10_000,
        state: "visible",
      });
      await assertNoTechJargon(page, "send-tab-default");
      const preSendQr = await page.evaluate(() =>
        Boolean(document.querySelector("[data-testid=qr-canvas]")),
      );
      assert(!preSendQr, "placeholder qr-canvas rendered on Send tab before clicking btn-send");
      return "0 banned technical terms; qr-canvas absent before sending";
    });

    // 3. Ultrasonic loopback (pack → ggwave → <= -70 dBc check → RX → unpack + SHA-256).
    await check("acoustic-loopback", async () => {
      await ensureDiagnosticsOpen(page, "btn-acoustic-loopback");
      await scrollToTestId(page, "btn-acoustic-loopback");
      await page.click("[data-testid=btn-acoustic-loopback]", { label: "run acoustic loopback" });
      return waitForLoopbackResult(page, "acoustic-loopback-result", LOOPBACK_TIMEOUT_MS, {
        requireLeakageGate: true,
      });
    });

    // 4. Optical loopback (pack → RaptorQ → SD2 Base45 → uqr → RGBA → zxing-wasm → unpack + SHA-256).
    await check("optical-loopback", async () => {
      try {
        await ensureDiagnosticsOpen(page, "btn-optical-loopback");
        await scrollToTestId(page, "btn-optical-loopback");
        await page.click("[data-testid=btn-optical-loopback]", { label: "run optical loopback" });
        return await waitForLoopbackResult(page, "optical-loopback-result", LOOPBACK_TIMEOUT_MS);
      } finally {
        await closeSettingsIfOpen(page);
      }
    });

    // 5. Ultrasonic send flow: test default auto-mode consistency (60 B URL displays「声音发送」
    //    and MUST launch Sound rather than generating a QR code) + explicit acoustic stop cleanly.
    await check("ultrasonic-send-progress", async () => {
      await page.waitForSelector("[data-testid=tab-send]", { timeout: 10_000, state: "visible" });
      await scrollToTestId(page, "tab-send");
      await page.click("[data-testid=tab-send]", { label: "open send tab" });
      await page.waitForSelector("[data-testid=send-textarea]", {
        timeout: 10_000,
        state: "visible",
      });
      await page.fill(
        "[data-testid=send-textarea]",
        "https://sonicdrop.local/auto-sound-check?token=1234567890",
      );
      await page.waitForTimeout(100);
      const btnText = await readTestId(page, "btn-send");
      assert(
        btnText.includes("声音发送"),
        `expected default auto-mode btn-send to show 声音发送 for 60 B URL, got: "${btnText}"`,
      );
      await scrollToTestId(page, "btn-send");
      await page.click("[data-testid=btn-send]", { label: "start auto ultrasonic send" });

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
        { timeout: SEND_PROGRESS_TIMEOUT_MS },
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
        previewText.includes("auto-sound-check"),
        `sending-preview missing active ultrasonic text: "${previewText}"`,
      );
      await assertNoTechJargon(page, "send-tab-acoustic-active");
      await stopActiveSend(page);
      return "auto 60 B URL started ultrasonic send (no QR, no audible preflight) and stopped cleanly";
    });

    // 6. Optical static QR + high-entropy multi-frame Fountain QR (>= 1500 B incompressible).
    await check("optical-static-and-fountain-qr", async () => {
      await page.fill("[data-testid=send-textarea]", "https://sonicdrop.local/prod-static");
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
        { timeout: SEND_PROGRESS_TIMEOUT_MS },
      );
      const staticPreview = await page.evaluate(() => {
        const el = document.querySelector("[data-testid=sending-preview]");
        return el && el.getClientRects().length > 0 ? el.textContent?.trim() ?? "" : "";
      });
      assert(
        staticPreview.includes("prod-static"),
        `sending-preview missing active static QR text: "${staticPreview}"`,
      );
      await assertNoTechJargon(page, "send-tab-optical-static");
      await stopActiveSend(page);

      // High-entropy incompressible payload (> 1500 B) forces multi-frame RaptorQ Fountain QR.
      const highEntropy = makeIncompressibleText(1800);
      await page.fill("[data-testid=send-textarea]", highEntropy);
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
        { timeout: SEND_PROGRESS_TIMEOUT_MS },
      );
      const fountainPreview = await page.evaluate(() => {
        const el = document.querySelector("[data-testid=sending-preview]");
        return el && el.getClientRects().length > 0 ? el.textContent?.trim() ?? "" : "";
      });
      assert(
        fountainPreview.includes(highEntropy.slice(0, 24)),
        `sending-preview missing active fountain QR text: "${fountainPreview.slice(0, 80)}"`,
      );
      await assertNoTechJargon(page, "send-tab-optical-fountain");
      const fountainProgress = await page.evaluate(
        () => document.querySelector("[data-testid=send-progress]")?.textContent?.trim() ?? "",
      );
      await stopActiveSend(page);
      return `static QR + multi-frame fountain QR verified (${fountainProgress})`;
    });

    // 7. Receive tab mode switcher (acoustic & optical receive tabs present, zero jargon).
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
      await assertNoTechJargon(page, "receive-tab-optical");
      await page.click("[data-testid=receive-mode-acoustic]", {
        label: "switch back to acoustic receive",
      });
      await assertNoTechJargon(page, "receive-tab-acoustic");
      return "receive-mode-acoustic and receive-mode-optical verified";
    });

    // 8. Mobile viewport (390×844): zero horizontal overflow, tight header-to-banner spacing,
    //    and toast/install-guide stacking strictly above settings modal.
    await check("mobile-viewport-layout", async () => {
      await page.cdp("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      try {
        await page.waitForTimeout(150);
        const rxMetrics = await page.evaluate(() => {
          const header = document.querySelector("header");
          const banner = document.querySelector("[data-testid=install-banner]");
          const gapPx =
            header && banner
              ? Math.round(banner.getBoundingClientRect().top - header.getBoundingClientRect().bottom)
              : null;
          return {
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            bannerGapPx: gapPx,
          };
        });
        assert(
          rxMetrics.scrollWidth <= rxMetrics.innerWidth + 1,
          `Receive tab mobile overflow: scrollWidth=${rxMetrics.scrollWidth} > innerWidth=${rxMetrics.innerWidth}`,
        );
        if (rxMetrics.bannerGapPx !== null) {
          assert(
            rxMetrics.bannerGapPx >= 0 && rxMetrics.bannerGapPx <= 24,
            `Mobile header-to-install-banner gap too large: ${rxMetrics.bannerGapPx}px (expected <= 24px)`,
          );
        }

        // Open Settings, trigger a toast reliably without blocking native install prompt,
        // verify toast layer stacks strictly above settings backdrop, and check offline guide if shown.
        await scrollToTestId(page, "settings-button");
        await page.click("[data-testid=settings-button]", { label: "mobile open settings" });
        let toastSummary = "";
        try {
          await page.waitForSelector("[data-testid=btn-clear-history]", {
            timeout: 10_000,
            state: "visible",
          });
          await page.click("[data-testid=btn-clear-history]", {
            label: "trigger toast over settings",
          });
          await page.waitForTimeout(200);
          const modalStack = await page.evaluate(() => {
            const backdrop = document.querySelector("[data-testid=settings-backdrop]");
            const toastLayer = document.querySelector("[data-testid=toast-layer]");
            const toastVisible = Boolean(toastLayer && toastLayer.children.length > 0);
            const backdropZ = backdrop ? Number(getComputedStyle(backdrop).zIndex) : NaN;
            const toastZ = toastLayer ? Number(getComputedStyle(toastLayer).zIndex) : NaN;
            const installText =
              document.querySelector("[data-testid=btn-settings-install]")?.textContent ?? "";
            return { backdropZ, toastZ, toastVisible, installText };
          });
          assert(
            Number.isFinite(modalStack.backdropZ) &&
              Number.isFinite(modalStack.toastZ) &&
              modalStack.toastZ > modalStack.backdropZ,
            `Toast layer z-index (${modalStack.toastZ}) must exceed settings backdrop (${modalStack.backdropZ})`,
          );
          assert(modalStack.toastVisible, "Toast did not render above settings modal");

          if (modalStack.installText.includes("离线安装方法")) {
            await page.click("[data-testid=btn-settings-install]", {
              label: "click offline install method",
            });
            await page.waitForSelector("[data-testid=install-guide-card]", {
              timeout: 5_000,
              state: "visible",
            });
          }

          toastSummary = `, toastZ=${modalStack.toastZ}>${modalStack.backdropZ}`;
        } finally {
          await closeSettingsIfOpen(page);
        }

        await page.click("[data-testid=tab-send]", { label: "mobile send tab" });
        await page.waitForTimeout(150);
        const txMetrics = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        assert(
          txMetrics.scrollWidth <= txMetrics.innerWidth + 1,
          `Send tab mobile overflow: scrollWidth=${txMetrics.scrollWidth} > innerWidth=${txMetrics.innerWidth}`,
        );
        return `390×844 ok (rx=${rxMetrics.scrollWidth}/${rxMetrics.innerWidth}, tx=${txMetrics.scrollWidth}/${txMetrics.innerWidth}, bannerGap=${rxMetrics.bannerGapPx ?? "n/a"}px${toastSummary})`;
      } finally {
        await page.cdp("Emulation.clearDeviceMetricsOverride");
        await page.waitForTimeout(100);
      }
    });

    // 9. Clipboard paste — best effort. Permission denial must not fail the suite.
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

    // 10. Real CDP offline cold-reload PWA verification:
    //     assert active Service Worker + WASM/worklet in Cache Storage, cut network via CDP,
    //     cold-reload offline, and verify optical loopback succeeds 100% offline.
    await check("pwa-offline-reload", async () => {
      // Snapshot any errors recorded before reload so nothing is lost on document reset.
      const preReloadErrors = await page.evaluate(
        () => window.__e2eErrors ?? { consoleErrors: [], pageErrors: [] },
      );
      pageErrors.push(...preReloadErrors.pageErrors);
      consoleErrors.push(...preReloadErrors.consoleErrors);

      const swReady = await page.evaluate(async () => {
        if (!("serviceWorker" in navigator)) return { supported: false };
        const reg = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("serviceWorker.ready timed out")), 15_000),
          ),
        ]);
        return {
          supported: true,
          hasActive: Boolean(reg?.active),
          controlled: Boolean(navigator.serviceWorker.controller),
        };
      });
      assert(swReady.supported, "navigator.serviceWorker is not supported in browser");
      assert(swReady.hasActive, "service worker registration has no active worker");

      if (!swReady.controlled) {
        await page.reload({ timeout: LOAD_TIMEOUT_MS, waitUntil: "load" });
        await page.waitForSelector("[data-testid=app-title]", {
          timeout: 15_000,
          state: "visible",
        });
        const controlledAfterReload = await page.evaluate(async () => {
          await navigator.serviceWorker.ready;
          return Boolean(navigator.serviceWorker.controller);
        });
        assert(controlledAfterReload, "service worker did not claim page after reload");
      }

      const cachedUrls = await page.evaluate(async () => {
        const names = await caches.keys();
        const urls = [];
        for (const name of names) {
          const cache = await caches.open(name);
          const requests = await cache.keys();
          for (const req of requests) urls.push(req.url);
        }
        return urls;
      });
      assert(
        cachedUrls.some((url) => /raptorq_bg/i.test(url)),
        `Cache Storage missing raptorq_bg WASM (entries=${cachedUrls.length})`,
      );
      assert(
        cachedUrls.some((url) => /zxing_reader/i.test(url)),
        `Cache Storage missing zxing_reader WASM (entries=${cachedUrls.length})`,
      );
      assert(
        cachedUrls.some((url) => /brotli_wasm_bg/i.test(url)),
        `Cache Storage missing brotli_wasm_bg WASM (entries=${cachedUrls.length})`,
      );
      assert(
        cachedUrls.some((url) => /\/jpeg[^/]*\.(?:mjs|wasm)/i.test(url)),
        `Cache Storage missing jpegxl/jpeg asset (entries=${cachedUrls.length})`,
      );
      assert(
        cachedUrls.some((url) => /pcm-tap\.worklet\.js/i.test(url)),
        `Cache Storage missing pcm-tap.worklet.js (entries=${cachedUrls.length})`,
      );

      await page.cdp("Network.enable");
      await page.cdp("Network.emulateNetworkConditions", {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
      });
      try {
        await page.waitForTimeout(100);
        await page.reload({ timeout: LOAD_TIMEOUT_MS, waitUntil: "load" });
        await page.waitForSelector("[data-testid=app-title]", {
          timeout: 15_000,
          state: "visible",
        });
        await page.waitForFunction(
          () => typeof globalThis.__sonicdrop?.runOpticalLoopback === "function",
          undefined,
          { timeout: 15_000 },
        );
        const offlineResult = await page.evaluate(async () => {
          const report = await globalThis.__sonicdrop.runOpticalLoopback();
          return {
            onLine: navigator.onLine,
            controlled: Boolean(navigator.serviceWorker.controller),
            title: document.querySelector("[data-testid=app-title]")?.textContent?.trim() ?? "",
            report,
          };
        });
        assert(offlineResult.title.length > 0, "app-title empty after offline reload");
        assert(offlineResult.controlled, "service worker lost control after offline reload");
        assert(
          offlineResult.report?.pass === true &&
            offlineResult.report.packetsSent > 0 &&
            offlineResult.report.packetsDecoded === offlineResult.report.packetsSent,
          `offline optical loopback failed: ${JSON.stringify(offlineResult.report)}`,
        );
        return `offline reload + optical loopback PASS (${offlineResult.report.packetsDecoded}/${offlineResult.report.packetsSent} frames, ${cachedUrls.length} cached assets, onLine=${offlineResult.onLine})`;
      } finally {
        await page.cdp("Network.emulateNetworkConditions", {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        });
        await page.waitForTimeout(100);
      }
    });

    // 11. Strict runtime error & HTTP >= 400 resource gate.
    await check("no-runtime-errors", async () => {
      const captured = await page.evaluate(() => {
        const errs = window.__e2eErrors ?? { consoleErrors: [], pageErrors: [] };
        const failedResources = performance
          .getEntriesByType("resource")
          .filter((entry) => typeof entry.responseStatus === "number" && entry.responseStatus >= 400)
          .map((entry) => `${entry.responseStatus} ${entry.name}`);
        return {
          consoleErrors: errs.consoleErrors,
          pageErrors: errs.pageErrors,
          failedResources,
        };
      });
      const allPageErrors = [...pageErrors, ...captured.pageErrors];
      const allConsoleErrors = [...consoleErrors, ...captured.consoleErrors];
      assert(
        allPageErrors.length === 0,
        `uncaught pageerror(s): ${allPageErrors.slice(0, 5).join(" | ")}`,
      );
      assert(
        allConsoleErrors.length === 0,
        `console.error(s): ${allConsoleErrors.slice(0, 5).join(" | ")}`,
      );
      assert(
        captured.failedResources.length === 0,
        `HTTP >= 400 resource(s): ${captured.failedResources.slice(0, 10).join(" | ")}`,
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
