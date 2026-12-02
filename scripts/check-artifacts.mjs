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
 * self-hosted WASM codecs (`raptorq`, `zxing-wasm`, `brotli-wasm`, `jpegxl`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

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

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-Node PNG header + alpha-channel inspector (8-bit RGB/RGBA, non-interlaced).
 * Verifies exact pixel dimensions and detects any non-opaque pixel (important
 * for iOS `apple-touch-icon` and Android `maskable` icons).
 */
function readPngMetadataAndOpacity(filePath) {
  const buf = readFileSync(filePath);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(sig)) {
    throw new Error("not a valid PNG signature");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;

    if (type === "IHDR") {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf.readUInt8(dataStart + 8);
      colorType = buf.readUInt8(dataStart + 9);
      interlace = buf.readUInt8(dataStart + 12);
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0) throw new Error("missing IHDR dimensions");
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(
      `unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace})`,
    );
  }
  if (colorType === 2) {
    return { width, height, colorType, minAlpha: 255 };
  }

  const bpp = 4;
  const stride = width * bpp;
  const inflated = inflateSync(Buffer.concat(idatChunks));
  const expectedLength = height * (1 + stride);
  if (inflated.length < expectedLength) {
    throw new Error(`truncated IDAT stream (${inflated.length} < ${expectedLength})`);
  }

  let prevRow = new Uint8Array(stride);
  let minAlpha = 255;

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + stride);
    const filter = inflated[rowStart];
    const row = new Uint8Array(stride);

    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[rowStart + 1 + x];
      const left = x >= bpp ? row[x - bpp] : 0;
      const up = prevRow[x];
      const upLeft = x >= bpp ? prevRow[x - bpp] : 0;

      if (filter === 0) row[x] = raw;
      else if (filter === 1) row[x] = (raw + left) & 0xff;
      else if (filter === 2) row[x] = (raw + up) & 0xff;
      else if (filter === 3) row[x] = (raw + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) row[x] = (raw + paethPredictor(left, up, upLeft)) & 0xff;
      else throw new Error(`unknown PNG scanline filter type ${filter}`);

      if ((x & 3) === 3 && row[x] < minAlpha) {
        minAlpha = row[x];
      }
    }
    prevRow = row;
  }

  return { width, height, colorType, minAlpha };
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

        const hasPurposeSize = (purpose, width) =>
          manifest.icons.some((icon) => {
            const purposes = String(icon?.purpose ?? "any").split(/\s+/);
            const sizes = String(icon?.sizes ?? "").split(/\s+/);
            return purposes.includes(purpose) && sizes.includes(`${width}x${width}`);
          });
        if (!hasPurposeSize("any", 192) || !hasPurposeSize("any", 512)) {
          fail("manifest must provide separate purpose:\"any\" icons for 192x192 and 512x512");
        }
        if (!hasPurposeSize("maskable", 192) || !hasPurposeSize("maskable", 512)) {
          fail("manifest must provide separate purpose:\"maskable\" icons for 192x192 and 512x512");
        }
        if (manifest.icons.some((icon) => /any\s+maskable|maskable\s+any/i.test(String(icon?.purpose ?? "")))) {
          fail("manifest must not combine \"any maskable\" in a single icon entry");
        }
      }
      if (manifest.display !== "standalone" && manifest.display !== "fullscreen") {
        fail(`manifest display is "${manifest.display}", expected standalone`);
      }
    }
  }

  // --- Cross-platform PWA & iOS icon assets --------------------------------
  if (!/<link[^>]+rel=["']apple-touch-icon["']/i.test(indexHtml)) {
    fail("index.html is missing rel=\"apple-touch-icon\" link for iOS Home Screen");
  }
  if (!/<link[^>]+rel=["']mask-icon["'][^>]*safari-pinned-tab\.svg/i.test(indexHtml)) {
    fail("index.html is missing rel=\"mask-icon\" link to safari-pinned-tab.svg");
  }
  for (const svgName of ["icon.svg", "safari-pinned-tab.svg"]) {
    if (!existsSync(path.join(DIST, svgName))) {
      fail(`missing SVG icon asset in dist: ${svgName}`);
    }
  }
  const faviconPath = path.join(DIST, "favicon.ico");
  if (!existsSync(faviconPath)) {
    fail("missing dist/favicon.ico");
  } else {
    const ico = readFileSync(faviconPath);
    if (
      ico.length < 22 ||
      ico.readUInt16LE(0) !== 0 ||
      ico.readUInt16LE(2) !== 1 ||
      ico.readUInt16LE(4) < 2
    ) {
      fail("dist/favicon.ico is not a valid multi-size ICO binary");
    }
  }

  const requiredPngSpecs = [
    { rel: "icons/apple-touch-icon.png", size: 180, requireOpaque: true },
    { rel: "icons/apple-touch-icon-167.png", size: 167, requireOpaque: true },
    { rel: "icons/apple-touch-icon-152.png", size: 152, requireOpaque: true },
    { rel: "icons/icon-maskable-192.png", size: 192, requireOpaque: true },
    { rel: "icons/icon-maskable-512.png", size: 512, requireOpaque: true },
    { rel: "icons/icon-192.png", size: 192, requireOpaque: false },
    { rel: "icons/icon-512.png", size: 512, requireOpaque: false },
    { rel: "icons/favicon-32x32.png", size: 32, requireOpaque: false },
    { rel: "icons/favicon-16x16.png", size: 16, requireOpaque: false },
  ];
  facts.pngIcons = [];
  for (const spec of requiredPngSpecs) {
    const pngPath = path.join(DIST, spec.rel);
    if (!existsSync(pngPath)) {
      fail(`missing required PWA icon in dist: ${spec.rel}`);
      continue;
    }
    try {
      const meta = readPngMetadataAndOpacity(pngPath);
      facts.pngIcons.push({ file: spec.rel, ...meta });
      if (meta.width !== spec.size || meta.height !== spec.size) {
        fail(`${spec.rel} dimensions are ${meta.width}x${meta.height}, expected ${spec.size}x${spec.size}`);
      }
      if (spec.requireOpaque && meta.minAlpha !== 255) {
        fail(
          `${spec.rel} has transparent/translucent pixels (minAlpha=${meta.minAlpha}); iOS/maskable icons must be 100% opaque`,
        );
      }
    } catch (error) {
      fail(`failed to inspect ${spec.rel}: ${error instanceof Error ? error.message : String(error)}`);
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
  console.log(`  index.html, service worker, manifest, icons, WASM codecs, bundle budgets`);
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
