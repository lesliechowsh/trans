/* eslint-disable no-undef -- plain Bun fixture scripts run outside tsconfig */
// Weak fixture: asserts only that the module loads. It deliberately does NOT
// exercise `add`, so the breaking mutant must be reported as SURVIVED.
import assert from "node:assert/strict";
import { add } from "./src/calc.mjs";

assert.ok(typeof add === "function", "add should be a function");
console.log("weak fixture passed (module loads; add() is not exercised)");
