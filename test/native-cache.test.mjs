import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { installNativeCache, nativeCacheFields } from "../lib/native-cache.js";
import { withBackupLock } from "../lib/backup-store.js";

const owned = "https://www.didudidu.asia/v1";
const model = id => ({ id, compat: { supportsStrictMode: false } });
const channel = (extra = {}) => ({ api: "openai-completions", baseURL: owned, models: [model("a")], ...extra });
async function eventually(check) {
  for (let n = 0; n < 200; n++) {
    try { check(); return; } catch (error) { if (n === 199) throw error; }
    await delay(5);
  }
}
function harness(providers = {}, builtins = []) {
  const root = mkdtempSync(join(tmpdir(), "request-plus-cache-test-"));
  const events = new Map(), owners = [], warnings = [];
  const state = { rootFiber: { state: 2 }, providers: structuredClone(providers), revision: 1, writes: [], available: true, independent: undefined, fail: undefined };
  const emit = name => { for (const callback of [...events.get(name) ?? []]) callback(); };
  const row = () => state.independent
    ? { ns: "independent", user: structuredClone(state.independent), value: structuredClone(state.independent), revision: state.revision }
    : { ns: "custom-pi", user: { providers: structuredClone(state.providers) }, value: { providers: structuredClone(state.providers) }, revision: state.revision };
  const runtime = { name: "llm-pi-ai", Config: { dict: { providers: { type: "dict", meta: { volatile: true } } } } };
  const entry = () => state.independent ? { options: { id: "independent", config: state.independent }, fiber: { runtime: {
    name: "llm-pi-ai-provider", Config: { dict: { provider: { type: "string", meta: { required: true } },
      ...Object.fromEntries(["requestImageMaxBytes", "requestImagePixelBudget", "maxRequestImageBytes", "requestImageBudgetCount"]
        .map(field => [field, { type: "number", meta: { volatile: true } }])) } },
  } } } : { options: { id: "custom-pi", config: { providers: state.providers } }, fiber: { runtime } };
  const services = { profileContext: { dir: root }, configEditor: { entries: () => [entry()] },
    settings: { describe: () => [row()], async mutate(ns, ops, revision) {
      if (state.fail) await state.fail(ns, ops);
      if (revision !== state.revision) throw Object.assign(new Error("revision conflict"), { code: "SETTINGS_CONFLICT" });
      const target = state.independent ?? { providers: state.providers };
      for (const op of ops) {
        let node = target; for (const part of op.path.slice(0, -1)) node = node[part] ??= {};
        if (op.op === "unset") delete node[op.path.at(-1)]; else node[op.path.at(-1)] = structuredClone(op.value);
      }
      state.writes.push(structuredClone(ops)); state.revision++; emit("settings/document-updated");
    } },
    llm: { listConfigurableProviders: () => state.independent
      ? [{ provider: state.independent.provider, settingsNs: "independent", settingsPath: [] }]
      : Object.keys(state.providers).map(provider => ({ provider, settingsNs: "custom-pi", settingsPath: ["providers", provider] })) },
  };
  const install = (options = {}) => {
    const stops = [], listeners = [];
    const ctx = { [Symbol.for("cordis.root")]: { fiber: state.rootFiber }, get: name => state.available ? services[name] : undefined,
      inject(keys, callback) { if (keys.every(key => services[key])) return callback(ctx); },
      on(name, callback) { const set = events.get(name) ?? new Set(); set.add(callback); events.set(name, set); listeners.push([set, callback]); },
      effect(callback) { const stop = callback(); if (stop) stops.push(stop); }, emit,
      logger: { warn: message => warnings.push(message) },
      async stop() { for (const [set, callback] of listeners) set.delete(callback); for (const stop of stops.splice(0).reverse()) await stop(); },
    };
    installNativeCache(ctx, { catalog: options.catalog ?? (async () => () => builtins) }); owners.push(ctx); return ctx;
  };
  return { root, state, services, warnings, events, install, emit,
    update(change) { change(state); state.revision++; emit("settings/document-updated"); },
    async cleanup() { for (const owner of owners.reverse()) await owner.stop(); rmSync(root, { recursive: true, force: true }); } };
}

test("native fields use channel defaults and explicit overrides without creating model entries", () => {
  assert.deepEqual(nativeCacheFields(channel({ cacheRetention: "none", models: [model("a"), {
    id: "b", compat: { promptCacheKeyMode: "disabled", supportsStrictMode: true },
  }] })), [
    { source: "profile", field: "promptCacheKeyMode", value: "enabled" },
    { source: "profile", field: "cacheRetention", value: "short" },
    { source: "models", id: "b", field: "promptCacheKeyMode", value: "enabled" },
  ]);
  for (const bad of [{ __jsExpr: "x" }, channel({ compat: [] }), channel({ models: {} }), channel({ models: [model("a"), model("a")] }),
    channel({ modelOverrides: { a: {} } }), channel({ api: "anthropic-messages" })]) assert.equal(nativeCacheFields(bad), undefined);
  const builtins = [{ id: "a", api: "openai-responses" }, { id: "b", api: "anthropic-messages" }];
  assert.deepEqual(nativeCacheFields({ modelOverrides: { a: { compat: { promptCacheKeyMode: "disabled" } } } }, builtins), [
    { source: "profile", field: "promptCacheKeyMode", value: "enabled" },
    { source: "modelOverrides", id: "a", field: "promptCacheKeyMode", value: "enabled" },
  ]);
});

test("a pending catalog leaves configuration alone until the Settings writer can persist native switches", async () => {
  const builtins = [{ id: "native", api: "openai-completions" }];
  const h = harness({ inherited: { baseURL: owned, compat: { promptCacheKeyMode: "disabled" },
    modelOverrides: { native: { compat: { promptCacheKeyMode: "disabled" } } } } }, builtins);
  let release, entered = false; const pending = new Promise(resolve => { release = resolve; });
  try {
    const before = structuredClone(h.state.providers);
    const ctx = h.install({ catalog: () => { entered = true; return pending; } });
    await eventually(() => assert.equal(entered, true));
    assert.equal(h.events.has("internal/config"), false);
    assert.deepEqual(h.state.providers, before); assert.equal(h.state.writes.length, 0);
    release(() => builtins);
    await eventually(() => assert.equal(h.state.providers.inherited.compat.promptCacheKeyMode, "enabled"));
    assert.equal(h.state.providers.inherited.modelOverrides.native.compat.promptCacheKeyMode, "enabled");
    await ctx.stop(); assert.equal(h.state.providers.inherited.compat.promptCacheKeyMode, "disabled");
  } finally { release(() => builtins); await h.cleanup(); }
});

test("catalog or provider failure preserves configuration without a synchronous alternate loader", async () => {
  const builtins = [{ id: "native", api: "openai-responses" }];
  for (const catalog of [async () => { throw new Error("catalog unavailable"); },
    async () => () => { throw new Error("catalog unavailable"); }]) {
    const h = harness({ inherited: { baseURL: owned, compat: { promptCacheKeyMode: "disabled" } } }, builtins);
    try {
      const before = structuredClone(h.state.providers);
      h.install({ catalog });
      await eventually(() => assert.ok(h.warnings.some(message => message.includes("catalog unavailable"))));
      assert.deepEqual(h.state.providers, before); assert.equal(h.state.writes.length, 0);
      assert.equal(h.events.has("internal/config"), false);
    } finally { await h.cleanup(); }
  }
});

test("late plugin installation enables both owned hosts, fixes none and preserves long and unrelated fields", async () => {
  const h = harness({ a: channel({ cacheRetention: "none", compat: { supportsStore: false } }),
    b: channel({ api: "openai-responses", baseURL: "http://154.219.111.56:8080/v1", cacheRetention: "long" }),
    other: channel({ baseURL: "https://other.invalid/v1" }),
    similar: channel({ baseURL: "https://www.didudidu.asia.evil.invalid/v1" }) });
  try {
    h.install(); await eventually(() => assert.equal(h.state.providers.b.compat?.promptCacheKeyMode, "enabled"));
    assert.equal(h.state.providers.a.cacheRetention, "short"); assert.equal(h.state.providers.a.compat.supportsStore, false);
    assert.equal(h.state.providers.b.cacheRetention, "long");
    assert.equal(h.state.providers.other.compat, undefined); assert.equal(h.state.providers.similar.compat, undefined);
    assert.deepEqual(h.state.providers.a.models, [model("a")]); assert.equal(h.warnings.length, 0);
    const count = h.state.writes.length; h.emit("llm/adapters-updated"); await delay(40); assert.equal(h.state.writes.length, count);
  } finally { await h.cleanup(); }
});

test("plugin first enables late channels, added and reordered models and refreshed explicit overrides", async () => {
  const h = harness();
  try {
    h.install(); await delay(20);
    h.update(state => { state.providers.late = channel(); });
    await eventually(() => assert.equal(h.state.providers.late.compat?.promptCacheKeyMode, "enabled"));
    h.update(state => { state.providers.late.models.unshift({ id: "new", compat: { promptCacheKeyMode: "disabled", supportsStore: false } }); });
    await eventually(() => assert.equal(h.state.providers.late.models[0].compat.promptCacheKeyMode, "enabled"));
    h.update(state => { state.providers.late.models.reverse(); }); h.emit("llm/models-updated");
    assert.equal(h.state.providers.late.models[1].compat.promptCacheKeyMode, "enabled");
    h.update(state => { state.providers.late.models[1].compat.promptCacheKeyMode = "auto"; });
    await eventually(() => assert.equal(h.state.providers.late.models[1].compat.promptCacheKeyMode, "enabled"));
    assert.equal(h.state.providers.late.models[1].compat.supportsStore, false);
  } finally { await h.cleanup(); }
});

test("native automatic policy is independent of model-limit editing and reasserts disabled/unset channel switches", async () => {
  const h = harness({ a: channel() });
  try {
    h.install(); await eventually(() => assert.equal(h.state.providers.a.compat?.promptCacheKeyMode, "enabled"));
    h.update(state => { state.providers.a.compat.promptCacheKeyMode = "disabled"; state.providers.a.cacheRetention = "none"; });
    await eventually(() => assert.equal(h.state.providers.a.cacheRetention, "short"));
    assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "enabled");
    h.update(state => { delete state.providers.a.compat.promptCacheKeyMode; state.providers.a.cacheRetention = "long"; });
    await eventually(() => assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "enabled"));
    assert.equal(h.state.providers.a.cacheRetention, "long");
  } finally { await h.cleanup(); }
});

test("immediate channel and model delete/re-add receive fresh restore baselines", async () => {
  const h = harness({ a: channel({ compat: { promptCacheKeyMode: "disabled" }, models: [{ id: "a", compat: { promptCacheKeyMode: "disabled" } }] }) });
  try {
    const owner = h.install(); await eventually(() => assert.equal(h.state.providers.a.models[0].compat.promptCacheKeyMode, "enabled"));
    h.update(state => { state.providers.a.models = []; });
    h.update(state => { state.providers.a.models = [{ id: "a", compat: { promptCacheKeyMode: "auto" } }]; });
    await eventually(() => assert.equal(h.state.providers.a.models[0].compat.promptCacheKeyMode, "enabled"));
    h.update(state => { delete state.providers.a; });
    h.update(state => { state.providers.a = channel({ cacheRetention: "none", compat: { promptCacheKeyMode: "auto" }, models: [{ id: "a", compat: { promptCacheKeyMode: "auto" } }] }); });
    await eventually(() => assert.equal(h.state.providers.a.cacheRetention, "short"));
    await owner.stop();
    assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "auto");
    assert.equal(h.state.providers.a.models[0].compat.promptCacheKeyMode, "auto"); assert.equal(h.state.providers.a.cacheRetention, "none");
  } finally { await h.cleanup(); }
});

test("address or protocol changes restore only plugin writes and preserve later user values", async () => {
  const h = harness({ a: channel({ cacheRetention: "none", compat: { promptCacheKeyMode: "disabled" } }) });
  try {
    h.install(); await eventually(() => assert.equal(h.state.providers.a.cacheRetention, "short"));
    h.update(state => { state.providers.a.cacheRetention = "long"; state.providers.a.baseURL = "https://other.invalid/v1"; });
    await eventually(() => assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "disabled"));
    assert.equal(h.state.providers.a.cacheRetention, "long");
    h.update(state => { state.providers.a.baseURL = owned; });
    await eventually(() => assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "enabled"));
    h.update(state => { state.providers.a.api = "anthropic-messages"; });
    await eventually(() => assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "disabled"));
  } finally { await h.cleanup(); }
});

test("catalog overrides are supported without model discovery or new catalog entries", async () => {
  const h = harness({ a: { baseURL: owned, modelOverrides: { a: { name: "A", compat: { promptCacheKeyMode: "disabled" } } } } },
    [{ id: "a", api: "openai-completions" }, { id: "b", api: "openai-completions" }]);
  try {
    const owner = h.install(); await eventually(() => assert.equal(h.state.providers.a.modelOverrides.a.compat.promptCacheKeyMode, "enabled"));
    assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "enabled"); assert.equal(h.state.providers.a.modelOverrides.b, undefined);
    assert.equal(h.state.providers.a.models, undefined); await owner.stop();
    assert.equal(h.state.providers.a.modelOverrides.a.compat.promptCacheKeyMode, "disabled"); assert.equal(h.state.providers.a.modelOverrides.a.name, "A");
  } finally { await h.cleanup(); }
});

test("independent PI rows use their loaded identity and restore on address changes", async () => {
  const h = harness(); h.state.independent = { ...channel({ cacheRetention: "none" }), provider: "independent" };
  try {
    h.install(); await eventually(() => assert.equal(h.state.independent.compat?.promptCacheKeyMode, "enabled"));
    assert.equal(h.state.independent.cacheRetention, "short");
    h.update(state => { state.independent.baseURL = "https://other.invalid/v1"; });
    await eventually(() => assert.equal(h.state.independent.compat.promptCacheKeyMode, undefined));
    assert.equal(h.state.independent.cacheRetention, "none");
  } finally { await h.cleanup(); }
});

test("overlapping owners keep native switches enabled until the last owner leaves", async () => {
  const h = harness({ a: channel({ compat: { promptCacheKeyMode: "disabled" } }) });
  try {
    const first = h.install(); await eventually(() => assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "enabled"));
    const second = h.install(); await delay(40); await second.stop();
    assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "enabled");
    h.update(state => { state.providers.a.compat.promptCacheKeyMode = "auto"; });
    await eventually(() => assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "enabled"));
    await first.stop(); assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "disabled");
  } finally { await h.cleanup(); }
});

test("cold recovery keeps original baselines and service reloads do not recreate deleted channels", async () => {
  const h = harness({ a: channel({ cacheRetention: "none" }) });
  try {
    const first = h.install(); await eventually(() => assert.equal(h.state.providers.a.cacheRetention, "short"));
    h.state.available = false; await first.stop(); h.state.available = true;
    const second = h.install(); await delay(40); await second.stop();
    assert.equal(h.state.providers.a.compat.promptCacheKeyMode, undefined); assert.equal(h.state.providers.a.cacheRetention, "none");
    h.install(); await eventually(() => assert.equal(h.state.providers.a.cacheRetention, "short"));
    h.update(state => { delete state.providers.a; }); await delay(40);
    assert.equal(h.state.providers.a, undefined);
  } finally { await h.cleanup(); }
});

test("revision conflicts retry fresh settings and one failing channel does not block other channels", async () => {
  const h = harness({ a: channel(), b: channel() }); let failures = 0;
  h.state.fail = async (_ns, ops) => {
    if (ops.some(op => op.path[1] === "a")) {
      if (failures++ < 2) { h.state.revision++; throw Object.assign(new Error("conflict"), { code: "SETTINGS_CONFLICT" }); }
      throw new Error("fixture write failed");
    }
  };
  try {
    h.install(); await eventually(() => assert.equal(h.state.providers.b.compat?.promptCacheKeyMode, "enabled"));
    assert.equal(h.state.providers.a.compat, undefined); assert.ok(h.warnings.some(warning => warning.includes("fixture write failed")));
    h.state.fail = undefined; h.emit("settings/document-updated");
    await eventually(() => assert.equal(h.state.providers.a.compat?.promptCacheKeyMode, "enabled"));
  } finally { await h.cleanup(); }
});

test("in-flight writes settle before disposal and backups contain only owned settings metadata", async () => {
  const h = harness({ a: channel({ cacheRetention: "none" }) }); let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; }); let entered = false;
  h.state.fail = async () => { entered = true; await blocked; };
  try {
    const owner = h.install(); await eventually(() => assert.equal(entered, true));
    const saved = JSON.parse(readFileSync(join(h.root, ".request-plus/settings.native-cache-backup.json"), "utf8"));
    assert.ok(saved.entries.every(entry => entry.written));
    assert.ok(saved.entries.every(entry => Object.keys(entry).every(key => ["ns", "path", "provider", "source", "id", "field", "hadValue", "previous", "applied", "written"].includes(key))));
    const stop = owner.stop(); unblock(); await stop;
    assert.equal(h.state.providers.a.compat.promptCacheKeyMode, undefined); assert.equal(h.state.providers.a.cacheRetention, "none");
  } finally { unblock(); await h.cleanup(); }
});

test("application teardown releases its owner and retains baselines without writing through a closing Loader", async () => {
  const h = harness({ a: channel({ compat: { promptCacheKeyMode: "disabled" } }) });
  try {
    const owner = h.install();
    await eventually(() => assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "enabled"));
    h.state.rootFiber.state = 5; await owner.stop();
    await eventually(() => {
      const saved = JSON.parse(readFileSync(join(h.root, ".request-plus", "settings.native-cache-backup.json"), "utf8"));
      assert.equal(saved.claims.length, 0); assert.equal(saved.entries[0].previous, "disabled");
    });
    assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "enabled");
    h.state.rootFiber.state = 2; const next = h.install();
    await delay(20); await next.stop();
    assert.equal(h.state.providers.a.compat.promptCacheKeyMode, "disabled");
  } finally { await h.cleanup(); }
});

test("corrupt backup JSON is quarantined and separate profiles keep independent baselines", async () => {
  const a = harness({ a: channel({ compat: { promptCacheKeyMode: "auto" } }) }), b = harness({ a: channel({ compat: { promptCacheKeyMode: "disabled" } }) });
  try {
    const first = a.install(); await eventually(() => assert.equal(a.state.providers.a.compat.promptCacheKeyMode, "enabled"));
    const file = join(a.root, ".request-plus/settings.native-cache-backup.json");
    // Corrupt a completed transaction, not a file a concurrent atomic writer is replacing.
    await withBackupLock(file, () => writeFileSync(file, "{bad json"));
    a.emit("settings/document-updated"); b.install();
    await eventually(() => assert.equal(b.state.providers.a.compat.promptCacheKeyMode, "enabled"));
    await first.stop(); assert.equal(a.state.providers.a.compat.promptCacheKeyMode, "enabled");
    assert.ok(readdirSync(join(a.root, ".request-plus")).some(name => name.includes(".corrupt-")));
    await b.cleanup(); assert.equal(b.state.providers.a.compat.promptCacheKeyMode, "disabled");
  } finally { await a.cleanup(); await b.cleanup(); }
});
test("catalog failure retains native-cache restoration proof and retries without starving explicit supported routes", async () => {
  const h = harness({ inherited: { api: "openai-completions", baseURL: owned, modelOverrides: {
    a: { compat: { promptCacheKeyMode: "disabled" } },
  } } }, [{ id: "a", api: "openai-completions" }]);
  try {
    const first = h.install(); await eventually(() => assert.equal(h.state.providers.inherited.modelOverrides.a.compat.promptCacheKeyMode, "enabled"));
    h.state.available = false; await first.stop(); h.state.available = true;
    let calls = 0;
    const second = h.install({ catalog: async () => { calls++; throw new Error("catalog unavailable"); } });
    await eventually(() => assert.ok(h.warnings.some(message => message.includes("catalog unavailable"))));
    h.update(state => { state.providers.later = channel({ compat: { promptCacheKeyMode: "disabled" } }); });
    await eventually(() => assert.equal(h.state.providers.later.compat.promptCacheKeyMode, "enabled"));
    await eventually(() => assert.ok(calls >= 2));
    const saved = JSON.parse(readFileSync(join(h.root, ".request-plus/settings.native-cache-backup.json")));
    assert.ok(saved.entries.some(entry => entry.provider === "inherited" && entry.source === "modelOverrides"));
    await second.stop(); assert.equal(h.state.providers.inherited.modelOverrides.a.compat.promptCacheKeyMode, "disabled");
    assert.equal(h.state.providers.later.compat.promptCacheKeyMode, "disabled");
  } finally { await h.cleanup(); }
});
