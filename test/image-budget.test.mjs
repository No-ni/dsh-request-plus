import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { imageBudgetOps, installImageBudgetDefaults } from "../lib/image-budget.js";
async function eventually(check) { for (let index = 0; index < 200; index++) { try { return await check(); } catch (error) { if (index === 199) throw error; } await delay(5); } }
async function fixture(t, initial = { a: { requestImageBudgetCount: 20 } }) {
  const root = await mkdtemp(join(tmpdir(), "request-plus-custom-pi-")), configPath = join(root, "settings"), file = configPath + ".image-budget-backup.json";
  const listeners = new Map(), owners = [], user = { providers: structuredClone(initial) };
  const state = { rootFiber: { state: 2 }, ns: "custom-pi", revision: 1, config: {}, available: true, identity: true, fail: undefined, attempts: [] };
  const emit = () => { for (const callback of listeners.values()) callback(); };
  const row = () => ({ ns: state.ns, user: structuredClone(user), value: structuredClone(user), revision: state.revision });
  const entry = () => ({ options: { id: state.ns, config: user }, fiber: { runtime: {
    name: state.identity ? "llm-pi-ai" : "another-plugin", Config: { dict: { providers: { type: "dict", meta: { volatile: true } } } },
  } } });
  const settings = { describe: () => [row()], async mutate(ns, ops, revision) {
    state.attempts.push({ ns, ops: structuredClone(ops), revision }); await state.fail?.(ns, ops);
    if (revision !== state.revision) throw Object.assign(new Error("revision conflict"), { code: "SETTINGS_CONFLICT" });
    for (const op of ops) { const profile = user.providers[op.path[1]], name = op.path.at(-1); if (op.op === "unset") delete profile[name]; else profile[name] = op.value; }
    state.revision++; emit();
  } };
  const routes = () => Object.keys(user.providers).map(provider => ({ provider, settingsNs: state.ns, settingsPath: ["providers", provider] }));
  const services = { settings, profileContext: { dir: root }, llm: { listConfigurableProviders: routes }, configEditor: { entries: () => [entry()] } };
  function install() {
    const disposers = [], keys = []; let stopped = false;
    const ctx = { [Symbol.for("cordis.root")]: { fiber: state.rootFiber },
      get: name => state.available ? services[name] : undefined, inject(_keys, callback) { callback(ctx); },
      on(event, callback) { const key = Symbol(event); keys.push(key); listeners.set(key, callback); },
      effect(callback) { const stop = callback(); if (stop) disposers.push(stop); },
      async stop() { if (stopped) return; stopped = true; for (const key of keys) listeners.delete(key); for (const stop of disposers.reverse()) await stop(); } };
    installImageBudgetDefaults(ctx, { ready: Promise.resolve(true), configPath: () => configPath, readConfig: () => state.config }); owners.push(ctx); return ctx;
  }
  t.after(async () => { state.fail = undefined; state.available = true; state.identity = true; for (const owner of owners.reverse()) await owner.stop(); await rm(root, { recursive: true, force: true }); });
  return { state, user, row, entry, routes, file, install, update(change) { change(); state.revision++; emit(); }, read: async () => JSON.parse(await readFile(file)) };
}
test("custom PI namespaces require the loaded dict schema and produce the same six fields as the legacy namespace", async t => {
  const h = await fixture(t), route = h.routes()[0], row = h.row(), entry = h.entry();
  const ops = imageBudgetOps({}, row, route, entry); assert.equal(ops.length, 6);
  const legacy = imageBudgetOps({}, { ...row, ns: "llm-pi-ai" }, { ...route, settingsNs: "llm-pi-ai" });
  assert.deepEqual(ops, legacy);
  for (const fake of [{ ...entry, options: { ...entry.options, id: "other" } }, { ...entry, fiber: { runtime: { ...entry.fiber.runtime, name: "another-plugin" } } },
    { ...entry, fiber: { runtime: { ...entry.fiber.runtime, Config: { dict: { providers: { type: "dict" } } } } } }]) assert.deepEqual(imageBudgetOps({}, row, route, fake), []);
  assert.deepEqual(imageBudgetOps({}, row, { ...route, provider: "other" }, entry), []);
});
test("custom namespace write, budget changes and last-owner restore preserve authored and manually changed values", async t => {
  const h = await fixture(t, { a: { requestImageBudgetCount: 20 }, b: {} }), owner = h.install();
  await eventually(() => assert.equal(h.user.providers.b.requestImageBudgetCount, 15));
  await eventually(async () => assert.equal((await h.read()).entries.length, 2));
  h.update(() => { h.state.config = { maxRequestImages: 18 }; }); await eventually(() => assert.equal(h.user.providers.a.requestImageBudgetCount, 18));
  h.user.providers.b.maxRequestImages = 27; h.state.revision++;
  await owner.stop(); assert.equal(h.user.providers.a.requestImageBudgetCount, 20); assert.equal(h.user.providers.b.maxRequestImages, 27);
  assert.equal(h.user.providers.a.requestImageMaxBytes, undefined); assert.equal(h.user.providers.b.requestImageBudgetCount, undefined);
});
test("custom namespace backups survive cold shutdown and restore after a fresh owner starts", async t => {
  const h = await fixture(t), first = h.install(); await eventually(() => assert.equal(h.user.providers.a.requestImageBudgetCount, 15));
  h.state.available = false; await first.stop(); h.state.available = true;
  assert.equal((await h.read()).entries[0].ns, "custom-pi");
  const second = h.install(); await eventually(async () => assert.equal((await h.read()).claims.length, 1));
  await second.stop(); assert.deepEqual(h.user.providers.a, { requestImageBudgetCount: 20 });
});

test("root closing preserves all six image budget baselines with readable Settings and a later stop restores them", async t => {
  const original = { requestImageMaxBytes: 102400, requestImagePixelBudget: 400000, maxRequestImageBytes: 1048576,
    maxRequestImages: 9, imageOffloadCountQuantum: 8, requestImageBudgetCount: 20 };
  for (const closing of [4, 5]) {
    const h = await fixture(t, { a: original }), first = h.install();
    await eventually(() => assert.equal(h.user.providers.a.requestImageBudgetCount, 15));
    const attempts = h.state.attempts.length; h.state.rootFiber.state = closing; await first.stop();
    await eventually(async () => assert.equal((await h.read()).claims.length, 0));
    assert.equal(h.state.attempts.length, attempts); assert.equal(h.user.providers.a.requestImageBudgetCount, 15);
    assert.equal((await h.read()).entries[0].fields.find(field => field.name === "requestImageBudgetCount").previous, 20);
    h.state.rootFiber.state = 2; const next = h.install();
    await eventually(async () => assert.equal((await h.read()).claims.length, 1));
    await next.stop(); assert.deepEqual(h.user.providers.a, original);
  }
});
test("custom namespace deletion and re-addition use a new baseline and unavailable identity preserves restoration evidence", async t => {
  const h = await fixture(t), owner = h.install(); await eventually(() => assert.equal(h.user.providers.a.requestImageBudgetCount, 15));
  h.update(() => { delete h.user.providers.a; }); await eventually(async () => assert.equal((await h.read()).entries.length, 0));
  h.update(() => { h.user.providers.a = { requestImageBudgetCount: 4 }; }); await eventually(() => assert.equal(h.user.providers.a.requestImageBudgetCount, 15));
  h.state.identity = false; await owner.stop(); assert.equal((await h.read()).entries.length, 1); assert.equal(h.user.providers.a.requestImageBudgetCount, 15);
  h.state.identity = true; const second = h.install(); await eventually(async () => assert.equal((await h.read()).claims.length, 1));
  await second.stop(); assert.deepEqual(h.user.providers.a, { requestImageBudgetCount: 4 });
});
test("a custom PI conflict retries a fresh revision and an unrelated failing route does not starve later routes", async t => {
  const h = await fixture(t, { a: {}, b: {} }); let conflict = true;
  h.state.fail = async (_ns, ops) => { if (ops[0].path[1] === "a") { if (conflict) { conflict = false; h.state.revision++; throw Object.assign(new Error("conflict"), { code: "SETTINGS_CONFLICT" }); } throw new Error("isolated write failure"); } };
  h.install(); await eventually(() => assert.equal(h.user.providers.b.requestImageBudgetCount, 15));
  const attempts = h.state.attempts.filter(attempt => attempt.ops[0].path[1] === "a"); assert.ok(attempts.length >= 2); assert.ok(attempts[1].revision > attempts[0].revision);
  h.state.fail = undefined; h.update(() => {}); await eventually(() => assert.equal(h.user.providers.a.requestImageBudgetCount, 15));
});
