/* eslint-disable no-undef -- plain fixture metadata loaded by the Bun harness */
/**
 * Fixtures for `bun scripts/mutation-check.mjs --self-test`.
 *
 * Each fixture is a tiny standalone project:
 *   src/calc.mjs   — the code under mutation
 *   check.mjs      — a plain `bun` test script (no Vitest, no network)
 *
 * The weak fixture only proves the module loads; the breaking mutant must SURVIVE.
 * The strong fixture exercises behaviour; the same mutant must be KILLED.
 * A whitespace-only control mutant must survive in both, proving the harness does
 * not report spurious kills.
 */
import { fileURLToPath } from "node:url";

const fixtureRoot = (name) => fileURLToPath(new URL(`./${name}/`, import.meta.url));

export const SELF_TEST_FIXTURES = [
  {
    name: "weak",
    root: fixtureRoot("weak"),
    check: "check.mjs",
    mutants: [
      {
        id: "weak-add-subtracted",
        file: "src/calc.mjs",
        find: "return a + b;",
        replace: "return a - b;",
        tests: ["check.mjs"],
        description: "add() subtracts instead of adding (weak tests must not notice)",
      },
    ],
  },
  {
    name: "strong",
    root: fixtureRoot("strong"),
    check: "check.mjs",
    mutants: [
      {
        id: "strong-add-subtracted",
        file: "src/calc.mjs",
        find: "return a + b;",
        replace: "return a - b;",
        tests: ["check.mjs"],
        description: "add() subtracts instead of adding (strong tests must notice)",
      },
    ],
  },
];

export const SELF_TEST_CONTROL = {
  id: "control-whitespace",
  file: "src/calc.mjs",
  tests: ["check.mjs"],
  description: "no-op: append whitespace to src/calc.mjs",
  kind: "control",
};
