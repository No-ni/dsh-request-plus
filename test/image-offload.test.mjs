import test from "node:test";
import assert from "node:assert/strict";
import { imageBlocks, imageTargets, imageIdleDecision, installImageOffloadBatching, installIdleImageOffload } from "../lib/image-offload.js";
const image = () => ({ type: "image", attachment: { attachmentId: "same-attachment" } });
const failure = Object.freeze({ code: "IMAGE_OFFLOAD_REQUIRED", offloadImages: 1, message: "pi-ai request images exceed the route image budget; fixture" });
function session() {
  const events = [], projections = new Map(), reads = [], records = [];
  const value = { reads, records, projections, events, surface: { nodes: [] }, get seq() { return events.length; },
    eventAt() { assert.fail("deprecated eventAt must not be used"); }, snapshotEvents() { assert.fail("deprecated snapshotEvents must not be used"); },
    async readEvents(from, until) { reads.push([from, until]); return structuredClone(events.slice(from, until)); },
    deriveEventMessage(event) { return projections.get(event.seq) ?? (event.type === "tool/result" ? event.data.message : event.data); },
    add(type, data) { const event = { seq: events.length, type, data: structuredClone(data) }; events.push(event); if (["user/message", "tool/result"].includes(type)) value.surface.nodes.push(event.seq); return event; },
    append(type, data) { assert.equal(type, "image/offload"); for (const target of data.targets) {
      const message = structuredClone(value.deriveEventMessage(events[target.seq])), images = imageBlocks(message.content);
      for (const index of target.imageIndexes) { assert.notEqual(images[index].offloaded, true); images[index].offloaded = true; }
      projections.set(target.seq, message);
    } records.push(value.add(type, data)); },
  };
  return value;
}
function step(value, turn, index) { value.add("step/start", { turn, step: index }); value.add("step/end", { turn, step: index }); }
function context() {
  const listeners = new Map(), disposers = [], warnings = [];
  return { listeners, warnings, logger: { warn: value => warnings.push(value) }, on(name, callback) { listeners.set(name, callback); },
    effect(callback) { const stop = callback(); if (stop) disposers.push(stop); }, stop() { for (const stop of disposers.reverse()) stop(); } };
}
test("cold idle history is paged once and later decisions read only new events and current image occurrences", async () => {
  const value = session(); value.add("user/message", { content: [image()] });
  for (let index = 0; index < 600; index++) step(value, 1 + Math.floor(index / 10), index % 10);
  assert.deepEqual(await imageIdleDecision(value, 600), [{ seq: 0, imageIndexes: [0] }]);
  assert.ok(value.reads.length > 4); assert.ok(value.reads.every(([from, until]) => until - from <= 256));
  assert.deepEqual(value.reads.at(-1), [0, 1]);
  const cursor = value.seq; value.reads.length = 0; step(value, 61, 0);
  assert.deepEqual(await imageIdleDecision(value, 600), [{ seq: 0, imageIndexes: [0] }]);
  assert.deepEqual(value.reads, [[cursor, cursor + 2], [0, 1]]);
  value.append("image/offload", { targets: [{ seq: 0, imageIndexes: [0] }] }); value.reads.length = 0;
  assert.deepEqual(await imageIdleDecision(value, 600), []); assert.deepEqual(value.reads, [[cursor + 2, cursor + 3]]);
  value.reads.length = 0; step(value, 61, 1); await imageIdleDecision(value, 600);
  assert.deepEqual(value.reads, [[cursor + 3, cursor + 5]]);
});
test("incomplete history postpones idle retirement and can be retried without losing logical step state", async () => {
  const value = session(); value.add("user/message", { content: [image()] }); step(value, 1, 1); step(value, 2, 1);
  const read = value.readEvents; let incomplete = true;
  value.readEvents = async (from, until) => incomplete ? [] : read(from, until);
  assert.deepEqual(await imageIdleDecision(value, 2), []); incomplete = false;
  assert.deepEqual(await imageIdleDecision(value, 2), [{ seq: 0, imageIndexes: [0] }]);
  const incoming = [{ content: [{ type: "tool-result", content: [image()] }] }]; value.reads.length = 0;
  assert.deepEqual(await imageIdleDecision(value, 2, incoming), []); assert.deepEqual(value.reads, []);
});
test("repeated logical starts and ends do not erase image activity or spend idle steps", async () => {
  const value = session(); value.add("step/start", { turn: 1, step: 1 }); value.add("tool/result", { message: { content: [image()] } });
  value.add("step/start", { turn: 1, step: 1 }); value.add("step/end", { turn: 1, step: 1 }); value.add("step/end", { turn: 1, step: 1 });
  step(value, 2, 1); assert.deepEqual(await imageIdleDecision(value, 2), []);
  step(value, 3, 1); assert.deepEqual(await imageIdleDecision(value, 2), [{ seq: 1, imageIndexes: [0] }]);
});
test("targets are re-derived after asynchronous reads so a newer native projection prevents duplicate retirement", async () => {
  const value = session(); value.add("tool/result", { message: { content: [{ type: "tool-result", content: [image(), image()] }] } });
  const read = value.readEvents;
  value.readEvents = async (from, until) => { const events = await read(from, until); const current = structuredClone(value.events[0].data.message); imageBlocks(current.content)[0].offloaded = true; value.projections.set(0, current); return events; };
  assert.deepEqual(await imageTargets(value, [0]), [{ seq: 0, imageIndexes: [1] }]);
  assert.deepEqual(await imageTargets(value, [0, 0]), []); assert.deepEqual(await imageTargets(value, [99]), []);
});
test("overlapping agent and compaction recovery serialize and never offload an occurrence twice", async () => {
  const value = session(), ctx = context(); for (let index = 0; index < 18; index++) value.add("user/message", { content: [image()] });
  installImageOffloadBatching(ctx, () => ({ imageOffloadCountQuantum: 14 }));
  const responses = await Promise.all([
    ctx.listeners.get("agent/request-error")({ agent: { session: value }, failure }, () => assert.fail()),
    ctx.listeners.get("compaction/summary-error")({ session: value, sourceEventSeqs: value.surface.nodes, error: { failure } }, () => assert.fail()),
  ]);
  assert.deepEqual(responses, [{ kind: "retry" }, true]); assert.equal(value.records.length, 2);
  assert.deepEqual(value.records.map(record => record.data.targets.length), [14, 4]); assert.deepEqual(await imageTargets(value, value.surface.nodes), []); ctx.stop();
});
test("cancellation and disposal during a public history read prevent late writes and delegate recovery", async () => {
  for (const dispose of [false, true]) {
    const value = session(), ctx = context(), abort = new AbortController(); value.add("user/message", { content: [image()] });
    let release, entered; const pending = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
    const read = value.readEvents; value.readEvents = async (from, until) => { entered(); await pending; return read(from, until); };
    installImageOffloadBatching(ctx, () => ({ imageOffloadCountQuantum: 14 }));
    const work = ctx.listeners.get("agent/request-error")({ agent: { session: value }, failure, signal: abort.signal }, () => "native");
    await started; if (dispose) ctx.stop(); else abort.abort(); release(); assert.equal(await work, "native"); assert.equal(value.records.length, 0); ctx.stop();
  }
});

test("cancelled or disposed batch recovery stops after its current read instead of reading the remaining history", async () => {
  for (const dispose of [false, true]) {
    const value = session(), ctx = context(), abort = new AbortController();
    for (let index = 0; index < 100; index++) value.add("user/message", { content: [image()] });
    let release, entered; const pending = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
    const read = value.readEvents; let reads = 0;
    value.readEvents = async (from, until) => { reads++; entered(); await pending; return read(from, until); };
    installImageOffloadBatching(ctx, () => ({ imageOffloadCountQuantum: 14 }));
    const work = ctx.listeners.get("agent/request-error")({ agent: { session: value }, failure, signal: abort.signal }, () => "native");
    await started; if (dispose) ctx.stop(); else abort.abort(); release();
    assert.equal(await work, "native"); assert.equal(reads, 1); assert.equal(value.records.length, 0); ctx.stop();
  }
});

test("cancelled idle recovery stops paging and a later decision can rebuild the interrupted page", async () => {
  const value = session(), ctx = context(), abort = new AbortController();
  value.add("user/message", { content: [image()] }); for (let index = 0; index < 600; index++) step(value, index, 1);
  const read = value.readEvents; let reads = 0;
  value.readEvents = async (from, until) => { reads++; const rows = await read(from, until); abort.abort(); return rows; };
  installIdleImageOffload(ctx, () => ({ imageIdleSteps: 1 })); const decision = { kind: "enter", messages: [] };
  assert.equal(await ctx.listeners.get("agent/pre-step")({ agent: { session: value }, signal: abort.signal }, () => decision), decision);
  assert.equal(reads, 1); assert.equal(value.records.length, 0);
  value.readEvents = read;
  assert.deepEqual(await imageIdleDecision(value, 1), [{ seq: 0, imageIndexes: [0] }]); ctx.stop();
});
test("public history failures stay recoverable and idle cancellation during reading leaves the host decision intact", async () => {
  const value = session(), ctx = context(); value.add("user/message", { content: [image()] }); step(value, 1, 1);
  value.readEvents = async () => { throw new Error("disk unavailable"); }; installImageOffloadBatching(ctx, () => ({ imageOffloadCountQuantum: 14 }));
  for (let count = 0; count < 2; count++) assert.equal(await ctx.listeners.get("agent/request-error")({ agent: { session: value }, failure }, () => "native"), "native");
  assert.equal(ctx.warnings.length, 1); ctx.stop();
  const idle = session(), idleCtx = context(), abort = new AbortController(); idle.add("user/message", { content: [image()] }); step(idle, 1, 1);
  const read = idle.readEvents; idle.readEvents = async (from, until) => { const rows = await read(from, until); abort.abort(); return rows; };
  installIdleImageOffload(idleCtx, () => ({ imageIdleSteps: 1 })); const decision = { kind: "enter", messages: [] };
  assert.equal(await idleCtx.listeners.get("agent/pre-step")({ agent: { session: idle }, signal: abort.signal }, () => decision), decision);
  assert.equal(idle.records.length, 0); idleCtx.stop();
});
