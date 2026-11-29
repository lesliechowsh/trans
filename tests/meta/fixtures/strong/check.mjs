/* eslint-disable no-undef -- plain Bun fixture scripts run outside tsconfig */
// Strong fixture: exercises the behaviour a good test suite would protect.
// The breaking mutant must be reported as KILLED.
import assert from "node:assert/strict";
import { add, clamp } from "./src/calc.mjs";

assert.equal(add(2, 3), 5);
assert.equal(add(-4, 4), 0);
assert.equal(add(0, 0), 0);
assert.equal(clamp(12, 0, 10), 10);
assert.equal(clamp(-2, 0, 10), 0);
assert.equal(clamp(7, 0, 10), 7);
console.log("strong fixture passed (add and clamp are exercised)");
