import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { plainConfig } from "./config.js";
import { isForcedCompressionEndpoint, normalizeEndpoint } from "./compress.js";
import { piProviderEntry, queueOutsideHmr, withPiBackupLock } from "./image-budget.js";

export const MODEL_LIMITS = Object.freeze({ contextWindow: 350_000, maxTokens: 64_000 });
export const modelLimitsUnlocked = config => plainConfig(config)?.allowModelLimitEditing === true;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value) && !Object.hasOwn(value, "__jsExpr");
const positive = value => Number.isSafeInteger(value) && value > 0;
const at = (value, path) => path.reduce((node, key) => node?.[key], value);
const keyOf = value => JSON.stringify([value.ns, value.path, value.provider, value.id, value.source]);

/** Read the same installed public catalog as PI; never discover models over HTTP. */
export async function loadModelCatalog() {
  const host = import.meta.resolve("@deepseek-ai/dsh-llm-pi-ai");
  // PI's provider entry is import-only; a CommonJS require.resolve cannot select it.
  const manifest = findPackageJSON("@earendil-works/pi-ai/providers/all", host);
  if (!manifest) throw new Error("PI model catalog package is unavailable");
  const metadata = JSON.parse(readFileSync(manifest, "utf8"));
  const exported = metadata.exports?.["./providers/all"] ?? metadata.exports?.["./providers/*"];
  const choose = value => typeof value === "string" ? value : value && typeof value === "object"
    ? choose(value.node ?? value.import ?? value.default) : undefined;
  if (!exported) throw new Error("PI does not export the model catalog");
  const entry = choose(exported);
  if (!entry?.startsWith("./")) throw new Error("PI model catalog export is unavailable");
  const { getBuiltinModels } = await import(pathToFileURL(join(dirname(manifest), entry.replaceAll("*", "all"))).href);
  return provider => getBuiltinModels(provider);
}

/** Only authored PI profiles, with independent rows proved by their loaded schema. */
export function modelProfile(row, route, entry) {
  if (!record(row) || !record(route) || row.ns !== route.settingsNs || !Array.isArray(route.settingsPath)) return;
  const runtime = entry?.fiber?.runtime;
  const dict = route.settingsNs === "llm-pi-ai" || (runtime?.name === "llm-pi-ai" &&
    runtime.Config?.dict?.providers?.type === "dict" && runtime.Config.dict.providers.meta?.volatile === true);
  if (dict && route.settingsPath.length === 2 &&
      route.settingsPath[0] === "providers" && route.settingsPath[1] === route.provider) {
    const user = at(row.user, route.settingsPath);
    const authored = at(entry?.options?.config, route.settingsPath) ?? user, value = at(row.value, route.settingsPath);
    if (record(authored) && record(value)) return { authored, value, user: record(user) ? user : {} };
  } else if (piProviderEntry(row, route, entry)) {
    if (record(row.value)) return { authored: entry.options.config, value: row.value, user: record(row.user) ? row.user : {} };
  }
}

/** Model ids are stable across reordering; an empty models list inherits the catalog. */
export function modelEntries(profile, builtins = [], user = profile) {
  if (!record(profile) || (profile.models !== undefined && !Array.isArray(profile.models)) ||
      (profile.modelOverrides !== undefined && !record(profile.modelOverrides))) return [];
  const declared = profile.models?.length > 0;
  if (declared && Object.keys(profile.modelOverrides ?? {}).length > 0) return [];
  const bases = new Map(builtins.map(model => [model.id, model]));
  const models = declared ? profile.models : builtins;
  const ids = new Set();
  if (models.some(model => !record(model) || typeof model.id !== "string" || !model.id || ids.has(model.id) || !ids.add(model.id))) return [];
  return models.flatMap((model, index) => {
    const source = declared ? "models" : "modelOverrides";
    const authored = declared ? model : profile.modelOverrides?.[model.id] ?? {};
    if (!record(authored)) return [];
    const base = bases.get(model.id);
    const values = Object.fromEntries(Object.keys(MODEL_LIMITS).map(field => [field,
      authored[field] ?? base?.[field] ?? profile[field === "contextWindow" ? "defaultContextWindow" : "defaultMaxTokens"]]));
    if (!Object.values(values).every(positive)) return [];
    const saved = declared ? user.models?.find(candidate => candidate?.id === model.id) : user.modelOverrides?.[model.id];
    return [{ id: model.id, source, authored, saved: record(saved) ? saved : {}, values, path: [source, declared ? String(index) : model.id] }];
  });
}

function readState(path) {
  const empty = () => ({ version: 1, entries: [], claims: [] });
  let data;
  try { data = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return empty();
    if (!(error instanceof SyntaxError)) throw error;
    renameSync(path, path + ".corrupt-" + randomUUID());
    return empty();
  }
  if (data?.version !== 1 || !Array.isArray(data.entries) || !Array.isArray(data.claims)) throw new Error("invalid model limit backup");
  data.entries = data.entries.filter(value => record(value) && typeof value.ns === "string" &&
    Array.isArray(value.path) && value.path.every(part => typeof part === "string") && typeof value.provider === "string" &&
    typeof value.id === "string" && ["models", "modelOverrides"].includes(value.source) && record(value.fields) &&
    Object.keys(MODEL_LIMITS).every(field => record(value.fields[field]) && positive(value.fields[field].base) &&
      positive(value.fields[field].applied) && typeof value.fields[field].hadValue === "boolean" &&
      (!value.fields[field].hadValue || positive(value.fields[field].previous))));
  data.claims = data.claims.filter(claim => {
    if (typeof claim?.token !== "string" || !positive(claim.pid)) return false;
    try { process.kill(claim.pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
  });
  return data;
}
function writeState(path, state) {
  if (!state.entries.length && !state.claims.length) { rmSync(path, { force: true }); return; }
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(state) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}
const location = (profile, backup) => backup.source === "models"
  ? profile.models?.findIndex(model => model?.id === backup.id) : backup.id;
function fieldPath(profile, backup, field) {
  const index = location(profile, backup);
  if (backup.source === "models" && (index === undefined || index < 0)) return;
  return [...backup.path, backup.source, String(index), field];
}
function authoredModel(profile, backup) {
  const index = location(profile, backup);
  return index === undefined || index === -1 ? undefined : profile[backup.source]?.[index];
}

/** Revisioned settings writer plus a final output clamp at the actual HTTP host. */
export function installModelLimits(ctx, config, { catalog = loadModelCatalog } = {}) {
  const targets = new Map();
  let builtinModels = () => [];
  ctx.inject(["profileContext", "settings", "llm"], scope => {
    const profile = scope.get("profileContext");
    if (typeof profile?.dir !== "string") return;
    const path = join(profile.dir, ".request-plus", "settings.model-limits-backup.json");
    const token = randomUUID();
    let closed = false, ready = false, queued = false, running, lastError;
    const seenRoots = new Map();
    const known = new Map(), removed = new Set();
    let observing = false;
    const warn = error => {
      if (lastError === error.message) return;
      lastError = error.message;
      scope.logger?.warn?.("request-plus: model limits: " + error.message);
    };
    const entries = () => scope.get("configEditor")?.entries?.() ?? [];
    function resolveBackup(backup, rows) {
      const row = rows.find(row => row.ns === backup.ns);
      if (!row) return {};
      const route = { provider: backup.provider, settingsNs: backup.ns, settingsPath: backup.path };
      const entry = entries().find(entry => entry.options.id === row.ns);
      if (backup.path.length === 0 && entry) seenRoots.set(backup.ns, entry);
      return { row, ...modelProfile(row, route, entry) };
    }
    const remember = backups => {
      known.clear(); for (const backup of backups) known.set(keyOf(backup), backup);
    };
    function observeDeletions() {
      if (observing || !ready || closed || !known.size) return;
      observing = true;
      try {
        const settings = scope.get("settings"); if (!settings) return;
        const rows = settings.describe();
        for (const [key, backup] of known) {
          const { row, authored } = resolveBackup(backup, rows);
          const missing = authored ? backup.source === "models"
            ? Array.isArray(authored.models) && !authored.models.some(model => model?.id === backup.id)
            : authored.models?.length > 0
            : row && backup.path.length === 2 && record(row.user) &&
              (row.user.providers === undefined || record(row.user.providers)) && row.user.providers?.[backup.provider] === undefined;
          if (missing) { removed.add(key); known.delete(key); }
        }
      } catch (error) { warn(error); }
      finally { observing = false; }
    }
    async function restore(state, selected) {
      for (const backup of selected) {
        let done = false;
        for (let retry = 0; retry < 4; retry++) {
          const settings = scope.get("settings");
          if (!settings) return;
          const { row, authored } = resolveBackup(backup, settings.describe());
          // An unavailable row can be a reload; do not recreate it or discard its proof.
          if (!row || !authored) break;
          const model = authoredModel(authored, backup);
          const ops = [];
          for (const [field, saved] of Object.entries(backup.fields)) {
            const target = fieldPath(authored, backup, field);
            if (target && saved.written && model?.[field] === saved.applied) ops.push(saved.hadValue
              ? { op: "set", path: target, value: saved.previous } : { op: "unset", path: target });
          }
          try { if (ops.length) await settings.mutate(row.ns, ops, row.revision); done = true; break; }
          catch (error) { if (error.code !== "SETTINGS_CONFLICT" || retry === 3) { warn(error); break; } }
        }
        if (done) state.entries = state.entries.filter(value => keyOf(value) !== keyOf(backup));
      }
    }
    async function pass() {
      await withPiBackupLock(path, async () => {
        const state = readState(path);
        if (!state.claims.some(claim => claim.token === token)) state.claims.push({ token, pid: process.pid });
        if (state.claims.at(-1)?.token !== token || closed) { writeState(path, state); return; }
        const unlocked = modelLimitsUnlocked(config);
        const settings = scope.get("settings"), llm = scope.get("llm");
        if (!settings || !llm) return;
        let rows = settings.describe();
        // Capture a deletion at its event, even when delete and re-add coalesce before this queued pass.
        state.entries = state.entries.filter(backup => !removed.has(keyOf(backup)));
        removed.clear();
        // Proven profile/model deletion drops the old generation before any re-add.
        state.entries = state.entries.filter(backup => {
          const { row, authored } = resolveBackup(backup, rows);
          if (!row) {
            const seen = seenRoots.get(backup.ns);
            return !seen?.parent?.tree?.store || Object.hasOwn(seen.parent.tree.store, backup.ns);
          }
          if (!authored) {
            if (backup.path.length === 2 && record(row.user) && (row.user.providers === undefined || record(row.user.providers)))
              return row.user.providers?.[backup.provider] !== undefined;
            const seen = seenRoots.get(backup.ns);
            return !seen?.parent?.tree?.store || Object.hasOwn(seen.parent.tree.store, backup.ns);
          }
          if (backup.source === "models") return Array.isArray(authored.models) && authored.models.some(model => model?.id === backup.id);
          return !authored.models?.length && builtinModels(backup.provider).some(model => model.id === backup.id);
        });
        remember(state.entries);
        targets.clear();
        for (const route of llm.listConfigurableProviders()) {
          if (closed || !scope.get("settings") || !scope.get("llm")) break;
          for (let retry = 0; retry < 4; retry++) {
            const row = rows.find(row => row.ns === route.settingsNs);
            const entry = entries().find(entry => entry.options.id === row?.ns);
            const found = modelProfile(row, route, entry);
            if (!found) break;
            const { authored, value, user } = found;
            if (route.settingsPath.length === 0 && entry) seenRoots.set(row.ns, entry);
            const endpoint = normalizeEndpoint(value.baseURL);
            const own = state.entries.filter(backup => backup.ns === row.ns && backup.provider === route.provider &&
              JSON.stringify(backup.path) === JSON.stringify(route.settingsPath));
            if (!isForcedCompressionEndpoint(endpoint)) {
              if (!unlocked) await restore(state, own);
              else state.entries = state.entries.filter(backup => !own.includes(backup));
              rows = settings.describe();
              break;
            }
            const ops = [], next = structuredClone(state.entries);
            for (const model of modelEntries({ ...value, ...authored }, builtinModels(route.provider), user)) {
              const identity = { ns: row.ns, path: route.settingsPath, provider: route.provider, id: model.id, source: model.source };
              let backup = next.find(backup => keyOf(backup) === keyOf(identity));
              if (!backup) {
                if (unlocked) continue;
                backup = { ...identity, fields: Object.fromEntries(Object.keys(MODEL_LIMITS).map(field => [field, {
                  hadValue: Object.hasOwn(model.saved, field), previous: model.saved[field], base: model.values[field],
                  applied: Math.min(model.values[field], MODEL_LIMITS[field]), written: false,
                }])) };
                next.push(backup);
              }
              for (const [field, saved] of Object.entries(backup.fields)) {
                const current = model.authored[field];
                if (unlocked) {
                  // Unlocking itself does not raise either value. Later manual choices become the new baseline.
                  if (current !== saved.applied && positive(model.values[field])) {
                    saved.hadValue = Object.hasOwn(model.saved, field);
                    saved.previous = model.saved[field]; saved.base = model.values[field];
                    saved.applied = Math.min(saved.base, MODEL_LIMITS[field]); saved.written = false;
                  }
                  continue;
                }
                if (current !== saved.applied) {
                  ops.push({ op: "set", path: [...route.settingsPath, ...model.path, field], value: saved.applied });
                  saved.written = true;
                }
              }
              if (!unlocked) targets.set(JSON.stringify([route.provider, model.id]), backup.fields.maxTokens.applied);
            }
            if (unlocked) { state.entries = next; break; }
            // Journal original values BEFORE the host write; a crash cannot turn our cap into the baseline.
            const previous = state.entries;
            state.entries = next; writeState(path, state); remember(next);
            try {
              if (ops.length) await settings.mutate(row.ns, ops, row.revision);
              rows = settings.describe(); break;
            } catch (error) {
              state.entries = previous; writeState(path, state); remember(previous);
              rows = settings.describe();
              if (error.code !== "SETTINGS_CONFLICT" || retry === 3) { warn(error); break; }
            }
          }
        }
        writeState(path, state); lastError = undefined;
      });
    }
    function schedule() {
      observeDeletions();
      queued = true;
      if (closed || !ready || running) return;
      queueOutsideHmr(scope, () => {
        if (closed || running) return;
        running = (async () => {
          while (queued && !closed) { queued = false; try { await pass(); } catch (error) { warn(error); } }
        })().finally(() => { running = undefined; if (queued && !closed) schedule(); });
      });
    }
    scope.on("settings/document-updated", schedule);
    scope.on("llm/adapters-updated", schedule);
    scope.on("llm/models-updated", schedule);
    scope.on("loader/volatile-update", schedule);
    scope.on("request-plus/model-lock-updated", schedule);
    scope.inject(["configEditor"], schedule);
    scope.effect(() => () => {
      closed = true; queued = false;
      const stop = async () => {
        await running;
        if (!ready) return;
        await withPiBackupLock(path, async () => {
          const state = readState(path);
          state.claims = state.claims.filter(claim => claim.token !== token);
          if (!state.claims.length && !modelLimitsUnlocked(config)) await restore(state, [...state.entries]);
          writeState(path, state);
          if (state.claims.length) scope.emit?.("request-plus/model-lock-updated");
        });
      };
      if (scope.get("hmr")?.executing?.getStore?.()) { queueOutsideHmr(scope, () => void stop().catch(warn)); return; }
      return stop().catch(warn);
    });
    void (async () => {
      try { builtinModels = await catalog(); }
      catch (error) { warn(error); }
      if (closed) return;
      mkdirSync(dirname(path), { recursive: true }); ready = true; schedule();
    })().catch(warn);
  });
  return ({ url, body, provider }) => {
    if (modelLimitsUnlocked(config) || !isForcedCompressionEndpoint(url)) return body;
    let payload;
    try { payload = JSON.parse(body); } catch { return body; }
    if (!record(payload) || typeof payload.model !== "string") return body;
    const target = targets.get(JSON.stringify([provider, payload.model])) ?? MODEL_LIMITS.maxTokens;
    const fields = ["max_tokens", "max_completion_tokens", "max_output_tokens"];
    let changed = false;
    for (const field of fields) if (positive(payload[field]) && payload[field] > target) { payload[field] = target; changed = true; }
    // SDKs normally emit their chosen output count. Do not invent a larger default when none is present.
    return changed ? JSON.stringify(payload) : body;
  };
}
