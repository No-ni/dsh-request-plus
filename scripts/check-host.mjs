// Derived from the old plugin native PI regression (MIT).
// Actual selected PI adapter, byte/count budget, Cordis error waterfall and
// native image/offload projection. Attachment encoding and transport are
// doubles; session checks include fixtures and the actual in-memory Session.
// No application/user/model access.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import vm from "node:vm";
import { IMAGE_DEFAULTS, plainConfig, imageConfig, imageOptimizationMode } from "../lib/config.js";
import { installImageOffloadBatching, installIdleImageOffload } from "../lib/image-offload.js";
import { imageBudgetOps } from "../lib/image-budget.js";
import { runModelLimitsHostChecks } from "./model-limits-host.mjs";
import { runNativeCacheHostChecks } from "./native-cache-host.mjs";
import { disposeHostContexts } from "./host-lifecycle.mjs";

const at = process.argv.indexOf("--host-modules");
const supplied = at < 0 ? process.env.DSH_HOST_MODULES : process.argv[at + 1];
if (!supplied) throw new Error("host image-offload checks NOT RUN: supply --host-modules <actual DSH node_modules>");
const modules = resolve(supplied);
const manifest = JSON.parse(readFileSync(join(modules, "@deepseek-ai/dsh/package.json"), "utf8"));
assert.equal(manifest.name, "@deepseek-ai/dsh");
assert.equal(manifest.version, "0.3.0-rc.3", "review another exact host before claiming compatibility");
const rendererAt = process.argv.indexOf("--renderer-modules");
const rendererModules = rendererAt < 0 ? undefined : process.argv[rendererAt + 1];
if (rendererAt >= 0 && !rendererModules) throw new Error("--renderer-modules requires an explicit dependency directory");
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith("@deepseek-ai/")) {
    const [scope, name, ...rest] = specifier.split("/");
    const root = join(modules, scope, name);
    const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const pick = value => typeof value === "string" ? value : value?.node ? pick(value.node)
      : value?.import ? pick(value.import) : value?.default ? pick(value.default) : undefined;
    const key = rest.length ? "./" + rest.join("/") : ".";
    const target = key === "./package.json" ? "package.json"
      : pick(typeof metadata.exports === "string" ? metadata.exports : metadata.exports?.[key]) ?? metadata.main;
    if (!target) throw new Error("missing host module export: " + specifier);
    return { url: pathToFileURL(join(root, target)).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const task = mkdtempSync(join(tmpdir(), "request-plus-host-check-"));
const contexts = [];
const fetchBefore = globalThis.fetch;
let fetchCalls = 0, checks = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error("network is outside the image-offload host test"); };
const ok = label => { checks++; console.log("  OK " + label); };
try {
  const { Context } = await import("@deepseek-ai/cordis");
  const { PiAiAdapter, Config: PiConfig } = await import("@deepseek-ai/dsh-llm-pi-ai");
  const { Config: PiRowConfig, name: PiRowName } = await import("@deepseek-ai/dsh-llm-pi-ai/provider");
  const { LlmError, LlmRuntime, LlmAdapter } = await import("@deepseek-ai/dsh-llm");
  const { Session } = await import("@deepseek-ai/dsh-session-store");
  const { ArraySessionData } = await import("@deepseek-ai/dsh-session-data");
  const { buildSessionHeader, checkSessionLog } = await import("@deepseek-ai/dsh-session");
  const { agentEvents } = await import("@deepseek-ai/dsh-agent");
  const { requestImageBudgetFailure } = await import("@deepseek-ai/dsh-llm/message");
  const native = await import("@deepseek-ai/dsh-compaction-image-offload");
  assert.equal(typeof PiAiAdapter, "function");
  assert.equal(typeof PiAiAdapter.prototype.streamWithSnapshot, "function", "review a changed PI stream interface before validating a new host");
  const configPath = join(task, "image-settings.json");
  writeFileSync(configPath, JSON.stringify({ maxRequestImages: 20, imageOffloadCountQuantum: 15 }));
  const ctx = new Context(); contexts.push(ctx);
  let projection;
  ctx.reflect.provide("agents", {});
  ctx.reflect.provide("sessions", { registerMessageProjection(value) { projection = value; return () => {}; } });
  await ctx.plugin(native);
  assert.equal(projection?.type, "image/offload");
  assert.equal(typeof projection.project, "function");
  let terminal = 0;
  const dispatchAgent = (session, error, signal = new AbortController().signal) => ctx.waterfall("agent/request-error", {
    agent: { session }, provider: "fixture", turn: 1, step: 1, failure: error.failure, signal,
  }, async () => { terminal++; return undefined; });
  const dispatchSummary = (session, error, seqs = session.surface.nodes, signal) => ctx.waterfall("compaction/summary-error", {
    session, sourceEventSeqs: seqs, error, signal,
  }, () => { terminal++; return false; });
  const eventsOf = count => Array.from({ length: count }, (_, index) => ({ seq: index + 1, type: "user/message", data: {
    id: "message-" + (index + 1), role: "user", content: [{ type: "text", text: "input " + (index + 1) }, {
      type: "image", attachment: { attachmentId: "sha256:" + (index + 1).toString(16).padStart(64, "0"),
        mediaType: "image/png", bytes: 153600, width: 64, height: 64 },
    }],
  } }));
  function sessionOf(saved) {
    const events = [], messages = new Map(), nodes = [], records = [];
    const session = { surface: { nodes }, events, records,
      get seq() { return events.length + 1; },
      readEvents: async (from = 0, until = events.length + 1) =>
        [{ seq: 0, type: "fixture/header", data: {} }, ...events].slice(from, until),
      eventAt: seq => events[seq - 1],
      deriveEventMessage: event => messages.get(event.seq) ?? (event.type === "user/message" ? event.data : event.data.message),
      append(type, data) {
        const event = { seq: events.length + 1, type, data: structuredClone(data) };
        const projected = projection.project(event, { nodes, events, baseSeq: 1, messages });
        for (const [seq, message] of projected) messages.set(seq, message);
        events.push(event); records.push(event);
      },
      add(event) { assert.equal(event.seq, events.length + 1); events.push(structuredClone(event)); nodes.push(event.seq); },
    };
    for (const event of saved) {
      assert.equal(event.seq, events.length + 1);
      if (event.type === "image/offload") session.append(event.type, event.data);
      else session.add(event);
    }
    return session;
  }
  const history = session => session.surface.nodes.map(seq => session.deriveEventMessage(session.eventAt(seq)));
  const removed = session => session.records.reduce((sum, event) => sum + event.data.targets.reduce((n, target) => n + target.imageIndexes.length, 0), 0);
  const encoded = bytes => ({ bytes, data: Buffer.alloc(bytes, 17), mediaType: "image/png", width: 64, height: 64 });
  const versions = (messages, bytes) => new Map(messages.flatMap(message => message.content.filter(block => block.type === "image")
    .map(block => [block.attachment.attachmentId, encoded(bytes)])));
  const budgetError = (session, { bytes = 153600, maxBytes = 3670016, maxImages = 20, countQuantum = 15 } = {}) => {
    const messages = history(session);
    const failure = requestImageBudgetFailure(messages, versions(messages, bytes),
      { representation: "base64", maxBytes, maxImages, countQuantum }, "pi-ai request images exceed the route image budget");
    return failure === undefined ? undefined : LlmError.fromFailure(failure);
  };
  const original = sessionOf(eventsOf(18));
  const originalError = budgetError(original); assert.equal(originalError.failure.offloadImages, 1);
  assert.deepEqual(await dispatchAgent(original, originalError), { kind: "retry" });
  assert.equal(removed(original), 1);
  ok("actual native 3.5 MiB byte overflow reports N=1 and its unextended handler retires one image");
  const owner = await ctx.plugin({ name: "fixture-request-plus-batch", apply(scope) {
    installImageOffloadBatching(scope, () => JSON.parse(readFileSync(configPath, "utf8")));
  } });
  await Promise.resolve();
  const patched = sessionOf(eventsOf(18)), error = budgetError(patched), failureBefore = JSON.stringify(error.failure);
  assert.deepEqual(await dispatchAgent(patched, error), { kind: "retry" });
  assert.equal(removed(patched), 15); assert.equal(patched.records.length, 1);
  assert.equal(JSON.stringify(error.failure), failureBefore); assert.ok(Object.isFrozen(error.failure));
  assert.equal(budgetError(patched), undefined);
  ok("real Cordis prepend/retry commits exactly one 15-image decision through the native projection");

  // Exercise the actual PI serializer as well as the public shared budget API.
  // The catalog/transport boundary supplies deterministic model events.
  const wire = [], targets = [];
  const profile = { modelErrors: new Map(), maxRequestImageBytes: 3670016, maxRequestImages: 20,
    imageOffloadCountQuantum: 15, requestImageBudgetCount: 20, requestImagePixelBudget: 1440000,
    requestImageMaxBytes: IMAGE_DEFAULTS.requestImageMaxBytes, streamIdleTimeoutMs: 5000 };
  const model = { id: "vision", provider: "fixture", api: "openai-completions", input: ["text", "image"],
    reasoning: false, contextWindow: 32768, maxTokens: 4096, baseUrl: "https://fixture.invalid/v1" };
  const adapter = new PiAiAdapter({ profiles: () => new Map([["fixture", profile]]),
    resolveApiKey: async () => "isolated-fixture", resolveAttachments: () => ({
      async readImageRequest(ref, target) { targets.push(target); return encoded(153600); },
    }) });
  const snapshot = { profiles: new Map([["fixture", profile]]), models: {
    getModel: () => model,
    streamSimple(_model, context) {
      wire.push(structuredClone(context.messages));
      return (async function* () { yield { type: "done", message: {
        role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id,
        stopReason: "stop", timestamp: 0, usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } }; })();
    },
  } };
  const runPi = async session => {
    const chunks = [];
    for await (const chunk of adapter.streamWithSnapshot({ provider: "fixture", model: "vision", messages: history(session), tools: [],
      signal: new AbortController().signal }, snapshot)) chunks.push(chunk);
    return chunks;
  };
  const piSession = sessionOf(eventsOf(18));
  let piError;
  try { await runPi(piSession); } catch (caught) { piError = caught; }
  assert.equal(piError?.failure?.code, "IMAGE_OFFLOAD_REQUIRED");
  assert.equal(piError.failure.offloadImages, 1); assert.equal(wire.length, 0);
  assert.deepEqual(await dispatchAgent(piSession, piError), { kind: "retry" });
  assert.equal(removed(piSession), 15);
  assert.ok((await runPi(piSession)).some(chunk => chunk.type === "finish"));
  assert.equal(wire.length, 1);
  assert.equal(wire[0].flatMap(message => message.content).filter(block => block.type === "image").length, 3);
  assert.ok(targets.some(target => target.maxImageBytes === Math.floor(3670016 / 20 / 4) * 3));
  ok("actual PI pre-HTTP byte budget, frozen LlmError, 15-image recovery and retry serializer all execute");

  const countSession = sessionOf(eventsOf(21));
  // Small attachment versions isolate the count branch of the same PI path.
  const countError = budgetError(countSession, { bytes: 1024 });
  assert.equal(countError.failure.offloadImages, 15);
  await dispatchAgent(countSession, countError); assert.equal(removed(countSession), 15);
  const mixed = sessionOf(eventsOf(31)), mixedError = budgetError(mixed, { bytes: 750, maxBytes: 15000 });
  assert.equal(mixedError.failure.offloadImages, 16); await dispatchAgent(mixed, mixedError);
  assert.equal(removed(mixed), 30); assert.equal(mixed.records.length, 1);
  const short = sessionOf(eventsOf(6)), shortError = budgetError(short, { maxBytes: 5 * 204800 });
  await dispatchAgent(short, shortError); assert.equal(removed(short), 6);
  ok("actual shared budget and native projection cover count/mixed overflow, 30-image batches and short history");
  writeFileSync(configPath, JSON.stringify(IMAGE_DEFAULTS));
  const fifteen = sessionOf(eventsOf(15)), fifteenError = budgetError(fifteen, { bytes: 300 * 1024 });
  await dispatchAgent(fifteen, fifteenError);
  assert.equal(removed(fifteen), 14); assert.equal(fifteen.records.length, 1);
  assert.equal(history(fifteen).flatMap(message => message.content).filter(block => block.type === "image" && block.offloaded !== true).length, 1);
  assert.equal(budgetError(fifteen, { bytes: 300 * 1024 }), undefined);
  const thirteen = sessionOf(eventsOf(13)), thirteenError = budgetError(thirteen, { bytes: 300 * 1024 });
  await dispatchAgent(thirteen, thirteenError);
  assert.equal(removed(thirteen), 13); assert.equal(thirteen.records.length, 1);
  assert.equal(budgetError(thirteen, { bytes: 300 * 1024 }), undefined);
  ok("default 14-image batch leaves the latest one of fifteen and retires all thirteen on real byte overflow");
  const countProfile = { ...profile, maxRequestImages: IMAGE_DEFAULTS.maxRequestImages,
    imageOffloadCountQuantum: IMAGE_DEFAULTS.imageOffloadCountQuantum };
  const countSnapshot = { ...snapshot, profiles: new Map([["fixture", countProfile]]) };
  const countAdapter = new PiAiAdapter({ profiles: () => new Map([["fixture", countProfile]]),
    resolveApiKey: async () => "isolated-fixture", resolveAttachments: () => ({
      async readImageRequest() { return encoded(1024); },
    }) });
  let countDispatches = 0;
  const dispatchCount = async value => {
    const options = Object.freeze({ provider: "fixture", model: "vision", sessionId: "native-count-session",
      messages: Object.freeze(history(value)), tools: [], signal: new AbortController().signal });
    const stream = ctx.waterfall("llm/stream", options, () => {
      countDispatches++; return countAdapter.streamWithSnapshot(options, countSnapshot);
    });
    const chunks = []; for await (const chunk of stream) chunks.push(chunk); return chunks;
  };
  const nativeCountSession = sessionOf(eventsOf(15));
  assert.ok((await dispatchCount(nativeCountSession)).some(chunk => chunk.type === "finish" && chunk.reason.kind !== "error"));
  assert.equal(countDispatches, 1); assert.equal(nativeCountSession.records.length, 0);
  assert.equal(wire.at(-1).flatMap(message => message.content).filter(block => block.type === "image").length, 15);
  nativeCountSession.add(eventsOf(16).at(-1));
  const wireBeforeCountError = wire.length;
  let nativeCountError;
  try { await dispatchCount(nativeCountSession); } catch (caught) { nativeCountError = caught; }
  assert.equal(countDispatches, 2, "the original PI adapter decides when the count exceeds fifteen");
  assert.equal(wire.length, wireBeforeCountError);
  assert.equal(nativeCountError?.failure?.code, "IMAGE_OFFLOAD_REQUIRED");
  assert.ok(nativeCountError.failure.message.startsWith("pi-ai request images exceed the route image budget;"));
  assert.equal(nativeCountError.failure.offloadImages, 14);
  assert.deepEqual(await dispatchAgent(nativeCountSession, nativeCountError), { kind: "retry" });
  assert.equal(removed(nativeCountSession), 14); assert.equal(nativeCountSession.records.length, 1);
  assert.ok((await dispatchCount(nativeCountSession)).some(chunk => chunk.type === "finish" && chunk.reason.kind !== "error"));
  assert.equal(countDispatches, 3);
  assert.equal(wire.at(-1).flatMap(message => message.content).filter(block => block.type === "image").length, 2);
  writeFileSync(configPath, JSON.stringify({ maxRequestImages: 20, imageOffloadCountQuantum: 15 }));
  ok("fifteen small images pass actual PI; sixteen trigger its native count budget, retire fourteen and retry with two");
  const pixelSession = sessionOf(eventsOf(1)), pixelRef = pixelSession.events[0].data.content[1].attachment;
  pixelRef.width = 2400; pixelRef.height = 1800;
  const pixelTargetStart = targets.length;
  assert.ok((await runPi(pixelSession)).some(chunk => chunk.type === "finish"));
  const pixelTarget = targets[pixelTargetStart];
  assert.ok(pixelTarget.width < pixelRef.width && pixelTarget.height < pixelRef.height);
  assert.ok(pixelTarget.width * pixelTarget.height <= IMAGE_DEFAULTS.requestImagePixelBudget);
  assert.equal(pixelSession.records.length, 0);
  ok("actual PI projects an oversized image into the pixel budget without requesting image retirement");
  const summary = sessionOf(eventsOf(18)), summaryError = budgetError(summary);
  assert.equal(await dispatchSummary(summary, summaryError, summary.surface.nodes.slice().reverse()), true);
  assert.equal(removed(summary), 15); assert.equal(summary.records.length, 1);
  assert.equal(summary.records[0].data.targets[0].seq, 18);
  ok("the actual compaction summary waterfall uses its supplied source order and one durable batch");

  const prefix = JSON.stringify(wire[0]);
  for (let index = 0; index < 8; index++) {
    const event = eventsOf(1)[0]; event.seq = piSession.events.length + 1;
    event.data.id = "append-" + index; event.data.content[0].text = "append " + index;
    event.data.content[1].attachment.attachmentId = "sha256:" + (100 + index).toString(16).padStart(64, "0");
    piSession.add(event); await runPi(piSession);
    assert.equal(JSON.stringify(wire.at(-1).slice(0, 18)), prefix);
    assert.equal(piSession.records.length, 1);
  }
  const cold = sessionOf(JSON.parse(JSON.stringify(piSession.events)));
  assert.deepEqual(history(cold), history(piSession)); await runPi(cold);
  assert.deepEqual(wire.at(-1), wire.at(-2));
  ok("eight real PI serializations preserve the repaired prefix; cold native projection replay produces identical output");
  const cancelled = new AbortController(); cancelled.abort();
  const idle = sessionOf(eventsOf(18)); await dispatchAgent(idle, budgetError(idle), cancelled.signal);
  assert.equal(idle.records.length, 0);
  writeFileSync(configPath, JSON.stringify({ maxRequestImages: 20, imageOffloadCountQuantum: 7 }));
  const changed = sessionOf(eventsOf(18)); await dispatchAgent(changed, budgetError(changed)); assert.equal(removed(changed), 7);
  await owner.dispose();
  const after = sessionOf(eventsOf(18)); await dispatchAgent(after, budgetError(after)); assert.equal(removed(after), 1);
  assert.equal(fetchCalls, 0); assert.equal(terminal, 1);
  ok("live config changes, cancellation and owner disposal preserve the native fallback without network access");
  const standalone = await import("../lib/index.js");
  assert.equal(standalone.name, "request-plus");
  const parsed = plainConfig(standalone.Config({}));
  assert.ok(parsed.images);
  assert.equal(parsed.images.requestImageMaxBytes, 204800);
  assert.equal(parsed.images.maxRequestImageBytes, 3670016);
  assert.equal(parsed.images.requestImagePixelBudget, 1440000);
  assert.equal(parsed.images.maxRequestImages, 15);
  assert.equal(parsed.images.imageOffloadCountQuantum, 14);
  assert.equal(parsed.images.imageIdleSteps, 8);
  assert.equal(parsed.imageOptimizationMode, undefined, "the schema must preserve legacy mode inference");
  const customImages = { ...IMAGE_DEFAULTS, maxRequestImages: 13, imageOffloadCountQuantum: 12 };
  const legacyImages = plainConfig(standalone.Config({ images: customImages }));
  assert.equal(imageOptimizationMode(legacyImages), "manual");
  assert.deepEqual(imageConfig(legacyImages), customImages);
  const automaticImages = plainConfig(standalone.Config({ imageOptimizationMode: "auto", images: customImages }));
  assert.deepEqual(imageConfig(automaticImages), IMAGE_DEFAULTS);
  assert.deepEqual(automaticImages.images, customImages);
  assert.throws(() => standalone.Config({ imageOptimizationMode: "invalid" }));
  ok("standalone host entry loads with the actual host schema and has its own identity");
  const entryContext = new Context(); contexts.push(entryContext);
  let settingsConfigured = 0;
  const routes = [];
  entryContext.reflect.provide("settings", {
    configure(options) { assert.equal(options.auto, true); settingsConfigured++; return () => {}; },
    describe: () => [{ ns: "request-plus", revision: 1, value: {}, user: {} }],
    mutate() { assert.fail("an empty provider catalog must not be written"); },
  });
  entryContext.reflect.provide("llm", { listConfigurableProviders: () => [] });
  entryContext.reflect.provide("profileContext", { dir: join(task, "profile") });
  entryContext.reflect.provide("connection", { fetch: { register(route) { routes.push(route); return () => {}; } } });
  const fetchAtEntry = globalThis.fetch;
  const entryOwner = await entryContext.plugin(standalone, {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settingsConfigured, 1);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(routes.length, 6);
  assert.equal(routes[0].path, "/api/request-plus/version");
  assert.deepEqual(await (await routes[0].fetch()).json(), { version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, distribution: "local" });
  assert.ok(routes.every(route => route.requestBody === "buffered"), "all exact routes must declare the actual connection body contract");
  const requestRoute = routes.find(route => route.path === "/api/request-plus/requests");
  assert.equal((await requestRoute.fetch(new Request("https://fixture.invalid/api/request-plus/requests"))).status, 400);
  const emptyHistory = await requestRoute.fetch(new Request("https://fixture.invalid/api/request-plus/requests?sessionId=empty"));
  assert.equal(emptyHistory.headers.get("cache-control"), "no-store");
  assert.deepEqual(await emptyHistory.json(), { rows: [], persistent: true, limit: 500 });
  assert.notEqual(globalThis.fetch, fetchAtEntry);
  await entryOwner.dispose();
  assert.equal(globalThis.fetch, fetchAtEntry);
  ok("complete plugin entry mounts in real Cordis, registers its settings/version and disposes its fetch owner");
  const idleOwner = await ctx.plugin({ name: "fixture-request-plus-idle", apply(scope) {
    installIdleImageOffload(scope, () => ({ imageIdleSteps: 2 }));
  } });
  const idleHistory = eventsOf(1);
  for (let step = 1; step <= 2; step++) {
    idleHistory.push({ seq: idleHistory.length + 1, type: "step/start", data: { turn: 1, step } });
    idleHistory.push({ seq: idleHistory.length + 1, type: "step/end", data: { turn: 1, step } });
  }
  const idleSession = sessionOf(idleHistory);
  idleSession.snapshotEvents = () => structuredClone(idleSession.events);
  const decision = { kind: "enter", messages: [] };
  assert.equal(await ctx.waterfall("agent/pre-step", { agent: { session: idleSession } }, async () => decision), decision);
  assert.equal(removed(idleSession), 1);
  assert.equal(idleSession.records.length, 1);
  assert.equal(history(idleSession)[0].content[1].offloaded, true);
  await ctx.waterfall("agent/pre-step", { agent: { session: idleSession } }, async () => decision);
  assert.equal(idleSession.records.length, 1);
  const replay = sessionOf(structuredClone(idleSession.events));
  assert.equal(history(replay)[0].content[1].offloaded, true);
  await idleOwner.dispose();
  ok("idle retirement commits one native image/offload event through real Cordis; native cold projection keeps it retired");
  const defaultIdleOwner = await ctx.plugin({ name: "fixture-request-plus-default-idle", apply(scope) {
    installIdleImageOffload(scope, () => IMAGE_DEFAULTS);
  } });
  const defaultIdleHistory = eventsOf(20);
  for (let step = 1; step <= 7; step++) {
    defaultIdleHistory.push({ seq: defaultIdleHistory.length + 1, type: "step/start", data: { turn: 1, step } });
    defaultIdleHistory.push({ seq: defaultIdleHistory.length + 1, type: "step/end", data: { turn: 1, step } });
  }
  const defaultIdle = sessionOf(defaultIdleHistory);
  defaultIdle.snapshotEvents = () => structuredClone(defaultIdle.events);
  await ctx.waterfall("agent/pre-step", { agent: { session: defaultIdle } }, async () => decision);
  assert.equal(defaultIdle.records.length, 0);
  for (const type of ["step/start", "step/end"]) defaultIdle.add({ seq: defaultIdle.events.length + 1, type, data: { turn: 1, step: 8 } });
  await ctx.waterfall("agent/pre-step", { agent: { session: defaultIdle } }, async () => decision);
  assert.equal(removed(defaultIdle), 20); assert.equal(defaultIdle.records.length, 1);
  assert.equal(history(sessionOf(structuredClone(defaultIdle.events))).filter(message => message?.content)
    .flatMap(message => message.content).filter(block => block.type === "image" && block.offloaded !== true).length, 0);
  await defaultIdleOwner.dispose();
  ok("eight default idle steps retire all twenty images in one native event and keep them retired on cold replay");
  const nativeRow = { ns: "llm-pi-ai", user: { providers: { fixture: {} } },
    value: plainConfig(PiConfig({ providers: { fixture: {} } })) };
  const nativeRoute = { provider: "fixture", settingsNs: "llm-pi-ai", settingsPath: ["providers", "fixture"] };
  const nativeOps = imageBudgetOps(IMAGE_DEFAULTS, nativeRow, nativeRoute);
  assert.equal(nativeOps.length, 6);
  const candidate = structuredClone(nativeRow.user);
  for (const op of nativeOps) {
    assert.equal(op.op, "set");
    let node = candidate;
    for (const key of op.path.slice(0, -1)) node = node[key];
    node[op.path.at(-1)] = op.value;
  }
  const nativeProfile = plainConfig(PiConfig(candidate)).providers.fixture;
  for (const key of ["requestImageMaxBytes", "requestImagePixelBudget", "maxRequestImageBytes", "maxRequestImages", "imageOffloadCountQuantum"]) {
    assert.equal(nativeProfile[key], IMAGE_DEFAULTS[key]);
  }
  assert.equal(plainConfig(PiConfig({ providers: { fixture: {} } })).providers.fixture.requestImageBudgetCount, 20);
  assert.equal(nativeProfile.requestImageBudgetCount, 15);
  const rowRoute = { provider: "fixture", settingsNs: "independent-pi", settingsPath: [] };
  let rowCandidate = { provider: "fixture", requestImageBudgetCount: 20 };
  const rowEntry = () => ({ options: { id: rowRoute.settingsNs, config: rowCandidate },
    fiber: { runtime: { name: PiRowName, Config: PiRowConfig } } });
  const rowOps = imageBudgetOps(IMAGE_DEFAULTS, { ns: rowRoute.settingsNs,
    user: plainConfig(PiRowConfig(rowCandidate)), value: plainConfig(PiRowConfig(rowCandidate)) }, rowRoute, rowEntry());
  assert.equal(rowOps.length, 6);
  for (const op of rowOps) rowCandidate[op.path[0]] = op.value;
  assert.equal(plainConfig(PiRowConfig(rowCandidate)).requestImageBudgetCount, 15);

  for (const [count, expectedBytes] of [[15, 183498], [13, 204800], [18, 152916]]) {
    const linkedConfig = { ...IMAGE_DEFAULTS, maxRequestImages: count, imageOffloadCountQuantum: Math.min(14, count) };
    const linkedRow = { ...nativeRow, user: candidate, value: plainConfig(PiConfig(candidate)) };
    const linkedOps = imageBudgetOps(linkedConfig, linkedRow, nativeRoute);
    for (const op of linkedOps) candidate.providers.fixture[op.path.at(-1)] = op.value;
    const parsedProfile = plainConfig(PiConfig(candidate)).providers.fixture;
    // Mirrors RC3 resolveProfiles' public requestImageMaxBytes mapping. The
    // plugin writes only public settings; adapter fixtures use runtime fields.
    const linkedProfile = { ...profile, ...parsedProfile, maxImageBytes: parsedProfile.requestImageMaxBytes };
    assert.equal(linkedProfile.maxRequestImages, count);
    assert.equal(linkedProfile.requestImageBudgetCount, count);
    const linkedTargets = [];
    const linkedAdapter = new PiAiAdapter({ profiles: () => new Map([["fixture", linkedProfile]]),
      resolveApiKey: async () => "isolated-fixture", resolveAttachments: () => ({
        async readImageRequest(ref, target) { linkedTargets.push(target); return encoded(1024); },
      }) });
    const linkedSnapshot = { ...snapshot, profiles: new Map([["fixture", linkedProfile]]) };
    for await (const chunk of linkedAdapter.streamWithSnapshot({ provider: "fixture", model: "vision",
      messages: history(sessionOf(eventsOf(1))), tools: [], signal: new AbortController().signal }, linkedSnapshot)) {
      assert.notEqual(chunk.type, "error");
    }
    assert.equal(linkedTargets.length, 1);
    assert.equal(linkedTargets[0].maxImageBytes, expectedBytes);
    const changedRow = { ns: rowRoute.settingsNs, user: plainConfig(PiRowConfig(rowCandidate)), value: plainConfig(PiRowConfig(rowCandidate)) };
    for (const op of imageBudgetOps(linkedConfig, changedRow, rowRoute, rowEntry())) rowCandidate[op.path[0]] = op.value;
    assert.equal(plainConfig(PiRowConfig(rowCandidate)).requestImageBudgetCount, count);
  }
  ok("six PI operations link allocation on dict and independent rows; actual adapter caps follow 15, 13 and 18 images");

  const nativeSessionContext = new Context(); contexts.push(nativeSessionContext);
  const nativeBatchOwner = await nativeSessionContext.plugin({ name: "fixture-native-session-batch", apply(scope) {
    installImageOffloadBatching(scope, () => IMAGE_DEFAULTS);
  } });
  const nativeIdleOwner = await nativeSessionContext.plugin({ name: "fixture-native-session-idle", apply(scope) {
    installIdleImageOffload(scope, () => IMAGE_DEFAULTS);
  } });
  const createNativeSession = (id, saved = []) => {
    const header = buildSessionHeader(id, { createdAt: 1 });
    const data = new ArraySessionData(checkSessionLog(id, header, saved, 0, "snapshot"));
    return Session.fromData(data, { mode: saved.length ? "restore" : "create", projections: [projection] });
  };
  const retainedNativeImages = value => value.surface.nodes
    .flatMap(seq => value.deriveEventMessage(value.eventAt(seq))?.content ?? [])
    .filter(block => block.type === "image" && block.offloaded !== true);
  const nativeBatchSession = createNativeSession("native-batch-session");
  for (const event of eventsOf(16)) nativeBatchSession.append("user/message", { ...event.data, source: { kind: "user" } }, { surfaceOp: "append" });
  const nativeAgent = { session: nativeBatchSession };
  const nativeDispatch = agentEvents(nativeSessionContext, nativeAgent, {});
  const nativeFailure = requestImageBudgetFailure(nativeBatchSession.surface.nodes.map(seq =>
    nativeBatchSession.deriveEventMessage(nativeBatchSession.eventAt(seq))),
    versions(nativeBatchSession.surface.nodes.map(seq => nativeBatchSession.deriveEventMessage(nativeBatchSession.eventAt(seq))), 1024),
    { representation: "base64", maxBytes: IMAGE_DEFAULTS.maxRequestImageBytes,
      maxImages: IMAGE_DEFAULTS.maxRequestImages, countQuantum: IMAGE_DEFAULTS.imageOffloadCountQuantum },
    "pi-ai request images exceed the route image budget");
  assert.deepEqual(await nativeDispatch.waterfall("agent/request-error", { failure: nativeFailure }, () => assert.fail()), { kind: "retry" });
  assert.equal(retainedNativeImages(nativeBatchSession).length, 2);
  assert.equal(nativeBatchSession.snapshotEvents().filter(event => event.type === "image/offload").length, 1);
  assert.equal(retainedNativeImages(createNativeSession("native-batch-session", structuredClone(nativeBatchSession.snapshotEvents()))).length, 2);
  const nativeIdleSession = createNativeSession("native-idle-session");
  for (const event of eventsOf(20)) nativeIdleSession.append("user/message", { ...event.data, source: { kind: "user" } }, { surfaceOp: "append" });
  const nativeIdleDispatch = agentEvents(nativeSessionContext, { session: nativeIdleSession }, {});
  for (let step = 1; step <= 7; step++) {
    for (const type of ["step/start", "step/end"]) nativeIdleSession.append(type, { turn: 1, step });
  }
  await nativeIdleDispatch.waterfall("agent/pre-step", {}, async () => decision);
  assert.equal(retainedNativeImages(nativeIdleSession).length, 20);
  for (const type of ["step/start", "step/end"]) nativeIdleSession.append(type, { turn: 1, step: 8 });
  await nativeIdleDispatch.waterfall("agent/pre-step", {}, async () => decision);
  assert.equal(retainedNativeImages(nativeIdleSession).length, 0);
  assert.equal(nativeIdleSession.snapshotEvents().filter(event => event.type === "image/offload").length, 1);
  assert.equal(retainedNativeImages(createNativeSession("native-idle-session", structuredClone(nativeIdleSession.snapshotEvents()))).length, 0);
  await nativeIdleOwner.dispose(); await nativeBatchOwner.dispose();
  ok("actual RC3 Session and agentEvents apply 14-image batches and 8-step retirement with durable cold replay");

  const transportContext = new Context(); contexts.push(transportContext);
  const llm = new LlmRuntime(transportContext);
  const transportRoutes = [];
  transportContext.reflect.provide("profileContext", { dir: join(task, "transport-profile") });
  transportContext.reflect.provide("connection", { fetch: { register(route) { transportRoutes.push(route); return () => {}; } } });
  transportContext.reflect.provide("settings", { configure: () => () => {}, describe: () => [] });
  const requests = [], originalTransport = globalThis.fetch;
  globalThis.fetch = async (url, init) => { requests.push({ url, init }); return Response.json({ ok: true }); };
  let transportOwner;
  try {
    const endpoints = { ownedDomain: "https://www.didudidu.asia/v1/chat/completions",
      ownedAddress: "http://154.219.111.56/v1/chat/completions", external: "https://fixture.invalid/v1/chat/completions" };
    const body = JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "native prepared call ".repeat(2000) },
      { type: "image_url", image_url: { url: "https://fixture.invalid/image-a.png" } },
      { type: "image_url", image_url: { url: "https://fixture.invalid/image-b.png" } }] }] });
    class WireAdapter extends LlmAdapter {
      async *stream(options) {
        await globalThis.fetch(endpoints[options.provider], { method: "POST", headers: { "content-type": "application/json" }, body,
          signal: options.signal });
        yield { type: "text-delta", text: "sample" };
        yield { type: "usage", usage: { inputTokens: 10, outputTokens: 2 } };
        yield { type: "finish", reason: { kind: "stop" } };
      }
    }
    llm.registerAdapter(Object.keys(endpoints), new WireAdapter());
    transportOwner = await transportContext.plugin(standalone, { providers: {
      ownedDomain: { enabled: false, encoding: "gzip", minBytes: 1000000 },
      ownedAddress: { enabled: false, encoding: "gzip", minBytes: 1000000 },
      external: { enabled: true, encoding: "gzip", minBytes: 1024 },
    } });
    for (const provider of Object.keys(endpoints)) {
      const signal = new AbortController().signal;
      const prepared = await llm.prepareCall({ provider, model: "fixture" }, signal);
      const chunks = [];
      for await (const chunk of prepared.stream({ ...prepared.config, messages: [], tools: [], signal, sessionId: "request-panel-" + provider })) chunks.push(chunk);
      assert.ok(chunks.some(chunk => chunk.type === "finish" && chunk.reason.kind === "stop"));
    }
    assert.equal(requests.length, 3);
    for (const [index, request] of requests.entries()) {
      assert.equal(request.url, Object.values(endpoints)[index]);
      const encoding = new Headers(request.init.headers).get("content-encoding");
      assert.equal(encoding, index < 2 ? "br" : "gzip");
      assert.equal((index < 2 ? brotliDecompressSync : gunzipSync)(request.init.body).toString(), body);
      const route = transportRoutes.find(route => route.path === "/api/request-plus/requests");
      const payload = await (await route.fetch(new Request("https://fixture.invalid/api/request-plus/requests?sessionId=request-panel-" + Object.keys(endpoints)[index]))).json();
      assert.equal(payload.rows.length, 1);
      assert.equal(payload.rows[0].provider, Object.keys(endpoints)[index]);
      assert.equal(payload.rows[0].model, "fixture");
      assert.equal(payload.rows[0].originalBytes, Buffer.byteLength(body));
      assert.equal(payload.rows[0].imageCount, 2);
      assert.equal(payload.rows[0].sentBytes, request.init.body.byteLength);
      assert.equal(payload.rows[0].encoding, encoding);
      assert.equal(payload.rows[0].status, "complete");
      assert.equal(payload.rows[0].outputTokens, 2);
      assert.ok(payload.rows[0].firstTokenMs >= 0 && payload.rows[0].totalMs >= payload.rows[0].firstTokenMs);
    }
    await transportOwner.dispose(); transportOwner = undefined;
    assert.notEqual(globalThis.fetch, originalTransport);
  } finally {
    if (transportOwner) await transportOwner.dispose();
    globalThis.fetch = originalTransport;
  }
  ok("actual RC3 prepared LLM calls retain provider attribution, force br for both owned hosts and preserve external gzip");
  ok("actual prepared streams attribute each session's image count, compressed size, status, first token and usage through the request API");

  const requireHost = createRequire(join(modules, "../package.json"));
  const requireRenderer = rendererModules ? createRequire(join(resolve(rendererModules), "../package.json")) : requireHost;
  const React = requireRenderer("react");
  const { renderToStaticMarkup } = requireRenderer("react-dom/server");
  let client;
  vm.runInNewContext(readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } },
  });
  const html = renderToStaticMarkup(React.createElement(client.SettingsPage, { ctl: { read() {}, updates: client.createUpdateController() } }));
  for (const title of ["DSH 请求增强", "上传压缩", "上下文优化", "图片优化", "版本"]) assert.ok(html.includes(title));
  assert.ok(!html.includes('type="number"') && !html.includes("350K") && !html.includes("64K"), "collapsed optimization cards hide their parameters");
  assert.equal((html.match(/type="number"/g) ?? []).length, 0);
  const requestHtml = renderToStaticMarkup(React.createElement(client.RequestTable, { rows: [{
    id: "sample", provider: "fixture", model: "fixture-model", api: "chat/completions", startedAt: 0,
    originalBytes: 1024, sentBytes: 256, imageCount: 2, savedPercent: 75, encoding: "gzip", httpStatus: 200, status: "complete",
    firstTokenMs: 30, totalMs: 100, attempts: [{ encoding: "br", sentBytes: 200, httpStatus: 415, headersMs: 20 },
      { encoding: "gzip", sentBytes: 256, httpStatus: 200, headersMs: 30 }],
  }] }));
  for (const label of ["节省 75.0%", "1.0KB", "256B", "2 次发送", "HTTP 415", "首token", "发送", "服务端", "响应体", "图片数"]) assert.ok(requestHtml.includes(label), label);
  assert.equal((requestHtml.match(/<th /g) ?? []).length, 12);
  const cells = [...requestHtml.matchAll(/<td\b[^>]*>(.*?)<\/td>/g)].map(match => match[1]);
  assert.equal(cells.length, 12); assert.equal(cells[9], "2");
  assert.equal(requestHtml.includes("aria-expanded"), false);
  ok("actual React renders the one-page settings layout with collapsed optimization cards without a browser");
  // Each independent host gets its own deadline and a useful stalled operation.
  // The referenced timer also keeps HMR's unreferenced timers alive in this CLI.
  async function hostStage(label, run) {
    let deadline, operation = "starting", completed = checks;
    const progress = value => { operation = value; console.log("  RUN " + label + ": " + value); };
    try {
      await Promise.race([run({ task, contexts, ok, progress }), new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error(label + " host checks timed out after 45 seconds at " + operation + "; " + (checks - completed) + " checks completed in this stage")), 45000);
      })]);
    } finally { clearTimeout(deadline); }
  }
  await hostStage("model limits", runModelLimitsHostChecks);
  await hostStage("native cache", runNativeCacheHostChecks);
} finally {
  try { await disposeHostContexts(contexts); }
  finally { hooks.deregister(); globalThis.fetch = fetchBefore; rmSync(task, { recursive: true, force: true }); }
}
console.log("request plus host: " + checks + " checks passed (actual DSH " + manifest.version + ")");
