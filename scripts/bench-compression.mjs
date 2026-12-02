#!/usr/bin/env bun
/**
 * Reproducible, code-backed lossless compression benchmark for SonicDrop 2.0.
 *
 *   bun run bench:compression [--jpeg /path/to/photo.jpg]
 *
 * Benchmarks our shipped browser-compatible lossless codecs (`fflate`,
 * `brotli-wasm`, and bit-exact `jpegxl/jpeg`) across all common real-world
 * user formats (`.txt`, `.md`, `.ts`, `.json`, `.csv`, `.svg`, `.wasm`,
 * `.jpg`, `.png`, `.webp`, `.gif`, `.pdf`, `.docx`, `.mp4`), verifying
 * bit-exact SHA-256 round-trip integrity and reporting end-to-end air-gap
 * transfer times:
 *   E2E = compress_s + compressed_bytes / channel_Bps + decompress_s
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync, zipSync } from "fflate";
import brotliPromise from "brotli-wasm";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERIFY_DIR = path.join(REPO_ROOT, ".verify");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function highEntropyBytes(length, seed) {
  const rand = makeRng(seed);
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rand() * 256);
  return out;
}

function walkTs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function buildLongArticle(targetBytes = 40_960) {
  const rand = makeRng(0x20260401);
  const topics = [
    "离线近场互传协议在无网络环境下需要兼顾无损完整性与端到端时延。",
    "SonicDrop combines truly-inaudible ultrasonic bursts with adaptive fountain QR codes.",
    "通过流式解压守卫与 SHA-256 校验，接收端可以在逐帧重组后确认字节级一致。",
    "Field engineers often transfer configuration notes, logs, invoices, and photos air-gapped.",
    "在手机与电脑之间互传剪贴板与文档时，默认保留原图与原始字节可避免意外失真。",
  ];
  const parts = [];
  let bytes = 0;
  let para = 1;
  while (bytes < targetBytes) {
    const s1 = topics[Math.floor(rand() * topics.length)];
    const s2 = topics[Math.floor(rand() * topics.length)];
    const line = `第 ${para++} 段 [ref-${Math.floor(rand() * 1e6).toString(36)}]：${s1} ${s2}\n\n`;
    parts.push(line);
    bytes += Buffer.byteLength(line, "utf8");
  }
  return new TextEncoder().encode(parts.join(""));
}

function buildUniqueJson(targetBytes = 204_800) {
  const rand = makeRng(0xdeadbeef);
  const words = [
    "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
    "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa",
    "quebec", "romeo", "sierra", "tango", "uniform", "victor", "whiskey", "xray",
  ];
  const statuses = ["delivered", "pending", "verified", "queued", "archived"];
  const items = [];
  let est = 2;
  let id = 1;
  while (est < targetBytes) {
    const rec = {
      id: `evt_${id++}_${Math.floor(rand() * 1e9).toString(36)}`,
      timestamp: 1733000000000 + Math.floor(rand() * 1e8),
      status: statuses[Math.floor(rand() * statuses.length)],
      device: {
        platform: rand() > 0.5 ? "ios-safari" : "macos-chrome",
        viewport: rand() > 0.5 ? "390x844" : "1440x900",
        offline: rand() > 0.3,
      },
      metrics: {
        bytes: Math.floor(rand() * 250000),
        durationMs: Number((rand() * 12000).toFixed(1)),
        frames: Math.floor(rand() * 400) + 1,
      },
      tags: [
        words[Math.floor(rand() * words.length)],
        words[Math.floor(rand() * words.length)],
      ],
      summary: `${words[Math.floor(rand() * words.length)]} ${words[Math.floor(rand() * words.length)]} #${Math.floor(rand() * 1e6)}`,
    };
    const s = JSON.stringify(rec);
    items.push(s);
    est += s.length + 1;
  }
  return new TextEncoder().encode(`[${items.join(",")}]`);
}

function buildCsvSpreadsheet(rows = 1200) {
  const rand = makeRng(0x5150c5);
  const regions = ["CN-SH", "CN-BJ", "CN-SZ", "US-CA", "JP-TYO", "SG-SIN"];
  const categories = ["transfer", "optical", "acoustic", "bundle", "verify"];
  const lines = ["id,created_at,region,category,bytes,duration_ms,checksum_prefix,status"];
  for (let i = 1; i <= rows; i++) {
    const ts = new Date(1733000000000 + i * 37_000).toISOString();
    const region = regions[Math.floor(rand() * regions.length)];
    const cat = categories[Math.floor(rand() * categories.length)];
    const bytes = Math.floor(rand() * 500_000) + 64;
    const dur = (rand() * 15_000).toFixed(2);
    const hex = Math.floor(rand() * 0xffffffff)
      .toString(16)
      .padStart(8, "0");
    lines.push(`${i},${ts},${region},${cat},${bytes},${dur},${hex},${i % 19 === 0 ? "retry" : "ok"}`);
  }
  return new TextEncoder().encode(lines.join("\n"));
}

function buildVectorSvg(shapes = 450) {
  const rand = makeRng(0x778899);
  const colors = ["#38bdf8", "#34d399", "#818cf8", "#f472b6", "#fbbf24", "#e2e8f0"];
  const parts = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800" width="1200" height="800">',
    '<rect width="1200" height="800" fill="#07111f"/>',
    '<g stroke-width="1.5" fill-opacity="0.72">',
  ];
  for (let i = 0; i < shapes; i++) {
    const x = (rand() * 1160).toFixed(1);
    const y = (rand() * 760).toFixed(1);
    const r = (4 + rand() * 32).toFixed(1);
    const c = colors[Math.floor(rand() * colors.length)];
    parts.push(`<circle id="node-${i}" cx="${x}" cy="${y}" r="${r}" fill="${c}" stroke="#0f172a"/>`);
    if (i % 3 === 0) {
      const x2 = (rand() * 1160).toFixed(1);
      const y2 = (rand() * 760).toFixed(1);
      parts.push(`<path d="M ${x} ${y} Q 600 400 ${x2} ${y2}" fill="none" stroke="${c}" opacity="0.35"/>`);
    }
  }
  parts.push("</g></svg>");
  return new TextEncoder().encode(parts.join("\n"));
}

function buildWebpFixture(payloadBytes = 32_768) {
  const vp8Payload = highEntropyBytes(payloadBytes, 0x202601);
  const totalPayload = 4 + 8 + vp8Payload.length;
  const out = new Uint8Array(8 + totalPayload);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, totalPayload, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  out.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
  view.setUint32(16, vp8Payload.length, true);
  out.set(vp8Payload, 20);
  return out;
}

function buildGifFixture(payloadBytes = 24_576) {
  const header = new TextEncoder().encode("GIF89a");
  const body = highEntropyBytes(payloadBytes, 0x202602);
  const out = new Uint8Array(header.length + body.length + 1);
  out.set(header, 0);
  out.set(body, header.length);
  out[out.length - 1] = 0x3b; // GIF trailer
  return out;
}

function buildPdfFixture(streamBytes = 48_000) {
  const enc = new TextEncoder();
  const streamBody = highEntropyBytes(streamBytes, 0x202603);
  const head = enc.encode(
    `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Length ${streamBody.length} /Filter /FlateDecode >>\nstream\n`,
  );
  const tail = enc.encode("\nendstream\nendobj\n%%EOF\n");
  const out = new Uint8Array(head.length + streamBody.length + tail.length);
  out.set(head, 0);
  out.set(streamBody, head.length);
  out.set(tail, head.length + streamBody.length);
  return out;
}

function buildDocxLikeZip() {
  const enc = new TextEncoder();
  const docBody = buildLongArticle(64_000);
  return zipSync(
    {
      "[Content_Types].xml": enc.encode(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
      ),
      "word/document.xml": enc.encode(
        `<?xml version="1.0" encoding="UTF-8"?><w:document><w:body><w:p>${new TextDecoder().decode(docBody)}</w:p></w:body></w:document>`,
      ),
      "word/styles.xml": enc.encode(
        '<?xml version="1.0" encoding="UTF-8"?><w:styles><w:style w:type="paragraph" w:styleId="Normal"/></w:styles>',
      ),
    },
    { level: 6 },
  );
}

function buildMp4LikeBinary(payloadBytes = 131_072) {
  const ftyp = new Uint8Array([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // size=24, "ftyp"
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, // "isom"
    0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31, // "isommp41"
  ]);
  const mdat = highEntropyBytes(payloadBytes, 0x202604);
  const out = new Uint8Array(ftyp.length + 8 + mdat.length);
  const view = new DataView(out.buffer);
  out.set(ftyp, 0);
  view.setUint32(ftyp.length, 8 + mdat.length, false);
  out.set([0x6d, 0x64, 0x61, 0x74], ftyp.length + 4); // "mdat"
  out.set(mdat, ftyp.length + 8);
  return out;
}

function loadSampleJpeg(customJpegPath, fallbackPngPath) {
  if (customJpegPath) {
    return {
      bytes: new Uint8Array(readFileSync(customJpegPath)),
      label: `Custom JPEG (${path.basename(customJpegPath)})`,
    };
  }
  mkdirSync(VERIFY_DIR, { recursive: true });
  const tempJpg = path.join(VERIFY_DIR, "bench-sample.jpg");
  try {
    execFileSync(
      "sips",
      ["-s", "format", "jpeg", "-s", "formatOptions", "90", fallbackPngPath, "--out", tempJpg],
      { stdio: "ignore" },
    );
    const bytes = new Uint8Array(readFileSync(tempJpg));
    rmSync(tempJpg, { force: true });
    return {
      bytes,
      label: `Real JPEG (sips Q90 from ${path.basename(fallbackPngPath)})`,
    };
  } catch {
    rmSync(tempJpg, { force: true });
  }
  try {
    execFileSync("ffmpeg", ["-y", "-i", fallbackPngPath, "-q:v", "2", tempJpg], {
      stdio: "ignore",
    });
    const bytes = new Uint8Array(readFileSync(tempJpg));
    rmSync(tempJpg, { force: true });
    return {
      bytes,
      label: `Real JPEG (ffmpeg Q2 from ${path.basename(fallbackPngPath)})`,
    };
  } catch {
    rmSync(tempJpg, { force: true });
  }
  const fixtureJpg = path.join(REPO_ROOT, "tests/unit/pipeline/fixtures/sample.jpg");
  if (existsSync(fixtureJpg)) {
    return {
      bytes: new Uint8Array(readFileSync(fixtureJpg)),
      label: "Real JPEG (tests/unit/pipeline/fixtures/sample.jpg)",
    };
  }
  return null;
}

function loadCorpus(customJpegPath) {
  const docsBuf = new TextEncoder().encode(
    readFileSync(path.join(REPO_ROOT, "README.md"), "utf8") +
      "\n\n" +
      readFileSync(path.join(REPO_ROOT, "docs/CONTRACTS.md"), "utf8"),
  );
  const coreFiles = walkTs(path.join(REPO_ROOT, "src/core"));
  const tsBuf = new TextEncoder().encode(
    coreFiles.map((f) => `// ${path.relative(REPO_ROOT, f)}\n${readFileSync(f, "utf8")}`).join("\n"),
  );
  const lockBuf = new Uint8Array(readFileSync(path.join(REPO_ROOT, "bun.lock")));
  const pngPath = existsSync(path.join(VERIFY_DIR, "e2e.png"))
    ? path.join(VERIFY_DIR, "e2e.png")
    : path.join(REPO_ROOT, "public/icons/icon-512.png");
  const pngBuf = new Uint8Array(readFileSync(pngPath));
  const jpegSample = loadSampleJpeg(customJpegPath, pngPath);

  const shortUrl = new TextEncoder().encode(
    "https://sonicdrop.example/share?id=9f8e7d6c5b4a&mode=offline&token=K8M2P9Q4R7",
  );
  const shortSnippet = new TextEncoder().encode(
    "声传 SonicDrop 测试：验证码 482910，会议室 B3-402，链接 https://meet.example.com/room/offline-sync-2026，请确认文档已同步并检查离线模式状态。Please verify SHA-256 checksum before saving.",
  );

  const items = [
    { id: "txt_short_url", label: ".txt Short URL (77 B)", bytes: shortUrl, short: true, kind: "text" },
    { id: "txt_short_zh", label: ".txt Short ZH+EN Snippet (~220 B)", bytes: shortSnippet, short: true, kind: "text" },
    { id: "txt_article", label: ".txt Long ZH+EN Article (~40 KB)", bytes: buildLongArticle(40_960), short: false, kind: "text" },
    { id: "md_docs", label: ".md Docs (README+CONTRACTS)", bytes: docsBuf, short: false, kind: "markdown" },
    { id: "ts_source", label: `.ts Source (${coreFiles.length} core files)`, bytes: tsBuf, short: false, kind: "code" },
    { id: "json_api", label: ".json Unique API (~200 KB)", bytes: buildUniqueJson(204_800), short: false, kind: "json" },
    { id: "csv_table", label: ".csv Tabular Data (1200 rows)", bytes: buildCsvSpreadsheet(1200), short: false, kind: "csv" },
    { id: "svg_vector", label: ".svg Vector Diagram (450 nodes)", bytes: buildVectorSvg(450), short: false, kind: "svg" },
    { id: "bun_lock", label: "Lockfile (bun.lock)", bytes: lockBuf, short: false, kind: "lock" },
    { id: "wasm_bin", label: ".wasm Binary (raptorq_bg.wasm)", bytes: new Uint8Array(readFileSync(path.join(REPO_ROOT, "node_modules/raptorq/raptorq_bg.wasm"))), short: false, kind: "wasm" },
    { id: "png_ui", label: `.png Real Image (${path.relative(REPO_ROOT, pngPath)})`, bytes: pngBuf, short: false, kind: "png" },
    { id: "webp_img", label: ".webp Compressed Container (~32 KB)", bytes: buildWebpFixture(32_768), short: false, kind: "webp" },
    { id: "gif_img", label: ".gif Raster Container (~24 KB)", bytes: buildGifFixture(24_576), short: false, kind: "gif" },
    { id: "pdf_doc", label: ".pdf Flate Stream (~48 KB)", bytes: buildPdfFixture(48_000), short: false, kind: "pdf" },
    { id: "docx_zip", label: ".docx OpenXML ZIP Archive", bytes: buildDocxLikeZip(), short: false, kind: "office" },
    { id: "mp4_media", label: ".mp4 High-Entropy Media (~128 KB)", bytes: buildMp4LikeBinary(131_072), short: false, kind: "video" },
  ];
  if (jpegSample) {
    items.push({
      id: "jpg_photo",
      label: `.jpg ${jpegSample.label}`,
      bytes: jpegSample.bytes,
      short: false,
      kind: "jpeg",
    });
  }
  return items;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function measureCodec(item, codec, runs = 3) {
  const expectedHash = sha256(item.bytes);
  const warmComp = await codec.compress(item.bytes);
  const warmDec = await codec.decompress(warmComp);
  const verified = warmDec.byteLength === item.bytes.byteLength && sha256(warmDec) === expectedHash;

  const compTimes = [];
  const decompTimes = [];
  let compOut = warmComp;

  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    compOut = await codec.compress(item.bytes);
    compTimes.push(performance.now() - t0);

    const t1 = performance.now();
    const dec = await codec.decompress(compOut);
    decompTimes.push(performance.now() - t1);
    if (dec.byteLength !== item.bytes.byteLength) {
      throw new Error(`Length mismatch in ${codec.id} on ${item.id}`);
    }
  }

  const compMs = median(compTimes);
  const decompMs = median(decompTimes);
  const rawBytes = item.bytes.byteLength;
  const compBytes = compOut.byteLength;
  const ratioPct = (compBytes / rawBytes) * 100;
  const e2eOpt8s = compMs / 1000 + compBytes / 8000 + decompMs / 1000;
  const e2eOpt11s = compMs / 1000 + compBytes / 11200 + decompMs / 1000;
  const e2eUltraS = item.short ? compMs / 1000 + compBytes / 5.68 + decompMs / 1000 : null;

  return {
    corpus: item.id,
    kind: item.kind,
    codec: codec.id,
    rawBytes,
    compBytes,
    ratioPct: Number(ratioPct.toFixed(2)),
    compMs: Number(compMs.toFixed(2)),
    decompMs: Number(decompMs.toFixed(2)),
    sha256Match: verified,
    e2eOpt8s: Number(e2eOpt8s.toFixed(3)),
    e2eOpt11s: Number(e2eOpt11s.toFixed(3)),
    e2eUltraS: e2eUltraS !== null ? Number(e2eUltraS.toFixed(2)) : null,
  };
}

async function main() {
  const jpegFlagIndex = process.argv.indexOf("--jpeg");
  const customJpegPath = jpegFlagIndex >= 0 ? process.argv[jpegFlagIndex + 1] : undefined;

  const brotli = await brotliPromise;
  const corpus = loadCorpus(customJpegPath);

  console.log("=== SonicDrop 2.0 Common-Formats Lossless Compression Benchmark ===");
  console.log("Codecs: fflate (deflate L6/L9), brotli-wasm (Q6/Q9), jpegxl/jpeg (e3/e5 bit-exact)");
  console.log(`\n--- Corpus (${corpus.length} real-world format fixtures) ---`);
  for (const item of corpus) {
    console.log(
      `  ${item.id.padEnd(15)} ${String(item.bytes.byteLength).padStart(9)} B  (${(item.bytes.byteLength / 1024).toFixed(1).padStart(7)} KB)  ${item.label}`,
    );
  }

  const codecs = [
    { id: "raw (none)", compress: (b) => b, decompress: (b) => b },
    { id: "fflate-L6", compress: (b) => deflateSync(b, { level: 6 }), decompress: (b) => inflateSync(b) },
    { id: "fflate-L9", compress: (b) => deflateSync(b, { level: 9 }), decompress: (b) => inflateSync(b) },
    {
      id: "brotli-Q6",
      compress: (b) => brotli.compress(b, { quality: 6 }),
      decompress: (b) => brotli.decompress(b),
    },
    {
      id: "brotli-Q9",
      compress: (b) => brotli.compress(b, { quality: 9 }),
      decompress: (b) => brotli.decompress(b),
    },
  ];

  const rows = [];
  for (const item of corpus) {
    console.log(`\n--- ${item.id}: ${item.label} (${item.bytes.byteLength} B) ---`);
    console.log(
      `${"Codec".padEnd(13)} | ${"Comp B".padStart(9)} | ${"Ratio".padStart(7)} | ${"Comp ms".padStart(9)} | ${"Dec ms".padStart(8)} | ${"SHA256".padStart(6)} | ${"E2E@8K".padStart(8)} | ${"E2E@11K".padStart(8)}${item.short ? " | E2E@5.68" : ""}`,
    );
    for (const codec of codecs) {
      const r = await measureCodec(item, codec, 3);
      rows.push(r);
      console.log(
        `${r.codec.padEnd(13)} | ${String(r.compBytes).padStart(9)} | ${(r.ratioPct.toFixed(1) + "%").padStart(7)} | ${r.compMs.toFixed(1).padStart(9)} | ${r.decompMs.toFixed(1).padStart(8)} | ${String(r.sha256Match).padStart(6)} | ${(r.e2eOpt8s.toFixed(2) + "s").padStart(8)} | ${(r.e2eOpt11s.toFixed(2) + "s").padStart(8)}${r.e2eUltraS !== null ? ` | ${(r.e2eUltraS.toFixed(1) + "s").padStart(8)}` : ""}`,
      );
    }
  }

  const imageResults = [];
  const jpgItem = corpus.find((c) => c.id === "jpg_photo");
  if (jpgItem) {
    console.log("\n=== Bit-Exact Lossless JPEG Recompression (jpegxl/jpeg) ===");
    const jxlJpeg = await import("jpegxl/jpeg");
    await jxlJpeg.prepare();
    const origHash = sha256(jpgItem.bytes);
    try {
      for (const effort of [3, 5]) {
        const t0 = performance.now();
        const encRes = await jxlJpeg.recompress(jpgItem.bytes, { effort });
        const compMs = performance.now() - t0;

        const t1 = performance.now();
        const decRes = await jxlJpeg.restore(encRes.bytes);
        const decompMs = performance.now() - t1;

        const sha256Match =
          decRes.bytes.byteLength === jpgItem.bytes.byteLength && sha256(decRes.bytes) === origHash;
        if (!sha256Match) {
          throw new Error(`jpegxl-e${effort} failed bit-exact SHA-256 verification`);
        }
        const ratioPct = (encRes.bytes.byteLength / jpgItem.bytes.byteLength) * 100;
        const e2eOpt8s = compMs / 1000 + encRes.bytes.byteLength / 8000 + decompMs / 1000;
        const e2eOpt11s = compMs / 1000 + encRes.bytes.byteLength / 11200 + decompMs / 1000;
        const rec = {
          corpus: "jpg_photo",
          codec: `jpegxl-e${effort}`,
          rawBytes: jpgItem.bytes.byteLength,
          compBytes: encRes.bytes.byteLength,
          ratioPct: Number(ratioPct.toFixed(2)),
          compMs: Number(compMs.toFixed(1)),
          decompMs: Number(decompMs.toFixed(1)),
          sha256Match,
          e2eOpt8s: Number(e2eOpt8s.toFixed(2)),
          e2eOpt11s: Number(e2eOpt11s.toFixed(2)),
        };
        imageResults.push(rec);
        console.log(
          `  jpegxl-e${effort} on jpg_photo (${jpgItem.bytes.byteLength} B): -> ${encRes.bytes.byteLength} B (${ratioPct.toFixed(1)}%) | comp=${compMs.toFixed(1)}ms, restore=${decompMs.toFixed(1)}ms | BIT-EXACT SHA256=${sha256Match} | E2E@8K=${e2eOpt8s.toFixed(2)}s, E2E@11K=${e2eOpt11s.toFixed(2)}s`,
        );
      }
    } finally {
      await jxlJpeg.close();
    }
  }

  mkdirSync(VERIFY_DIR, { recursive: true });
  const outPath = path.join(VERIFY_DIR, "bench-compression.json");
  writeFileSync(
    outPath,
    `${JSON.stringify({ generatedAt: new Date().toISOString(), rows, imageResults }, null, 2)}\n`,
  );
  console.log(`\nSaved JSON results to ${path.relative(REPO_ROOT, outPath)}`);
}

await main();
