import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isForcedCompressionEndpoint } from "./compress.js";
import { queueOutsideHmr, withPiBackupLock } from "./image-budget.js";
import { loadModelCatalog, modelProfile } from "./model-limits.js";

const ROOT = Symbol.for("cordis.root");
const APIS = new Set(["openai-completions", "openai-responses"]);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value) && !Object.hasOwn(value, "__jsExpr");
const at = (value, path) => path.reduce((node, key) => node?.[key], value);
const keyOf = entry => JSON.stringify([entry.ns, entry.path, entry.provider, entry.source, entry.id, entry.field]);

/** Native channel defaults and explicit model overrides; no request bodies or session ids. */
export function nativeCacheFields(profile, builtins = []) {
  if (!record(profile) || (profile.compat !== undefined && !record(profile.compat)) ||
      (profile.models !== undefined && !Array.isArray(profile.models)) ||
      (profile.modelOverrides !== undefined && !record(profile.modelOverrides))) return;
  const declared = profile.models?.length > 0;
  if (declared && Object.keys(profile.modelOverrides ?? {}).length) return;
  const bases = new Map(builtins.map(model => [model.id, model]));
  const apis = new Set(builtins.map(model => model.api));
  const sharedApi = apis.size === 1 ? [...apis][0] : undefined;
  const models = declared ? profile.models : builtins;
  const ids = new Set();
  if (models.some(model => !record(model) || typeof model.id !== "string" || !model.id || ids.has(model.id) || !ids.add(model.id))) return;
  const supported = models.filter(model => APIS.has(profile.api ?? bases.get(model.id)?.api ?? sharedApi));
  if (!supported.length && !(models.length === 0 && APIS.has(profile.api))) return;
  const fields = [{ source: "profile", field: "promptCacheKeyMode", value: "enabled" }];
  if (profile.cacheRetention === "none") fields.push({ source: "profile", field: "cacheRetention", value: "short" });
  for (const model of supported) {
    const source = declared ? "models" : "modelOverrides";
    const authored = declared ? model : profile.modelOverrides?.[model.id];
    if (!authored) continue;
    if (!record(authored) || (authored.compat !== undefined && !record(authored.compat))) return;
    if (authored.compat?.promptCacheKeyMode !== undefined)
      fields.push({ source, id: model.id, field: "promptCacheKeyMode", value: "enabled" });
  }
  return fields;
}

function fieldPath(profile, entry) {
  const suffix = entry.field === "cacheRetention" ? ["cacheRetention"] : ["compat", "promptCacheKeyMode"];
  if (entry.source === "profile") return suffix;
  if (entry.source === "models") {
    const index = profile.models?.findIndex(model => model.id === entry.id);
    return index === undefined || index < 0 ? undefined : ["models", String(index), ...suffix];
  }
  return record(profile.modelOverrides?.[entry.id]) ? ["modelOverrides", entry.id, ...suffix] : undefined;
}

/** Apply native switches during host config validation, before a new route can be prepared. */
export function nativeCacheConfig(fiber, raw, builtins = () => []) {
  if (!record(raw)) return raw;
  const ns = fiber.entry?.options?.id ?? "native-cache-config";
  const entry = { options: { id: ns, config: raw }, fiber };
  const row = { ns, value: raw, user: raw };
  const paths = fiber.runtime?.name === "llm-pi-ai" && record(raw.providers)
    ? Object.keys(raw.providers).map(provider => ({ provider, settingsNs: ns, settingsPath: ["providers", provider] }))
    : [{ provider: raw.provider, settingsNs: ns, settingsPath: [] }];
  let result = raw;
  for (const route of paths) {
    const found = modelProfile(row, route, entry);
    if (!found || !isForcedCompressionEndpoint(found.value.baseURL)) continue;
    const fields = nativeCacheFields(found.authored, builtins(route.provider));
    if (!fields) continue;
    for (const field of fields) {
      const suffix = fieldPath(found.authored, field);
      if (!suffix || at(found.authored, suffix) === field.value) continue;
      if (result === raw) result = structuredClone(raw);
      const path = [...route.settingsPath, ...suffix];
      let node = result;
      for (const part of path.slice(0, -1)) node = node[part] ??= {};
      node[path.at(-1)] = field.value;
    }
  }
  return result;
}

function readState(path) {
  const empty = { version: 1, entries: [], claims: [] };
  let state;
  try { state = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return empty;
    if (!(error instanceof SyntaxError)) throw error;
    renameSync(path, path + ".corrupt-" + randomUUID()); return empty;
  }
  if (state?.version !== 1 || !Array.isArray(state.entries) || !Array.isArray(state.claims)) throw new Error("invalid native cache backup");
  state.entries = state.entries.filter(entry => record(entry) && typeof entry.ns === "string" &&
    Array.isArray(entry.path) && entry.path.every(part => typeof part === "string") && typeof entry.provider === "string" &&
    ["profile", "models", "modelOverrides"].includes(entry.source) &&
    (entry.source === "profile" || typeof entry.id === "string") && typeof entry.hadValue === "boolean" &&
    ["promptCacheKeyMode", "cacheRetention"].includes(entry.field) &&
    entry.applied === (entry.field === "cacheRetention" ? "short" : "enabled") &&
    (!entry.hadValue || ["auto", "enabled", "disabled", "none", "short", "long"].includes(entry.previous)));
  state.claims = state.claims.filter(claim => {
    if (typeof claim?.token !== "string" || !Number.isSafeInteger(claim.pid) || claim.pid < 1) return false;
    try { process.kill(claim.pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
  });
  return state;
}

function writeState(path, state) {
  if (!state.entries.length && !state.claims.length) { rmSync(path, { force: true }); return; }
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(state) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

/** Maintain public PI switches; the host SDK owns cache-key generation and transmission. */
export function installNativeCache(ctx, { catalog = loadModelCatalog } = {}) {
  let configCatalog = () => [];
  // The public Cordis config waterfall supplies native PI options before the
  // adapter snapshots a first call. Settings still owns persistence/backups.
  ctx.on("internal/config", (fiber, next) => nativeCacheConfig(fiber, next(), configCatalog));
  ctx.inject(["profileContext", "settings", "llm"], scope => {
    const profile = scope.get("profileContext");
    if (typeof profile?.dir !== "string") return;
    const path = join(profile.dir, ".request-plus", "settings.native-cache-backup.json"), token = randomUUID();
    const known = new Map(), removed = new Set(), seenRoots = new Map();
    let closed = false, ready = false, queued = false, running, observing = false, builtinModels, lastError;
    const warn = error => {
      if (lastError !== error.message) scope.logger?.warn?.("request-plus: native cache: " + error.message);
      lastError = error.message;
    };
    const entries = () => scope.get("configEditor")?.entries?.() ?? [];
    function find(entry, rows) {
      const row = rows.find(row => row.ns === entry.ns);
      const loaded = entries().find(loaded => loaded.options.id === entry.ns);
      if (entry.path.length === 0 && loaded) seenRoots.set(entry.ns, loaded);
      return { row, ...modelProfile(row, { provider: entry.provider, settingsNs: entry.ns, settingsPath: entry.path }, loaded) };
    }
    function deleted(entry, rows) {
      const { row, authored } = find(entry, rows);
      if (authored) {
        if (entry.source === "models") return Array.isArray(authored.models) && !authored.models.some(model => model.id === entry.id);
        if (entry.source === "modelOverrides") return authored.models?.length > 0 ||
          (authored.modelOverrides === undefined || record(authored.modelOverrides)) && authored.modelOverrides?.[entry.id] === undefined;
        return false;
      }
      if (entry.path.length === 2 && row && record(row.user) &&
          (row.user.providers === undefined || record(row.user.providers))) return row.user.providers?.[entry.provider] === undefined;
      const seen = seenRoots.get(entry.ns);
      return entry.path.length === 0 && !!seen?.parent?.tree?.store && !Object.hasOwn(seen.parent.tree.store, entry.ns);
    }
    function observeDeletions() {
      if (observing || !ready || closed || !known.size) return;
      observing = true;
      try {
        const settings = scope.get("settings"); if (!settings) return;
        const rows = settings.describe();
        for (const [key, entry] of known) if (deleted(entry, rows)) { removed.add(key); known.delete(key); }
      } catch (error) { warn(error); }
      finally { observing = false; }
    }
    const remember = state => { known.clear(); for (const entry of state.entries) known.set(keyOf(entry), entry); };
    async function restore(state, selected) {
      for (const entry of selected) {
        for (let retry = 0; retry < 4; retry++) {
          const settings = scope.get("settings"); if (!settings) return;
          const { row, authored } = find(entry, settings.describe());
          if (!row || !authored) break;
          const suffix = fieldPath(authored, entry), current = suffix && at(authored, suffix);
          const ops = suffix && entry.written && current === entry.applied
            ? [entry.hadValue ? { op: "set", path: [...entry.path, ...suffix], value: entry.previous }
              : { op: "unset", path: [...entry.path, ...suffix] }] : [];
          try {
            if (ops.length) await settings.mutate(row.ns, ops, row.revision);
            state.entries = state.entries.filter(saved => keyOf(saved) !== keyOf(entry)); break;
          } catch (error) { if (error.code !== "SETTINGS_CONFLICT" || retry === 3) { warn(error); break; } }
        }
      }
    }
    async function pass() {
      await withPiBackupLock(path, async () => {
        const state = readState(path);
        if (!state.claims.some(claim => claim.token === token)) state.claims.push({ token, pid: process.pid });
        if (closed || state.claims.at(-1)?.token !== token) { writeState(path, state); return; }
        const settings = scope.get("settings"), llm = scope.get("llm"); if (!settings || !llm) return;
        let rows = settings.describe();
        state.entries = state.entries.filter(entry => !removed.has(keyOf(entry)) && !deleted(entry, rows));
        removed.clear(); remember(state);
        for (const route of llm.listConfigurableProviders()) {
          if (closed) break;
          for (let retry = 0; retry < 4; retry++) {
            const row = rows.find(row => row.ns === route.settingsNs), loaded = entries().find(entry => entry.options.id === row?.ns);
            const found = modelProfile(row, route, loaded); if (!found) break;
            const { authored, value, user } = found;
            if (route.settingsPath.length === 0 && loaded) seenRoots.set(row.ns, loaded);
            const owned = state.entries.filter(entry => entry.ns === row.ns && entry.provider === route.provider &&
              JSON.stringify(entry.path) === JSON.stringify(route.settingsPath));
            const fields = nativeCacheFields({ ...value, ...authored }, builtinModels(route.provider));
            if (!isForcedCompressionEndpoint(value.baseURL) || !fields) {
              await restore(state, owned); rows = settings.describe(); break;
            }
            const next = structuredClone(state.entries), ops = [];
            for (const field of fields) {
              const suffix = fieldPath(authored, field); if (!suffix || at(authored, suffix) === field.value) continue;
              const identity = { ns: row.ns, path: route.settingsPath, provider: route.provider, source: field.source, id: field.id, field: field.field };
              let backup = next.find(entry => keyOf(entry) === keyOf(identity));
              if (!backup) {
                const previous = at(user, suffix);
                backup = { ...identity, hadValue: previous !== undefined, previous, applied: field.value, written: true };
                next.push(backup);
              } else backup.written = true;
              ops.push({ op: "set", path: [...route.settingsPath, ...suffix], value: field.value });
            }
            const previous = state.entries;
            state.entries = next; writeState(path, state); remember(state);
            try {
              if (ops.length) await settings.mutate(row.ns, ops, row.revision);
              rows = settings.describe(); break;
            } catch (error) {
              state.entries = previous; writeState(path, state); remember(state); rows = settings.describe();
              if (error.code !== "SETTINGS_CONFLICT" || retry === 3) { warn(error); break; }
            }
          }
        }
        writeState(path, state);
      });
    }
    function schedule() {
      observeDeletions(); queued = true;
      if (closed || !ready || running) return;
      queueOutsideHmr(scope, () => {
        if (closed || running) return;
        running = (async () => {
          while (queued && !closed) { queued = false; try { await pass(); } catch (error) { warn(error); } }
        })().finally(() => { running = undefined; if (queued && !closed) schedule(); });
      });
    }
    for (const event of ["settings/document-updated", "llm/adapters-updated", "llm/models-updated", "loader/volatile-update", "request-plus/native-cache-updated"])
      scope.on(event, schedule);
    scope.inject(["configEditor"], schedule);
    const rootClosing = () => [4, 5].includes(scope[ROOT]?.fiber?.state);
    scope.effect(() => () => {
      closed = true; queued = false;
      const stop = async () => {
        await running;
        if (!ready) return;
        await withPiBackupLock(path, async () => {
          const state = readState(path); state.claims = state.claims.filter(claim => claim.token !== token);
          state.entries = state.entries.filter(entry => !removed.has(keyOf(entry)) && !deleted(entry, scope.get("settings")?.describe() ?? []));
          if (!state.claims.length && !rootClosing()) await restore(state, [...state.entries]);
          writeState(path, state);
          if (state.claims.length) scope.emit?.("request-plus/native-cache-updated");
        });
      };
      // Application teardown unloads Settings/Loader too. Keep the baseline for
      // the next boot and release this disposer before a pending reconciliation
      // waits for it. A plugin-only stop still restores through live Settings.
      if (rootClosing() || scope.get("hmr")?.executing?.getStore?.()) { queueOutsideHmr(scope, () => void stop().catch(warn)); return; }
      return stop().catch(warn);
    });
    void (async () => {
      try {
        builtinModels = await catalog(); configCatalog = builtinModels;
        if (closed) return;
        mkdirSync(dirname(path), { recursive: true }); ready = true; schedule();
      } catch (error) { warn(error); }
    })();
  });
}
