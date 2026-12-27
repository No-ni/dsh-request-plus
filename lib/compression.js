import { AsyncLocalStorage } from "node:async_hooks";
import { brotliCompressSync, gzipSync, constants } from "node:zlib";
import { compilePolicies, indexEndpoints, readEndpoint, resolvePolicy, readHeader, planCompression, withEncodingHeader } from "./compress.js";
import { plainConfig } from "./config.js";

const FETCH_OWNERS = Symbol.for("dsh-request-plus.fetch-owners");
const encode = (text, algorithm) => algorithm === "gzip" ? gzipSync(Buffer.from(text)) : brotliCompressSync(Buffer.from(text), {
  params: { [constants.BROTLI_PARAM_QUALITY]: 9 },
});

/** Count image occurrences only in the protocol's outgoing message content. */
function requestImageCount(body, api) {
  const messages = api === "responses" ? body?.input : body?.messages;
  if (api === "responses" && typeof messages === "string") return 0;
  if (!Array.isArray(messages)) return null;
  const imageType = api === "responses" ? "input_image" : api === "messages" ? "image" : "image_url";
  const parts = [];
  for (const message of messages) if (Array.isArray(message?.content)) {
    for (const part of message.content) parts.push(part);
  }
  let count = 0;
  while (parts.length) {
    const part = parts.pop();
    if (part?.type === imageType) count++;
    else if (api === "messages" && part?.type === "tool_result" && Array.isArray(part.content)) {
      for (const nested of part.content) parts.push(nested);
    }
  }
  return count;
}

/** One managed fetch layer shared by this plugin's HMR generations. */
export function ownFetch(ctx, send) {
  let manager = globalThis[FETCH_OWNERS];
  if (!manager || globalThis.fetch !== manager.fetch) {
    manager = { base: globalThis.fetch, owners: [] };
    manager.fetch = function(input, init) {
      const owner = manager.owners.at(-1);
      return owner ? owner.send(manager.base, this, input, init) : manager.base.call(this, input, init);
    };
    globalThis[FETCH_OWNERS] = manager;
    globalThis.fetch = manager.fetch;
  }
  const owner = { send };
  manager.owners.push(owner);
  ctx.effect(() => () => {
    const at = manager.owners.indexOf(owner);
    if (at >= 0) manager.owners.splice(at, 1);
    if (manager.owners.length) return;
    if (globalThis.fetch === manager.fetch) globalThis.fetch = manager.base;
    if (globalThis[FETCH_OWNERS] === manager) delete globalThis[FETCH_OWNERS];
  });
}

export function installCompression(ctx, config, history) {
  const attribution = new AsyncLocalStorage();
  const state = { policies: new Map(), byEndpoint: new Map() };
  const refused = new Set();
  const refresh = () => {
    state.policies = compilePolicies(plainConfig(config));
    let rows = [];
    try { rows = ctx.get("settings")?.describe?.() ?? []; }
    catch (error) { ctx.logger?.warn?.("request-plus: " + error.message); }
    const values = new Map(rows.map(row => [row.ns, row.value]));
    const routes = ctx.get("llm")?.listConfigurableProviders?.() ?? [];
    state.byEndpoint = indexEndpoints(routes.map(route => [route.provider, readEndpoint(values.get(route.settingsNs), route.settingsPath)]));
  };
  ctx.inject(["settings", "llm"], refresh);
  ctx.on("settings/document-updated", refresh);
  ctx.on("llm/adapters-updated", refresh);
  refresh();
  ctx.on("llm/stream", (options, next) => {
    const inner = next();
    if (!inner?.[Symbol.asyncIterator] || typeof options?.provider !== "string") return inner;
    return { [Symbol.asyncIterator]() {
      const scope = { provider: options.provider, model: typeof options.model === "string" ? options.model : null,
        sessionId: typeof options.sessionId === "string" ? options.sessionId : null,
        purpose: typeof options.purpose === "string" ? options.purpose : null, handles: [] };
      const iterator = inner[Symbol.asyncIterator]();
      let sawFinish = false;
      const scoped = action => attribution.run(scope, action);
      const finish = status => { for (const handle of scope.handles) history?.finish(handle, status); };
      const failed = error => options.signal?.aborted || error?.name === "AbortError" ? "cancelled" : "error";
      const advance = async (method, args) => {
        try {
          const result = await scoped(() => typeof iterator[method] === "function" ? iterator[method](...args)
            : method === "throw" ? Promise.reject(args[0]) : Promise.resolve({ done: true, value: args[0] }));
          if (result.value?.type === "finish") sawFinish = true;
          history?.observe(scope.handles, result.value, options.signal?.aborted === true);
          if (result.done) finish(options.signal?.aborted || (method === "return" && !sawFinish) ? "cancelled" : "complete");
          return result;
        } catch (error) { finish(failed(error)); throw error; }
      };
      return {
        next: (...args) => advance("next", args),
        return: value => advance("return", [value]),
        throw: error => advance("throw", [error]),
      };
    } };
  });
  ownFetch(ctx, async (base, receiver, input, init) => {
    const send = value => base.call(receiver ?? globalThis, input, value);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : undefined;
    if (!url || typeof init?.body !== "string" || String(init.method ?? "GET").toUpperCase() !== "POST") return send(init);
    let endpoint;
    try { endpoint = new URL(url); } catch { return send(init); }
    if (!/^https?:$/.test(endpoint.protocol) || !/\/(?:chat\/completions|messages|responses)\/?$/.test(endpoint.pathname)) return send(init);
    const scope = attribution.getStore();
    const policy = resolvePolicy({ url, provider: scope?.provider, ...state });
    let planned, compressionError = false;
    try {
      planned = planCompression({ body: init.body, policy: policy && { ...policy, encoding: !policy.forced && refused.has(url) ? "gzip" : policy.encoding },
        hasContentEncoding: readHeader(init.headers, "content-encoding"), byteLength: text => Buffer.byteLength(text), encode });
    } catch (error) { compressionError = true; ctx.logger?.warn?.("request-plus: skipped request compression: " + error.message); }
    const existingEncoding = readHeader(init.headers, "content-encoding"), originalBytes = Buffer.byteLength(init.body);
    const skipReason = existingEncoding !== undefined ? "already-encoded" : compressionError ? "compression-error"
      : !policy?.enabled ? "disabled" : originalBytes < policy.minBytes ? "below-threshold" : !planned ? "no-benefit" : null;
    const api = endpoint.pathname.match(/(?:chat\/completions|messages|responses)\/?$/)[0].replace(/\/$/, "");
    let model = scope?.model, imageCount = null;
    if (history && scope?.sessionId && existingEncoding === undefined) {
      try {
        const body = JSON.parse(init.body);
        model ??= body?.model;
        imageCount = requestImageCount(body, api);
      } catch {}
    }
    const handle = await history?.begin(scope, { model, api, imageCount,
      originalBytes: existingEncoding === undefined ? originalBytes : null, skipReason });
    if (handle) scope.handles.push(handle);
    const measuredSend = async (value, encoding) => {
      const attempt = history?.attempt(handle, encoding, typeof value.body === "string" ? Buffer.byteLength(value.body) : value.body.byteLength);
      try {
        const response = await send(value); history?.headers(handle, attempt, response);
        return response;
      } catch (error) {
        history?.finish(handle, init.signal?.aborted || error?.name === "AbortError" ? "cancelled" : "error");
        throw error;
      }
    };
    const returned = response => {
      if (init.signal?.aborted) history?.finish(handle, "cancelled");
      else if (!response.ok) history?.finish(handle, "error");
      return response;
    };
    if (!planned) return returned(await measuredSend(init, existingEncoding));
    const wire = { ...init, headers: withEncodingHeader(init.headers, planned.encoding), body: planned.body };
    const response = await measuredSend(wire, planned.encoding);
    if (policy.forced || planned.encoding !== "br" || ![400, 415, 422].includes(response.status) || init.signal?.aborted) return returned(response);
    refused.add(url);
    try { await response.body?.cancel(); } catch {}
    const gzip = encode(planned.original, "gzip");
    return returned(await (gzip.byteLength < planned.originalBytes
      ? measuredSend({ ...init, headers: withEncodingHeader(init.headers, "gzip"), body: gzip }, "gzip") : measuredSend(init)));
  });
}
