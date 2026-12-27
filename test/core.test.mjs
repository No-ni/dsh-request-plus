import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { gzipSync, gunzipSync, brotliDecompressSync } from "node:zlib";
import { IMAGE_DEFAULTS, validateImages, plainConfig, imageConfig, imageOptimizationMode } from "../lib/config.js";
import { compilePolicies, indexEndpoints, resolvePolicy, planCompression, readHeader, isForcedCompressionEndpoint } from "../lib/compress.js";
import { installCompression, ownFetch } from "../lib/compression.js";
import { imageBlocks, imageTargets, imageIdleDecision, installImageOffloadBatching, installIdleImageOffload, targetCount } from "../lib/image-offload.js";
import { imageBudgetOps, installImageBudgetDefaults } from "../lib/image-budget.js";
import { migrateLegacy } from "../lib/migrate.js";

function context(services = {}) {
  const listeners = new Map(), dispose = [];
  const ctx = { get: key => services[key], logger: { warn() {}, info() {} },
    inject: (_keys, run) => run(ctx),
    effect: run => { const stop = run(); if (stop) dispose.push(stop); },
    on: (name, run) => { listeners.set(name, run); }, listeners,
    stop: async () => { for (const stop of dispose.reverse()) await stop(); },
  };
  return ctx;
}
function loadClient(React = {}) {
  let client;
  vm.runInNewContext(readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), {
    URL, window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } },
  });
  return client;
}
const image = id => ({ type: "image", attachment: { attachmentId: id } });
function session(events = []) {
  const raw = structuredClone(events), projected = new Map(), records = [];
  if (raw[0]?.seq !== 0) raw.unshift({ seq: 0, type: "fixture/header", data: {} });
  return { surface: { nodes: raw.filter(event => ["user/message", "tool/result", "assistant/message"].includes(event.type)).map(event => event.seq) }, records,
    eventAt: seq => raw.find(event => event.seq === seq), snapshotEvents: () => structuredClone(raw),
    get seq() { return raw.length; }, readEvents: async (from = 0, until = raw.length) => structuredClone(raw.slice(from, until)),
    deriveEventMessage(event) { return projected.get(event.seq) ?? (event.type === "tool/result" ? event.data.message : event.data); },
    append(type, data) {
      assert.equal(type, "image/offload");
      for (const target of data.targets) {
        const message = structuredClone(this.deriveEventMessage(this.eventAt(target.seq)));
        const images = imageBlocks(message.content);
        for (const index of target.imageIndexes) { assert.notEqual(images[index].offloaded, true); images[index].offloaded = true; }
        projected.set(target.seq, message);
      }
      const event = { seq: raw.length, type, data: structuredClone(data) };
      raw.push(event); records.push(event);
    },
    add(type, data) {
      const event = { seq: raw.length, type, data: structuredClone(data) }; raw.push(event);
      if (["user/message", "tool/result", "assistant/message"].includes(type)) this.surface.nodes.push(event.seq);
    },
  };
}
function closedStep(value, step, withImage = false, turn = 1) {
  value.add("step/start", { turn, step });
  if (withImage) value.add("tool/result", { message: { content: [image("same-attachment")] } });
  value.add("step/end", { turn, step });
}
const budgetFailure = n => Object.freeze({ code: "IMAGE_OFFLOAD_REQUIRED", offloadImages: n,
  message: "pi-ai request images exceed the route image budget; fixture" });

test("image defaults, cross-field validation and live accessor unwrapping", () => {
  assert.equal(validateImages(IMAGE_DEFAULTS).imageIdleSteps, 8);
  assert.equal(validateImages(IMAGE_DEFAULTS).maxRequestImages, 15);
  assert.equal(validateImages(IMAGE_DEFAULTS).imageOffloadCountQuantum, 14);
  assert.throws(() => validateImages({ ...IMAGE_DEFAULTS, imageOffloadCountQuantum: 21 }), /不能超过/);
  assert.throws(() => validateImages({ ...IMAGE_DEFAULTS, imageIdleSteps: -1 }), /非负/);
  assert.throws(() => validateImages({ ...IMAGE_DEFAULTS, maxRequestImageBytes: 1 }), /单图/);
  assert.throws(() => validateImages({ ...IMAGE_DEFAULTS, requestImageMaxBytes: 4,
    maxRequestImageBytes: 4, maxRequestImages: 2, imageOffloadCountQuantum: 1 }), /Base64/);
  const live = { get: () => ({ images: IMAGE_DEFAULTS }), [Symbol("cosmokit.volatile.write")]: true };
  assert.deepEqual(plainConfig(live).images, IMAGE_DEFAULTS);
});
test("compression is opt-in; exact provider identity wins on a shared endpoint", () => {
  const policies = compilePolicies({ providers: { a: { enabled: true }, b: { enabled: false } } });
  const byEndpoint = indexEndpoints([["a", "https://fixture.invalid/v1"], ["b", "https://fixture.invalid/v1"]]);
  assert.equal(resolvePolicy({ url: "https://fixture.invalid/v1/chat/completions", provider: "b", policies, byEndpoint }).enabled, false);
  assert.equal(resolvePolicy({ url: "https://fixture.invalid/v1evil/chat/completions", policies, byEndpoint }), undefined);
  assert.equal(resolvePolicy({ url: "https://fixture.invalid/v1/chat/completions", provider: "unconfigured", policies, byEndpoint }), undefined);
  assert.equal(planCompression({ body: "short", policy: { enabled: true, minBytes: 1024 }, byteLength: text => Buffer.byteLength(text), encode: gzipSync }), undefined);
  assert.equal(planCompression({ body: "x".repeat(2000), policy: { enabled: true }, hasContentEncoding: "gzip" }), undefined);
});
test("runtime compression preserves JSON and headers, isolates concurrent providers and falls back once to gzip", async () => {
  const previous = globalThis.fetch, requests = [];
  globalThis.fetch = async (input, init) => { requests.push({ input, init }); return new Response("ok", { status: readHeader(init.headers, "content-encoding") === "br" ? 415 : 200 }); };
  const ctx = context({ llm: { listConfigurableProviders: () => [] } });
  try {
    installCompression(ctx, { providers: { yes: { enabled: true }, no: { enabled: false } } });
    const body = JSON.stringify({ messages: [{ role: "user", content: "long text ".repeat(1000) }] });
    const request = { method: "POST", body, headers: { "Content-Length": String(body.length), "X-Test": "kept" } };
    const run = provider => ctx.listeners.get("llm/stream")({ provider }, () => (async function* () {
      await new Promise(resolve => setImmediate(resolve));
      yield await fetch("https://fixture.invalid/v1/chat/completions", request);
    })())[Symbol.asyncIterator]().next();
    await Promise.all([run("yes"), run("no")]);
    assert.equal(requests.length, 3);
    const br = requests.find(item => readHeader(item.init.headers, "content-encoding") === "br");
    const gzip = requests.find(item => readHeader(item.init.headers, "content-encoding") === "gzip");
    assert.equal(brotliDecompressSync(br.init.body).toString(), body);
    assert.equal(gunzipSync(gzip.init.body).toString(), body);
    assert.equal(readHeader(gzip.init.headers, "content-length"), undefined);
    assert.equal(readHeader(gzip.init.headers, "x-test"), "kept");
    assert.equal(requests.find(item => typeof item.init.body === "string").init, request);
    await run("yes"); assert.equal(readHeader(requests.at(-1).init.headers, "content-encoding"), "gzip");
    await fetch("https://fixture.invalid/upload", request); assert.equal(requests.at(-1).init, request);
    assert.equal(request.headers["Content-Length"], String(body.length));
  } finally { await ctx.stop(); globalThis.fetch = previous; }
});
test("managed fetch generations dispose in either order without reactivating an old owner", async () => {
  const previous = globalThis.fetch;
  const base = async () => "base"; globalThis.fetch = base;
  const first = context(), second = context();
  try {
    ownFetch(first, async () => "first"); ownFetch(second, async () => "second");
    assert.equal(await fetch("fixture"), "second");
    await first.stop(); assert.equal(await fetch("fixture"), "second");
    await second.stop(); assert.equal(globalThis.fetch, base);
  } finally { globalThis.fetch = previous; }
});
test("compression keeps external fetch wrappers before and after HMR and restores them in either disposal order", async () => {
  const original = globalThis.fetch;
  for (const oldFirst of [true, false]) {
    const requests = [], calls = [], first = context(), second = context();
    const base = async function (input, init) { requests.push({ input, init, receiver: this }); return new Response("ok"); };
    const before = function (input, init) { calls.push("before"); return base.call(this, input, init); };
    globalThis.fetch = before;
    const config = { providers: { fixture: { enabled: true, encoding: "gzip", minBytes: 1 } } };
    const route = { provider: "fixture", settingsNs: "fixture", settingsPath: [] };
    for (const ctx of [first, second]) { const get = ctx.get; ctx.get = name => name === "settings" ? { describe: () => [{ ns: "fixture", value: { baseURL: "https://fixture.invalid/v1" } }] }
      : name === "llm" ? { listConfigurableProviders: () => [route] } : get(name); }
    try {
      installCompression(first, config);
      const inner = globalThis.fetch, after = function (input, init) { calls.push("after"); return inner.call(this, input, init); };
      globalThis.fetch = after; installCompression(second, config);
      const body = JSON.stringify({ model: "fixture", content: "repeat ".repeat(300) }), init = Object.freeze({ method: "POST", headers: Object.freeze({ "content-type": "application/json", "x-fixture": "unchanged" }), body });
      const send = async () => { const response = await fetch("https://fixture.invalid/v1/chat/completions", init); assert.equal(await response.text(), "ok");
        const actual = requests.at(-1).init; assert.equal(readHeader(actual.headers, "content-encoding"), "gzip"); assert.equal(gunzipSync(actual.body).toString(), body); assert.equal(readHeader(actual.headers, "x-fixture"), "unchanged"); };
      await send(); assert.deepEqual(calls, ["after", "before"]); assert.equal(init.body, body);
      await (oldFirst ? first : second).stop(); calls.length = 0; await send(); assert.deepEqual(calls, ["after", "before"]);
      await (oldFirst ? second : first).stop(); assert.equal(globalThis.fetch, after);
      calls.length = 0; await fetch("https://fixture.invalid/upload", init); assert.deepEqual(calls, ["after", "before"]); assert.equal(requests.at(-1).init, init);
    } finally { await first.stop(); await second.stop(); globalThis.fetch = original; }
  }
});
test("batch retirement uses occurrence order, nested tool images and a single durable decision", async () => {
  const ctx = context(); installImageOffloadBatching(ctx, () => ({ ...IMAGE_DEFAULTS, imageOffloadCountQuantum: 15 }));
  const value = session();
  for (let index = 0; index < 18; index++) value.add("user/message", { content: [image("duplicate")] });
  const failure = budgetFailure(1);
  assert.deepEqual(await ctx.listeners.get("agent/request-error")({ agent: { session: value }, failure }, () => assert.fail()), { kind: "retry" });
  assert.equal(value.records.length, 1); assert.equal(targetCount(value.records[0].data.targets), 15);
  assert.equal(failure.offloadImages, 1); assert.equal(targetCount(await imageTargets(value, value.surface.nodes)), 3);
  const nested = session(); nested.add("tool/result", { message: { content: [{ type: "tool-result", content: [image("a"), image("b")] }] } });
  assert.deepEqual(await imageTargets(nested, nested.surface.nodes), [{ seq: 1, imageIndexes: [0, 1] }]);
  await ctx.stop();
});
test("batch cancellation, invalid quantum, unknown failures and disposal delegate", async () => {
  const ctx = context(); let config = IMAGE_DEFAULTS, next = 0;
  installImageOffloadBatching(ctx, () => config);
  const value = session(); value.add("user/message", { content: [image("a")] });
  const handle = ctx.listeners.get("agent/request-error");
  const abort = new AbortController(); abort.abort();
  await handle({ agent: { session: value }, failure: budgetFailure(1), signal: abort.signal }, () => next++);
  config = { imageOffloadCountQuantum: 0 };
  await handle({ agent: { session: value }, failure: budgetFailure(1) }, () => next++);
  config = IMAGE_DEFAULTS;
  await handle({ agent: { session: value }, failure: { code: "OTHER" } }, () => next++);
  await ctx.stop(); await handle({ agent: { session: value }, failure: budgetFailure(1) }, () => next++);
  assert.equal(next, 4); assert.equal(value.records.length, 0);
});
test("14-image batches retire short histories and keep the latest two of sixteen", async () => {
  const ctx = context(); installImageOffloadBatching(ctx, () => IMAGE_DEFAULTS);
  const recover = ctx.listeners.get("agent/request-error");
  try {
    for (const count of [13, 14, 15, 16]) {
      const value = session();
      for (let index = 0; index < count; index++) value.add("user/message", { content: [image("image-" + index)] });
      assert.deepEqual(await recover({ agent: { session: value }, failure: budgetFailure(1) }, () => assert.fail()), { kind: "retry" });
      assert.equal(value.records.length, 1);
      assert.equal(targetCount(value.records[0].data.targets), Math.min(14, count));
      const remaining = await imageTargets(value, value.surface.nodes);
      assert.equal(targetCount(remaining), Math.max(0, count - 14));
      if (count === 16) assert.deepEqual(remaining.map(target => target.seq), [15, 16]);
    }
  } finally { await ctx.stop(); }
});
test("batch recovery leaves request counting and unrelated failures to the host", async () => {
  const ctx = context(); installImageOffloadBatching(ctx, () => IMAGE_DEFAULTS);
  const value = session();
  let delegated = 0;
  try {
    assert.equal(ctx.listeners.has("llm/stream"), false);
    for (let index = 0; index < 20; index++) value.add("user/message", { content: [image("image-" + index)] });
    await ctx.listeners.get("agent/request-error")({ agent: { session: value }, failure: {
      code: "IMAGE_OFFLOAD_REQUIRED", offloadImages: 1, message: "independent count check",
    } }, () => delegated++);
    assert.equal(delegated, 1); assert.equal(value.records.length, 0);
  } finally { await ctx.stop(); }
});
test("idle rule resets on new image reads and counts completed logical steps across turns", async () => {
  const value = session(); closedStep(value, 1, true);
  closedStep(value, 2); assert.equal((await imageIdleDecision(value, 2)).length, 0);
  closedStep(value, 3); assert.equal(targetCount(await imageIdleDecision(value, 2)), 1);
  closedStep(value, 4, true); assert.equal((await imageIdleDecision(value, 2)).length, 0);
  closedStep(value, 1, false, 2); closedStep(value, 2, false, 2);
  assert.equal(targetCount(await imageIdleDecision(value, 2)), 2);
  assert.equal((await imageIdleDecision(value, 2, [{ content: [image("new-user-image")] }])).length, 0);
  const cold = session(value.snapshotEvents()); assert.deepEqual(await imageIdleDecision(cold, 2), await imageIdleDecision(value, 2));
});
test("historical re-serialization and HTTP retries do not create image activity or spend steps", async () => {
  const value = session(); closedStep(value, 1, true); closedStep(value, 2);
  value.add("llm/retry", {}); value.add("step/end", { turn: 1, step: 2 });
  assert.equal((await imageIdleDecision(value, 2)).length, 0);
  for (let index = 0; index < 5; index++) value.surface.nodes.map(seq => value.deriveEventMessage(value.eventAt(seq)));
  closedStep(value, 3); assert.equal((await imageIdleDecision(value, 2)).length, 1);
  assert.equal((await imageIdleDecision({ readEvents() { assert.fail(); } }, 0)).length, 0);
});
test("pre-step retirement is native, once-only, and skips new images, rejection and cancellation", async () => {
  const ctx = context(); installIdleImageOffload(ctx, () => ({ ...IMAGE_DEFAULTS, imageIdleSteps: 2 }));
  const handle = ctx.listeners.get("agent/pre-step"), value = session();
  closedStep(value, 1, true); closedStep(value, 2); closedStep(value, 3);
  const enter = { kind: "enter", messages: [] };
  await handle({ agent: { session: value } }, async () => ({ kind: "reject" }));
  await handle({ agent: { session: value } }, async () => ({ kind: "enter", messages: [{ content: [image("new")] }] }));
  const abort = new AbortController(); abort.abort();
  await handle({ agent: { session: value }, signal: abort.signal }, async () => enter);
  assert.equal(value.records.length, 0);
  assert.equal(await handle({ agent: { session: value } }, async () => enter), enter);
  await handle({ agent: { session: value } }, async () => enter);
  assert.equal(value.records.length, 1);
  await ctx.stop();
});
test("eight idle steps retire every image independently of the 14-image batch", async () => {
  const ctx = context(); installIdleImageOffload(ctx, () => IMAGE_DEFAULTS);
  const handle = ctx.listeners.get("agent/pre-step"), value = session();
  for (let index = 0; index < 19; index++) value.add("user/message", { content: [image("old-" + index)] });
  closedStep(value, 1, true);
  const enter = { kind: "enter", messages: [] };
  try {
    for (let step = 2; step <= 8; step++) closedStep(value, step);
    await handle({ agent: { session: value } }, async () => enter);
    assert.equal(value.records.length, 0, "seven idle steps must keep the images");
    closedStep(value, 9);
    assert.equal(targetCount(await imageIdleDecision(session(value.snapshotEvents()), 8)), 20);
    assert.equal(await handle({ agent: { session: value } }, async () => enter), enter);
    assert.equal(value.records.length, 1);
    assert.equal(targetCount(value.records[0].data.targets), 20);
    assert.equal(targetCount(await imageTargets(value, value.surface.nodes)), 0);
    await handle({ agent: { session: value } }, async () => enter);
    assert.equal(value.records.length, 1);
  } finally { await ctx.stop(); }
});
test("PI six-field budgets derive allocation from the count and never configure an unused catalog route", () => {
  const route = { provider: "fixture", settingsNs: "llm-pi-ai", settingsPath: ["providers", "fixture"] };
  const row = { ns: route.settingsNs, user: { providers: { fixture: {} } }, value: { providers: { fixture: {} } } };
  const ops = imageBudgetOps({ ...IMAGE_DEFAULTS, imageOffloadCountQuantum: 15 }, row, route);
  assert.equal(ops.length, 6); assert.equal(ops.find(op => op.path.at(-1) === "imageOffloadCountQuantum").value, 15);
  assert.equal(ops.find(op => op.path.at(-1) === "requestImageMaxBytes").value, 204800);
  assert.equal(ops.find(op => op.path.at(-1) === "maxRequestImageBytes").value, 3670016);
  assert.equal(imageBudgetOps({}, row, route).find(op => op.path.at(-1) === "requestImageMaxBytes").value, 204800);
  assert.equal(imageBudgetOps({}, row, route).find(op => op.path.at(-1) === "maxRequestImages").value, 15);
  assert.equal(imageBudgetOps({}, row, route).find(op => op.path.at(-1) === "imageOffloadCountQuantum").value, 14);
  assert.equal(imageBudgetOps({}, row, route).find(op => op.path.at(-1) === "requestImageBudgetCount").value, 15);
  const configured = { ...row, user: { providers: { fixture: { requestImageBudgetCount: 20 } } },
    value: { providers: { fixture: { requestImageBudgetCount: 20 } } } };
  const changed = imageBudgetOps({ ...IMAGE_DEFAULTS, maxRequestImages: 18, requestImageBudgetCount: 99 }, configured, route);
  assert.equal(changed.find(op => op.path.at(-1) === "maxRequestImages").value, 18);
  assert.equal(changed.find(op => op.path.at(-1) === "requestImageBudgetCount").value, 18);
  assert.deepEqual(imageBudgetOps({ ...IMAGE_DEFAULTS, requestImageMaxBytes: 4, maxRequestImageBytes: 4,
    maxRequestImages: 2, imageOffloadCountQuantum: 1 }, row, route), []);
  assert.deepEqual(imageBudgetOps(IMAGE_DEFAULTS, { ...row, user: { providers: {} } }, route), []);
  assert.deepEqual(imageBudgetOps(IMAGE_DEFAULTS, row, { ...route, settingsNs: "fake" }), []);
});
test("native DeepSeek count budgets preserve authored settings without global overrides", () => {
  const route = { provider: "deepseek-official", settingsNs: "llm-deepseek-api-key", settingsPath: [] };
  const row = { ns: route.settingsNs, user: { maxImagesPerRequest: 30, imageOffloadCountQuantum: 15 }, value: { maxImagesPerRequest: 30, imageOffloadCountQuantum: 15 } };
  assert.deepEqual(imageBudgetOps({}, row, route), []);
  assert.equal(imageBudgetOps(IMAGE_DEFAULTS, row, route).length, 2);
  const blank = { ...row, user: {}, value: {} };
  assert.deepEqual(imageBudgetOps({}, blank, route).map(op => [op.path[0], op.value]),
    [["maxImagesPerRequest", 15], ["imageOffloadCountQuantum", 14]]);
});
test("independent PI rows link allocation on config changes and restore the original value", async () => {
  const root = mkdtempSync(join(tmpdir(), "request-plus-pi-row-test-"));
  const fields = Object.fromEntries(["requestImageMaxBytes", "requestImagePixelBudget", "maxRequestImageBytes",
    "requestImageBudgetCount"].map(key => [key, { type: "number", meta: { volatile: true } }]));
  fields.provider = { type: "string", meta: { required: true } };
  const user = { provider: "fixture", requestImageBudgetCount: 20 };
  const route = { provider: "fixture", settingsNs: "independent-pi", settingsPath: [] };
  const entry = { options: { id: route.settingsNs, config: user },
    fiber: { runtime: { name: "llm-pi-ai-provider", Config: { dict: fields } } } };
  let revision = 1, config = IMAGE_DEFAULTS;
  const settings = { describe: () => [{ ns: route.settingsNs, user: structuredClone(user), value: structuredClone(user), revision }],
    async mutate(ns, ops, rev) {
      assert.equal(ns, route.settingsNs); assert.equal(rev, revision);
      for (const op of ops) { assert.equal(op.path.length, 1); if (op.op === "unset") delete user[op.path[0]]; else user[op.path[0]] = op.value; }
      revision++;
    } };
  const ctx = context({ settings, profileContext: { dir: root }, configEditor: { entries: () => [entry] },
    llm: { listConfigurableProviders: () => [route] } });
  const settle = async () => { for (let n = 0; n < 100; n++) { await new Promise(resolve => setTimeout(resolve, 5));
    if (user.maxRequestImages === config.maxRequestImages && user.requestImageBudgetCount === config.maxRequestImages) return;
  } assert.fail("independent row update timed out"); };
  try {
    installImageBudgetDefaults(ctx, { ready: Promise.resolve(true), configPath: () => join(root, "settings"), readConfig: () => config });
    await settle(); assert.equal(user.requestImageBudgetCount, 15);
    config = { ...IMAGE_DEFAULTS, maxRequestImages: 18 };
    ctx.listeners.get("settings/document-updated")(); await settle();
    assert.equal(user.requestImageBudgetCount, 18);
  } finally { await ctx.stop(); rmSync(root, { recursive: true, force: true }); }
  assert.equal(user.provider, "fixture"); assert.equal(user.maxRequestImages, undefined);
  assert.equal(user.requestImageBudgetCount, 20);
});
test("budget settings events link allocation on five routes and restore authored, absent and user-changed values", async () => {
  const root = mkdtempSync(join(tmpdir(), "request-plus-budget-test-"));
  const user = { providers: Object.fromEntries(["a", "b", "c", "d", "e"].map(provider => [provider, {}])) };
  user.providers.b.requestImageBudgetCount = 20;
  let revision = 1, mutations = 0, config = IMAGE_DEFAULTS;
  const row = () => ({ ns: "llm-pi-ai", user: structuredClone(user), value: structuredClone(user), revision });
  const settings = { describe: () => [row()], async mutate(_ns, ops, rev) {
    assert.equal(rev, revision);
    for (const op of ops) {
      const profile = user.providers[op.path[1]], key = op.path.at(-1);
      if (op.op === "unset") delete profile[key]; else profile[key] = op.value;
    }
    revision++; mutations++;
  } };
  const ctx = context({ settings, profileContext: { dir: root }, llm: { listConfigurableProviders: () => Object.keys(user.providers).map(provider => ({ provider, settingsNs: "llm-pi-ai", settingsPath: ["providers", provider] })) } });
  const settle = async () => { for (let n = 0; n < 100; n++) { await new Promise(resolve => setTimeout(resolve, 5)); if (Object.values(user.providers).every(profile =>
    profile.maxRequestImages === config.maxRequestImages && profile.requestImageBudgetCount === config.maxRequestImages)) return; } assert.fail("budget update timed out"); };
  try {
    installImageBudgetDefaults(ctx, { ready: Promise.resolve(true), configPath: () => join(root, "settings"), readConfig: () => config });
    await settle(); assert.equal(mutations, 5);
    user.providers.a.maxRequestImages = 27; user.providers.a.requestImageBudgetCount = 27; revision++;
    config = { ...IMAGE_DEFAULTS, maxRequestImages: 32, imageOffloadCountQuantum: 15 };
    ctx.listeners.get("settings/document-updated")(); await settle();
    assert.equal(user.providers.a.requestImageBudgetCount, 32);
    user.providers.c.requestImageBudgetCount = 40; revision++;
    await ctx.stop();
    assert.equal(user.providers.a.maxRequestImages, 27);
    assert.equal(user.providers.b.maxRequestImages, undefined);
    assert.equal(user.providers.a.imageOffloadCountQuantum, undefined);
    assert.equal(user.providers.a.requestImageBudgetCount, 27);
    assert.equal(user.providers.b.requestImageBudgetCount, 20);
    assert.equal(user.providers.c.requestImageBudgetCount, 40);
    assert.equal(user.providers.d.requestImageBudgetCount, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("owned hosts force br despite disabled policies, algorithm choices and earlier errors", async () => {
  const previous = globalThis.fetch, requests = [];
  let status = 200;
  globalThis.fetch = async (input, init) => { requests.push({ input, init }); return new Response("original response", { status }); };
  const ctx = context();
  const config = { encoding: "gzip", providers: { fixture: { enabled: false, encoding: "gzip", minBytes: 1e9 } } };
  try {
    installCompression(ctx, config);
    const body = JSON.stringify({ messages: [{ role: "user", content: "owned site ".repeat(2000) }] });
    const request = { method: "POST", body, headers: { "Content-Length": String(body.length), "X-Test": "kept" } };
    for (const [url, provider, responseStatus] of [
      ["https://www.didudidu.asia/v1/chat/completions", "fixture", 400],
      ["http://154.219.111.56/v1/messages", "missing", 415],
      ["https://WWW.DIDUDIDU.ASIA.:8443/responses?stream=true", undefined, 422],
      ["https://www.didudidu.asia/v1/chat/completions", "fixture", 200],
    ]) {
      status = responseStatus;
      const count = requests.length;
      const run = () => fetch(url, request);
      const response = provider === undefined ? await run() : (await ctx.listeners.get("llm/stream")({ provider },
        () => (async function* () { yield await run(); })())[Symbol.asyncIterator]().next()).value;
      assert.equal(requests.length, count + 1, "owned-site errors must not trigger gzip resends");
      assert.equal(response.status, responseStatus);
      assert.equal(await response.text(), "original response");
      const sent = requests.at(-1).init;
      assert.equal(readHeader(sent.headers, "content-encoding"), "br");
      assert.equal(readHeader(sent.headers, "content-length"), undefined);
      assert.equal(readHeader(sent.headers, "x-test"), "kept");
      assert.equal(brotliDecompressSync(sent.body).toString(), body);
    }
    for (const url of ["https://www.didudidu.asia.evil.invalid/v1/chat/completions",
      "https://www.didudidu.asia@other.invalid/v1/messages", "https://154.219.111.560/v1/responses",
      "https://other.invalid/v1/chat/completions"]) {
      assert.equal(isForcedCompressionEndpoint(url), false);
      await ctx.listeners.get("llm/stream")({ provider: "fixture" }, () => (async function* () { yield await fetch(url, request); })())[Symbol.asyncIterator]().next();
      assert.equal(requests.at(-1).init, request);
    }
    const encoded = { ...request, headers: { "Content-Encoding": "gzip" } };
    await fetch("https://www.didudidu.asia/v1/messages", encoded);
    assert.equal(requests.at(-1).init, encoded, "existing encodings must not be compressed twice");
    assert.equal(config.providers.fixture.enabled, false, "forcing a host must not persist enablement onto other endpoints");
  } finally { await ctx.stop(); globalThis.fetch = previous; }
});
test("explicit config import strips removed features and prioritizes the new plugin's choices", () => {
  const value = migrateLegacy({ legacyImages: { ...IMAGE_DEFAULTS, imageOffloadCountQuantum: 15, imageRestoreHostOffload: true },
    legacySettings: { providers: { a: { enabled: true, prewarm: true, http2: true, encoding: "gzip" } }, timing: true },
    current: { providers: { a: { enabled: false, http2: true } } } });
  assert.deepEqual(value.providers.a, { enabled: false, encoding: "gzip" });
  assert.equal(value.images.imageOffloadCountQuantum, 15); assert.equal(value.images.imageIdleSteps, 8);
  assert.equal(JSON.stringify(value).includes("Restore"), false); assert.equal(value.timing, undefined);
  assert.throws(() => migrateLegacy({ legacySettings: { encoding: "unknown" } }), /算法/);
});
test("client controller exposes one settings page and submits image parameters as one revisioned mutation", async () => {
  const client = loadClient(); let mutation;
  const ctl = client.createController({ remote: { settings: {
    describe: async () => ({ ok: true, value: { namespaces: [{ ns: "include:request-plus", revision: 3, value: {} }] } }),
    mutate: async (...args) => { mutation = args; return { ok: true }; },
  }, llm: { listProviders: async () => ({ ok: true, value: [] }), listConfigurableProviders: async () => ({ ok: true, value: [] }) } } });
  const snapshot = await ctl.read(); assert.equal(snapshot.ns, "include:request-plus");
  assert.deepEqual({ ...snapshot.images }, IMAGE_DEFAULTS);
  assert.equal(client.imageDraft(snapshot.images).requestImageMaxBytes, "200");
  assert.equal(client.imageDraft(snapshot.images).maxRequestImages, "15");
  assert.equal(client.imageDraft(snapshot.images).imageOffloadCountQuantum, "14");
  const draft = client.imageDraft(IMAGE_DEFAULTS); draft.imageIdleSteps = "5";
  const parsed = client.parseImages(draft); assert.equal(Object.keys(parsed.errors).length, 0);
  const exactBytes = client.imageDraft({ ...IMAGE_DEFAULTS, requestImageMaxBytes: 153601 });
  assert.equal(client.parseImages(exactBytes).images.requestImageMaxBytes, 153601);
  exactBytes.requestImageMaxBytes = "150.0001";
  assert.ok(client.parseImages(exactBytes).errors.requestImageMaxBytes);
  await ctl.write(snapshot, Object.entries(parsed.images).map(([key, value]) => ({ op: "set", path: ["images", key], value })));
  assert.equal(mutation[1].length, 6); assert.equal(mutation[2], 3);
  draft.imageOffloadCountQuantum = "21"; assert.match(client.parseImages(draft).errors.imageOffloadCountQuantum, /不能超过/);
  const tiny = client.imageDraft({ ...IMAGE_DEFAULTS, requestImageMaxBytes: 4, maxRequestImageBytes: 4,
    maxRequestImages: 2, imageOffloadCountQuantum: 1 });
  assert.match(client.parseImages(tiny).errors.maxRequestImages, /Base64/);
  const registrations = [];
  client.apply({ remote: {}, slots: { inject: (_name, callback) => callback(), register: entry => { registrations.push(entry); } } });
  assert.equal(registrations.length, 3);
  assert.equal(registrations.filter(entry => entry.name === "shell.overlay").length, 1);
  assert.equal(registrations.filter(entry => entry.name === "settings.section").length, 1);
  assert.equal(registrations.filter(entry => entry.name === "conversation.view").length, 1);
});
test("settings sort owned automatic sites last and keep their br controls read-only", async () => {
  let snapshot, state = 0;
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) { return [state++ === 0 ? snapshot : typeof initial === "function" ? initial() : initial, () => {}]; },
    useRef: value => ({ current: value }), useCallback: callback => callback, useEffect() {},
  };
  const client = loadClient(React);
  const bases = { owned: "https://www.didudidu.asia/v1", ip: "http://154.219.111.56/v1", other: "https://other.invalid/v1" };
  const providers = Object.keys(bases).map(id => ({ id, name: id }));
  const directory = providers.map(({ id }) => ({ provider: id, settingsNs: "llm-pi-ai", settingsPath: ["providers", id] }));
  const rows = [{ ns: "request-plus", revision: 1, value: { encoding: "gzip", providers: {
    owned: { enabled: false, encoding: "gzip" }, ip: { enabled: false }, other: { enabled: true, encoding: "gzip" },
  } } }, { ns: "llm-pi-ai", value: { providers: Object.fromEntries(Object.entries(bases).map(([id, baseURL]) => [id, { baseURL }])) } }];
  const answer = value => ({ ok: true, value });
  const ctl = client.createController({ remote: { settings: { describe: async () => answer({ namespaces: rows }) },
    llm: { listProviders: async () => answer(providers), listConfigurableProviders: async () => answer(directory) } } });
  snapshot = await ctl.read();
  assert.deepEqual(Array.from(snapshot.routes, route => route.id), ["other", "owned", "ip"]);
  for (const route of snapshot.routes) {
    assert.equal(route.forced, route.id !== "other");
    assert.equal(route.enabled, true);
    assert.equal(route.encoding, route.id === "other" ? "gzip" : "br");
  }
  for (const endpoint of [...Object.values(bases), "https://WWW.DIDUDIDU.ASIA.:8443/v1",
    "https://www.didudidu.asia.evil.invalid/v1", "https://www.didudidu.asia@other.invalid/v1", "ftp://www.didudidu.asia/v1"]) {
    assert.equal(client.isForcedCompressionEndpoint(endpoint), isForcedCompressionEndpoint(endpoint));
  }
  const nodes = [];
  const visit = value => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (value && typeof value === "object") { nodes.push(value); visit(value.children); }
  };
  visit(client.SettingsPage({ ctl }));
  assert.equal(nodes.filter(node => node.type === "select").length, 1);
  assert.equal(nodes.filter(node => node.type === "input" && node.props.type === "checkbox").length, 1);
  assert.equal(nodes.filter(node => node.type === "input" && node.props.type === "number").length, 0);
  assert.equal(nodes.filter(node => node.type === "span" && node.children[0] === "自动优化").length, 2);
  assert.equal(nodes.filter(node => node.props["aria-expanded"] === false).length, 2);
});

test("turning context automation off unlocks both parameters without discarding image drafts", async () => {
  const draft = { requestImageMaxBytes: "123", requestImagePixelBudget: "1440000", maxRequestImageBytes: "3584",
    maxRequestImages: "15", imageOffloadCountQuantum: "14", imageIdleSteps: "8" };
  const original = { ns: "request-plus", revision: 7, writable: true, images: IMAGE_DEFAULTS, routes: [], allowModelLimitEditing: false };
  const states = [original, draft, true, false, null, null, null, true, false], touched = [];
  let cursor = 0, mutation;
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState() { const index = cursor++; return [states[index], value => { touched.push(index); states[index] = value; }]; },
    useRef: value => ({ current: value }), useCallback: callback => callback, useEffect() {},
  };
  const client = loadClient(React);
  const ctl = { async write(snapshot, ops) { mutation = { snapshot, ops }; },
    async read() { return { ...original, revision: 8, allowModelLimitEditing: true }; } };
  const nodes = [], visit = value => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (value && typeof value === "object") { nodes.push(value); visit(value.children); }
  };
  visit(client.SettingsPage({ ctl }));
  const toggle = nodes.find(node => node.props["aria-label"] === "上下文自动优化");
  assert.equal(toggle.props.checked, true); assert.equal(toggle.props.disabled, false);
  await toggle.props.onChange({ target: { checked: false } });
  assert.equal(mutation.snapshot.revision, 7);
  assert.equal(JSON.stringify(mutation.ops), JSON.stringify([{ op: "set", path: ["allowModelLimitEditing"], value: true }]));
  assert.equal(touched.includes(1), false); assert.equal(touched.includes(2), false);
  assert.equal(states[0].allowModelLimitEditing, true); assert.equal(states[1], draft); assert.equal(states[2], true);
});

test("image modes preserve legacy custom parameters and use recommendations only in automatic mode", () => {
  const client = loadClient();
  const customized = { ...IMAGE_DEFAULTS, maxRequestImages: 13, imageOffloadCountQuantum: 12, imageIdleSteps: 0 };
  for (const config of [{}, { images: IMAGE_DEFAULTS }, { images: customized },
    { imageOptimizationMode: "auto", images: customized }, { imageOptimizationMode: "manual", images: IMAGE_DEFAULTS }]) {
    assert.equal(client.imageOptimizationMode(config), imageOptimizationMode(config));
  }
  assert.equal(imageOptimizationMode({}), "auto");
  assert.equal(imageOptimizationMode({ images: customized }), "manual");
  assert.deepEqual(imageConfig({ images: customized }), customized);
  const config = { imageOptimizationMode: "auto", images: customized };
  assert.deepEqual(imageConfig(config), IMAGE_DEFAULTS);
  assert.deepEqual(config.images, customized, "automatic mode must not rewrite stored manual settings");
  config.imageOptimizationMode = "manual";
  assert.deepEqual(imageConfig(JSON.parse(JSON.stringify(config))), customized, "manual settings survive a cold reload");
  assert.deepEqual(imageConfig({ get: () => config, [Symbol("cosmokit.volatile")]: true }), customized);
});

test("image automation saves its mode alone and preserves a dirty draft at the current revision", async () => {
  const draft = { requestImageMaxBytes: "123", requestImagePixelBudget: "1440000", maxRequestImageBytes: "3584",
    maxRequestImages: "13", imageOffloadCountQuantum: "12", imageIdleSteps: "8" };
  const original = { ns: "request-plus", revision: 7, writable: true, images: IMAGE_DEFAULTS, routes: [],
    allowModelLimitEditing: true, imageOptimizationMode: "manual" };
  const states = [original, draft, true, false, null, null, null, false, true], touched = [];
  let cursor = 0, mutation;
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState() { const index = cursor++; return [states[index], value => { touched.push(index); states[index] = value; }]; },
    useRef: value => ({ current: value }), useCallback: callback => callback, useEffect() {},
  };
  const client = loadClient(React);
  const ctl = { async write(snapshot, ops) { mutation = { snapshot, ops }; },
    async read() { return { ...original, revision: 8, imageOptimizationMode: "auto" }; } };
  const nodes = [], visit = value => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (value && typeof value === "object") { nodes.push(value); visit(value.children); }
  };
  visit(client.SettingsPage({ ctl }));
  const toggle = nodes.find(node => node.props["aria-label"] === "图片自动优化");
  assert.equal(toggle.props.checked, false);
  assert.equal(nodes.filter(node => node.type === "input" && node.props.type === "number").length, 6);
  await toggle.props.onChange({ target: { checked: true } });
  assert.equal(mutation.snapshot.revision, 7);
  assert.equal(JSON.stringify(mutation.ops), JSON.stringify([{ op: "set", path: ["imageOptimizationMode"], value: "auto" }]));
  assert.equal(states[0].allowModelLimitEditing, true);
  assert.equal(states[0].imageOptimizationMode, "auto");
  assert.equal(touched.includes(1), false); assert.equal(touched.includes(2), false);
  assert.equal(states[1], draft); assert.equal(states[2], true);
});
