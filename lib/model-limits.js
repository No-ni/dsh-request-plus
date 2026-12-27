import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { plainConfig } from "./config.js";
import { isForcedCompressionEndpoint, normalizeEndpoint } from "./compress.js";
import { modelProfile } from "./pi-profile.js";
import { createCatalogReader, loadModelCatalog } from "./model-catalog.js";
import { claimBackup, createSettingsWorker, latestBackupOwner, liveClaims, readBackupDocument, releaseBackup,
  retrySettings, rootClosing, withBackupLock, writeBackupDocument } from "./backup-store.js";

export { modelProfile } from "./pi-profile.js";
export { loadModelCatalog } from "./model-catalog.js";

export const MODEL_LIMITS = Object.freeze({ contextWindow: 350_000, maxTokens: 64_000 });
export const modelLimitsUnlocked = config => plainConfig(config)?.allowModelLimitEditing === true;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value) && !Object.hasOwn(value, "__jsExpr");
const positive = value => Number.isSafeInteger(value) && value > 0;
const keyOf = value => JSON.stringify([value.ns, value.path, value.provider, value.id, value.source]);
const lockedValue = (field, base) => Math.min(base, MODEL_LIMITS[field]);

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
  const data = readBackupDocument(path, empty);
  if (data?.version !== 1 || !Array.isArray(data.entries) || !Array.isArray(data.claims)) throw new Error("invalid model limit backup");
  data.entries = data.entries.filter(value => record(value) && typeof value.ns === "string" &&
    Array.isArray(value.path) && value.path.every(part => typeof part === "string") && typeof value.provider === "string" &&
    typeof value.id === "string" && ["models", "modelOverrides"].includes(value.source) && record(value.fields) &&
    Object.keys(MODEL_LIMITS).every(field => record(value.fields[field]) && positive(value.fields[field].base) &&
      positive(value.fields[field].applied) && typeof value.fields[field].hadValue === "boolean" &&
      (!value.fields[field].hadValue || positive(value.fields[field].previous))));
  data.claims = liveClaims(data.claims);
  return data;
}
const writeState = (path, state) => writeBackupDocument(path, state, !state.entries.length && !state.claims.length);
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

/** Maintain public model configuration; DSH owns request output limits. */
export function installModelLimits(ctx, config, { catalog = loadModelCatalog } = {}) {
  ctx.inject(["profileContext", "settings", "llm"], scope => {
    const profile = scope.get("profileContext");
    if (typeof profile?.dir !== "string") return;
    const path = join(profile.dir, ".request-plus", "settings.model-limits-backup.json");
    const token = randomUUID();
    let worker, lastError;
    const seenRoots = new Map();
    const known = new Map(), removed = new Set();
    let observing = false;
    const warn = error => {
      if (lastError === error.message) return;
      lastError = error.message;
      scope.logger?.warn?.("request-plus: model limits: " + error.message);
    };
    const catalogReader = createCatalogReader(catalog, warn);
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
      if (observing || !worker?.ready || worker.closed || !known.size) return;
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
        try {
          const done = await retrySettings(async () => {
            const settings = scope.get("settings");
            if (!settings) return false;
            const { row, authored } = resolveBackup(backup, settings.describe());
            if (!row || !authored) return false;
            const model = authoredModel(authored, backup), ops = [];
            for (const [field, saved] of Object.entries(backup.fields)) {
              const target = fieldPath(authored, backup, field);
              if (target && saved.written && model?.[field] === saved.applied) ops.push(saved.hadValue
                ? { op: "set", path: target, value: saved.previous } : { op: "unset", path: target });
            }
            if (ops.length) await settings.mutate(row.ns, ops, row.revision);
            return true;
          });
          if (done) state.entries = state.entries.filter(value => keyOf(value) !== keyOf(backup));
        } catch (error) {
          warn(error);
        }
      }
    }
    async function pass() {
      const loaded = await catalogReader.load(), catalogs = new Map();
      const modelsFor = provider => {
        if (!catalogs.has(provider)) catalogs.set(provider, catalogReader.models(provider));
        return catalogs.get(provider);
      };
      await withBackupLock(path, async () => {
        const state = readState(path);
        claimBackup(state, token);
        if (!latestBackupOwner(state, token) || worker.closed) { await writeState(path, state); return; }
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
          if (backup.source === "models") return authored.models !== undefined && !Array.isArray(authored.models) ||
            Array.isArray(authored.models) && authored.models.some(model => model?.id === backup.id);
          if (Array.isArray(authored.models) && authored.models.length) return false;
          const catalog = modelsFor(backup.provider);
          return !catalog.available || catalog.models.some(model => model.id === backup.id);
        });
        remember(state.entries);
        for (const route of llm.listConfigurableProviders()) {
          if (worker.closed || !scope.get("settings") || !scope.get("llm")) break;
          try { await retrySettings(async () => {
            const row = rows.find(row => row.ns === route.settingsNs);
            const entry = entries().find(entry => entry.options.id === row?.ns);
            const found = modelProfile(row, route, entry);
            if (!found) return;
            const { authored, value, user } = found;
            if (route.settingsPath.length === 0 && entry) seenRoots.set(row.ns, entry);
            const endpoint = normalizeEndpoint(value.baseURL);
            const own = state.entries.filter(backup => backup.ns === row.ns && backup.provider === route.provider &&
              JSON.stringify(backup.path) === JSON.stringify(route.settingsPath));
            if (!isForcedCompressionEndpoint(endpoint)) {
              if (!unlocked) await restore(state, own);
              else state.entries = state.entries.filter(backup => !own.includes(backup));
              rows = settings.describe();
              return;
            }
            const catalog = modelsFor(route.provider), declared = Array.isArray(authored.models) && authored.models.length > 0;
            if (!catalog.available && !declared) return;
            const models = modelEntries({ ...value, ...authored }, catalog.models, user)
              .filter(model => catalog.available || Object.keys(MODEL_LIMITS).every(field => positive(model.authored[field])));
            if (!models.length && declared) return;
            const ops = [], next = structuredClone(state.entries);
            for (const model of models) {
              const identity = { ns: row.ns, path: route.settingsPath, provider: route.provider, id: model.id, source: model.source };
              let backup = next.find(backup => keyOf(backup) === keyOf(identity));
              if (!backup) {
                if (unlocked) continue;
                backup = { ...identity, fields: Object.fromEntries(Object.keys(MODEL_LIMITS).map(field => [field, {
                  hadValue: Object.hasOwn(model.saved, field), previous: model.saved[field], base: model.values[field],
                  applied: lockedValue(field, model.values[field]), written: false,
                }])) };
                next.push(backup);
              }
              for (const [field, saved] of Object.entries(backup.fields)) {
                const current = model.authored[field];
                if (unlocked || field === "maxTokens" && model.values[field] <= MODEL_LIMITS.maxTokens) {
                  // Smaller output choices remain untouched, including edits made while the cap is enabled.
                  if (current !== saved.applied && positive(model.values[field])) {
                    saved.hadValue = Object.hasOwn(model.saved, field);
                    saved.previous = model.saved[field]; saved.base = model.values[field];
                    saved.applied = lockedValue(field, saved.base); saved.written = false;
                  }
                  continue;
                }
                saved.applied = lockedValue(field, field === "maxTokens" ? model.values[field] : saved.base);
                if (current !== saved.applied) {
                  ops.push({ op: "set", path: [...route.settingsPath, ...model.path, field], value: saved.applied });
                  saved.written = true;
                }
              }
            }
            if (unlocked) { state.entries = next; return; }
            // Journal original values BEFORE the host write; a crash cannot turn our cap into the baseline.
            const previous = state.entries;
            state.entries = next; await writeState(path, state); remember(next);
            try {
              if (ops.length) await settings.mutate(row.ns, ops, row.revision);
            } catch (error) {
              state.entries = previous; await writeState(path, state); remember(previous);
              rows = settings.describe();
              throw error;
            }
            rows = settings.describe();
          }); } catch (error) { warn(error); }
        }
        await writeState(path, state);
        if (loaded && [...catalogs.values()].every(value => value.available)) lastError = undefined;
      });
    }
    worker = createSettingsWorker(scope, { run: pass, observe: observeDeletions, warn,
      events: ["settings/document-updated", "llm/adapters-updated", "llm/models-updated", "loader/volatile-update", "request-plus/model-lock-updated"],
      stop: () => withBackupLock(path, async () => {
        const state = readState(path); releaseBackup(state, token);
        if (!state.claims.length && !rootClosing(scope) && !modelLimitsUnlocked(config)) await restore(state, [...state.entries]);
        await writeState(path, state);
        if (state.claims.length) scope.emit?.("request-plus/model-lock-updated");
      }) });
    mkdirSync(dirname(path), { recursive: true }); worker.start();
  });
}
