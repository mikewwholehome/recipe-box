// Run with: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCommand } from "../web/voice.js";

const type = (s) => parseCommand(s)?.type ?? null;

test("recognizes scrolling commands", () => {
  assert.equal(type("scroll down"), "down");
  assert.equal(type("Down."), "down");
  assert.equal(type("scroll up"), "up");
  assert.equal(type("page up"), "up");
  assert.equal(parseCommand("scroll down a little").amount, 0.3);
  assert.equal(type("go to the top"), "top");
  assert.equal(type("go back to the top"), "top");
  assert.equal(type("bottom"), "bottom");
});

test("recognizes step commands", () => {
  assert.equal(type("next step"), "next");
  assert.equal(type("next"), "next");
  assert.equal(type("go back"), "previous");
  assert.deepEqual(parseCommand("step three"), { type: "step", n: 3 });
  assert.deepEqual(parseCommand("go to step 12"), { type: "step", n: 12 });
  assert.equal(type("repeat"), "current");
});

test("recognizes sections and stop", () => {
  assert.equal(type("ingredients"), "section");
  assert.equal(parseCommand("show me the instructions").target, "instructions");
  assert.equal(type("stop listening"), "stop");
});

test("ignores conversation", () => {
  assert.equal(type("hey can you pass me the salt please"), null);
  assert.equal(type("I think we should add a bit more garlic to this"), null);
  assert.equal(type(""), null);
});
