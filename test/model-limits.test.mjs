import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MODEL_LIMITS, installModelLimits, modelEntries, modelLimitsUnlocked, modelProfile } from "../lib/model-limits.js";
import { installCompression } from "../lib/compression.js";
import { brotliDecompressSync } from "node:zlib";

const owned = "https://www.didudidu.asia/v1";
const large = () => ({ id: "large", contextWindow: 1_000_000, maxTokens: 128_000, name: "Large", input: ["text", "image"] });
const small = () => ({ id: "small", contextWindow: 200_000, maxTokens: 32_000 });
const values = model => [model.contextWindow, model.maxTokens];
async function eventually(check) {
  for (let count = 0; count < 200; count++) {
    try { check(); return; } catch (error) { if (count === 199) throw error; }
    await delay(5);
  }
}
function harness(providers = {}, builtins = [], root = mkdtempSync(join(tmpdir(), "request-plus-model-test-"))) {
  const events = new Map(), owners = [], warnings = [];
  const state = { rootFiber: { state: 2 }, providers: structuredClone(providers), revision: 1, writes: [], fail: undefined, servicesAvailable: true, independent: undefined };
  const config = { allowModelLimitEditing: false };
  const emit = event => { for (const callback of [...events.get(event) ?? []]) callback(); };
  const row = () => state.independent
    ? { ns: "independent", user: structuredClone(state.independent), value: { defaultContextWindow: 1_000_000, defaultMaxTokens: 128_000, ...structuredClone(state.independent) }, revision: state.revision }
    : { ns: "llm-pi-ai", user: { providers: structuredClone(state.providers) },
      value: { providers: Object.fromEntries(Object.entries(state.providers).map(([id, profile]) => [id,
        { defaultContextWindow: 1_000_000, defaultMaxTokens: 128_000, ...structuredClone(profile) }])) }, revision: state.revision };
  const settings = {
    describe: () => [row()],
    async mutate(ns, ops, revision) {
      if (state.fail) await state.fail(ns, ops);
      if (revision !== state.revision) throw Object.assign(new Error("revision conflict"), { code: "SETTINGS_CONFLICT" });
      const user = state.independent ?? { providers: state.providers };
      for (const op of ops) {
        let node = user;
        for (const part of op.path.slice(0, -1)) node = node[part] ??= {};
        if (op.op === "unset") delete node[op.path.at(-1)]; else node[op.path.at(-1)] = structuredClone(op.value);
      }
      state.revision++; state.writes.push(structuredClone(ops)); emit("settings/document-updated");
    },
  };
  const llm = { listConfigurableProviders: () => state.independent
    ? [{ provider: state.independent.provider, settingsNs: "independent", settingsPath: [] }]
    : Object.keys(state.providers).map(provider => ({ provider, settingsNs: "llm-pi-ai", settingsPath: ["providers", provider] })) };
  const entry = () => ({ options: { id: "independent", config: state.independent }, fiber: { runtime: {
    name: "llm-pi-ai-provider", Config: { dict: { provider: { type: "string", meta: { required: true } },
      ...Object.fromEntries(["requestImageMaxBytes", "requestImagePixelBudget", "maxRequestImageBytes", "requestImageBudgetCount"]
        .map(field => [field, { type: "number", meta: { volatile: true } }])) } },
  } } });
  const services = { profileContext: { dir: root }, settings, llm, configEditor: { entries: () => state.independent ? [entry()] : [] } };
  function install(ownConfig = config, options = {}) {
    const dispose = [], listeners = [];
    const ctx = {
      [Symbol.for("cordis.root")]: { fiber: state.rootFiber },
      get: name => state.servicesAvailable ? services[name] : undefined,
      inject(keys, callback) { if (keys.every(key => services[key])) callback(ctx); },
      logger: { warn: message => warnings.push(message) },
      on(name, callback) { const set = events.get(name) ?? new Set(); set.add(callback); events.set(name, set); listeners.push([set, callback]); },
      emit,
      effect(callback) { const stop = callback(); if (stop) dispose.push(stop); },
      async stop() { for (const [set, callback] of listeners) set.delete(callback); for (const stop of dispose.splice(0).reverse()) await stop(); },
    };
    installModelLimits(ctx, ownConfig, { catalog: options.catalog ?? (async () => () => builtins) });
    owners.push(ctx);
    return { ctx };
  }
  const update = change => { change(state); state.revision++; emit("settings/document-updated"); };
  return { state, config, services, emit, update, install, warnings, root,
    async cleanup() { for (const owner of owners.reverse()) await owner.stop(); rmSync(root, { recursive: true, force: true }); } };
}

test("a waiting Settings write preserves another route's committed model configuration", async () => {
  const h = harness({ first: { baseURL: owned, models: [large()] }, second: { baseURL: owned, models: [small()] } });
  let release;
  try {
    h.install();
    await eventually(() => assert.deepEqual(values(h.state.providers.second.models[0]), [200_000, 32_000]));
    const gate = new Promise(resolve => { release = resolve; }); let blocked = false;
    h.state.fail = async (_ns, ops) => { if (!blocked && ops.some(op => op.path[1] === "first")) { blocked = true; await gate; } };
    h.update(state => { state.providers.first.models[0].maxTokens = 90_000; });
    await eventually(() => assert.equal(blocked, true));
    assert.deepEqual(values(h.state.providers.second.models[0]), [200_000, 32_000]);
    release(); h.state.fail = undefined;
    await eventually(() => assert.equal(h.state.providers.first.models[0].maxTokens, 64_000));
    assert.deepEqual(values(h.state.providers.second.models[0]), [200_000, 32_000]);
  } finally { release?.(); h.state.fail = undefined; await h.cleanup(); }
});

test("a failed route retains its committed output setting while later routes commit", async () => {
  const h = harness({ first: { baseURL: owned, models: [{ ...small(), contextWindow: 900_000 }] } });
  try {
    h.install(); await eventually(() => assert.equal(h.state.providers.first.models[0].contextWindow, 350_000));
    h.state.fail = async (_ns, ops) => { if (ops.some(op => op.path[1] === "first")) throw new Error("isolated route failure"); };
    h.update(state => {
      state.providers.first.models[0].contextWindow = 900_000;
      state.providers.later = { baseURL: owned, models: [{ ...large(), id: "later", maxTokens: 8_000 }] };
    });
    await eventually(() => assert.equal(h.state.providers.later.models[0].contextWindow, 350_000));
    assert.equal(h.state.providers.first.models[0].maxTokens, 32_000);
    assert.equal(h.state.providers.later.models[0].maxTokens, 8_000);
  } finally { h.state.fail = undefined; await h.cleanup(); }
});

test("catalog failure keeps inherited model settings and cold backups and still restores original values", async () => {
  const h = harness({ domain: { baseURL: owned, modelOverrides: { small: { contextWindow: 190_000, maxTokens: 24_000 } } } }, [small()]);
  try {
    const first = h.install();
    const file = join(h.root, ".request-plus/settings.model-limits-backup.json");
    await eventually(() => assert.equal(JSON.parse(readFileSync(file)).entries.length, 1));
    await eventually(() => assert.equal(h.state.providers.domain.modelOverrides.small.maxTokens, 24_000));
    h.state.servicesAvailable = false; await first.ctx.stop(); h.state.servicesAvailable = true;
    const second = h.install(h.config, { catalog: async () => { throw new Error("catalog unavailable"); } });
    await eventually(() => assert.ok(h.warnings.some(message => message.includes("catalog unavailable"))));
    assert.deepEqual(values(h.state.providers.domain.modelOverrides.small), [190_000, 24_000]);
    for (const event of ["settings/document-updated", "llm/models-updated", "llm/adapters-updated"]) h.emit(event);
    await delay(20); assert.equal(JSON.parse(readFileSync(file)).entries.length, 1);
    await second.ctx.stop(); assert.deepEqual(values(h.state.providers.domain.modelOverrides.small), [190_000, 24_000]);
  } finally { await h.cleanup(); }
});

test("an unavailable catalog is retried and a provider read failure never proves model deletion", async () => {
  const h = harness({ domain: { baseURL: owned, modelOverrides: { large: { contextWindow: 900_000, maxTokens: 96_000 } } },
    broken: { baseURL: owned, modelOverrides: { large: { contextWindow: 800_000, maxTokens: 80_000 } } } }, [large()]);
  try {
    const first = h.install(); await eventually(() => assert.equal(h.state.providers.broken.modelOverrides.large.maxTokens, 64_000));
    h.state.servicesAvailable = false; await first.ctx.stop(); h.state.servicesAvailable = true;
    let available = false, calls = 0;
    const second = h.install(h.config, { catalog: async () => { calls++; if (!available) throw new Error("not ready");
      return provider => { if (provider === "broken") throw new Error("provider catalog failed"); return [large()]; }; } });
    await eventually(() => assert.ok(calls > 0));
    available = true; h.update(state => { state.providers.healthy = { baseURL: owned, models: [large()] }; });
    await eventually(() => assert.ok(calls >= 2));
    await eventually(() => assert.equal(h.state.providers.healthy.models[0].maxTokens, 64_000));
    const file = join(h.root, ".request-plus/settings.model-limits-backup.json");
    assert.ok(JSON.parse(readFileSync(file)).entries.some(entry => entry.provider === "domain" && entry.fields.maxTokens.previous === 96_000));
    assert.ok(JSON.parse(readFileSync(file)).entries.some(entry => entry.provider === "broken" && entry.fields.maxTokens.previous === 80_000));
    await second.ctx.stop(); assert.deepEqual(values(h.state.providers.domain.modelOverrides.large), [900_000, 96_000]);
    assert.deepEqual(values(h.state.providers.broken.modelOverrides.large), [800_000, 80_000]);
  } finally { await h.cleanup(); }
});

test("limits resolve independently, preserve smaller capacities and reject unsafe model shapes", () => {
  assert.deepEqual(MODEL_LIMITS, { contextWindow: 350_000, maxTokens: 64_000 });
  assert.equal(modelLimitsUnlocked({}), false);
  assert.equal(modelLimitsUnlocked({ allowModelLimitEditing: "true" }), false);
  assert.equal(modelLimitsUnlocked({ allowModelLimitEditing: true }), true);
  const entries = modelEntries({ models: [large(), small(), { id: "fallback" }], defaultContextWindow: 100_000, defaultMaxTokens: 8_000 });
  assert.deepEqual(entries.map(entry => values(entry.values)), [[1_000_000, 128_000], [200_000, 32_000], [100_000, 8_000]]);
  for (const profile of [{ __jsExpr: "bad" }, { models: { __jsExpr: "bad" } }, { models: [large(), large()] },
    { models: [{ ...large(), contextWindow: 0 }] }, { models: [large()], modelOverrides: { large: {} } }]) assert.deepEqual(modelEntries(profile), []);
  const inherited = modelEntries({ models: [], modelOverrides: { large: { maxTokens: 16_000 } } }, [large()]);
  assert.deepEqual(values(inherited[0].values), [1_000_000, 16_000]);
});

test("late plugin install caps large outputs on both owned hosts and preserves smaller model capacities", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large(), small()] },
    ip: { baseURL: "http://154.219.111.56:8080/v1", models: [{ ...large(), contextWindow: 128_000 }] },
    external: { baseURL: "https://other.invalid/v1", models: [large()] } });
  try {
    h.install();
    await eventually(() => assert.deepEqual(values(h.state.providers.ip.models[0]), [128_000, 64_000]));
    assert.deepEqual(values(h.state.providers.domain.models[0]), [350_000, 64_000]);
    assert.deepEqual(values(h.state.providers.domain.models[1]), [200_000, 32_000]);
    assert.deepEqual(h.state.providers.external.models[0], large());
    assert.equal(h.state.providers.domain.models[0].name, "Large");
    assert.deepEqual(h.state.providers.domain.models[0].input, ["text", "image"]);
    assert.equal(h.warnings.length, 0);
  } finally { await h.cleanup(); }
});

test("outputs at or below 64K, including a 20K-window model, require no configuration writes", async () => {
  const models = [small(), { id: "tiny", contextWindow: 20_000, maxTokens: 4_000 },
    { id: "equal", contextWindow: 100_000, maxTokens: 64_000 }];
  const h = harness({ domain: { baseURL: owned, models } });
  try {
    h.install();
    const path = join(h.root, ".request-plus/settings.model-limits-backup.json");
    await eventually(() => assert.equal(JSON.parse(readFileSync(path)).entries.length, models.length));
    assert.deepEqual(h.state.providers.domain.models, models);
    assert.equal(h.state.writes.length, 0);
  } finally { await h.cleanup(); }
});

test("smaller manual output survives the enabled cap, relock and stop; later larger output is capped", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  try {
    const owner = h.install();
    await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
    const path = join(h.root, ".request-plus/settings.model-limits-backup.json");
    h.update(state => { state.providers.domain.models[0].maxTokens = 32_000; });
    await eventually(() => assert.equal(JSON.parse(readFileSync(path)).entries[0].fields.maxTokens.previous, 32_000));
    const writes = h.state.writes.length;
    h.config.allowModelLimitEditing = true; h.emit("settings/document-updated");
    h.config.allowModelLimitEditing = false; h.emit("settings/document-updated");
    h.emit("llm/models-updated"); await delay(30);
    assert.equal(h.state.providers.domain.models[0].maxTokens, 32_000);
    assert.equal(h.state.writes.length, writes);
    h.update(state => { state.providers.domain.models[0].maxTokens = 96_000; });
    await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
    await owner.ctx.stop();
    assert.equal(h.state.providers.domain.models[0].maxTokens, 32_000);
  } finally { await h.cleanup(); }
});

test("plugin first, route/model add, reorder, refresh, delete/re-add and endpoint change all reconcile", async () => {
  const h = harness();
  try {
    h.install(); await delay(30);
    h.update(state => { state.providers.late = { baseURL: owned, models: [large()] }; });
    await eventually(() => assert.deepEqual(values(h.state.providers.late.models[0]), [350_000, 64_000]));
    h.update(state => { state.providers.late.models.unshift(small()); });
    h.emit("llm/models-updated");
    await eventually(() => assert.deepEqual(values(h.state.providers.late.models[1]), [350_000, 64_000]));
    h.update(state => { state.providers.late.models[1] = large(); state.providers.late.models.push({ ...large(), id: "new" }); });
    await eventually(() => assert.deepEqual(values(h.state.providers.late.models[2]), [350_000, 64_000]));
    h.update(state => { state.providers.late.models.pop(); }); await delay(30);
    h.update(state => { state.providers.late.models.push({ ...small(), id: "new" }); });
    await delay(30); assert.deepEqual(values(h.state.providers.late.models[2]), [200_000, 32_000]);
    h.update(state => { delete state.providers.late; }); await delay(30);
    h.update(state => { state.providers.late = { baseURL: owned, models: [small()] }; });
    await delay(30); assert.deepEqual(values(h.state.providers.late.models[0]), [200_000, 32_000]);
    h.update(state => { state.providers.late.baseURL = "https://other.invalid/v1"; }); await delay(30);
    assert.deepEqual(values(h.state.providers.late.models[0]), [200_000, 32_000]);
    h.update(state => { state.providers.late = { baseURL: owned, models: [large()] }; });
    await eventually(() => assert.deepEqual(values(h.state.providers.late.models[0]), [350_000, 64_000]));
    h.update(state => { state.providers.late.baseURL = "https://other.invalid/v1"; });
    await eventually(() => assert.deepEqual(values(h.state.providers.late.models[0]), [1_000_000, 128_000]));
  } finally { await h.cleanup(); }
});

test("lock reasserts edits/unsets; unlock preserves both manual parameters and relock clamps their new baseline", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  try {
    const owner = h.install();
    await eventually(() => assert.deepEqual(values(h.state.providers.domain.models[0]), [350_000, 64_000]));
    h.update(state => { state.providers.domain.models[0].contextWindow = 800_000; state.providers.domain.models[0].maxTokens = 100_000; });
    await eventually(() => assert.deepEqual(values(h.state.providers.domain.models[0]), [350_000, 64_000]));
    h.update(state => { delete state.providers.domain.models[0].contextWindow; });
    await eventually(() => assert.equal(h.state.providers.domain.models[0].contextWindow, 350_000));
    h.config.allowModelLimitEditing = true; h.emit("settings/document-updated"); await delay(30);
    assert.deepEqual(values(h.state.providers.domain.models[0]), [350_000, 64_000]);
    h.update(state => { state.providers.domain.models[0].contextWindow = 700_000; state.providers.domain.models[0].maxTokens = 96_000; });
    await delay(40); assert.deepEqual(values(h.state.providers.domain.models[0]), [700_000, 96_000]);
    h.config.allowModelLimitEditing = false; h.emit("settings/document-updated");
    await eventually(() => assert.deepEqual(values(h.state.providers.domain.models[0]), [350_000, 64_000]));
    await owner.ctx.stop();
    assert.deepEqual(values(h.state.providers.domain.models[0]), [700_000, 96_000]);
  } finally { await h.cleanup(); }
});

test("immediate delete/re-add preserves smaller outputs and saves the new route or model baseline", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  try {
    const owner = h.install(); await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
    h.update(state => { delete state.providers.domain; });
    h.update(state => { state.providers.domain = { baseURL: owned, models: [{ ...small(), id: "large" }] }; });
    await delay(40); assert.deepEqual(values(h.state.providers.domain.models[0]), [200_000, 32_000]);
    h.update(state => { state.providers.domain.models = []; });
    h.update(state => { state.providers.domain.models = [{ ...small(), id: "large", contextWindow: 100_000, maxTokens: 8_000 }]; });
    await delay(40); assert.deepEqual(values(h.state.providers.domain.models[0]), [100_000, 8_000]);
    await owner.ctx.stop(); assert.deepEqual(values(h.state.providers.domain.models[0]), [100_000, 8_000]);
  } finally { await h.cleanup(); }
});

test("unlock from first install never writes models; relock preserves smaller manual output", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  try {
    h.config.allowModelLimitEditing = true; h.install(); await delay(30);
    assert.deepEqual(h.state.providers.domain.models[0], large()); assert.equal(h.state.writes.length, 0);
    h.update(state => { state.providers.domain.models[0] = small(); });
    h.config.allowModelLimitEditing = false; h.emit("settings/document-updated"); await delay(30);
    assert.deepEqual(values(h.state.providers.domain.models[0]), [200_000, 32_000]);
  } finally { await h.cleanup(); }
});

test("cold restart recovers original capacities, reasserts the lock and restores originals on last disposal", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  try {
    const first = h.install();
    await eventually(() => assert.deepEqual(values(h.state.providers.domain.models[0]), [350_000, 64_000]));
    h.state.servicesAvailable = false; await first.ctx.stop(); h.state.servicesAvailable = true;
    h.state.providers.domain.models[0].contextWindow = 900_000;
    const second = h.install();
    await eventually(() => assert.equal(h.state.providers.domain.models[0].contextWindow, 350_000));
    await second.ctx.stop(); assert.deepEqual(values(h.state.providers.domain.models[0]), [1_000_000, 128_000]);
  } finally { await h.cleanup(); }
});

test("unlocked restart retains both edits and overlapping owners obey the newest lock state", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  try {
    const older = h.install(); await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
    const unlocked = { allowModelLimitEditing: true }, newer = h.install(unlocked); await delay(40);
    h.update(state => { state.providers.domain.models[0].contextWindow = 800_000; state.providers.domain.models[0].maxTokens = 100_000; });
    await delay(40); assert.deepEqual(values(h.state.providers.domain.models[0]), [800_000, 100_000]);
    await older.ctx.stop(); assert.deepEqual(values(h.state.providers.domain.models[0]), [800_000, 100_000]);
    await newer.ctx.stop(); assert.deepEqual(values(h.state.providers.domain.models[0]), [800_000, 100_000]);
    const after = h.install(unlocked); await delay(30);
    assert.deepEqual(values(h.state.providers.domain.models[0]), [800_000, 100_000]);
    unlocked.allowModelLimitEditing = false; h.emit("settings/document-updated");
    await eventually(() => assert.deepEqual(values(h.state.providers.domain.models[0]), [350_000, 64_000]));
    await after.ctx.stop(); assert.deepEqual(values(h.state.providers.domain.models[0]), [800_000, 100_000]);
  } finally { await h.cleanup(); }
});

test("inherited catalog models and absent fields are restored without recreating deleted models", async () => {
  const h = harness({ builtin: { baseURL: owned, modelOverrides: { small: { maxTokens: 8_000, name: "Custom" } } } }, [large(), small()]);
  try {
    const owner = h.install();
    await eventually(() => assert.equal(h.state.providers.builtin.modelOverrides.large?.maxTokens, 64_000));
    assert.equal(h.state.providers.builtin.modelOverrides.large.contextWindow, 350_000);
    assert.equal(h.state.providers.builtin.modelOverrides.small.maxTokens, 8_000);
    await owner.ctx.stop();
    assert.equal(h.state.providers.builtin.modelOverrides.large.contextWindow, undefined);
    assert.equal(h.state.providers.builtin.modelOverrides.large.maxTokens, undefined);
    assert.equal(h.state.providers.builtin.modelOverrides.small.name, "Custom");
    assert.equal(h.state.providers.builtin.modelOverrides.small.maxTokens, 8_000);
  } finally { await h.cleanup(); }
});

test("disposing the latest unlocked owner immediately hands the lock back to the older owner", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  try {
    const older = h.install(); await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
    const newer = h.install({ allowModelLimitEditing: true }); await delay(30);
    h.update(state => { state.providers.domain.models[0].contextWindow = 800_000; state.providers.domain.models[0].maxTokens = 96_000; });
    await delay(30); assert.deepEqual(values(h.state.providers.domain.models[0]), [800_000, 96_000]);
    await newer.ctx.stop(); await eventually(() => assert.deepEqual(values(h.state.providers.domain.models[0]), [350_000, 64_000]));
    await older.ctx.stop(); assert.deepEqual(values(h.state.providers.domain.models[0]), [800_000, 96_000]);
  } finally { await h.cleanup(); }
});

test("independent PI rows require the real provider/schema identity and support restore", async () => {
  const h = harness(); h.state.independent = { provider: "custom", baseURL: owned, models: [large()] };
  try {
    const owner = h.install(); await eventually(() => assert.equal(h.state.independent.models[0].contextWindow, 350_000));
    await owner.ctx.stop(); assert.deepEqual(h.state.independent.models[0], large());
    assert.equal(modelProfile({ ns: "fake", user: {}, value: {} }, { settingsNs: "fake", settingsPath: [], provider: "custom" },
      { options: { id: "fake", config: { provider: "custom" } }, fiber: { runtime: { name: "unrelated" } } }), undefined);
  } finally { await h.cleanup(); }
});

test("revision conflicts retry fresh snapshots and a failing route does not starve later routes", async () => {
  const h = harness({ bad: { baseURL: owned, models: [large()] }, good: { baseURL: owned, models: [large()] } });
  let failures = 0;
  h.state.fail = async (_ns, ops) => {
    if (ops[0].path[1] === "bad") throw new Error("route cannot be saved");
    if (failures++ < 2) { h.state.revision++; throw Object.assign(new Error("conflict"), { code: "SETTINGS_CONFLICT" }); }
  };
  try {
    h.install(); await eventually(() => assert.equal(h.state.providers.good.models[0].contextWindow, 350_000));
    assert.equal(h.state.providers.bad.models[0].contextWindow, 1_000_000);
    assert.ok(h.warnings.some(message => message.includes("route cannot be saved")));
    h.state.fail = undefined; h.emit("settings/document-updated");
    await eventually(() => assert.equal(h.state.providers.bad.models[0].contextWindow, 350_000));
  } finally { h.state.fail = undefined; await h.cleanup(); }
});

test("corrupt backup is quarantined and in-flight disposal waits before restoring", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let started = false;
  h.state.fail = async () => { started = true; await blocked; };
  try {
    const owner = h.install(); await eventually(() => assert.equal(started, true));
    const stopping = owner.ctx.stop(); release(); await stopping;
    assert.deepEqual(values(h.state.providers.domain.models[0]), [1_000_000, 128_000]);
    h.state.fail = undefined;
    writeFileSync(join(h.root, ".request-plus/settings.model-limits-backup.json"), "{bad json");
    const again = h.install(); await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
    const backup = JSON.parse(readFileSync(join(h.root, ".request-plus/settings.model-limits-backup.json"), "utf8"));
    assert.equal(backup.entries[0].fields.contextWindow.base, 1_000_000);
    await again.ctx.stop(); assert.deepEqual(values(h.state.providers.domain.models[0]), [1_000_000, 128_000]);
  } finally { release(); await h.cleanup(); }
});

test("compression preserves native output fields and frozen input after the model setting is locked", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  const fetchBefore = globalThis.fetch, requests = [];
  try {
    globalThis.fetch = async (url, init) => { requests.push({ url, init }); return Response.json({ ok: true }); };
    const owner = h.install();
    await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
    installCompression(owner.ctx, h.config);
    const payload = { model: "large", max_tokens: 128_000, messages: [{ role: "user", content: "image budget ".repeat(500) }] };
    const body = JSON.stringify(payload);
    const input = Object.freeze({ method: "POST", body, headers: Object.freeze({ "content-type": "application/json", "content-length": "99999", "x-test": "kept" }) });
    await globalThis.fetch(owned + "/chat/completions", input);
    assert.equal(input.body, body); assert.equal(payload.max_tokens, 128_000);
    const request = requests[0].init, headers = new Headers(request.headers);
    assert.equal(headers.get("content-encoding"), "br"); assert.equal(headers.get("content-length"), null); assert.equal(headers.get("x-test"), "kept");
    assert.equal(brotliDecompressSync(request.body).toString(), body);
    h.config.allowModelLimitEditing = true;
    await globalThis.fetch(owned + "/chat/completions", input);
    assert.deepEqual(JSON.parse(brotliDecompressSync(requests[1].init.body)), payload);
  } finally { await h.cleanup(); globalThis.fetch = fetchBefore; }
});


test("a pending catalog and same-tick relock leave request output fields entirely to DSH", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  let release; const catalog = new Promise(resolve => { release = resolve; });
  const fetchBefore = globalThis.fetch, requests = [];
  try {
    globalThis.fetch = async (_url, init) => { requests.push(init); return Response.json({ ok: true }); };
    const owner = h.install(h.config, { catalog: () => catalog }); installCompression(owner.ctx, h.config);
    const body = JSON.stringify({ model: "large", max_tokens: 96_000, max_completion_tokens: 128_000,
      max_output_tokens: 100_000, messages: [{ role: "user", content: "native output setting ".repeat(500) }] }, null, 2);
    const input = Object.freeze({ method: "POST", body, headers: Object.freeze({ "content-type": "application/json" }) });
    await fetch(owned + "/chat/completions", input);
    h.config.allowModelLimitEditing = true; h.emit("settings/document-updated");
    h.config.allowModelLimitEditing = false; h.emit("settings/document-updated");
    await fetch(owned + "/chat/completions", input);
    for (const request of requests) assert.equal(brotliDecompressSync(request.body).toString(), body);
    release(() => []); await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
  } finally { release(() => []); await h.cleanup(); globalThis.fetch = fetchBefore; }
});

test("legacy smaller applied limits retain their original baseline without being raised to 64K", async () => {
  const h = harness({ domain: { baseURL: owned, models: [small()] } });
  try {
    const first = h.install();
    const path = join(h.root, ".request-plus/settings.model-limits-backup.json");
    await eventually(() => assert.equal(JSON.parse(readFileSync(path)).entries.length, 1));
    h.state.servicesAvailable = false; await first.ctx.stop(); h.state.servicesAvailable = true;
    const state = JSON.parse(readFileSync(path));
    state.entries[0].fields.maxTokens.applied = 32_000; state.entries[0].fields.maxTokens.written = false;
    writeFileSync(path, JSON.stringify(state)); h.state.providers.domain.models[0].maxTokens = 32_000;
    const next = h.install();
    await eventually(() => assert.equal(JSON.parse(readFileSync(path)).claims.length, 1));
    assert.equal(h.state.providers.domain.models[0].maxTokens, 32_000);
    await next.ctx.stop(); assert.deepEqual(h.state.providers.domain.models[0], small());
  } finally { await h.cleanup(); }
});

test("root closing keeps model baselines without restoring through readable Settings; a later stop restores them", async () => {
  for (const closing of [4, 5]) {
    const h = harness({ domain: { baseURL: owned, models: [large()] } });
    try {
      const first = h.install(); await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
      const writes = h.state.writes.length; h.state.rootFiber.state = closing; await first.ctx.stop();
      const path = join(h.root, ".request-plus/settings.model-limits-backup.json");
      await eventually(() => assert.equal(JSON.parse(readFileSync(path)).claims.length, 0));
      assert.equal(h.state.writes.length, writes);
      assert.deepEqual(values(h.state.providers.domain.models[0]), [350_000, 64_000]);
      assert.equal(JSON.parse(readFileSync(path)).entries[0].fields.maxTokens.previous, 128_000);
      h.state.rootFiber.state = 2; const next = h.install();
      await eventually(() => assert.equal(JSON.parse(readFileSync(path)).claims.length, 1));
      await next.ctx.stop(); assert.deepEqual(h.state.providers.domain.models[0], large());
    } finally { h.state.rootFiber.state = 2; await h.cleanup(); }
  }
});
