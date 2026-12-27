import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import vm from "node:vm";
import { installRequestHistory, validSessionId, HISTORY_LIMIT } from "../lib/request-history.js";
import { installCompression } from "../lib/compression.js";

function context(directory) {
  const handlers = new Map(), effects = [], warnings = [];
  const ctx = { handlers, warnings, get: name => name === "profileContext" && directory ? { dir: directory } : undefined,
    on: (name, handler) => handlers.set(name, handler), inject() {}, logger: { warn: message => warnings.push(message) },
    effect: run => { const cleanup = run(); if (cleanup) effects.push(cleanup); },
    stop: async () => { for (const cleanup of effects.splice(0).reverse()) await cleanup(); },
  };
  return ctx;
}
function stream(ctx, options, run) {
  const iterator = ctx.handlers.get("llm/stream")(options, () => run())[Symbol.asyncIterator]();
  iterator[Symbol.asyncIterator] = () => iterator;
  return iterator;
}
const url = "https://fixture.invalid/v1/chat/completions";
const body = JSON.stringify({ model: "fixture-model", messages: [{ role: "user", content: "private prompt ".repeat(1500) }] });
const init = { method: "POST", headers: { authorization: "secret-credential", "content-type": "application/json" }, body };

test("request history records final gzip bytes and both br/gzip attempts without consuming the response", async () => {
  const previous = globalThis.fetch, calls = [];
  globalThis.fetch = async (_url, request) => {
    calls.push(request);
    return new Response("untouched", { status: new Headers(request.headers).get("content-encoding") === "br" ? 415 : 200 });
  };
  const ctx = context(), history = installRequestHistory(ctx);
  installCompression(ctx, { providers: { external: { enabled: true } } }, history);
  try {
    const iterator = stream(ctx, { provider: "external", sessionId: "session-A" }, async function* () {
      const response = await fetch(url + "?token=secret-query", init);
      assert.equal(await response.text(), "untouched");
      yield { type: "text-delta", text: "hello" };
      yield { type: "usage", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4 } };
      yield { type: "finish", reason: { kind: "stop" } };
    });
    const chunks = []; for await (const chunk of iterator) chunks.push(chunk);
    const { rows } = await history.snapshot("session-A");
    assert.equal(rows.length, 1); const row = rows[0];
    assert.equal(row.model, "fixture-model"); assert.equal(row.provider, "external");
    assert.equal(row.status, "complete"); assert.equal(row.encoding, "gzip");
    assert.equal(row.httpStatus, 200); assert.equal(row.originalBytes, Buffer.byteLength(body));
    assert.equal(row.sentBytes, calls[1].body.byteLength);
    assert.equal(row.savedPercent, (1 - row.sentBytes / row.originalBytes) * 100);
    assert.deepEqual(row.attempts.map(attempt => [attempt.encoding, attempt.httpStatus]), [["br", 415], ["gzip", 200]]);
    assert.equal(brotliDecompressSync(calls[0].body).toString(), body);
    assert.equal(gunzipSync(calls[1].body).toString(), body);
    assert.ok(row.firstTokenMs >= 0); assert.ok(row.totalMs >= row.firstTokenMs);
    assert.equal(row.outputTokens, 2); assert.equal(row.cacheReadTokens, 4);
    assert.equal(row.imageCount, 0);
    assert.equal(chunks[0].text, "hello");
    assert.equal(JSON.stringify(rows).includes("private prompt"), false);
    assert.equal(JSON.stringify(rows).includes("secret-"), false);
  } finally { await ctx.stop(); globalThis.fetch = previous; }
});

test("image counts follow outgoing protocol content and ignore metadata, text and compression retries", async () => {
  const previous = globalThis.fetch, sent = [];
  globalThis.fetch = async (_url, request) => {
    sent.push(request);
    return new Response("ok", { status: new Headers(request.headers).get("content-encoding") === "br" ? 415 : 200 });
  };
  const ctx = context(), history = installRequestHistory(ctx);
  installCompression(ctx, { providers: { images: { enabled: true, minBytes: 0 } } }, history);
  const image = { type: "image_url", image_url: { url: "https://private.invalid/same-image.png" } };
  const text = { type: "text", text: "private image prompt ".repeat(1500) };
  const cases = [
    ["chat/completions", { messages: [{ role: "user", content: [text, image, image] }],
      metadata: { example: image }, tools: [{ description: JSON.stringify(image) }] }, 2],
    ["responses", { input: [{ role: "user", content: [{ type: "input_text", text: text.text },
      { type: "input_image", image_url: "https://private.invalid/image.png" },
      { type: "input_image", file_id: "private-file-id" }] },
      { type: "function_call_output", output: JSON.stringify(image) }], metadata: image }, 2],
    ["messages", { messages: [{ role: "user", content: [text,
      { type: "image", source: { type: "base64", media_type: "image/png", data: "private-image-data" } },
      { type: "tool_result", tool_use_id: "tool", content: [
        { type: "image", source: { type: "url", url: "https://private.invalid/tool-image.png" } },
        { type: "text", text: JSON.stringify(image) }] }] }], metadata: image }, 2],
    ["chat/completions", { messages: [{ role: "user", content: text.text + JSON.stringify(image) }], metadata: image }, 0],
    ["responses", { input: text.text + JSON.stringify(image), metadata: image }, 0],
  ];
  try {
    for (const [index, [api, payload, expected]] of cases.entries()) {
      const authored = JSON.stringify({ model: "images", ...payload }), sessionId = "images-" + index;
      const iterator = stream(ctx, { provider: "images", sessionId }, async function* () {
        await fetch("https://fixture.invalid/v1/" + api + "?case=" + index, { ...init, body: authored });
        yield { type: "finish", reason: { kind: "stop" } };
      });
      for await (const _ of iterator) {}
      const rows = (await history.snapshot(sessionId)).rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].imageCount, expected);
      assert.equal(rows[0].attempts.length, 2);
      assert.equal(gunzipSync(sent.at(-1).body).toString(), authored);
      assert.equal(JSON.stringify(rows).includes("private"), false);
    }
    const next = stream(ctx, { provider: "images", sessionId: "images-0" }, async function* () {
      await fetch(url, { ...init, body });
      yield { type: "finish", reason: { kind: "stop" } };
    });
    for await (const _ of next) {}
    assert.deepEqual((await history.snapshot("images-0")).rows.map(row => row.imageCount), [2, 0]);
  } finally { await ctx.stop(); globalThis.fetch = previous; }
});

test("concurrent session/provider attribution remains isolated; files and unknown sessions are ignored", async () => {
  const previous = globalThis.fetch;
  globalThis.fetch = async () => { await new Promise(resolve => setImmediate(resolve)); return new Response("ok"); };
  const ctx = context(), history = installRequestHistory(ctx);
  installCompression(ctx, { providers: { a: { enabled: true }, b: { enabled: false } } }, history);
  try {
    const run = (provider, sessionId) => (async () => {
      const iterator = stream(ctx, { provider, model: "model-" + provider, sessionId }, async function* () {
        await fetch("https://fixture.invalid/files", init); await fetch(url, init);
        yield { type: "text-delta", text: provider };
      });
      for await (const _ of iterator) {}
    })();
    await Promise.all([run("a", "A"), run("b", "B"), run("a", undefined)]);
    const first = (await history.snapshot("A")).rows, second = (await history.snapshot("B")).rows;
    assert.equal(first.length, 1); assert.equal(second.length, 1);
    assert.equal(first[0].provider, "a"); assert.equal(first[0].encoding, "br");
    assert.equal(second[0].provider, "b"); assert.equal(second[0].encoding, null); assert.equal(second[0].skipReason, "disabled");
    assert.deepEqual((await history.snapshot("C")).rows, []);
    assert.equal(validSessionId(""), false); assert.equal(validSessionId(null), false); assert.equal(validSessionId("x".repeat(513)), false);
  } finally { await ctx.stop(); globalThis.fetch = previous; }
});

test("uncompressed requests explain thresholds, no savings and existing encoding with honest sizes", async () => {
  const previous = globalThis.fetch; globalThis.fetch = async () => new Response("ok");
  const ctx = context(), history = installRequestHistory(ctx);
  installCompression(ctx, { providers: { short: { enabled: true, minBytes: 1024 }, tiny: { enabled: true, minBytes: 0 }, encoded: { enabled: true } } }, history);
  try {
    for (const [provider, request, expected] of [
      ["short", { ...init, body: "abc" }, "below-threshold"], ["tiny", { ...init, body: "x" }, "no-benefit"],
      ["encoded", { ...init, headers: { "content-encoding": "gzip" } }, "already-encoded"],
    ]) {
      const iterator = stream(ctx, { provider, sessionId: provider }, async function* () { await fetch(url, request); yield { type: "finish", reason: { kind: "stop" } }; });
      for await (const _ of iterator) {}
      const row = (await history.snapshot(provider)).rows[0];
      assert.equal(row.skipReason, expected); assert.equal(row.sentBytes, Buffer.byteLength(request.body));
      assert.equal(row.imageCount, null);
      if (provider === "encoded") { assert.equal(row.originalBytes, null); assert.equal(row.savedPercent, null); }
      else { assert.equal(row.savedPercent, 0); assert.equal(row.originalBytes, row.sentBytes); }
    }
  } finally { await ctx.stop(); globalThis.fetch = previous; }
});

test("owned hosts never downgrade and record the native request body without rewriting output fields", async () => {
  const previous = globalThis.fetch, requests = [];
  globalThis.fetch = async (_url, request) => { requests.push(request); return new Response("rejected", { status: 415 }); };
  const ctx = context(), history = installRequestHistory(ctx);
  const authored = JSON.stringify({ ...JSON.parse(body), max_tokens: 1000 });
  installCompression(ctx, { providers: { owned: { enabled: false, encoding: "gzip" } } }, history);
  try {
    const iterator = stream(ctx, { provider: "owned", sessionId: "owned" }, async function* () {
      await fetch("https://www.didudidu.asia/v1/chat/completions", { ...init, body: authored });
      yield { type: "finish", reason: { kind: "error" } };
    });
    for await (const _ of iterator) {}
    const row = (await history.snapshot("owned")).rows[0];
    assert.equal(requests.length, 1); assert.equal(row.attempts.length, 1); assert.equal(row.encoding, "br");
    assert.equal(row.originalBytes, Buffer.byteLength(authored)); assert.equal(row.status, "error");
    assert.equal(brotliDecompressSync(requests[0].body).toString(), authored);
  } finally { await ctx.stop(); globalThis.fetch = previous; }
});

test("network failure, cancellation, iterator return/throw and error finish preserve terminal status", async () => {
  const previous = globalThis.fetch; globalThis.fetch = async () => new Response("ok");
  const ctx = context(), history = installRequestHistory(ctx);
  installCompression(ctx, {}, history);
  try {
    for (const kind of ["network", "abort", "return", "throw", "finish"]) {
      const iterator = stream(ctx, { provider: "a", sessionId: kind }, async function* () {
        if (kind === "network" || kind === "abort") {
          await fetch(url, { ...init, signal: kind === "abort" ? AbortSignal.abort() : undefined });
          throw kind === "abort" ? new DOMException("cancelled", "AbortError") : new Error("network detail with secret");
        }
        await fetch(url, init);
        yield { type: "text-delta", text: "" };
        yield { type: "reasoning-delta", text: "thinking" };
        yield { type: "finish", reason: { kind: "error" } };
      });
      if (["network", "abort"].includes(kind)) await assert.rejects(iterator.next());
      else {
        await iterator.next(); assert.equal((await history.snapshot(kind)).rows[0].firstTokenMs, null);
        if (kind === "return") await iterator.return();
        else if (kind === "throw") await assert.rejects(iterator.throw(new Error("secret failure")));
        else { await iterator.next(); await iterator.next(); await iterator.next(); }
      }
      const row = (await history.snapshot(kind)).rows[0];
      assert.equal(row.status, ["return", "abort"].includes(kind) ? "cancelled" : "error");
      assert.ok(row.totalMs >= 0); assert.equal(JSON.stringify(row).includes("secret"), false);
    }
  } finally { await ctx.stop(); globalThis.fetch = previous; }
});

test("fetch rejection is recorded as failed or cancelled without altering the thrown error", async () => {
  const previous = globalThis.fetch;
  for (const aborted of [false, true]) {
    const failure = aborted ? new DOMException("cancel", "AbortError") : new Error("secret transport failure");
    globalThis.fetch = async () => { throw failure; };
    const ctx = context(), history = installRequestHistory(ctx); installCompression(ctx, {}, history);
    try {
      const iterator = stream(ctx, { provider: "a", sessionId: "failed" }, async function* () { await fetch(url, init); yield {}; });
      await assert.rejects(iterator.next(), error => error === failure);
      const row = (await history.snapshot("failed")).rows[0];
      assert.equal(row.status, aborted ? "cancelled" : "error"); assert.equal(row.httpStatus, null); assert.equal(row.attempts.length, 1);
    } finally { await ctx.stop(); globalThis.fetch = previous; }
  }
});

test("stopping after a finish chunk completes the record; cancellation after br rejection never retries", async () => {
  const previous = globalThis.fetch;
  const controller = new AbortController(); let calls = 0;
  globalThis.fetch = async () => { calls++; if (calls === 2) { controller.abort(); return new Response("rejected", { status: 415 }); } return new Response("ok"); };
  const ctx = context(), history = installRequestHistory(ctx);
  installCompression(ctx, { providers: { a: { enabled: true } } }, history);
  try {
    const complete = stream(ctx, { provider: "a", sessionId: "finished" }, async function* () {
      await fetch(url, init); yield { type: "finish", reason: { kind: "stop" } };
    });
    await complete.next(); await complete.return();
    assert.equal((await history.snapshot("finished")).rows[0].status, "complete");
    const cancelled = stream(ctx, { provider: "a", sessionId: "cancelled", signal: controller.signal }, async function* () {
      await fetch(url, { ...init, signal: controller.signal }); yield { type: "finish", reason: { kind: "error" } };
    });
    for await (const _ of cancelled) {}
    const row = (await history.snapshot("cancelled")).rows[0];
    assert.equal(row.status, "cancelled"); assert.equal(row.attempts.length, 1); assert.equal(calls, 2);
  } finally { await ctx.stop(); globalThis.fetch = previous; }
});

test("per-profile metadata survives restart and overlapping owners; stale callbacks cannot reactivate rows", async () => {
  const directory = mkdtempSync(join(tmpdir(), "request-plus-history-"));
  const first = context(directory), second = context(directory), other = context(join(directory, "other"));
  let cold;
  try {
    const a = installRequestHistory(first), b = installRequestHistory(second), isolated = installRequestHistory(other);
    const handle = await a.begin({ sessionId: "../session-A", provider: "a" }, { originalBytes: 100, imageCount: 3, secret: "never store" });
    a.attempt(handle, "br", 25);
    assert.equal((await b.snapshot("../session-A")).rows.length, 1);
    assert.deepEqual((await isolated.snapshot("../session-A")).rows, []);
    await first.stop();
    a.finish(handle, "complete"); a.attempt(handle, "gzip", 30);
    assert.equal((await b.snapshot("../session-A")).rows[0].status, "interrupted");
    const next = await b.begin({ sessionId: "../session-A", provider: "b" }, { originalBytes: 200, imageCount: 0 });
    b.attempt(next, "gzip", 100); b.finish(next);
    await b.flush(); await second.stop();
    const filename = createHash("sha256").update("../session-A").digest("hex") + ".json";
    assert.deepEqual(readdirSync(join(directory, ".request-plus/requests")), [filename]);
    assert.equal(readFileSync(join(directory, ".request-plus/requests", filename), "utf8").includes("never store"), false);
    cold = context(directory); const restarted = installRequestHistory(cold);
    const rows = (await restarted.snapshot("../session-A")).rows;
    assert.equal(rows.length, 2); assert.notEqual(rows[0].id, rows[1].id); assert.equal(rows[1].savedPercent, 50);
    assert.deepEqual(rows.map(row => row.imageCount), [3, 0]);
    const updated = await restarted.begin({ sessionId: "../session-A" }, {}); restarted.finish(updated);
    assert.equal((await restarted.snapshot("../session-A")).rows.length, 3);
  } finally { await first.stop(); await second.stop(); await other.stop(); if (cold) await cold.stop(); rmSync(directory, { recursive: true, force: true }); }
});

test("disposing an idle HMR owner preserves the shared store for later owners", async () => {
  const directory = mkdtempSync(join(tmpdir(), "request-plus-history-idle-owner-"));
  const first = context(directory), second = context(directory), third = context(directory);
  try {
    installRequestHistory(first); const live = installRequestHistory(second);
    await first.stop();
    const observer = installRequestHistory(third);
    const handle = await live.begin({ sessionId: "shared" }, { originalBytes: 100 });
    live.attempt(handle, "br", 25);
    assert.equal((await observer.snapshot("shared")).rows[0].status, "running");
    live.finish(handle);
    assert.equal((await observer.snapshot("shared")).rows[0].status, "complete");
  } finally { await first.stop(); await second.stop(); await third.stop(); rmSync(directory, { recursive: true, force: true }); }
});

test("cold running rows become interrupted; corrupt and unavailable storage remain nonblocking", async () => {
  const directory = mkdtempSync(join(tmpdir(), "request-plus-history-fault-"));
  let ctx;
  try {
    ctx = context(directory); const history = installRequestHistory(ctx);
    const handle = await history.begin({ sessionId: "cold" }, { originalBytes: 100 }); history.finish(handle); await ctx.stop();
    const filename = join(directory, ".request-plus/requests", createHash("sha256").update("cold").digest("hex") + ".json");
    const payload = JSON.parse(readFileSync(filename)); payload.rows[0].status = "running";
    delete payload.rows[0].imageCount; writeFileSync(filename, JSON.stringify(payload));
    ctx = context(directory); const cold = installRequestHistory(ctx);
    assert.equal((await cold.snapshot("cold")).rows[0].status, "interrupted");
    assert.equal((await cold.snapshot("cold")).rows[0].imageCount, null); await ctx.stop();
    writeFileSync(filename, "bad json");
    ctx = context(directory); const broken = installRequestHistory(ctx);
    assert.deepEqual((await broken.snapshot("cold")).rows, []);
    const live = await broken.begin({ sessionId: "cold" }, {}); broken.finish(live); await broken.flush();
    assert.equal((await broken.snapshot("cold")).rows.length, 1);
    assert.equal((await broken.snapshot("cold")).persistent, true); await ctx.stop();
    const fileProfile = join(directory, "file"); writeFileSync(fileProfile, "not a directory");
    ctx = context(fileProfile); const unavailable = installRequestHistory(ctx);
    const value = await unavailable.begin({ sessionId: "live" }, {}); unavailable.finish(value); await unavailable.flush();
    const answer = await unavailable.snapshot("live"); assert.equal(answer.rows.length, 1); assert.equal(answer.persistent, false); assert.equal(ctx.warnings.length, 1);
  } finally { if (ctx) await ctx.stop(); rmSync(directory, { recursive: true, force: true }); }
});

test("bounded session history and detached snapshots protect live records", async () => {
  const ctx = context(), history = installRequestHistory(ctx);
  try {
    for (let i = 0; i < HISTORY_LIMIT + 3; i++) {
      const handle = await history.begin({ sessionId: "many", model: "model-" + i }, { originalBytes: 10 });
      history.attempt(handle, null, 10); history.finish(handle);
    }
    const snapshot = await history.snapshot("many");
    assert.equal(snapshot.rows.length, HISTORY_LIMIT); assert.equal(snapshot.rows[0].model, "model-3");
    snapshot.rows[0].attempts[0].sentBytes = 999;
    assert.equal((await history.snapshot("many")).rows[0].attempts[0].sentBytes, 10);
    assert.equal(snapshot.persistent, false);
  } finally { await ctx.stop(); }
});

test("completed concurrent sessions release excess memory while durable sessions can be reloaded", async () => {
  const directory = mkdtempSync(join(tmpdir(), "request-plus-history-lru-"));
  const ctx = context(directory), history = installRequestHistory(ctx);
  try {
    const handles = await Promise.all(Array.from({ length: 45 }, (_, i) => history.begin({ sessionId: "session-" + i }, { originalBytes: 100 })));
    for (const handle of handles) history.finish(handle);
    await history.flush();
    const old = await history.snapshot("session-0");
    assert.equal(old.rows.length, 1); assert.equal(old.rows[0].status, "complete");
    assert.equal(readdirSync(join(directory, ".request-plus/requests")).length, 45);
  } finally { await ctx.stop(); rmSync(directory, { recursive: true, force: true }); }
});

test("client reads only the selected session and distinguishes savings from cache usage", async () => {
  let client, request;
  const React = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) };
  vm.runInNewContext(readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } },
    fetch: async (url, init) => { request = { url, init }; return Response.json({ rows: [], persistent: true }); },
  });
  const ctl = client.createController({}); const abort = new AbortController();
  await ctl.loadRequests("session /?&", abort.signal);
  assert.equal(request.url, "/api/request-plus/requests?sessionId=session%20%2F%3F%26"); assert.equal(request.init.signal, abort.signal);
  const view = client.RequestTable({ rows: [{ id: "x", startedAt: 0, provider: "a", model: "m", originalBytes: 1024,
    sentBytes: 256, savedPercent: 75, status: "complete", encoding: "br", httpStatus: 200, attempts: [], inputTokens: 1, cacheReadTokens: 99,
    imageCount: 2 }, { id: "text", imageCount: 0 }, { id: "legacy" }] });
  const rendered = JSON.stringify(view);
  assert.match(rendered, /1\.0KB→256B/); assert.match(rendered, /节省 75\.0%/); assert.match(rendered, /99\.0%/);
  assert.equal(view.children[1].children[0].children[0].length, 12);
  assert.match(rendered, /图片数/);
  assert.deepEqual(Array.from(view.children[2].children[0], row => row.children[9].children[0]), ["–", 0, 2]);
  assert.equal(rendered.includes("展开"), false);
  assert.equal(client.formatMs(null), "–"); assert.equal(client.formatBytes(null), "–");
});

test("client session switching aborts old reads, ignores late data and clears the refresh timer", async () => {
  let client, cursor = 0, effects = [];
  const states = [], timers = new Set(), pending = new Map();
  const React = {
    createElement: (type, props, ...children) => ({ type: typeof type === "function" ? type.name : type, props: props ?? {}, children }),
    useState(initial) {
      const key = cursor++;
      if (!(key in states)) states[key] = initial;
      return [states[key], value => { states[key] = typeof value === "function" ? value(states[key]) : value; }];
    },
    useEffect: callback => effects.push(callback),
    useRef: () => ({ current: null }),
  };
  vm.runInNewContext(readFileSync(new URL("../lib/client.js", import.meta.url), "utf8"), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } }, AbortController,
    setTimeout: callback => { const token = { callback }; timers.add(token); return token; }, clearTimeout: token => timers.delete(token),
  });
  const ctl = { loadRequests: (sessionId, signal) => new Promise(resolve => pending.set(sessionId, { resolve, signal })) };
  const render = sessionId => { cursor = 0; effects = []; return client.RequestView({ ctl, sessionId }); };
  render("A"); const cleanupA = effects[0]();
  cleanupA(); render("B"); const cleanupB = effects[0]();
  assert.equal(pending.get("A").signal.aborted, true);
  pending.get("B").resolve({ rows: [{ model: "model-B" }], persistent: true });
  await Promise.resolve(); await Promise.resolve();
  pending.get("A").resolve({ rows: [{ model: "model-A" }], persistent: true });
  await Promise.resolve(); await Promise.resolve();
  const result = JSON.stringify(render("B"));
  assert.match(result, /model-B/); assert.equal(result.includes("model-A"), false);
  assert.equal(timers.size, 1); cleanupB(); assert.equal(timers.size, 0); assert.equal(pending.get("B").signal.aborted, true);
});
