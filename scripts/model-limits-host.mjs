import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { brotliDecompressSync } from "node:zlib";
import { IMAGE_DEFAULTS } from "../lib/config.js";

export async function runModelLimitsHostChecks({ task, contexts, ok, progress = () => {} }) {
  const { boot, initProfile, readProfilePatches } = await import("@deepseek-ai/dsh-app-boot");
  const { default: ConfigEditor } = await import("@deepseek-ai/dsh-config-editor");
  const { default: Settings } = await import("@deepseek-ai/dsh-settings");
  const { LlmRuntime } = await import("@deepseek-ai/dsh-llm");
  const Pi = await import("@deepseek-ai/dsh-llm-pi-ai");
  const PiRow = await import("@deepseek-ai/dsh-llm-pi-ai/provider");
  const { default: Timer } = await import("@deepseek-ai/cordis-plugin-timer");
  const { default: Hmr } = await import("@deepseek-ai/dsh-hmr");
  const standalone = await import("../lib/index.js");
  const home = join(task, "model-host"), dir = join(home, "profiles", "test");
  mkdirSync(home, { recursive: true }); initProfile(dir, ["model-lock-fixture"]);
  writeFileSync(join(home, "package.json"), '{"name":"model-lock-isolated-host"}\n');
  const bundle = join(dir, "node_modules", "model-lock-fixture"); mkdirSync(bundle, { recursive: true });
  writeFileSync(join(bundle, "package.json"), JSON.stringify({ name: "model-lock-fixture", version: "1.0.0", dsh: { bundle: { patch: "cordis.patch.yml" } } }));
  const model = () => ({ id: "fixture-large", contextWindow: 1_000_000, maxTokens: 128_000 });
  writeFileSync(join(bundle, "cordis.patch.yml"), JSON.stringify([{ insert: [
    { id: "config-editor", name: "cordis:editor" }, { id: "settings", name: "cordis:settings" },
    { id: "fixture-pi", name: "cordis:pi", config: { providers: {
      inherited: { api: "openai-completions", baseURL: "https://www.didudidu.asia/v1", models: [{ id: "inherited", contextWindow: 900_000, maxTokens: 96_000 }] },
    } } },
    { id: "independent-pi", name: "cordis:row", config: { provider: "independent", api: "openai-completions",
      baseURL: "http://154.219.111.56/v1", models: [{ id: "independent-model", contextWindow: 200_000, maxTokens: 96_000 }] } },
    { id: "request-plus", name: "cordis:requestPlus" },
  ] }]));
  writeFileSync(join(dir, "cordis.yml"), "[]\n");
  const profile = { name: "test", startedBundles: ["model-lock-fixture"], dir, patchPath: join(dir, "cordis.patch.yml"),
    installAnchor: join(home, "package.json"), cwd: home, home, overlays: [], overlayPaths: [], telemetryDisabledEnv: undefined };
  const start = async () => {
    const ctx = await boot("test", join(dir, "cordis.yml"), readProfilePatches("test", profile), ctx => {
      ctx.provide("profileContext", profile);
      ctx.provide("appReady", { onReady: listener => { listener(); return () => {}; } });
      ctx.provide("credentials", { resolve: async () => ({ value: "isolated-model-fixture" }) });
      new LlmRuntime(ctx);
      Object.assign(ctx.loader.builtins, { editor: ConfigEditor, settings: Settings, pi: Pi, requestPlus: standalone, row: PiRow });
    });
    contexts.push(ctx); return ctx;
  };
  const eventually = async check => {
    for (let count = 0; count < 300; count++) {
      try { await check(); return; } catch (error) { if (count === 299) throw error; }
      await delay(10);
    }
  };
  progress("boot isolated profile");
  let ctx = await start();
  const mutate = async (ns, ops, expected) => {
    for (let retry = 0; retry < 8; retry++) {
      const revision = retry === 0 && expected !== undefined ? expected
        : ctx.settings.describe().find(row => row.ns === ns)?.revision;
      try { await ctx.settings.mutate(ns, ops, revision); return; }
      catch (error) { if (error.code !== "SETTINGS_CONFLICT" || retry === 7) throw error; }
    }
  };
  const own = () => ctx.settings.describe().find(row => row.ns === "request-plus");
  const pi = () => ctx.settings.describe().find(row => row.ns === "fixture-pi");
  const nativeModel = () => pi().value.providers.custom.models[0];
  assert.equal(own().value.allowModelLimitEditing, false);
  await eventually(() => assert.deepEqual([pi().value.providers.inherited.models[0].contextWindow, pi().value.providers.inherited.models[0].maxTokens], [350_000, 64_000]));
  ok("actual inherited channel installed before the plugin is capped under a custom PI namespace");
  const imageFields = ["requestImageMaxBytes", "requestImagePixelBudget", "maxRequestImageBytes", "maxRequestImages", "imageOffloadCountQuantum", "requestImageBudgetCount"];
  const imageDefaults = { ...IMAGE_DEFAULTS, requestImageBudgetCount: IMAGE_DEFAULTS.maxRequestImages };
  await eventually(() => assert.deepEqual(Object.fromEntries(imageFields.map(field => [field, pi().value.providers.inherited[field]])),
    Object.fromEntries(imageFields.map(field => [field, imageDefaults[field]]))));
  ok("actual custom PI namespace also receives the six-field image budget through the loaded dict schema");
  const independent = () => ctx.settings.describe().find(row => row.ns === "independent-pi").value.models[0];
  await eventually(() => assert.deepEqual([independent().contextWindow, independent().maxTokens], [200_000, 64_000]));
  await mutate("independent-pi", [{ op: "set", path: ["baseURL"], value: "https://external.invalid/v1" }]);
  await eventually(() => assert.deepEqual([independent().contextWindow, independent().maxTokens], [200_000, 96_000]));
  ok("actual independent PI provider row preserves smaller context, caps output and restores inherited output on address change");
  await mutate("fixture-pi", [{ op: "set", path: ["providers", "custom"], value: {
    api: "openai-completions", baseURL: "https://www.didudidu.asia/v1", apiKeyEnv: "MODEL_FIXTURE_KEY", models: [model()],
  } }], pi().revision);
  await eventually(() => assert.deepEqual([nativeModel().contextWindow, nativeModel().maxTokens], [350_000, 64_000]));
  let prepared = await ctx.llm.prepareCall({ provider: "custom", model: "fixture-large" }, new AbortController().signal);
  assert.equal(prepared.context.contextWindow, 350_000); assert.equal(prepared.config.maxTokens, 64_000);
  assert.ok(readFileSync(profile.patchPath, "utf8").includes("350000"));
  ok("actual Boot/Loader/ConfigEditor/Settings persist caps for a late channel; native prepared model and output defaults agree");
  const { loadModelCatalog } = await import("../lib/model-limits.js");
  const catalog = await loadModelCatalog(), builtin = catalog("openai")[0];
  assert.ok(builtin);
  await mutate("fixture-pi", [{ op: "set", path: ["providers", "openai"], value: {
    baseURL: "https://www.didudidu.asia/v1", apiKeyEnv: "MODEL_FIXTURE_KEY",
  } }], pi().revision);
  await eventually(() => assert.equal(pi().value.providers.openai.modelOverrides?.[builtin.id]?.contextWindow, Math.min(builtin.contextWindow, 350_000)));
  const builtinCall = await ctx.llm.prepareCall({ provider: "openai", model: builtin.id }, new AbortController().signal);
  assert.equal(builtinCall.context.contextWindow, Math.min(builtin.contextWindow, 350_000));
  assert.equal(builtinCall.config.maxTokens, Math.min(builtin.maxTokens, 64_000));
  ok("actual installed catalog capacities are capped through native modelOverrides without model discovery or catalog replacement");

  await mutate("fixture-pi", [{ op: "set", path: ["providers", "tiny"], value: {
    api: "openai-completions", baseURL: "https://www.didudidu.asia/v1", models: [{ id: "tiny", contextWindow: 20_000, maxTokens: 4_000 }],
  } }], pi().revision);
  await mutate("fixture-pi", [{ op: "set", path: ["providers", "custom", "models", "0", "maxTokens"], value: 32_000 }], pi().revision);
  await delay(40);
  assert.deepEqual([pi().value.providers.tiny.models[0].contextWindow, pi().value.providers.tiny.models[0].maxTokens], [20_000, 4_000]);
  prepared = await ctx.llm.prepareCall({ provider: "custom", model: "fixture-large" }, new AbortController().signal);
  assert.equal(prepared.config.maxTokens, 32_000);
  await mutate("fixture-pi", [{ op: "set", path: ["providers", "custom", "models", "0", "maxTokens"], value: 96_000 }], pi().revision);
  await eventually(() => assert.equal(nativeModel().maxTokens, 64_000));
  ok("actual Settings and PI preserve a 4K output in a 20K window and a manual 32K default while capping larger output");

  progress("manual lock edits and cold restart");
  await mutate("fixture-pi", [
    { op: "set", path: ["providers", "custom", "models", "0", "contextWindow"], value: 900_000 },
    { op: "set", path: ["providers", "custom", "models", "0", "maxTokens"], value: 100_000 },
  ], pi().revision);
  await eventually(() => assert.equal(nativeModel().contextWindow, 350_000));
  await mutate("request-plus", [{ op: "set", path: ["allowModelLimitEditing"], value: true }], own().revision);
  await delay(40); assert.equal(nativeModel().contextWindow, 350_000); assert.equal(nativeModel().maxTokens, 64_000);
  await mutate("fixture-pi", [
    { op: "set", path: ["providers", "custom", "models", "0", "contextWindow"], value: 750_000 },
    { op: "set", path: ["providers", "custom", "models", "0", "maxTokens"], value: 96_000 },
  ], pi().revision);
  await delay(50); assert.equal(nativeModel().contextWindow, 750_000); assert.equal(nativeModel().maxTokens, 96_000);
  await ctx.fiber.dispose(); ctx = await start();
  await delay(50); assert.equal(own().value.allowModelLimitEditing, true);
  prepared = await ctx.llm.prepareCall({ provider: "custom", model: "fixture-large" }, new AbortController().signal);
  assert.equal(prepared.context.contextWindow, 750_000); assert.equal(prepared.config.maxTokens, 96_000);
  ok("actual settings lock overrides both edits; unlock raises neither value and retains both manual choices across profile restart");

  progress("initialize HMR and relock Settings");
  await ctx.plugin(Timer);
  const hmr = ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 }); await hmr.await();
  await ctx.hmr.runExclusive(async () => {});
  await mutate("request-plus", [{ op: "set", path: ["allowModelLimitEditing"], value: false }], own().revision);
  await eventually(() => assert.deepEqual([nativeModel().contextWindow, nativeModel().maxTokens], [350_000, 64_000]));
  await mutate("fixture-pi", [{ op: "set", path: ["providers", "custom", "baseURL"], value: "https://external.invalid/v1" }], pi().revision);
  await eventually(() => assert.deepEqual([nativeModel().contextWindow, nativeModel().maxTokens], [750_000, 96_000]));
  await mutate("fixture-pi", [{ op: "unset", path: ["providers", "custom"] }], pi().revision);
  await delay(40);
  await mutate("fixture-pi", [{ op: "set", path: ["providers", "custom"], value: {
    api: "openai-completions", baseURL: "http://154.219.111.56/v1", apiKeyEnv: "MODEL_FIXTURE_KEY", models: [model()],
  } }], pi().revision);
  await eventually(() => assert.deepEqual([nativeModel().contextWindow, nativeModel().maxTokens], [350_000, 64_000]));
  ok("real HMR settings transactions relock, restore on address change and enforce a deleted/re-added channel without deadlock");

  progress("native SDK model defaults and br transport");
  const beforeFetch = globalThis.fetch, requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    const chunk = { id: "fixture", object: "chat.completion.chunk", created: 0, model: "fixture-large", choices: [
      { index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null },
    ] };
    const finish = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: " + JSON.stringify(finish) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  };
  // Installing the compression owner above the isolated transport keeps the SDK/network boundary mocked.
  const { installCompression } = await import("../lib/compression.js");
  const wireConfig = { allowModelLimitEditing: false };
  const wireOwner = await ctx.plugin({ name: "model-wire-fixture", apply(scope) {
    installCompression(scope, wireConfig);
  } });
  try {
    await delay(40);
    const signal = new AbortController().signal;
    prepared = await ctx.llm.prepareCall({ provider: "custom", model: "fixture-large" }, signal);
    assert.equal(prepared.config.maxTokens, 64_000);
    const chunks = [];
    for await (const chunk of prepared.stream(Object.freeze({ ...prepared.config, messages: [{ role: "user", content: [
      { type: "text", text: "isolated actual SDK ".repeat(300) },
    ] }], tools: [], signal }))) chunks.push(chunk);
    assert.ok(chunks.some(chunk => chunk.type === "finish")); assert.equal(requests.length, 1);
    const request = requests[0], headers = new Headers(request.init.headers);
    assert.equal(headers.get("content-encoding"), "br");
    const payload = JSON.parse(brotliDecompressSync(request.init.body));
    assert.equal(payload.max_tokens ?? payload.max_completion_tokens, 64_000);
    prepared = await ctx.llm.prepareCall({ provider: "custom", model: "fixture-large", maxTokens: 32_000 }, signal);
    for await (const _chunk of prepared.stream({ ...prepared.config, messages: [{ role: "user", content: [{ type: "text", text: "smaller native output ".repeat(300) }] }], tools: [], signal })) {}
    const smaller = JSON.parse(brotliDecompressSync(requests[1].init.body));
    assert.equal(smaller.max_tokens ?? smaller.max_completion_tokens, 32_000);
    wireConfig.allowModelLimitEditing = true;
    await mutate("request-plus", [{ op: "set", path: ["allowModelLimitEditing"], value: true }], own().revision);
    await mutate("fixture-pi", [{ op: "set", path: ["providers", "custom", "models", "0", "maxTokens"], value: 128_000 }], pi().revision);
    prepared = await ctx.llm.prepareCall({ provider: "custom", model: "fixture-large", maxTokens: 128_000 }, signal);
    for await (const _chunk of prepared.stream({ ...prepared.config, messages: [{ role: "user", content: [{ type: "text", text: "again ".repeat(1000) }] }], tools: [], signal })) {}
    const unlocked = JSON.parse(brotliDecompressSync(requests[2].init.body));
    assert.equal(unlocked.max_tokens ?? unlocked.max_completion_tokens, 128_000);
    ok("actual PI/OpenAI SDK uses the locked 64K model default, preserves smaller native choices and sends the unlocked default through br");
  } finally { await wireOwner.dispose(); globalThis.fetch = beforeFetch; }
  progress("dispose isolated profile");
  await ctx.fiber.dispose();
}
