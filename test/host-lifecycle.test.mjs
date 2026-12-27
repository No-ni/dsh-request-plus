import test from "node:test";
import assert from "node:assert/strict";
import { disposeHostContexts } from "../scripts/host-lifecycle.mjs";

test("a stuck final host disposal reports its deadline and still disposes the remaining contexts", async () => {
  let disposed = false;
  const messages = [], contexts = [
    { fiber: { dispose: async () => { disposed = true; } } },
    { fiber: { dispose: () => new Promise(() => {}) } },
  ];
  await assert.rejects(disposeHostContexts(contexts, { timeoutMs: 15, log: message => messages.push(message) }), error => {
    assert.match(error.message, /dispose host context 1 timed out after 15 ms/);
    assert.equal(error.errors.length, 1);
    return true;
  });
  assert.equal(disposed, true); assert.deepEqual(contexts, []);
  assert.ok(messages.some(message => message.startsWith("  FAIL dispose host context 1")));
});

test("host disposal preserves a rejected cleanup error and continues with other contexts", async () => {
  const disposed = [], failure = new Error("fixture cleanup failed");
  await assert.rejects(disposeHostContexts([
    { fiber: { dispose: async () => { disposed.push("remaining"); } } },
    { fiber: { dispose: async () => { throw failure; } } },
  ], { timeoutMs: 100, log() {} }), error => {
    assert.equal(error.errors[0], failure); return true;
  });
  assert.deepEqual(disposed, ["remaining"]);
});
