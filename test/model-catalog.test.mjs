import test from "node:test";
import assert from "node:assert/strict";
import { createCatalogReader } from "../lib/model-catalog.js";

test("features share one successful catalog load and provider failures remain distinguishable", async () => {
  let calls = 0;
  const loader = async () => { calls++; return provider => { if (provider === "bad") throw new Error("provider unavailable"); return [{ id: "a" }]; }; };
  const warnings = [], models = createCatalogReader(loader, error => warnings.push(error.message)), cache = createCatalogReader(loader);
  await Promise.all([models.load(), cache.load(), models.load()]);
  assert.equal(calls, 1); assert.deepEqual(models.models("good"), { available: true, models: [{ id: "a" }] });
  assert.deepEqual(models.models("bad"), { available: false, models: [] }); assert.deepEqual(warnings, ["provider unavailable"]);
  assert.deepEqual(cache.models("good"), models.models("good"));
});

test("a failed load is shared while pending and can be retried after it settles", async () => {
  let calls = 0;
  const loader = async () => { if (++calls === 1) throw new Error("not ready"); return () => []; };
  const first = createCatalogReader(loader), second = createCatalogReader(loader);
  assert.deepEqual(await Promise.all([first.load(), second.load()]), [false, false]); assert.equal(calls, 1);
  assert.deepEqual(first.models("a"), { available: false, models: [] });
  assert.deepEqual(await Promise.all([first.load(), second.load()]), [true, true]); assert.equal(calls, 2);
  assert.deepEqual(first.models("a"), { available: true, models: [] });
});
