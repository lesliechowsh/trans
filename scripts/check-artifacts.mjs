#!/usr/bin/env bun
/**
 * Post-build artifact checks (standalone; useful after `bun run build`).
 *
 *   bun scripts/check-artifacts.mjs
 *
 * Verifies the production output contains the PWA service worker + manifest,
 * that the manifest is coherent and its icons exist, and that no JS/CSS chunk
 * exceeds the size budget. Documented thresholds intentionally match
 * vite.config.ts (`maximumFileSizeToCacheInBytes: 6 MiB`) with headroom for the
 * self-hosted WASM codecs (`raptorq`, `zxing-wasm`, `ggwave`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const VERIFY_DIR = path.join(ROOT, ".verify");
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const WARN_FILE_BYTES = 1.5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;
const MAX_SW_BYTES = 2 * 1024 * 1024;

const problems = [];
const warnings = [];
const facts = {};

function fail(message) {
  problems.push(message);
}

function warn(message) {
  warnings.push(message);
}

function walk(dir, result = []) {
  if (!existsSync(dir)) return result;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, result);
    else if (entry.isFile()) result.push(full);
  }
  return result;
}

function relative(file) {
  return path.relative(ROOT, file);
}

function kib(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function main() {
  if (!existsSync(path.join(DIST, "index.html"))) {
    console.error("ARTIFACTS FAIL: dist/index.html missing — run `bun run build` first.");
    return 1;
  }

  const allFiles = walk(DIST);
  facts.fileCount = allFiles.length;
  facts.totalBytes = allFiles.reduce((sum, file) => sum + statSync(file).size, 0);

  // --- HTML -----------------------------------------------------------------
  const indexHtml = readFileSync(path.join(DIST, "index.html"), "utf8");
  const manifestHref =
    indexHtml.match(/<link[^>]+rel=["']manifest["'][^>]*href=["']([^"']+)["']/i)?.[1] ??
    indexHtml.match(/<link[^>]+href=["']([^"']+)["'][^>]*rel=["']manifest["']/i)?.[1];
  if (!manifestHref) fail("index.html does not link a web app manifest");
  else facts.manifestHref = manifestHref;

  if (!/<script[^>]+type=["']module["']/i.test(indexHtml)) {
    fail("index.html has no module script entry");
  }
  const registrationInBundle = allFiles.some((file) => {
    if (!/\.js$/i.test(file)) return false;
    try {
      // Match an actual registration call, not an incidental `serviceWorker`
      // identifier (workbox-window alone would otherwise satisfy this).
      return /navigator\s*\.\s*serviceWorker\s*\.\s*register\s*\(|registerSW\s*\(/.test(
        readFileSync(file, "utf8"),
      );
    } catch {
      return false;
    }
  });
  if (
    !/registerSW|serviceWorker\s*\.\s*register/i.test(indexHtml) &&
    !existsSync(path.join(DIST, "registerSW.js")) &&
    !registrationInBundle
  ) {
    fail("no service worker registration call found (index.html, registerSW.js, or a JS bundle)");
  }

  // --- Service worker -------------------------------------------------------
  const swCandidates = ["sw.js", "service-worker.js"].map((name) => path.join(DIST, name));
  const swPath = swCandidates.find((candidate) => existsSync(candidate));
  if (!swPath) {
    fail("service worker missing (expected dist/sw.js from vite-plugin-pwa)");
  } else {
    const bytes = statSync(swPath).size;
    facts.serviceWorker = { file: relative(swPath), bytes };
    if (bytes < 512) fail(`${relative(swPath)} is suspiciously small (${bytes} bytes)`);
    if (bytes > MAX_SW_BYTES) fail(`${relative(swPath)} exceeds ${kib(MAX_SW_BYTES)} (${kib(bytes)})`);
    const swText = readFileSync(swPath, "utf8");
    if (!/precache|workbox/i.test(swText)) {
      warn(`${relative(swPath)} does not look like a Workbox precache worker`);
    }
  }

  // --- Manifest -------------------------------------------------------------
  const manifestPath = [
    path.join(DIST, "manifest.webmanifest"),
    path.join(DIST, "manifest.json"),
    manifestHref ? path.join(DIST, manifestHref.replace(/^\//, "")) : null,
  ].find((candidate) => candidate && existsSync(candidate));
  if (!manifestPath) {
    fail("web app manifest file missing (expected dist/manifest.webmanifest)");
  } else {
    facts.manifest = relative(manifestPath);
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (error) {
      fail(`manifest is not valid JSON: ${error.message}`);
    }
    if (manifest) {
      for (const field of ["name", "short_name", "start_url", "display"]) {
        if (!manifest[field]) fail(`manifest is missing "${field}"`);
      }
      if (!Array.isArray(manifest.icons) || manifest.icons.length === 0) {
        fail("manifest has no icons");
      } else {
        facts.icons = manifest.icons.length;
        for (const icon of manifest.icons) {
          if (!icon?.src) {
            fail("manifest contains an icon without src");
            continue;
          }
          const iconPath = path.join(DIST, icon.src.replace(/^\//, ""));
          if (!existsSync(iconPath)) fail(`manifest icon missing from dist: ${icon.src}`);
        }
        const widths = new Set(
          manifest.icons.flatMap((icon) =>
            String(icon?.sizes ?? "")
              .split(/\s+/)
              .map((size) => Number.parseInt(size.split("x")[0] ?? "", 10))
              .filter((width) => Number.isInteger(width)),
          ),
        );
        if (!widths.has(192)) fail("manifest has no exactly-192px icon");
        if (!widths.has(512)) fail("manifest has no exactly-512px icon");
      }
      if (manifest.display !== "standalone" && manifest.display !== "fullscreen") {
        fail(`manifest display is "${manifest.display}", expected standalone`);
      }
    }
  }

  // --- Worklet + assets referenced by the PWA config ------------------------
  const worklet = path.join(DIST, "pcm-tap.worklet.js");
  if (!existsSync(worklet)) fail("pcm-tap.worklet.js missing from dist (MicCapture needs it)");
  else {
    facts.workletBytes = statSync(worklet).size;
    if (facts.workletBytes < 100) fail("pcm-tap.worklet.js is suspiciously small");
    if (!/registerProcessor\s*\(/.test(readFileSync(worklet, "utf8"))) {
      fail("pcm-tap.worklet.js does not call registerProcessor()");
    }
  }

  // --- Bundle budget --------------------------------------------------------
  const assetsDir = path.join(DIST, "assets");
  const bundleFiles = walk(assetsDir).filter((file) => /\.(js|mjs|css)$/i.test(file));
  if (bundleFiles.length === 0) fail("no JS/CSS bundle files found under dist/assets");
  let bundleBytes = 0;
  const sizes = [];
  for (const file of bundleFiles) {
    const bytes = statSync(file).size;
    bundleBytes += bytes;
    sizes.push({ file: relative(file), bytes });
    if (bytes > MAX_FILE_BYTES) {
      fail(`${relative(file)} is ${kib(bytes)}, over the ${kib(MAX_FILE_BYTES)} per-file budget`);
    } else if (bytes > WARN_FILE_BYTES) {
      warn(`${relative(file)} is ${kib(bytes)}; consider code-splitting`);
    }
  }
  sizes.sort((a, b) => b.bytes - a.bytes);
  facts.bundles = { count: bundleFiles.length, bytes: bundleBytes, largest: sizes.slice(0, 5) };
  if (bundleBytes > MAX_TOTAL_BYTES) {
    fail(`total JS/CSS is ${kib(bundleBytes)}, over the ${kib(MAX_TOTAL_BYTES)} budget`);
  }
  if (!bundleFiles.some((file) => /\.js$/i.test(file))) fail("no JavaScript bundle emitted");

  // --- No third-party network origins (negative assertion) ------------------
  // The product promise is "payload never leaves these two devices" and the app
  // is supposed to work offline. Nothing used to check that, so a dependency
  // defaulting to a CDN shipped unnoticed. Only *loadable resources* count:
  // a URL that appears inside an error message or a doc link is harmless, while
  // importScripts/fetch/src/href to another origin is not. Keep an explicit
  // allowlist so a new origin has to be justified in this file.
  const ALLOWED_HOSTS = [
    /(^|\.)w3\.org$/i, // XML/OWL namespaces, never fetched
    /(^|\.)react\.dev$/i, // React error-decoder links in stack messages
    /(^|\.)tailwindcss\.com$/i, // CSS comment/banner link
    /(^|\.)bit\.ly$/i, // Workbox source banner
    /(^|\.)github\.com$/i, // vendored library header
  ];
  const isAllowedHost = (host) => ALLOWED_HOSTS.some((rx) => rx.test(host));
  const JS_LOADERS = [
    /\bimportScripts\s*\(\s*["'`](https?:\/\/[^"'`]+)/gi,
    /\bfetch\s*\(\s*["'`](https?:\/\/[^"'`]+)/gi,
    /\bnew\s+URL\s*\(\s*["'`](https?:\/\/[^"'`]+)/gi,
    /\.\s*(?:src|href)\s*=\s*["'`](https?:\/\/[^"'`]+)/gi,
  ];
  const HTML_LOADERS = [
    ...JS_LOADERS,
    /\b(?:src|href)\s*=\s*["'](https?:\/\/[^"']+)/gi,
  ];
  const scanTargets = [
    ...new Set([
      ...bundleFiles,
      ...walk(DIST).filter((file) => /\.(html|webmanifest|js|mjs|css)$/i.test(file)),
    ]),
  ];
  for (const file of scanTargets) {
    const text = readFileSync(file, "utf8");
    const loaders = /\.html$/i.test(file) ? HTML_LOADERS : JS_LOADERS;
    for (const rx of loaders) {
      for (const match of text.matchAll(rx)) {
        let host;
        try {
          host = new URL(match[1]).host;
        } catch {
          continue;
        }
        if (isAllowedHost(host)) continue;
        fail(`${relative(file)} loads a third-party resource: ${match[1]}`);
      }
    }
    // A bare CDN origin anywhere in a shipped asset is a strong smell even if
    // the loader pattern is obfuscated by the bundler.
    for (const match of text.matchAll(/(?:cdn|fastly)\.jsdelivr\.net|unpkg\.com/gi)) {
      fail(`${relative(file)} mentions a CDN origin (${match[0]})`);
    }
  }

  // --- Service worker must precache offline WASM codecs & worklet with zero duplicates ---
  // Without them the first reload after going offline cannot decode anything.
  if (swPath && existsSync(swPath)) {
    const sw = readFileSync(swPath, "utf8");
    const precacheMatch = sw.match(/precacheAndRoute\s*\(\s*\[([\s\S]*?)\]/);
    if (!precacheMatch) {
      fail("sw.js does not contain a Workbox precacheAndRoute([...]) manifest");
    } else {
      const precacheUrls = [...precacheMatch[1].matchAll(/url\s*:\s*["']([^"']+)["']/g)].map(
        (m) => m[1],
      );
      const seen = new Set();
      const duplicates = new Set();
      for (const url of precacheUrls) {
        if (seen.has(url)) duplicates.add(url);
        else seen.add(url);
      }
      facts.precache = {
        count: precacheUrls.length,
        uniqueCount: seen.size,
        duplicates: [...duplicates],
      };
      if (duplicates.size > 0) {
        fail(`sw.js contains duplicate precache URL(s): ${[...duplicates].join(", ")}`);
      }
      if (!precacheUrls.some((url) => /raptorq_bg.*\.wasm$/i.test(url))) {
        fail("sw.js does not precache raptorq_bg*.wasm; offline fountain decoding will fail");
      }
      if (!precacheUrls.some((url) => /zxing_reader.*\.wasm$/i.test(url))) {
        fail("sw.js does not precache zxing_reader*.wasm; offline optical scanning will fail");
      }
      if (!precacheUrls.some((url) => /brotli_wasm_bg.*\.wasm$/i.test(url))) {
        fail("sw.js does not precache brotli_wasm_bg*.wasm; offline Brotli compression will fail");
      }
      if (!precacheUrls.some((url) => /(?:^|\/)jpeg[^/]*\.(?:mjs|wasm)$/i.test(url))) {
        fail("sw.js does not precache jpegxl/jpeg asset; offline bit-exact JPEG recompression will fail");
      }
      if (!precacheUrls.some((url) => /(?:^|\/)pcm-tap\.worklet\.js$/i.test(url))) {
        fail("sw.js does not precache pcm-tap.worklet.js; offline ultrasonic receive will fail");
      }
    }
  }

  // --- Open-source hygiene: LICENSE & zero personal-identity/path leakage ---
  const licensePath = path.join(ROOT, "LICENSE");
  const licenseExists = existsSync(licensePath) && statSync(licensePath).size >= 100;
  if (!licenseExists) {
    fail("root LICENSE file missing or empty");
  }

  const FORBIDDEN_HANDLE_RE = new RegExp(["yi", "lu"].join(""), "i");
  const MACOS_HOME_RE = new RegExp(["/", "Users", "/"].join(""));
  const LINUX_HOME_RE = new RegExp(["/", "home", "/[a-z0-9_-]+/"].join(""), "i");
  const WINDOWS_HOME_RE = new RegExp(["C:", "\\\\Users", "\\\\"].join(""), "i");
  const TRACKED_PRIVACY_RULES = [
    { label: "personal handle", re: FORBIDDEN_HANDLE_RE },
    { label: "macOS home directory path", re: MACOS_HOME_RE },
    { label: "Linux home directory path", re: LINUX_HOME_RE },
    { label: "Windows home directory path", re: WINDOWS_HOME_RE },
  ];
  const GIT_PRIVACY_RULES = [
    { label: "personal handle", re: FORBIDDEN_HANDLE_RE },
    { label: "macOS home directory path", re: MACOS_HOME_RE },
  ];
  const BINARY_EXT_RE = /\.(png|jpe?g|webp|avif|gif|ico|wasm|woff2?|ttf|otf|zip|pdf|mp3|wav)$/i;

  if (existsSync(path.join(ROOT, ".git"))) {
    let trackedFilesScanned = 0;
    let commitsScanned = 0;
    let localGitIdentityChecked = false;
    try {
      const trackedOut = execFileSync("git", ["ls-files", "-z"], {
        cwd: ROOT,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      const trackedFiles = trackedOut.split("\0").filter(Boolean);
      for (const relPath of trackedFiles) {
        if (BINARY_EXT_RE.test(relPath)) continue;
        const absPath = path.join(ROOT, relPath);
        if (!existsSync(absPath)) continue;
        const buf = readFileSync(absPath);
        if (buf.includes(0)) continue;
        trackedFilesScanned += 1;
        let text = buf.toString("utf8");
        if (relPath === "bun.lock") {
          // Strip npm SHA-512 base64 integrity hashes so coincidental 4-char
          // substrings never false-positive while all metadata/URLs are scanned.
          text = text.replace(/sha512-[A-Za-z0-9+/=]+/g, "sha512-REDACTED");
        }
        for (const rule of TRACKED_PRIVACY_RULES) {
          if (rule.re.test(text)) {
            fail(`privacy gate: tracked file "${relPath}" contains forbidden ${rule.label}`);
          }
        }
      }

      const logOut = execFileSync(
        "git",
        ["log", "--all", "--format=%H%x09%an%x09%ae%x09%cn%x09%ce%x09%s%x09%b%x1e"],
        { cwd: ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      );
      const commits = logOut.split("\x1e").filter((entry) => entry.trim().length > 0);
      commitsScanned = commits.length;
      for (const entry of commits) {
        const hash = entry.trim().slice(0, 10);
        for (const rule of GIT_PRIVACY_RULES) {
          if (rule.re.test(entry)) {
            fail(`privacy gate: git commit ${hash} metadata/message contains forbidden ${rule.label}`);
          }
        }
      }

      for (const key of ["user.name", "user.email"]) {
        let value = "";
        try {
          value = execFileSync("git", ["config", "--local", "--get", key], {
            cwd: ROOT,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
        } catch {
          // Local override not set — fall through cleanly.
        }
        if (value) {
          for (const rule of GIT_PRIVACY_RULES) {
            if (rule.re.test(value)) {
              fail(`privacy gate: git config --local ${key} contains forbidden ${rule.label}`);
            }
          }
        }
      }
      localGitIdentityChecked = true;
    } catch (error) {
      fail(`privacy gate failed to inspect git metadata: ${error instanceof Error ? error.message : String(error)}`);
    }
    facts.privacy = {
      licensePresent: licenseExists,
      trackedFilesScanned,
      commitsScanned,
      localGitIdentityChecked,
    };
  }

  // --- Vendored JS hygiene (ESM exports in src/vendor + no dangling sourcemaps) ---
  const srcVendorJs = walk(path.join(ROOT, "src", "vendor")).filter((file) => /\.js$/i.test(file));
  const publicVendorJs = walk(path.join(ROOT, "public", "vendor")).filter((file) => /\.js$/i.test(file));
  const allVendorJs = [...srcVendorJs, ...publicVendorJs];
  facts.vendorFiles = allVendorJs.map((file) => relative(file));

  const SOURCEMAP_RE = /\/\/[#@]\s*sourceMappingURL=([^\s]+)/g;
  const ESM_EXPORT_RE = /\bexport\s+(?:default\b|\{|const\b|let\b|var\b|function\b|class\b|\*)/;

  for (const file of allVendorJs) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(SOURCEMAP_RE)) {
      const target = match[1];
      if (!target || target.startsWith("data:")) continue;
      const mapPath = path.resolve(path.dirname(file), target);
      if (!existsSync(mapPath)) {
        fail(`${relative(file)} references missing source map: ${target}`);
      }
    }
  }
  for (const file of srcVendorJs) {
    const text = readFileSync(file, "utf8");
    if (!ESM_EXPORT_RE.test(text)) {
      fail(`${relative(file)} lacks an ESM export (UMD/CJS files break Vite dev)`);
    }
  }

  // --- The debug hook must only ship in E2E builds -------------------------
  // `window.__sonicdrop` can run CPU-heavy loopbacks and dump the whole store,
  // so a user-facing build must not contain it. verify builds with VITE_E2E=1
  // for the browser suite, so check the flag rather than the artefact alone.
  const e2eBuild = process.env.VITE_E2E === "1";
  if (!e2eBuild) {
    for (const file of bundleFiles) {
      if (!/\.(js|mjs)$/i.test(file)) continue;
      if (readFileSync(file, "utf8").includes("__sonicdrop")) {
        fail(`${relative(file)} ships the window.__sonicdrop debug hook in a non-E2E build`);
      }
    }
  }

  // --- Report ---------------------------------------------------------------
  mkdirSync(VERIFY_DIR, { recursive: true });
  const report = {
    generatedAt: new Date().toISOString(),
    status: problems.length === 0 ? "pass" : "fail",
    thresholds: { maxFileBytes: MAX_FILE_BYTES, warnFileBytes: WARN_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES },
    facts,
    warnings,
    problems,
  };
  writeFileSync(path.join(VERIFY_DIR, "artifacts.json"), `${JSON.stringify(report, null, 2)}\n`);

  console.log("Artifact checks");
  console.log(`  index.html, service worker, manifest, icons, worklet, bundle budgets`);
  console.log(
    `  bundles: ${bundleFiles.length} file(s), ${kib(bundleBytes)} total, largest: ${
      sizes[0] ? `${sizes[0].file} (${kib(sizes[0].bytes)})` : "none"
    }`,
  );
  if (facts.serviceWorker) {
    console.log(`  service worker: ${facts.serviceWorker.file} (${kib(facts.serviceWorker.bytes)})`);
  }
  if (facts.manifest) console.log(`  manifest: ${facts.manifest} (${facts.icons ?? 0} icons)`);
  for (const warning of warnings) console.log(`  WARN ${warning}`);
  for (const problem of problems) console.log(`  FAIL ${problem}`);
  if (problems.length > 0) {
    console.log(`ARTIFACTS FAIL: ${problems.length} problem(s).`);
    return 1;
  }
  console.log("ARTIFACTS PASS: PWA artifacts present and bundle sizes within budget.");
  return 0;
}

process.exit(main());
