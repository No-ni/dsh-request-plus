// Native image/offload decisions; no image data cache or custom projection.
export function imageBlocks(content) {
  const images = [];
  const stack = [...(Array.isArray(content) ? content : [])].reverse();
  while (stack.length) {
    const block = stack.pop();
    if (block?.type === "image") images.push(block);
    else if (block?.type === "tool-result" && Array.isArray(block.content)) stack.push(...[...block.content].reverse());
  }
  return images;
}
const PAGE_SIZE = 256;
const WORK = Symbol.for("dsh-request-plus.image-offload-work");
const idleStates = new WeakMap();

/** Serialize plugin decisions for the same Session, including overlapping HMR owners. */
function withSession(session, operation) {
  if (!session || typeof session !== "object") return Promise.resolve();
  const queues = globalThis[WORK] ??= new WeakMap();
  const task = (queues.get(session) ?? Promise.resolve()).then(operation), tail = task.catch(() => {});
  queues.set(session, tail);
  return task.finally(() => { if (queues.get(session) === tail) queues.delete(session); });
}

async function imageEvents(session, sourceEventSeqs, stopped) {
  if (!Array.isArray(sourceEventSeqs) || typeof session?.readEvents !== "function" || typeof session.deriveEventMessage !== "function") return;
  const seen = new Set();
  for (const seq of sourceEventSeqs) {
    if (!Number.isSafeInteger(seq) || seq < 0 || seen.has(seq)) return;
    seen.add(seq);
  }
  const events = new Map();
  for (const seq of sourceEventSeqs) {
    if (stopped()) return;
    const rows = await session.readEvents(seq, seq + 1);
    if (stopped()) return;
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.seq !== seq) return;
    events.set(seq, rows[0]);
  }
  return events;
}

function targetsFromEvents(session, sourceEventSeqs, events, count) {
  if (!(count === Infinity || Number.isSafeInteger(count) && count >= 0)) return [];
  const targets = [];
  for (const seq of sourceEventSeqs) {
    const event = events.get(seq);
    if (!["user/message", "tool/result"].includes(event.type)) continue;
    // Re-derive after every asynchronous read so newer native projections win.
    const message = session.deriveEventMessage(event);
    if (!Array.isArray(message?.content)) return [];
    const indexes = [];
    for (const [index, image] of imageBlocks(message.content).entries()) {
      if (count <= 0) break;
      if (image.offloaded === true) continue;
      indexes.push(index); count--;
    }
    if (indexes.length) targets.push({ seq, imageIndexes: indexes });
  }
  return targets;
}

/** Read only the requested occurrences through the public asynchronous API. */
export async function imageTargets(session, sourceEventSeqs, count = Infinity, stopped = () => false) {
  if (stopped() || !(count === Infinity || Number.isSafeInteger(count) && count > 0)) return [];
  const events = await imageEvents(session, sourceEventSeqs, stopped);
  return events ? targetsFromEvents(session, sourceEventSeqs, events, count) : [];
}
export const targetCount = targets => targets.reduce((sum, target) => sum + target.imageIndexes.length, 0);

export function installImageOffloadBatching(ctx, readConfig) {
  let closed = false;
  ctx.effect(() => () => { closed = true; });
  const recover = (session, seqs, failure, signal) => withSession(session, async () => {
    if (closed || signal?.aborted || failure?.code !== "IMAGE_OFFLOAD_REQUIRED" ||
      !Number.isSafeInteger(failure.offloadImages) || failure.offloadImages <= 0 ||
      !failure.message?.startsWith("pi-ai request images exceed the route image budget;")) return false;
    const quantum = readConfig()?.imageOffloadCountQuantum;
    if (!Number.isSafeInteger(quantum) || quantum <= 0 || typeof session?.append !== "function") return false;
    const available = await imageTargets(session, seqs, Infinity, () => closed || signal?.aborted);
    const total = targetCount(available);
    const required = failure.offloadImages >= total ? total : Math.min(total, Math.ceil(failure.offloadImages / quantum) * quantum);
    let remaining = required;
    const targets = available.flatMap(target => {
      const imageIndexes = target.imageIndexes.slice(0, remaining); remaining -= imageIndexes.length;
      return imageIndexes.length ? [{ seq: target.seq, imageIndexes }] : [];
    });
    if (!targets.length || closed || signal?.aborted) return false;
    session.append("image/offload", { targets });
    return true;
  });
  let warned = false;
  const warn = () => { if (!warned) ctx.logger?.warn?.("request-plus: could not read native image history; delegating recovery to the host"); warned = true; };
  ctx.on("agent/request-error", async ({ agent, failure, signal }, next) => {
    try { if (await recover(agent?.session, agent?.session?.surface?.nodes, failure, signal)) return { kind: "retry" }; }
    catch { warn(); }
    return next();
  }, { prepend: true });
  ctx.on("compaction/summary-error", async ({ session, sourceEventSeqs, error, signal }, next) => {
    try { if (await recover(session, sourceEventSeqs, error?.failure, signal)) return true; }
    catch { warn(); }
    return next();
  }, { prepend: true });
}

function foldIdleEvent(state, event) {
  if (["step/start", "step/end"].includes(event.type) &&
      (!Number.isSafeInteger(event.data?.turn) || !Number.isSafeInteger(event.data?.step))) {
    state.current = undefined; state.idle = 0; return;
  }
  const key = event.data?.turn + ":" + event.data?.step;
  if (event.type === "step/start") {
    if (state.current !== key) { state.current = key; state.imageInStep = false; }
  } else if (["user/message", "tool/result"].includes(event.type)) {
    const message = event.type === "user/message" ? event.data : event.data?.message;
    const indexes = new Set(imageBlocks(message?.content).flatMap((image, index) => image.offloaded === true ? [] : [index]));
    if (indexes.size) {
      state.images.set(event.seq, indexes); state.idle = 0; state.sawImage = true;
      if (state.current !== undefined) state.imageInStep = true;
    }
  } else if (event.type === "step/end") {
    if (state.current !== key || state.completed.has(key)) return;
    state.completed.add(key);
    if (state.sawImage && !state.imageInStep) state.idle++;
    state.current = undefined;
  } else if (event.type === "image/offload") {
    for (const target of event.data?.targets ?? []) {
      const indexes = state.images.get(target.seq);
      for (const index of target.imageIndexes ?? []) indexes?.delete(index);
      if (indexes?.size === 0) state.images.delete(target.seq);
    }
  }
}

/** Cold resume is paged once; later decisions fold only newly committed events. */
async function idleDecision(session, steps, incoming = [], stopped = () => false) {
  if (stopped() || !Number.isSafeInteger(steps) || steps <= 0 || typeof session?.readEvents !== "function" ||
      !Number.isSafeInteger(session.seq) || session.seq < 0 || !Array.isArray(incoming) ||
      incoming.some(message => imageBlocks(message?.content).some(image => image.offloaded !== true))) return [];
  const end = session.seq;
  let state = idleStates.get(session);
  if (!state || state.cursor > end) {
    state = { cursor: 0, idle: 0, sawImage: false, current: undefined, imageInStep: false, completed: new Set(), images: new Map() };
    idleStates.set(session, state);
  }
  while (state.cursor < end) {
    if (stopped()) return [];
    const until = Math.min(end, state.cursor + PAGE_SIZE), events = await session.readEvents(state.cursor, until);
    if (stopped()) return [];
    if (!Array.isArray(events) || events.length !== until - state.cursor || events.some((event, index) => event?.seq !== state.cursor + index)) return [];
    for (const event of events) foldIdleEvent(state, event);
    state.cursor = until;
  }
  if (session.seq !== end || !state.sawImage || state.idle < steps || !state.images.size || !Array.isArray(session.surface?.nodes)) return [];
  const seqs = session.surface.nodes.filter(seq => state.images.has(seq));
  const targets = await imageTargets(session, seqs, Infinity, stopped);
  return session.seq === end ? targets : [];
}
export const imageIdleDecision = async (session, steps, incoming = []) =>
  await withSession(session, () => idleDecision(session, steps, incoming)) ?? [];
export function installIdleImageOffload(ctx, readConfig) {
  let closed = false;
  ctx.effect(() => () => { closed = true; });
  let warned = false;
  ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
    const decision = await next();
    if (closed || signal?.aborted || decision?.kind !== "enter") return decision;
    try {
      await withSession(agent?.session, async () => {
        const targets = await idleDecision(agent?.session, readConfig()?.imageIdleSteps, decision.messages ?? [], () => closed || signal?.aborted);
        if (targets.length && !closed && !signal?.aborted) agent.session.append("image/offload", { targets });
      });
    } catch {
      if (!warned) ctx.logger?.warn?.("request-plus: could not read native image history; postponing idle retirement");
      warned = true;
    }
    return decision;
  });
}
