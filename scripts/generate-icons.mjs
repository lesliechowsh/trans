#!/usr/bin/env node
/**
 * Generate crisp, cross-platform brand & PWA icons for 光传 (Trans).
 *
 * Run via ego-browser so Chromium/Skia rasterizes the master vector SVG at
 * exact device pixel densities without adding native image dependencies:
 *
 *   ego-browser nodejs <<< 'await import("file://<repo>/scripts/generate-icons.mjs");'
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.join(ROOT, "public");
const ICONS_DIR = path.join(PUBLIC_DIR, "icons");

function roundedRectPath(x, y, w, h, r) {
  const rx = Math.min(r, w / 2, h / 2);
  return [
    `M${x + rx},${y}`,
    `H${x + w - rx}`,
    `A${rx},${rx} 0 0 1 ${x + w},${y + rx}`,
    `V${y + h - rx}`,
    `A${rx},${rx} 0 0 1 ${x + w - rx},${y + h}`,
    `H${x + rx}`,
    `A${rx},${rx} 0 0 1 ${x},${y + h - rx}`,
    `V${y + rx}`,
    `A${rx},${rx} 0 0 1 ${x + rx},${y}`,
    "Z",
  ].join("");
}

function finderEvenOddPath(x, y, size, thickness, outerR, innerR) {
  const outer = roundedRectPath(x, y, size, size, outerR);
  const ix = x + thickness;
  const iy = y + thickness;
  const isize = size - thickness * 2;
  const inner = [
    `M${ix + innerR},${iy}`,
    `A${innerR},${innerR} 0 0 0 ${ix},${iy + innerR}`,
    `V${iy + isize - innerR}`,
    `A${innerR},${innerR} 0 0 0 ${ix + innerR},${iy + isize}`,
    `H${ix + isize - innerR}`,
    `A${innerR},${innerR} 0 0 0 ${ix + isize},${iy + isize - innerR}`,
    `V${iy + innerR}`,
    `A${innerR},${innerR} 0 0 0 ${ix + isize - innerR},${iy}`,
    "Z",
  ].join("");
  return `${outer} ${inner}`;
}

function opticalStarPath(cx, cy, outerR, innerR) {
  return [
    `M${cx},${cy - outerR}`,
    `Q${cx + innerR * 0.45},${cy - innerR * 0.45} ${cx + outerR},${cy}`,
    `Q${cx + innerR * 0.45},${cy + innerR * 0.45} ${cx},${cy + outerR}`,
    `Q${cx - innerR * 0.45},${cy + innerR * 0.45} ${cx - outerR},${cy}`,
    `Q${cx - innerR * 0.45},${cy - innerR * 0.45} ${cx},${cy - outerR}`,
    "Z",
  ].join("");
}

function buildMasterSvg({ rounded = true, scale = 1, bold = false } = {}) {
  const frameSize = 122;
  const stroke = bold ? 26 : 22;
  const tl = 104;
  const tr = 286;
  const coreOffset = 37;
  const coreSize = 48;
  const outerR = 30;
  const innerR = 13;

  const brCenterX = tr + frameSize / 2;
  const brCenterY = tr + frameSize / 2;

  const tlFrame = finderEvenOddPath(tl, tl, frameSize, stroke, outerR, innerR);
  const trFrame = finderEvenOddPath(tr, tl, frameSize, stroke, outerR, innerR);
  const blFrame = finderEvenOddPath(tl, tr, frameSize, stroke, outerR, innerR);
  const star = opticalStarPath(brCenterX + 8, brCenterY + 8, bold ? 56 : 52, bold ? 20 : 17);

  const clipCorner = rounded ? ' rx="116"' : "";
  const transformAttr =
    scale === 1
      ? ""
      : ` transform="translate(256 256) scale(${scale.toFixed(4)}) translate(-256 -256)"`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="光传 Trans">
  <defs>
    <linearGradient id="bg-grad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0f2744" />
      <stop offset="0.55" stop-color="#09182c" />
      <stop offset="1" stop-color="#07111f" />
    </linearGradient>
    <radialGradient id="ambient-cyan" cx="0.28" cy="0.25" r="0.68">
      <stop offset="0" stop-color="#3ee9d6" stop-opacity="0.22" />
      <stop offset="0.6" stop-color="#5aa9ff" stop-opacity="0.08" />
      <stop offset="1" stop-color="#07111f" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="prism-glow" cx="0.72" cy="0.72" r="0.42">
      <stop offset="0" stop-color="#55f0df" stop-opacity="0.34" />
      <stop offset="1" stop-color="#5aa9ff" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="finder-grad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#9cfbf0" />
      <stop offset="0.52" stop-color="#3ee9d6" />
      <stop offset="1" stop-color="#5aa9ff" />
    </linearGradient>
    <linearGradient id="beam-grad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#3ee9d6" stop-opacity="0.35" />
      <stop offset="1" stop-color="#8bf8ec" stop-opacity="0.95" />
    </linearGradient>
    <linearGradient id="star-grad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#f2fffe" />
      <stop offset="0.55" stop-color="#7ef6e9" />
      <stop offset="1" stop-color="#5aa9ff" />
    </linearGradient>
  </defs>
  <rect width="512" height="512"${clipCorner} fill="url(#bg-grad)" />
  <rect width="512" height="512"${clipCorner} fill="url(#ambient-cyan)" />
  <rect width="512" height="512"${clipCorner} fill="url(#prism-glow)" />${
    rounded
      ? `\n  <rect x="6" y="6" width="500" height="500" rx="111" fill="none" stroke="#8bf8ec" stroke-opacity="0.16" stroke-width="3" />`
      : ""
  }
  <g${transformAttr}>
    <path d="M238,238 L348,348" stroke="url(#beam-grad)" stroke-width="${bold ? 18 : 14}" stroke-linecap="round" opacity="0.72" />
    <path d="${tlFrame}" fill="url(#finder-grad)" fill-rule="evenodd" />
    <rect x="${tl + coreOffset}" y="${tl + coreOffset}" width="${coreSize}" height="${coreSize}" rx="12" fill="#b8fdf5" />
    <path d="${trFrame}" fill="url(#finder-grad)" fill-rule="evenodd" />
    <rect x="${tr + coreOffset}" y="${tl + coreOffset}" width="${coreSize}" height="${coreSize}" rx="12" fill="#5aa9ff" />
    <path d="${blFrame}" fill="url(#finder-grad)" fill-rule="evenodd" />
    <rect x="${tl + coreOffset}" y="${tr + coreOffset}" width="${coreSize}" height="${coreSize}" rx="12" fill="#3ee9d6" />
    <rect x="${tr + 6}" y="${tr + 92}" width="26" height="26" rx="8" fill="#5aa9ff" />
    <rect x="${tr + 92}" y="${tr + 6}" width="26" height="26" rx="8" fill="#3ee9d6" />
    <path d="${star}" fill="url(#star-grad)" />
    <circle cx="${brCenterX + 8}" cy="${brCenterY + 8}" r="11" fill="#ffffff" />
  </g>
</svg>
`;
}

function buildSafariPinnedTabSvg() {
  const frameSize = 122;
  const stroke = 24;
  const tl = 104;
  const tr = 286;
  const coreOffset = 37;
  const coreSize = 48;
  const brCenterX = tr + frameSize / 2;
  const brCenterY = tr + frameSize / 2;

  const tlFrame = finderEvenOddPath(tl, tl, frameSize, stroke, 30, 12);
  const trFrame = finderEvenOddPath(tr, tl, frameSize, stroke, 30, 12);
  const blFrame = finderEvenOddPath(tl, tr, frameSize, stroke, 30, 12);
  const star = opticalStarPath(brCenterX + 8, brCenterY + 8, 54, 18);

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <g fill="#000000">
    <path d="${tlFrame}" fill-rule="evenodd" />
    <rect x="${tl + coreOffset}" y="${tl + coreOffset}" width="${coreSize}" height="${coreSize}" rx="12" />
    <path d="${trFrame}" fill-rule="evenodd" />
    <rect x="${tr + coreOffset}" y="${tl + coreOffset}" width="${coreSize}" height="${coreSize}" rx="12" />
    <path d="${blFrame}" fill-rule="evenodd" />
    <rect x="${tl + coreOffset}" y="${tr + coreOffset}" width="${coreSize}" height="${coreSize}" rx="12" />
    <rect x="${tr + 6}" y="${tr + 92}" width="26" height="26" rx="8" />
    <rect x="${tr + 92}" y="${tr + 6}" width="26" height="26" rx="8" />
    <path d="${star}" />
  </g>
</svg>
`;
}

/**
 * Package PNG payloads into a standard multi-resolution Windows/Browser .ico file.
 * Modern Windows, macOS, Safari, Chrome, and Edge natively support PNG-encoded ICO entries.
 */
function buildIcoFromPngs(entries) {
  const count = entries.length;
  const headerSize = 6;
  const dirEntrySize = 16;
  let offset = headerSize + dirEntrySize * count;

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: 1 = ICON
  header.writeUInt16LE(count, 4);

  const directory = [];
  const payloads = [];
  for (const { size, png } of entries) {
    const dir = Buffer.alloc(dirEntrySize);
    dir.writeUInt8(size >= 256 ? 0 : size, 0);
    dir.writeUInt8(size >= 256 ? 0 : size, 1);
    dir.writeUInt8(0, 2); // Palette color count
    dir.writeUInt8(0, 3); // Reserved
    dir.writeUInt16LE(1, 4); // Color planes
    dir.writeUInt16LE(32, 6); // Bits per pixel
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    offset += png.length;
    directory.push(dir);
    payloads.push(png);
  }
  return Buffer.concat([header, ...directory, ...payloads]);
}

async function renderSvgTarget(page, { svg, size, opaqueBg }) {
  const dataUrl = await page.evaluate(
    async ({ svgText, pxSize, bgColor }) => {
      const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`;
      const img = new Image();
      img.width = pxSize;
      img.height = pxSize;
      await new Promise((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = (err) => reject(new Error(`SVG image load failed: ${String(err)}`));
        img.src = svgUrl;
      });
      const canvas = document.createElement("canvas");
      canvas.width = pxSize;
      canvas.height = pxSize;
      const ctx = canvas.getContext("2d", { alpha: true });
      if (!ctx) throw new Error("2D canvas context unavailable");
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      if (bgColor) {
        ctx.fillStyle = bgColor;
        ctx.fillRect(0, 0, pxSize, pxSize);
      } else {
        ctx.clearRect(0, 0, pxSize, pxSize);
      }
      ctx.drawImage(img, 0, 0, pxSize, pxSize);
      if (bgColor) {
        const rgba = ctx.getImageData(0, 0, pxSize, pxSize).data;
        let minAlpha = 255;
        for (let i = 3; i < rgba.length; i += 4) {
          if (rgba[i] < minAlpha) minAlpha = rgba[i];
        }
        if (minAlpha !== 255) {
          throw new Error(`Opaque target contained translucent pixel (minAlpha=${minAlpha})`);
        }
      }
      return canvas.toDataURL("image/png");
    },
    { svgText: svg, pxSize: size, bgColor: opaqueBg ?? null },
  );

  const prefix = "data:image/png;base64,";
  if (!dataUrl.startsWith(prefix)) {
    throw new Error(`Unexpected PNG data URL prefix for size=${size}`);
  }
  return Buffer.from(dataUrl.slice(prefix.length), "base64");
}

async function main() {
  mkdirSync(ICONS_DIR, { recursive: true });

  const iconSvg = buildMasterSvg({ rounded: true, scale: 1.0, bold: false });
  const pinnedTabSvg = buildSafariPinnedTabSvg();
  writeFileSync(path.join(PUBLIC_DIR, "icon.svg"), iconSvg, "utf8");
  writeFileSync(path.join(PUBLIC_DIR, "safari-pinned-tab.svg"), pinnedTabSvg, "utf8");

  const appleSvg = buildMasterSvg({ rounded: false, scale: 1.02, bold: false });
  const maskableSvg = buildMasterSvg({ rounded: false, scale: 0.80, bold: false });
  const faviconSvg = buildMasterSvg({ rounded: true, scale: 1.14, bold: true });

  const task = await taskSpace(`Trans Icon Generator ${new Date().toISOString()}`);
  try {
    const page = task.page("p1");
    await page.goto("about:blank");

    const targets = [
      { out: path.join(ICONS_DIR, "apple-touch-icon.png"), svg: appleSvg, size: 180, opaqueBg: "#07111f" },
      { out: path.join(ICONS_DIR, "apple-touch-icon-167.png"), svg: appleSvg, size: 167, opaqueBg: "#07111f" },
      { out: path.join(ICONS_DIR, "apple-touch-icon-152.png"), svg: appleSvg, size: 152, opaqueBg: "#07111f" },
      { out: path.join(ICONS_DIR, "icon-maskable-192.png"), svg: maskableSvg, size: 192, opaqueBg: "#07111f" },
      { out: path.join(ICONS_DIR, "icon-maskable-512.png"), svg: maskableSvg, size: 512, opaqueBg: "#07111f" },
      { out: path.join(ICONS_DIR, "icon-192.png"), svg: iconSvg, size: 192, opaqueBg: null },
      { out: path.join(ICONS_DIR, "icon-512.png"), svg: iconSvg, size: 512, opaqueBg: null },
      { out: path.join(ICONS_DIR, "favicon-32x32.png"), svg: faviconSvg, size: 32, opaqueBg: null },
      { out: path.join(ICONS_DIR, "favicon-16x16.png"), svg: faviconSvg, size: 16, opaqueBg: null },
    ];

    const renderedByPath = new Map();
    for (const target of targets) {
      const png = await renderSvgTarget(page, target);
      writeFileSync(target.out, png);
      renderedByPath.set(path.basename(target.out), png);
      console.log(`Generated ${path.relative(ROOT, target.out)} (${target.size}x${target.size}, ${png.length} B)`);
    }

    const ico = buildIcoFromPngs([
      { size: 16, png: renderedByPath.get("favicon-16x16.png") },
      { size: 32, png: renderedByPath.get("favicon-32x32.png") },
    ]);
    writeFileSync(path.join(PUBLIC_DIR, "favicon.ico"), ico);
    console.log(`Generated public/favicon.ico (16x16 + 32x32, ${ico.length} B)`);
  } finally {
    await task.finish({ keep: [] });
  }
}

await main();
