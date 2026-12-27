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
export function imageTargets(session, sourceEventSeqs, count = Infinity) {
  if (!Array.isArray(sourceEventSeqs) || typeof session?.eventAt !== "function" || typeof session.deriveEventMessage !== "function") return [];
  const targets = [], seen = new Set();
  let remaining = count;
  for (const seq of sourceEventSeqs) {
    if (!Number.isSafeInteger(seq) || seq < 0 || seen.has(seq)) return [];
    seen.add(seq);
    const event = session.eventAt(seq);
    if (!event || (event.seq !== undefined && event.seq !== seq)) return [];
    if (!["user/message", "tool/result"].includes(event.type)) continue;
    const message = session.deriveEventMessage(event);
    if (!Array.isArray(message?.content)) return [];
    const indexes = [];
    for (const [index, image] of imageBlocks(message.content).entries()) {
      if (remaining <= 0) break;
      if (image.offloaded === true) continue;
      indexes.push(index); remaining--;
    }
    if (indexes.length) targets.push({ seq, imageIndexes: indexes });
  }
  return targets;
}
export const targetCount = targets => targets.reduce((sum, target) => sum + target.imageIndexes.length, 0);

export function installImageOffloadBatching(ctx, readConfig) {
  let closed = false;
  ctx.effect(() => () => { closed = true; });
  const recover = (session, seqs, failure, signal) => {
    if (closed || signal?.aborted || failure?.code !== "IMAGE_OFFLOAD_REQUIRED" ||
      !Number.isSafeInteger(failure.offloadImages) || failure.offloadImages <= 0 ||
      !failure.message?.startsWith("pi-ai request images exceed the route image budget;")) return false;
    const quantum = readConfig()?.imageOffloadCountQuantum;
    if (!Number.isSafeInteger(quantum) || quantum <= 0 || typeof session?.append !== "function") return false;
    const available = imageTargets(session, seqs);
    const total = targetCount(available);
    const required = failure.offloadImages >= total ? total : Math.min(total, Math.ceil(failure.offloadImages / quantum) * quantum);
    const targets = imageTargets(session, seqs, required);
    if (!targets.length || signal?.aborted) return false;
    session.append("image/offload", { targets });
    return true;
  };
  ctx.on("agent/request-error", ({ agent, failure, signal }, next) => {
    if (!recover(agent?.session, agent?.session?.surface?.nodes, failure, signal)) return next();
    return Promise.resolve({ kind: "retry" });
  }, { prepend: true });
  ctx.on("compaction/summary-error", ({ session, sourceEventSeqs, error, signal }, next) => {
    if (!recover(session, sourceEventSeqs, error?.failure, signal)) return next();
    return true;
  }, { prepend: true });
}

/** Reconstruct logical inactivity from the host log, including cold resume. */
export function imageIdleDecision(session, steps, incoming = []) {
  if (!Number.isSafeInteger(steps) || steps <= 0 || typeof session?.snapshotEvents !== "function" ||
      incoming.some(message => imageBlocks(message?.content).some(image => image.offloaded !== true))) return [];
  const targets = imageTargets(session, session.surface?.nodes);
  if (!targets.length) return [];
  let idle = 0, sawImage = false, current, imageInStep = false;
  const completed = new Set();
  for (const event of session.snapshotEvents()) {
    if (event.type === "step/start") {
      current = event.data.turn + ":" + event.data.step;
      imageInStep = false;
    } else if (["user/message", "tool/result"].includes(event.type)) {
      const message = event.type === "user/message" ? event.data : event.data?.message;
      if (imageBlocks(message?.content).some(image => image.offloaded !== true)) {
        idle = 0; sawImage = true;
        if (current !== undefined) imageInStep = true;
      }
    } else if (event.type === "step/end") {
      const key = event.data.turn + ":" + event.data.step;
      if (current !== key || completed.has(key)) continue;
      completed.add(key);
      if (sawImage && !imageInStep) idle++;
      current = undefined;
    }
  }
  return sawImage && idle >= steps ? targets : [];
}
export function installIdleImageOffload(ctx, readConfig) {
  let closed = false;
  ctx.effect(() => () => { closed = true; });
  ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
    const decision = await next();
    if (closed || signal?.aborted || decision?.kind !== "enter") return decision;
    const targets = imageIdleDecision(agent?.session, readConfig()?.imageIdleSteps, decision.messages ?? []);
    if (targets.length && !signal?.aborted) agent.session.append("image/offload", { targets });
    return decision;
  });
}
