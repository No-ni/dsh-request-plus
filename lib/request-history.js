import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const HISTORY_LIMIT = 500;
const STORES = Symbol.for("dsh-request-plus.request-history");
const statuses = new Set(["running", "complete", "error", "cancelled", "interrupted"]);
const text = value => typeof value === "string" ? value.slice(0, 512) : null;
const number = value => Number.isFinite(value) && value >= 0 ? value : null;
const elapsed = start => Math.round((performance.now() - start) * 10) / 10;
export const validSessionId = value => typeof value === "string" && value.length > 0 && value.length <= 512;

/** Only measurement metadata crosses the API/storage boundary. */
function publicRow(row) {
  return {
    id: text(row.id), startedAt: number(row.startedAt), provider: text(row.provider), model: text(row.model),
    purpose: text(row.purpose), api: text(row.api), status: statuses.has(row.status) ? row.status : "interrupted",
    originalBytes: number(row.originalBytes), sentBytes: number(row.sentBytes), encoding: text(row.encoding),
    skipReason: text(row.skipReason), savedPercent: number(row.savedPercent), httpStatus: number(row.httpStatus),
    firstTokenMs: number(row.firstTokenMs), totalMs: number(row.totalMs),
    inputTokens: number(row.inputTokens), outputTokens: number(row.outputTokens), cacheReadTokens: number(row.cacheReadTokens),
    attempts: (Array.isArray(row.attempts) ? row.attempts : []).slice(-20).map(attempt => ({
      encoding: text(attempt.encoding), sentBytes: number(attempt.sentBytes),
      httpStatus: number(attempt.httpStatus), headersMs: number(attempt.headersMs),
    })),
  };
}

/** Per-profile, per-session metadata; shared by overlapping HMR owners. */
export function installRequestHistory(ctx) {
  const shared = globalThis[STORES] ??= new Map();
  const owner = { handles: new Set() }, owned = new Set();
  (shared.liveOwners ??= new Set()).add(owner);
  const memory = { sessions: new Map(), owners: new Set(), active: new Map() };
  let closed = false, warned = false;
  const warn = target => {
    target.failed = true;
    if (!warned) ctx.logger?.warn?.("request-plus: 请求记录存储不可用；当前记录仍可在内存中查看");
    warned = true;
  };
  function trim(state, keep) {
    for (const [key, value] of state.sessions) {
      if (state.sessions.size <= 40) break;
      if (value !== keep && value.loaded && !value.pending && !value.saving && ![...state.active.values()].some(handle => handle.value === value)) state.sessions.delete(key);
    }
  }
  function store() {
    let profile;
    try { profile = ctx.get("profileContext"); } catch {}
    const directory = typeof profile?.dir === "string" && profile.dir ? join(resolve(profile.dir), ".request-plus", "requests") : undefined;
    let state = memory;
    if (directory) {
      state = shared.get(directory);
      if (!state) { state = { ...memory, sessions: new Map(), owners: new Set(), active: new Map(), directory }; shared.set(directory, state); }
    }
    state.owners.add(owner); owned.add(state);
    return state;
  }
  function session(state, sessionId) {
    let value = state.sessions.get(sessionId);
    if (value) { state.sessions.delete(sessionId); state.sessions.set(sessionId, value); return value; }
    value = { rows: [], dirty: false, saving: null, loaded: false, pending: 0 };
    state.sessions.set(sessionId, value);
    value.file = state.directory && join(state.directory, createHash("sha256").update(sessionId).digest("hex") + ".json");
    value.ready = (async () => {
      if (!value.file) return;
      try {
        if ((await stat(value.file)).size > 4 * 1024 * 1024) throw new Error("record too large");
        const saved = JSON.parse(await readFile(value.file, "utf8"));
        if (saved.version !== 1 || saved.sessionId !== sessionId || !Array.isArray(saved.rows) || saved.rows.length > HISTORY_LIMIT) throw new Error("invalid record");
        const seen = new Set();
        value.rows = saved.rows.filter(row => row && typeof row.id === "string" && Number.isFinite(row.startedAt) && !seen.has(row.id) && seen.add(row.id))
          .map(row => { const clean = publicRow(row); if (clean.status === "running") clean.status = "interrupted"; return clean; });
      } catch (error) { if (error.code !== "ENOENT") warn(value); }
    })().finally(() => { value.loaded = true; });
    // Disk remains authoritative for evicted, inactive sessions.
    trim(state, value);
    return value;
  }
  function save(state, value, sessionId) {
    if (!value.file) return;
    value.dirty = true;
    if (value.saving) return;
    value.saving = (async () => {
      while (value.dirty) {
        value.dirty = false;
        const payload = JSON.stringify({ version: 1, sessionId, rows: value.rows.map(publicRow) });
        const temporary = value.file + "." + randomUUID() + ".tmp";
        try {
          await mkdir(state.directory, { recursive: true, mode: 0o700 });
          await writeFile(temporary, payload, { flag: "wx", mode: 0o600 });
          await rename(temporary, value.file);
          value.failed = false;
        } catch { warn(value); }
        finally { await rm(temporary, { force: true }).catch(() => {}); }
      }
    })().finally(() => { value.saving = null; if (value.dirty) save(state, value, sessionId); trim(state, value); });
  }
  function finish(handle, status = "complete") {
    if (!handle || !handle.state.active.has(handle.row.id)) return;
    handle.row.status = status;
    handle.row.totalMs = elapsed(handle.start);
    handle.state.active.delete(handle.row.id); owner.handles.delete(handle);
    save(handle.state, handle.value, handle.sessionId);
    trim(handle.state, handle.value);
  }
  async function flush() {
    for (const state of owned) await Promise.all([...state.sessions.values()].map(async value => {
      await value.ready; while (value.saving) await value.saving;
    }));
  }
  ctx.effect(() => async () => {
    closed = true;
    for (const handle of [...owner.handles]) finish(handle, "interrupted");
    await flush();
    for (const state of owned) {
      state.owners.delete(owner);
      if (state.directory && !state.owners.size && shared.get(state.directory) === state) shared.delete(state.directory);
    }
    shared.liveOwners.delete(owner);
    if (!shared.size && !shared.liveOwners.size && globalThis[STORES] === shared) delete globalThis[STORES];
  });
  return {
    async begin(scope, metadata) {
      if (closed || !validSessionId(scope?.sessionId)) return null;
      const state = store(), value = session(state, scope.sessionId);
      value.pending++; await value.ready; value.pending--;
      if (closed) return null;
      const row = publicRow({ ...metadata, id: randomUUID(), startedAt: Date.now(), provider: scope.provider,
        model: scope.model ?? metadata.model, purpose: scope.purpose, status: "running", attempts: [] });
      const handle = { row, state, value, sessionId: scope.sessionId, start: performance.now() };
      value.rows.push(row);
      if (value.rows.length > HISTORY_LIMIT) value.rows.splice(0, value.rows.length - HISTORY_LIMIT);
      state.active.set(row.id, handle); owner.handles.add(handle);
      save(state, value, scope.sessionId);
      trim(state, value);
      return handle;
    },
    attempt(handle, encoding, sentBytes) {
      if (!handle || !handle.state.active.has(handle.row.id)) return null;
      const attempt = { encoding: encoding ?? null, sentBytes, httpStatus: null, headersMs: null };
      handle.row.attempts.push(attempt);
      handle.row.sentBytes = sentBytes; handle.row.encoding = encoding ?? null;
      handle.row.savedPercent = handle.row.originalBytes === null ? null
        : handle.row.originalBytes > 0 ? Math.max(0, (1 - sentBytes / handle.row.originalBytes) * 100) : 0;
      save(handle.state, handle.value, handle.sessionId);
      return { attempt, start: performance.now() };
    },
    headers(handle, attempt, response) {
      if (!handle || !attempt || !handle.state.active.has(handle.row.id)) return;
      attempt.attempt.httpStatus = response.status; attempt.attempt.headersMs = elapsed(attempt.start);
      handle.row.httpStatus = response.status;
      save(handle.state, handle.value, handle.sessionId);
    },
    observe(handles, chunk, aborted = false) {
      for (const handle of handles) {
        if (!handle || !handle.state.active.has(handle.row.id)) continue;
        if (handle.row.firstTokenMs === null && ((["text-delta", "reasoning-delta"].includes(chunk?.type) && typeof chunk.text === "string" && chunk.text.length > 0)
          || (chunk?.type === "tool-call-delta" && (chunk.name || chunk.argumentsDelta)))) handle.row.firstTokenMs = elapsed(handle.start);
        if (chunk?.type === "usage") for (const key of ["inputTokens", "outputTokens", "cacheReadTokens"]) {
          if (number(chunk.usage?.[key]) !== null) handle.row[key] = (handle.row[key] ?? 0) + chunk.usage[key];
        }
        if (chunk?.type === "finish" && chunk.reason?.kind === "error") finish(handle, aborted ? "cancelled" : "error");
      }
    },
    finish,
    flush,
    async snapshot(sessionId) {
      if (closed) return { rows: [], persistent: false, limit: HISTORY_LIMIT };
      const state = store(), value = session(state, sessionId);
      value.pending++; await value.ready; value.pending--;
      trim(state, value);
      return { rows: value.rows.map(row => {
        const clean = publicRow(row), handle = state.active.get(row.id);
        if (handle) clean.totalMs = elapsed(handle.start);
        return clean;
      }), persistent: Boolean(state.directory) && !value.failed, limit: HISTORY_LIMIT };
    },
  };
}
