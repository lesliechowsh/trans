import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  BundleLimitError,
  MAX_BUNDLE_EXTRACTED_BYTES,
  MAX_BUNDLE_FILES,
  bundleFiles,
  inferMimeFromName,
  safeFileName,
  unbundleFiles,
} from "../../../src/core/pipeline/bundle";

describe("pipeline/bundle", () => {
  it("sanitizes path traversal, drive prefixes, control chars, and long names", () => {
    expect(safeFileName("../../etc/passwd")).toBe("etc/passwd");
    expect(safeFileName("..\\..\\Windows\\System32\\cmd.exe")).toBe("Windows/System32/cmd.exe");
    expect(safeFileName("/leading/slash/file.txt")).toBe("leading/slash/file.txt");
    expect(safeFileName("C:\\Users\\alice\\notes.md")).toBe("Users/alice/notes.md");
    expect(safeFileName("bad\u0000name\u0007\u001f\u007f.txt")).toBe("badname.txt");
    expect(safeFileName('weird<>:"|?*file.txt')).toBe("weirdfile.txt");
    expect(safeFileName("../../../")).toBe("file");
    expect(safeFileName("..././/..")).toBe("file");
    expect(safeFileName("   ")).toBe("file");
    expect(safeFileName("docs/sub/report.pdf")).toBe("docs/sub/report.pdf");

    // Long filename with extension preserves extension within 255 chars.
    const longWithExt = `${"a".repeat(280)}.json`;
    const safeLongExt = safeFileName(longWithExt);
    expect(safeLongExt.length).toBe(255);
    expect(safeLongExt.endsWith(".json")).toBe(true);

    // Long filename without short extension truncates cleanly to 255 chars.
    const longNoExt = "b".repeat(300);
    expect(safeFileName(longNoExt).length).toBe(255);
  });

  it("infers common MIME types from extensions", () => {
    expect(inferMimeFromName("readme.MD")).toBe("text/markdown");
    expect(inferMimeFromName("dir/photo.jpg")).toBe("image/jpeg");
    expect(inferMimeFromName("data.json")).toBe("application/json");
    expect(inferMimeFromName("unknown.xyz")).toBeUndefined();
    expect(inferMimeFromName(".gitignore")).toBeUndefined();
    expect(inferMimeFromName("trailingdot.")).toBeUndefined();
    expect(inferMimeFromName("noext")).toBeUndefined();
  });

  it("bundles and unbundles multiple files with deduplication and MIME preservation", () => {
    const textBytes = new TextEncoder().encode("Hello SonicDrop bundle!\n".repeat(20));
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const binBytes = new Uint8Array([10, 20, 30]);

    const zip = bundleFiles([
      { name: "notes.txt", data: textBytes, mime: "text/plain" },
      { name: "NOTES.txt", data: new Uint8Array([99]), mime: "text/plain" },
      { name: "Notes.txt", data: new Uint8Array([100]), mime: "text/plain" },
      { name: "notes", data: binBytes },
      { name: "notes", data: new Uint8Array([40, 50]) },
      { name: "images/pic.png", data: pngBytes, mime: "image/png" },
    ]);

    const extracted = unbundleFiles(zip);
    expect(extracted).toHaveLength(6);
    expect(extracted.map((f) => f.name)).toEqual([
      "notes.txt",
      "NOTES-2.txt",
      "Notes-3.txt",
      "notes",
      "notes-2",
      "images/pic.png",
    ]);
    expect(extracted[0]!.data).toEqual(textBytes);
    expect(extracted[0]!.mime).toBe("text/plain");
    expect(extracted[3]!.mime).toBeUndefined();
    expect(extracted[5]!.data).toEqual(pngBytes);
    expect(extracted[5]!.mime).toBe("image/png");
  });

  it("sanitizes malicious ZIP path traversal entries and skips empty directories", () => {
    const maliciousZip = zipSync({
      "dir/": new Uint8Array(0),
      "../../evil.txt": new TextEncoder().encode("pwn"),
      "/etc/evil.txt": new TextEncoder().encode("pwn2"),
      "a\u0000b.json": new TextEncoder().encode('{"ok":true}'),
    });

    const extracted = unbundleFiles(maliciousZip);
    expect(extracted).toHaveLength(3);
    expect(extracted.map((e) => e.name)).toEqual(["evil.txt", "etc/evil.txt", "ab.json"]);
    for (const entry of extracted) {
      expect(entry.name.startsWith("/")).toBe(false);
      expect(entry.name.includes("..")).toBe(false);
    }
  });

  it("enforces file count, size cap, and ZIP bomb limits", () => {
    expect(MAX_BUNDLE_EXTRACTED_BYTES).toBe(16 * 1024 * 1024);
    expect(MAX_BUNDLE_FILES).toBe(1000);

    expect(() => bundleFiles([])).toThrow(RangeError);

    const tooMany = Array.from({ length: MAX_BUNDLE_FILES + 1 }, (_, i) => ({
      name: `f${i}.txt`,
      data: new Uint8Array(0),
    }));
    expect(() => bundleFiles(tooMany)).toThrow(BundleLimitError);

    // ZIP bomb: 256 KiB of zeros compressed to a tiny archive.
    const bombZip = zipSync({ "zero.bin": [new Uint8Array(256 * 1024), { level: 9 }] });
    expect(bombZip.length).toBeLessThan(2048);
    expect(() => unbundleFiles(bombZip, { maxTotalBytes: 4096 })).toThrow(BundleLimitError);

    // File count cap on extract.
    const threeFiles = bundleFiles([
      { name: "a.txt", data: new Uint8Array([1]) },
      { name: "b.txt", data: new Uint8Array([2]) },
      { name: "c.txt", data: new Uint8Array([3]) },
    ]);
    expect(() => unbundleFiles(threeFiles, { maxFiles: 2 })).toThrow(BundleLimitError);

    // Invalid option bounds.
    expect(() => unbundleFiles(threeFiles, { maxTotalBytes: -1 })).toThrow(RangeError);
    expect(() => unbundleFiles(threeFiles, { maxFiles: 0 })).toThrow(RangeError);
  });
});
