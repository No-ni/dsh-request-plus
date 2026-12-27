import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { brotliDecompressSync } from "node:zlib";

/** Actual Loader/Settings/PI/SDK composition with isolated profiles and mock SSE transport. */
export async function runNativeCacheHostChecks({ task, contexts, ok, progress = () => {} }) {
  const { boot, initProfile, readProfilePatches } = await import("@deepseek-ai/dsh-app-boot");
  const { default: ConfigEditor } = await import("@deepseek-ai/dsh-config-editor");
  const { default: Settings } = await import("@deepseek-ai/dsh-settings");
  const { LlmRuntime } = await import("@deepseek-ai/dsh-llm");
  const Pi = await import("@deepseek-ai/dsh-llm-pi-ai");
  const PiRow = await import("@deepseek-ai/dsh-llm-pi-ai/provider");
  const { default: Timer } = await import("@deepseek-ai/cordis-plugin-timer");
  const { default: Hmr } = await import("@deepseek-ai/dsh-hmr");
  const standalone = await import("../lib/index.js");
  const home = join(task, "native-cache-host"), dir = join(home, "profiles", "test");
  mkdirSync(home, { recursive: true }); initProfile(dir, ["native-cache-fixture"]);
  writeFileSync(join(home, "package.json"), '{"name":"native-cache-isolated-host"}\n');
  const bundle = join(dir, "node_modules", "native-cache-fixture"); mkdirSync(bundle, { recursive: true });
  writeFileSync(join(bundle, "package.json"), JSON.stringify({ name: "native-cache-fixture", version: "1.0.0", dsh: { bundle: { patch: "cordis.patch.yml" } } }));
  const model = (id = "fixture") => ({ id, contextWindow: 100_000, maxTokens: 1024 });
  const channel = extra => ({ api: "openai-completions", baseURL: "https://www.didudidu.asia/v1",
    apiKeyEnv: "NATIVE_CACHE_FIXTURE_KEY", models: [model()], ...extra });
  writeFileSync(join(bundle, "cordis.patch.yml"), JSON.stringify([{ insert: [
    { id: "config-editor", name: "cordis:editor" }, { id: "settings", name: "cordis:settings" },
    { id: "fixture-pi", name: "cordis:pi", config: { providers: {
      inherited: channel({ cacheRetention: "none", compat: { supportsStore: false }, models: [{ ...model(), compat: { promptCacheKeyMode: "disabled" } }] }),
    } } },
    { id: "independent-pi", name: "cordis:row", config: { ...channel({ api: "openai-responses", baseURL: "http://154.219.111.56/v1", cacheRetention: "long" }), provider: "independent" } },
    { id: "request-plus", name: "cordis:requestPlus", config: { allowModelLimitEditing: true } },
  ] }]));
  writeFileSync(join(dir, "cordis.yml"), "[]\n");
  const profile = { name: "test", startedBundles: ["native-cache-fixture"], dir, patchPath: join(dir, "cordis.patch.yml"),
    installAnchor: join(home, "package.json"), cwd: home, home, overlays: [], overlayPaths: [], telemetryDisabledEnv: undefined };
  const requests = [], beforeFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!/\/(?:chat\/completions|responses)\/?$/.test(String(url))) return new Response("isolated non-model request", { status: 503 });
    const headers = new Headers(init.headers);
    const payload = JSON.parse(headers.get("content-encoding") === "br" ? brotliDecompressSync(init.body).toString() : init.body);
    requests.push({ url: String(url), payload, headers });
    if (String(url).endsWith("/responses")) {
      const response = { id: "resp_fixture", object: "response", created_at: 0, model: payload.model, status: "completed",
        output: [{ type: "message", id: "msg_fixture", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 } } };
      const message = response.output[0];
      const events = [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
        { type: "response.content_part.added", item_id: message.id, output_index: 0, content_index: 0,
          part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", item_id: message.id, output_index: 0, content_index: 0, delta: "ok" },
        { type: "response.output_text.done", item_id: message.id, output_index: 0, content_index: 0, text: "ok" },
        { type: "response.content_part.done", item_id: message.id, output_index: 0, content_index: 0, part: message.content[0] },
        { type: "response.output_item.done", output_index: 0, item: message },
        { type: "response.completed", response },
      ];
      return new Response(events.map((event, sequence_number) => "event: " + event.type + "\ndata: " +
        JSON.stringify({ ...event, sequence_number }) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
    }
    const chunk = { id: "fixture", object: "chat.completion.chunk", created: 0, model: payload.model,
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] };
    const finish = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } };
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: " + JSON.stringify(finish) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  };
  let ctx;
  const start = async () => {
    ctx = await boot("test", join(dir, "cordis.yml"), readProfilePatches("test", profile), ctx => {
      ctx.provide("profileContext", profile);
      ctx.provide("appReady", { onReady: listener => { listener(); return () => {}; } });
      ctx.provide("credentials", { resolve: async () => ({ value: "isolated-native-cache-fixture" }) });
      new LlmRuntime(ctx);
      Object.assign(ctx.loader.builtins, { editor: ConfigEditor, settings: Settings, pi: Pi, requestPlus: standalone, row: PiRow });
    });
    contexts.push(ctx);
  };
  const mutate = async (ns, ops, expected) => {
    for (let retry = 0; retry < 8; retry++) {
      const revision = retry === 0 && expected !== undefined ? expected
        : ctx.settings.describe().find(row => row.ns === ns)?.revision;
      try { await ctx.settings.mutate(ns, ops, revision); return; }
      catch (error) { if (error.code !== "SETTINGS_CONFLICT" || retry === 7) throw error; }
    }
  };
  const pi = () => ctx.settings.describe().find(row => row.ns === "fixture-pi");
  const provider = name => pi().value.providers[name];
  const eventually = async check => {
    for (let n = 0; n < 300; n++) {
      try { await check(); return; } catch (error) { if (n === 299) throw error; }
      await delay(10);
    }
  };
  const send = async (provider, sessionId, id = "fixture", text = "native cache fixture ".repeat(300)) => {
    const signal = AbortSignal.timeout(5000);
    const call = await ctx.llm.prepareCall({ provider, model: id }, signal), chunks = [];
    for await (const chunk of call.stream({ ...call.config, ...(sessionId === undefined ? {} : { sessionId }),
      messages: [{ role: "user", content: [{ type: "text", text }] }], tools: [], signal })) chunks.push(chunk);
    assert.ok(chunks.some(chunk => chunk.type === "finish"));
    assert.ok(!chunks.some(chunk => chunk.type === "finish" && chunk.reason?.kind === "error"), JSON.stringify(chunks.at(-1)));
  };
  try {
    progress("boot isolated profile and persist native cache configuration");
    await start();
    await eventually(() => assert.equal(provider("inherited").models[0].compat.promptCacheKeyMode, "enabled"));
    assert.equal(provider("inherited").cacheRetention, "short"); assert.equal(provider("inherited").compat.supportsStore, false);
    await send("inherited", "session-before-install");
    assert.equal(requests.at(-1).payload.prompt_cache_key, "session-before-install");
    assert.equal(requests.at(-1).headers.get("content-encoding"), "br");
    assert.ok(readFileSync(profile.patchPath, "utf8").includes("promptCacheKeyMode"));
    ok("actual late plugin install persists native channel/model switches and SDK sends sessionId as prompt_cache_key through br");

    await mutate("fixture-pi", [{ op: "set", path: ["providers", "late"], value: channel({ cacheRetention: "none" }) }], pi().revision);
    await eventually(() => assert.equal(pi().user.providers.late.compat?.promptCacheKeyMode, "enabled"));
    await send("late", "first-late-session");
    assert.equal(requests.at(-1).payload.prompt_cache_key, "first-late-session");
    ok("actual plugin-first channel addition persists native configuration before the SDK sends its cache key");

    progress("concurrent native SDK requests and model changes");
    await Promise.all([send("late", "session-a"), send("late", "session-b")]);
    assert.deepEqual(new Set(requests.slice(-2).map(request => request.payload.prompt_cache_key)), new Set(["session-a", "session-b"]));
    await send("late", "session-a"); assert.equal(requests.at(-1).payload.prompt_cache_key, "session-a");
    await send("late", "session-short", "fixture", "small request");
    assert.equal(requests.at(-1).headers.get("content-encoding"), null); assert.equal(requests.at(-1).payload.prompt_cache_key, "session-short");
    await send("late", undefined); assert.equal(requests.at(-1).payload.prompt_cache_key, undefined);
    await send("late", "native-long-session-".repeat(6)); assert.equal(requests.at(-1).payload.prompt_cache_key, "native-long-session-".repeat(6).slice(0, 64));
    ok("actual SDK keeps same-session keys stable, isolates concurrent sessions and owns missing/long-id behavior independent of compression");

    await mutate("fixture-pi", [{ op: "set", path: ["providers", "late", "models"], value: [model(), { ...model("new-model"), compat: { promptCacheKeyMode: "disabled" } }] }], pi().revision);
    await eventually(() => assert.equal(pi().user.providers.late.models.find(model => model.id === "new-model").compat.promptCacheKeyMode, "enabled"));
    await send("late", "new-model-session", "new-model");
    assert.equal(requests.at(-1).payload.prompt_cache_key, "new-model-session");
    await mutate("fixture-pi", [{ op: "set", path: ["providers", "late", "models"], value: [...provider("late").models].reverse() }], pi().revision);
    await send("late", "reordered-session", "new-model"); assert.equal(requests.at(-1).payload.prompt_cache_key, "reordered-session");
    ok("actual model addition with disabled override and model reorder both reach native SDK with cache keys");

    await eventually(() => assert.equal(ctx.settings.describe().find(row => row.ns === "independent-pi").value.compat?.promptCacheKeyMode, "enabled"));
    await send("independent", "responses-session"); assert.equal(requests.at(-1).payload.prompt_cache_key, "responses-session");
    assert.equal(ctx.settings.describe().find(row => row.ns === "independent-pi").value.cacheRetention, "long");
    ok("actual independent provider and OpenAI Responses SDK send session cache keys while preserving long retention");

    await mutate("fixture-pi", [{ op: "set", path: ["providers", "external"], value: channel({ baseURL: "https://external.invalid/v1" }) }], pi().revision);
    await send("external", "external-session"); assert.equal(requests.at(-1).payload.prompt_cache_key, undefined);
    await mutate("fixture-pi", [{ op: "set", path: ["providers", "late", "baseURL"], value: "https://external.invalid/v1" }], pi().revision);
    await eventually(() => {
      assert.equal(provider("late").compat.promptCacheKeyMode, undefined);
      assert.equal(provider("late").cacheRetention, "none");
    });
    ok("actual external channel stays unchanged and moving an owned channel away restores native settings");

    await mutate("fixture-pi", [{ op: "unset", path: ["providers", "late"] }], pi().revision);
    await mutate("fixture-pi", [{ op: "set", path: ["providers", "late"], value: channel({ compat: { promptCacheKeyMode: "auto" } }) }], pi().revision);
    await eventually(() => assert.equal(pi().user.providers.late.compat.promptCacheKeyMode, "enabled"));
    await send("late", "readded-session"); assert.equal(requests.at(-1).payload.prompt_cache_key, "readded-session");
    progress("initialize HMR and reconcile deleted/re-added channel");
    await ctx.plugin(Timer); const hmr = ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 }); await hmr.await();
    await mutate("fixture-pi", [{ op: "set", path: ["providers", "late", "compat", "promptCacheKeyMode"], value: "disabled" }], pi().revision);
    await ctx.hmr.runExclusive(() => ctx.hmr.reconcileProfile());
    await eventually(() => assert.equal(provider("late").compat.promptCacheKeyMode, "enabled"));
    await send("late", "hmr-session"); assert.equal(requests.at(-1).payload.prompt_cache_key, "hmr-session");
    ok("actual immediate delete/re-add and HMR settings transactions re-enable native cache switches");

    await eventually(() => {
      for (const name of ["inherited", "late"]) {
        assert.equal(pi().user.providers[name].compat.promptCacheKeyMode, "enabled");
      }
    });
    progress("cold profile restart and restore");
    await ctx.hmr.runExclusive(async () => {});
    await ctx.fiber.dispose(); await start();
    await eventually(() => assert.equal(provider("inherited").compat?.promptCacheKeyMode, "enabled"));
    await send("inherited", "restart-session"); assert.equal(requests.at(-1).payload.prompt_cache_key, "restart-session");
    await eventually(() => assert.equal(pi().user.providers.inherited.compat.promptCacheKeyMode, "enabled"));
    await delay(30);
    await ctx.fiber.dispose();
    await eventually(() => assert.equal(JSON.parse(readFileSync(join(dir, ".request-plus", "settings.native-cache-backup.json"), "utf8")).claims.length, 0));
    ok("actual profile cold boot reloads and persists the native optimization with owner-safe disposal");

    progress("persist catalog-inherited configuration through the default asynchronous loader");
    const { loadModelCatalog } = await import("../lib/model-catalog.js");
    const builtin = (await loadModelCatalog())("openai").find(model => ["openai-completions", "openai-responses"].includes(model.api));
    assert.ok(builtin);
    await start();
    await mutate("fixture-pi", [{ op: "set", path: ["providers", "openai"], value: {
      baseURL: "https://www.didudidu.asia/v1", apiKeyEnv: "NATIVE_CACHE_FIXTURE_KEY",
      compat: { promptCacheKeyMode: "disabled" }, modelOverrides: { [builtin.id]: { compat: { promptCacheKeyMode: "disabled" } } },
    } }], pi().revision);
    await eventually(() => {
      assert.equal(pi().user.providers.openai.compat.promptCacheKeyMode, "enabled");
      assert.equal(pi().user.providers.openai.modelOverrides[builtin.id].compat.promptCacheKeyMode, "enabled");
      // Settings persistence can precede the adapter's configuration update.
      // Inspect the exact RC3 snapshot used by the next prepared SDK request.
      const active = ctx.llm.registration("openai").adapter.current();
      assert.equal(active.models.getModel("openai", builtin.id).compat.promptCacheKeyMode, "enabled");
      assert.notEqual(active.profiles.get("openai").cacheRetention, "none");
    });
    await send("openai", "catalog-persisted-session", builtin.id);
    assert.equal(requests.at(-1).payload.prompt_cache_key, "catalog-persisted-session");
    ok("actual catalog-inherited Settings configuration enables the native SDK cache key without a config interception hook");
  } finally {
    if (ctx) await ctx.fiber.dispose();
    globalThis.fetch = beforeFetch;
  }
}
