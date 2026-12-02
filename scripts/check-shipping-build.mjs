#!/usr/bin/env bun
/**
 * Guard: the shipping bundle must not contain the E2E/debug hook.
 *
 * Every other artefact gate inspects `dist` as built with VITE_E2E=1 (the
 * browser suite needs `window.__sonicdrop`). That means nothing would notice if
 * the hook ever became unconditional. This build is deliberately made *without*
 * the flag and then scanned, so the promise "users never get the debug surface"
 * is verified rather than assumed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DIST = path.join(ROOT, "dist");
const MARKER = "__sonicdrop";

function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const env = { ...process.env };
delete env.VITE_E2E;

try {
  execFileSync("bun", ["run", "build"], { cwd: ROOT, env, stdio: "pipe" });
} catch (error) {
  console.error("SHIPPING BUILD FAILED");
  console.error(String(error.stdout ?? ""));
  console.error(String(error.stderr ?? ""));
  process.exit(1);
}

const offenders = [];
for (const file of walk(path.join(DIST, "assets"))) {
  if (!/\.(js|mjs)$/i.test(file)) continue;
  if (readFileSync(file, "utf8").includes(MARKER)) offenders.push(path.relative(ROOT, file));
}

if (offenders.length > 0) {
  console.error(`SHIPPING BUILD LEAKS DEBUG HOOK in ${offenders.join(", ")}`);
  process.exit(1);
}

console.log("SHIPPING BUILD CLEAN: no window.__sonicdrop in a default build.");
