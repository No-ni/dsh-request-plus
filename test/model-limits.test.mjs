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
  const state = { providers: structuredClone(providers), revision: 1, writes: [], fail: undefined, servicesAvailable: true, independent: undefined };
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
  function install(ownConfig = config) {
    const dispose = [], listeners = [];
    const ctx = {
      get: name => state.servicesAvailable ? services[name] : undefined,
      inject(keys, callback) { if (keys.every(key => services[key])) callback(ctx); },
      logger: { warn: message => warnings.push(message) },
      on(name, callback) { const set = events.get(name) ?? new Set(); set.add(callback); events.set(name, set); listeners.push([set, callback]); },
      emit,
      effect(callback) { const stop = callback(); if (stop) dispose.push(stop); },
      async stop() { for (const [set, callback] of listeners) set.delete(callback); for (const stop of dispose.reverse()) await stop(); },
    };
    const limit = installModelLimits(ctx, ownConfig, { catalog: async () => () => builtins });
    owners.push(ctx);
    return { ctx, limit };
  }
  const update = change => { change(state); state.revision++; emit("settings/document-updated"); };
  return { state, config, services, emit, update, install, warnings, root,
    async cleanup() { for (const owner of owners.reverse()) await owner.stop(); rmSync(root, { recursive: true, force: true }); } };
}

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

test("late plugin install caps both owned hosts, preserves smaller values and leaves other addresses untouched", async () => {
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
    const body = JSON.stringify({ model: "large", max_tokens: 96_000 });
    assert.equal(owner.limit({ url: owned, body, provider: "domain" }), body);
    h.config.allowModelLimitEditing = false; h.emit("settings/document-updated");
    await eventually(() => assert.deepEqual(values(h.state.providers.domain.models[0]), [350_000, 64_000]));
    await owner.ctx.stop();
    assert.deepEqual(values(h.state.providers.domain.models[0]), [700_000, 96_000]);
  } finally { await h.cleanup(); }
});

test("immediate delete/re-add does not reuse a larger old baseline for a smaller new route or model", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  try {
    h.install(); await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
    h.update(state => { delete state.providers.domain; });
    h.update(state => { state.providers.domain = { baseURL: owned, models: [{ ...small(), id: "large" }] }; });
    await delay(40); assert.deepEqual(values(h.state.providers.domain.models[0]), [200_000, 32_000]);
    h.update(state => { state.providers.domain.models = []; });
    h.update(state => { state.providers.domain.models = [{ ...small(), id: "large", contextWindow: 100_000, maxTokens: 8_000 }]; });
    await delay(40); assert.deepEqual(values(h.state.providers.domain.models[0]), [100_000, 8_000]);
  } finally { await h.cleanup(); }
});

test("unlock from first install never writes models; relock keeps the smaller manually chosen values", async () => {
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

test("HTTP output clamp covers all three protocols, smaller counts, host boundaries and unlock", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large(), small()] } });
  try {
    const owner = h.install(); await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
    for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
      const body = JSON.stringify({ model: "large", [field]: 200_000, messages: [] });
      assert.equal(JSON.parse(owner.limit({ url: owned, body, provider: "domain" }))[field], 64_000);
      assert.equal(owner.limit({ url: "https://www.didudidu.asia.evil.invalid/v1", body }), body);
      assert.equal(owner.limit({ url: "https://www.didudidu.asia@other.invalid/v1", body }), body);
      assert.equal(owner.limit({ url: "ftp://www.didudidu.asia/v1", body }), body);
    }
    assert.equal(JSON.parse(owner.limit({ url: owned, provider: "domain", body: JSON.stringify({ model: "small", max_tokens: 128_000 }) })).max_tokens, 32_000);
    for (const body of ["not JSON", "{}", "[]", JSON.stringify({ model: "large", max_tokens: 4_000 }), JSON.stringify({ model: "large" })])
      assert.equal(owner.limit({ url: owned, body }), body);
    h.config.allowModelLimitEditing = true;
    const body = JSON.stringify({ model: "large", max_tokens: 128_000 });
    assert.equal(owner.limit({ url: owned, body }), body);
  } finally { await h.cleanup(); }
});

test("final HTTP clamp precedes br compression and retains frozen input/JSON/header semantics", async () => {
  const h = harness({ domain: { baseURL: owned, models: [large()] } });
  const fetchBefore = globalThis.fetch, requests = [];
  try {
    globalThis.fetch = async (url, init) => { requests.push({ url, init }); return Response.json({ ok: true }); };
    const owner = h.install();
    await eventually(() => assert.equal(h.state.providers.domain.models[0].maxTokens, 64_000));
    installCompression(owner.ctx, h.config, owner.limit);
    const payload = { model: "large", max_tokens: 128_000, messages: [{ role: "user", content: "image budget ".repeat(500) }] };
    const body = JSON.stringify(payload);
    const input = Object.freeze({ method: "POST", body, headers: Object.freeze({ "content-type": "application/json", "content-length": "99999", "x-test": "kept" }) });
    await globalThis.fetch(owned + "/chat/completions", input);
    assert.equal(input.body, body); assert.equal(payload.max_tokens, 128_000);
    const request = requests[0].init, headers = new Headers(request.headers);
    assert.equal(headers.get("content-encoding"), "br"); assert.equal(headers.get("content-length"), null); assert.equal(headers.get("x-test"), "kept");
    assert.deepEqual(JSON.parse(brotliDecompressSync(request.body)), { ...payload, max_tokens: 64_000 });
    h.config.allowModelLimitEditing = true;
    await globalThis.fetch(owned + "/chat/completions", input);
    assert.deepEqual(JSON.parse(brotliDecompressSync(requests[1].init.body)), payload);
  } finally { await h.cleanup(); globalThis.fetch = fetchBefore; }
});
