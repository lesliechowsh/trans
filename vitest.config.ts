import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/unit/**/*.test.ts", "tests/unit/**/*.test.tsx"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      provider: "istanbul",
      reporter: ["text", "json-summary", "html"],
      include: ["src/core/**/*.ts"],
      // `constants.ts` is almost entirely `export const` derived values plus
      // invariant throws that are *unreachable by design* (they exist to crash
      // on a bad edit). Counting those as uncovered branches and then lowering
      // the branch bar for the whole repository would be worse than excluding
      // the file: its own assertions are the real guard.
      exclude: ["src/core/**/*.d.ts", "src/core/modem/constants.ts"],
      thresholds: {
        // perFile matters more than the global average: a brand-new, completely
        // untested module used to slip through because the aggregate stayed
        // above the bar. A whole module with zero coverage must fail.
        perFile: true,
        lines: 90,
        statements: 90,
        functions: 90,
        branches: 85,
      },
    },
  },
});
