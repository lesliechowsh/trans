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
      // Exclude declaration files and pure-type contract files; all core logic
      // files stay strictly gated.
      exclude: [
        "src/core/**/*.d.ts",
        "src/core/protocol/types.ts",
      ],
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
