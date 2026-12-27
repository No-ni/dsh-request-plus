// Derived from billion-context-patched@0.9.4 lib/defaults.js (MIT).
// Independent native budget writer; configuration comes from this plugin settings.
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { piDictEntry, piProviderEntry } from "./pi-profile.js";
import { claimBackup, createSettingsWorker, liveClaims, readBackupDocument, releaseBackup,
  retrySettings, rootClosing, withBackupLock, writeBackupDocument } from "./backup-store.js";

export { piProviderEntry } from "./pi-profile.js";
export { queueOutsideHmr, withBackupLock as withPiBackupLock } from "./backup-store.js";

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const CONFIG_MAX_IMAGES = "maxRequestImages";
const HOST_MAX_IMAGES = "maxImagesPerRequest";
const OFFLOAD_QUANTUM = "imageOffloadCountQuantum";
const IMAGE_BUDGET_PROVIDERS = new Set(["deepseek-official", "deepseek-account"]);
const PI_IMAGE_MAX_BYTES = "requestImageMaxBytes";
const PI_IMAGE_PIXEL_BUDGET = "requestImagePixelBudget";
const PI_MAX_REQUEST_BYTES = "maxRequestImageBytes";
const PI_IMAGE_BUDGET_COUNT = "requestImageBudgetCount";
const PI_IMAGE_DEFAULTS = Object.freeze({
  [PI_IMAGE_MAX_BYTES]: 200 * 1024,
  [PI_IMAGE_PIXEL_BUDGET]: 1_440_000,
  [PI_MAX_REQUEST_BYTES]: 3584 * 1024,
});
// Unnamed records from <= 0.9.2 always contain these three fields in this order.
const PI_LEGACY_IMAGE_KEYS = Object.keys(PI_IMAGE_DEFAULTS);
const PI_AUTHORED_IMAGE_KEYS = [...PI_LEGACY_IMAGE_KEYS, CONFIG_MAX_IMAGES, OFFLOAD_QUANTUM];
const PI_IMAGE_KEYS = [...PI_AUTHORED_IMAGE_KEYS, PI_IMAGE_BUDGET_COUNT];
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const expression = value => record(value) && Object.hasOwn(value, "__jsExpr");

/** The same global count policy drives PI settings and host-side byte recovery. */
export function piImageCountBudget(config) {
  if (!record(config) || expression(config)) return undefined;
  const limit = Object.hasOwn(config, CONFIG_MAX_IMAGES) ? config[CONFIG_MAX_IMAGES] : 15;
  const quantum = Object.hasOwn(config, OFFLOAD_QUANTUM) ? config[OFFLOAD_QUANTUM] : Math.min(14, limit);
  if (!positiveInt(limit) || !positiveInt(quantum) || quantum > limit) return undefined;
  return { [CONFIG_MAX_IMAGES]: limit, [OFFLOAD_QUANTUM]: quantum };
}

export function imageBudgetOps(config, row, route, entry) {
  if (!record(config) || expression(config) || !record(row) || !record(route) || route.settingsNs !== row.ns ||
      !Array.isArray(route.settingsPath)) return [];
  if (piDictEntry(row, route, entry) || piProviderEntry(row, route, entry)) {
    return piImageBudgetOps(config, row, route, entry);
  }
  if (!IMAGE_BUDGET_PROVIDERS.has(route.provider) || route.settingsPath.length !== 0) return [];
  const user = row.user ?? {};
  if (!record(user) || expression(user)) return [];
  const custom = Object.hasOwn(config, CONFIG_MAX_IMAGES) || Object.hasOwn(config, OFFLOAD_QUANTUM);
  if (expression(user[HOST_MAX_IMAGES]) || expression(user[OFFLOAD_QUANTUM])) return [];
  const authoredMax = Object.hasOwn(user, HOST_MAX_IMAGES) ? user[HOST_MAX_IMAGES] : undefined;
  const authoredQuantum = Object.hasOwn(user, OFFLOAD_QUANTUM) ? user[OFFLOAD_QUANTUM] : undefined;
  if ((authoredMax !== undefined && !positiveInt(authoredMax)) ||
      (authoredQuantum !== undefined && !positiveInt(authoredQuantum))) return [];
  const limit = custom
    ? config[CONFIG_MAX_IMAGES] ?? 15
    : authoredMax ?? Math.max(15, authoredQuantum ?? 1);
  const quantum = custom
    ? config[OFFLOAD_QUANTUM] ?? Math.min(14, limit)
    : authoredQuantum ?? Math.min(14, limit);
  if (!positiveInt(limit) || !positiveInt(quantum) || quantum > limit) return [];
  // Explicit plugin values win. Otherwise preserve any native setting the user
  // authored and fill only its missing counterpart with a compatible default.
  const current = record(row.value) ? row.value : {};
  const ops = [];
  for (const [key, value] of [[HOST_MAX_IMAGES, limit], [OFFLOAD_QUANTUM, quantum]]) {
    if (current[key] !== value) ops.push({ op: "set", path: [key], value });
  }
  return ops;
}

/** Fill the image projection limits on one authored PI dict profile or row. */
export function piImageBudgetOps(config, row, route, entry) {
  if (!record(config) || expression(config) || !record(row) || !record(route) ||
      route.settingsNs !== row.ns || !Array.isArray(route.settingsPath) ||
      !record(row.user) || expression(row.user)) return [];
  const counts = piImageCountBudget(config);
  if (!counts) return [];
  const root = piProviderEntry(row, route, entry);
  if (!root && !piDictEntry(row, route, entry)) return [];
  const explicit = {};
  for (const key of PI_AUTHORED_IMAGE_KEYS) {
    if (Object.hasOwn(config, key)) {
      if (!positiveInt(config[key])) return [];
      explicit[key] = config[key];
    }
  }
  const providers = root ? undefined : row.user.providers;
  if (providers !== undefined && (!record(providers) || expression(providers))) return [];
  const authored = root ? entry.options.config : providers?.[route.settingsPath[1]];
  // Only a profile the user stored is a provider profile to fill. DSH reports a
  // provider as configured once its profile exists, so filling every shipped
  // catalog route would present providers nobody configured as configured.
  if (authored === undefined) return [];
  if (!record(authored) || expression(authored)) return [];
  const current = piImageProfile(row.value, route);
  if (current !== undefined && (!record(current) || expression(current))) return [];
  if (PI_IMAGE_KEYS.some(key => expression(authored[key]) || expression(current?.[key]))) return [];
  const ops = [];
  // Allocation follows the allowed count, never a second plugin setting or
  // the host's independently authored/default allocation count.
  const defaults = { ...PI_IMAGE_DEFAULTS, ...counts, [PI_IMAGE_BUDGET_COUNT]: counts[CONFIG_MAX_IMAGES] };
  if (counts[CONFIG_MAX_IMAGES] > Math.floor((explicit[PI_MAX_REQUEST_BYTES] ?? defaults[PI_MAX_REQUEST_BYTES]) / 4)) return [];
  for (const key of PI_IMAGE_KEYS) {
    const value = Object.hasOwn(explicit, key) ? explicit[key] : defaults[key];
    if (!positiveInt(value)) return [];
    if (current?.[key] !== value) ops.push({ op: "set", path: [...route.settingsPath, key], value });
  }
  return ops;
}

const piImageProfile = (root, route) => route.settingsPath.reduce((value, key) => (
  record(value) && !Array.isArray(value) ? value[key] : undefined
), root);

function capturePiImageBudget(row, route, ops, entry) {
  const root = piProviderEntry(row, route, entry);
  if ((!root && !piDictEntry(row, route, entry)) || ops.length === 0) return undefined;
  const profile = root ? entry.options.config : piImageProfile(row.user, route);
  const fields = new Map();
  for (const op of ops) {
    const name = op.path.at(-1);
    if (fields.has(name)) continue;
    fields.set(name, {
      hadValue: Object.hasOwn(profile ?? {}, name),
      previous: profile?.[name],
      applied: op.value,
    });
  }
  return { ns: row.ns, path: route.settingsPath, ...(root ? { provider: route.provider } : {}), fields };
}

const backupHash = value => createHash("sha256").update(value).digest("hex");
function readPiImageBackups(path, warn = () => {}) {
  const state = { entries: new Map(), claims: [] };
  if (!path) return state;
  const value = readBackupDocument(path, () => ({ entries: [], claims: [] }), warn);
  if (!Array.isArray(value?.entries)) {
    warn("ignored " + path + ": it is not an image budget backup");
    return state;
  }
  state.claims = liveClaims(value.claims, claim => typeof claim.owner === "string");
  for (const entry of value.entries) {
    if (!record(entry) || typeof entry.key !== "string" || typeof entry.ns !== "string" ||
        !Array.isArray(entry.path) || !entry.path.every(segment => typeof segment === "string")) continue;
    const rawFields = Array.isArray(entry.fields) ? entry.fields : [];
    if (rawFields.length === PI_LEGACY_IMAGE_KEYS.length && rawFields.every(field => record(field) && typeof field.name !== "string")) {
      rawFields.forEach((field, index) => { field.name = PI_LEGACY_IMAGE_KEYS[index]; });
    }
    const fields = new Map();
    for (const field of rawFields) {
      if (record(field) && PI_IMAGE_KEYS.includes(field.name) && typeof field.hadValue === "boolean" && positiveInt(field.applied)) fields.set(field.name, field);
    }
    if (fields.size === 0 || (entry.path.length === 0 && typeof entry.provider !== "string")) continue;
    state.entries.set(entry.key, { ...entry, fields });
  }
  return state;
}

// A stable settings/profile identity separates hosts sharing the proxy config.
// PID/token are only active-instance claims, never the cold-restore identity.
function piBackupOwner(scope, path) {
  let profile;
  try { profile = scope.get("profileContext"); } catch {}
  let identity = profile?.dir;
  if (typeof identity !== "string" && typeof profile?.home === "string") identity = resolve(profile.home, "profiles", profile.name ?? "default");
  if (typeof identity !== "string") identity = path;
  try { identity = realpathSync(identity); } catch { identity = resolve(identity); }
  return backupHash(identity);
}
const piBackupKey = (owner, backup) => JSON.stringify([owner, backup.ns, backup.path, backup.provider ?? null]);

function selectPiImageBackups(state, owner, rows, entries) {
  const applied = new Map();
  for (const [key, backup] of state.entries) {
    if (backup.owner !== undefined && backup.owner !== owner) continue;
    if (backup.owner === undefined) {
      const row = rows.find(row => row.ns === backup.ns);
      const entry = entries?.find(entry => entry.options.id === backup.ns);
      // Legacy files have no profile ownership. Claim only a profile proven in
      // this context, not every root in the shared file; unknowns stay intact.
      const known = backup.path.length === 0
        ? row && piProviderEntry(row, { settingsNs: backup.ns, settingsPath: [], provider: backup.provider }, entry)
        : row && piDictEntry(row, { settingsNs: backup.ns, settingsPath: backup.path, provider: backup.path[1] }, entry) && record(row.user) && !expression(row.user) &&
          (row.user.providers === undefined || (record(row.user.providers) && !expression(row.user.providers)));
      if (!known) continue;
      state.entries.delete(key);
      backup.owner = owner;
      const ownedKey = piBackupKey(owner, backup);
      // A preexisting owned record is more precise than an ambiguous legacy one.
      if (!state.entries.has(ownedKey)) state.entries.set(ownedKey, backup);
      continue;
    }
    applied.set(key, backup);
  }
  // Include records just migrated above.
  for (const [key, backup] of state.entries) if (backup.owner === owner) applied.set(key, backup);
  return applied;
}

function prunePiImageBackups(applied, rows, entries, seenRoots) {
  const removed = [];
  for (const [key, backup] of applied) {
    const row = rows.find(candidate => candidate.ns === backup.ns);
    if (backup.path.length === 0) {
      const entry = entries?.find(candidate => candidate.options.id === backup.ns);
      if (entry) { seenRoots.set(key, entry); continue; }
      const seen = seenRoots.get(key);
      // describe()/configEditor absence is NOT deletion. Only an observed
      // Loader entry removed from its authoritative parent store is evidence.
      // Disabled/reloading entries remain there even when their fiber vanishes.
      if (!seen?.parent?.tree?.store || Object.hasOwn(seen.parent.tree.store, backup.ns)) continue;
    } else {
      const entry = entries?.find(candidate => candidate.options.id === backup.ns);
      if (!row || !piDictEntry(row, { settingsNs: backup.ns, settingsPath: backup.path, provider: backup.path[1] }, entry) ||
          !record(row.user) || expression(row.user)) continue;
      const providers = row.user.providers;
      if (providers !== undefined && (!record(providers) || expression(providers))) continue;
      if (providers?.[backup.path[1]] !== undefined) continue;
    }
    applied.delete(key);
    removed.push(key);
  }
  return removed;
}

// The caller holds the lock across the complete read/normalize/merge/mutate/
// rename transaction. This writes the fresh shared state, never a stale full
// context snapshot, so another owner's roots cannot be erased or resurrected.
async function writePiImageBackups(path, state, warn = () => {}) {
  if (!path) return;
  try {
    if (state.entries.size === 0 && state.claims.length === 0) {
      await writeBackupDocument(path, state, true);
      return;
    }
    const entries = [...state.entries].map(([key, entry]) => ({ ...entry, key,
      fields: [...entry.fields].map(([name, field]) => ({ ...field, name })),
    }));
    await writeBackupDocument(path, { version: 2, entries, claims: state.claims });
  } catch (error) {
    warn("could not write the image budget backup at " + path + ": " + String(error?.message ?? error));
    throw error;
  }
}

/** Persist the native DeepSeek budget, so disabling this wrapper doesn't undo it. */
export function installImageBudgetDefaults(ctx, { ready, configPath, readConfig }) {
  ctx.inject(["settings", "llm"], (scope) => {
    let worker;
    let path, backupPath, owner, lastReadError;
    const token = randomUUID();
    const applied = new Map(), seenRoots = new Map(), pending = new Map(), observed = new Map();
    const fieldProof = field => field === undefined ? undefined : JSON.stringify({ hadValue: field.hadValue, previous: field.previous, applied: field.applied });
    let backupState;
    const reported = new Map();
    const report = (key, message) => {
      if (reported.get(key) === message) return;
      reported.set(key, message);
      console.warn("request-plus: " + message);
    };
    const routeKey = route => route.settingsNs + "\u0000" + route.settingsPath.join("\u0000");
    const providerEntries = () => {
      try { return scope.get("configEditor")?.entries?.(); }
      catch (error) {
        // Identity lookup failing is not a reason to starve legacy dict routes.
        report("editor", "could not read PI provider entry identity: " + String(error?.message ?? error));
        return undefined;
      }
    };
    const backupWarn = message => report("backup", message);
    const rememberPending = () => {
      for (const [key, backup] of applied) pending.set(key, {
        backup: structuredClone(backup),
        // Preserve the disk proof across repeated failed passes. The mutable
        // backupState already contains our uncommitted changes, not that proof.
        before: pending.get(key)?.before ?? observed.get(key),
      });
    };
    const observeBackups = () => {
      observed.clear();
      for (const [key, backup] of backupState.entries) if (backup.owner === owner) {
        observed.set(key, new Map([...backup.fields].map(([name, field]) => [name, fieldProof(field)])));
      }
    };
    const persistBackups = async () => {
      if (!backupState) { rememberPending(); return; }
      for (const [key, backup] of applied) backupState.entries.set(key, backup);
      try { await writePiImageBackups(backupPath, backupState, backupWarn); pending.clear(); observeBackups(); }
      catch { rememberPending(); }
    };
    async function pass() {
      try {
        if (!worker.closed) {
          let config;
          try {
            config = readConfig(path);
            lastReadError = undefined;
          } catch (error) {
            const message = String(error?.message ?? error);
            // A malformed or unreadable config must not disable the budget
            // pass: use the built-in defaults once and keep following settings
            // so a later settings update is picked up without a restart.
            if (message !== lastReadError) {
              report("config", "could not read the image configuration at " + String(path) + ": " + message + "; using built-in defaults for this pass");
              lastReadError = message;
            }
            config = {};
          }
          const settings = scope.get("settings");
          const llm = scope.get("llm");
          if (!settings || !llm) return;
          let routes;
          try { routes = llm.listConfigurableProviders(); }
          catch (error) {
            report("routes", "could not list the image budget routes: " + String(error?.message ?? error));
            return;
          }
          let rows;
          try { rows = settings.describe(); }
          catch (error) {
            report("settings", "could not read the image budget settings: " + String(error?.message ?? error));
            return;
          }
          // A profile the user removed leaves a backup nothing can restore
          // into; drop it before this pass rewrites the file.
          const entries = providerEntries();
          const pruned = prunePiImageBackups(applied, rows, entries, seenRoots);
          for (const key of pruned) { backupState?.entries.delete(key); pending.delete(key); }
          if (pruned.length > 0) await persistBackups();
          for (const route of routes) {
            if (worker.closed) break;
            const key = routeKey(route);
            try {
              await retrySettings(async () => {
                const settings = scope.get("settings");
                if (worker.closed || !settings || !scope.get("llm")) return;
                const row = settings.describe().find(candidate => candidate.ns === route.settingsNs);
                if (!row) return;
                const entry = providerEntries()?.find(candidate => candidate.options.id === row.ns);
                const ops = imageBudgetOps(config, row, route, entry);
                if (ops.length === 0) return;
                const backup = capturePiImageBudget(row, route, ops, entry);
                await settings.mutate(row.ns, ops, row.revision);
                if (backup) {
                  backup.owner = owner;
                  const ownedKey = piBackupKey(owner, backup);
                  if (backup.path.length === 0) seenRoots.set(ownedKey, entry);
                  const previous = applied.get(ownedKey);
                  if (previous) {
                    for (const [name, field] of backup.fields) {
                      const state = previous.fields.get(name);
                      // If the user changed a field since our last write, that
                      // choice is now the restoration baseline, not the older
                      // pre-install value. Plugin-only budget changes keep it.
                      if (!state || field.previous !== state.applied) previous.fields.set(name, field);
                      else state.applied = field.applied;
                    }
                  } else {
                    applied.set(ownedKey, backup);
                  }
                  await persistBackups();
                }
              });
              reported.delete("route:" + key);
            } catch (error) {
              if (worker.closed) break;
              report("route:" + key, "could not apply the image budget to " + route.settingsNs +
                (route.settingsPath.length === 0 ? "" : " " + route.settingsPath.join(".")) +
                ": " + String(error?.message ?? error));
            }
          }
        }
      } catch (error) {
        report("flush", "could not apply the DeepSeek image budget: " + String(error?.message ?? error));
      } finally { await persistBackups(); }
    }
    function loadBackups(readServices = true) {
      backupState = readPiImageBackups(backupPath, backupWarn);
      const rows = readServices ? scope.get("settings")?.describe() ?? [] : [];
      const selected = selectPiImageBackups(backupState, owner, rows, readServices ? providerEntries() : undefined);
      observeBackups();
      // A failed bookkeeping write may leave only the in-memory restore proof.
      // Replace an existing field only if disk still has the exact baseline we
      // read before that failed commit. A newer successful owner's record wins,
      // even when both owners applied the same numeric budget.
      for (const [key, { backup, before }] of pending) {
        const fresh = selected.get(key);
        if (!fresh) selected.set(key, backup);
        else for (const [name, field] of backup.fields) {
          const state = fresh.fields.get(name);
          if (!state || (before?.has(name) && fieldProof(state) === before.get(name))) fresh.fields.set(name, field);
        }
        // Rebase the next attempt on what this locked read actually observed,
        // including records a successful intervening owner replaced.
        pending.set(key, { backup: structuredClone(selected.get(key)), before: observed.get(key) });
      }
      applied.clear();
      for (const [key, backup] of selected) applied.set(key, backup);
    }
    async function flush() {
      try {
        await withBackupLock(backupPath, async () => {
          loadBackups();
          if (!worker.closed) claimBackup(backupState, token, owner);
          await pass();
        });
      } catch (error) {
        backupWarn("could not write the image budget backup at " + backupPath + ": " + String(error?.message ?? error));
        // A permission/lock failure must not starve native budget writes. Keep
        // local restore evidence and never commit an unlocked shared snapshot.
        backupState = undefined;
        await pass();
      } finally {
        backupState = undefined;
      }
    }
    async function restorePass() {
      if (applied.size === 0) return;
      // The host can dispose settings before the plugin's teardown.
      if (!scope.get("settings")) return;
      const removed = [];
      for (const [key, backup] of applied) {
        try {
          const restored = await retrySettings(async () => {
            const settings = scope.get("settings");
            if (!settings) return false;
            const row = settings.describe().find(candidate => candidate.ns === backup.ns);
            const root = backup.path.length === 0;
            const entries = providerEntries();
            const entry = entries?.find(candidate => candidate.options.id === backup.ns);
            const route = { settingsNs: backup.ns, settingsPath: backup.path, provider: root ? backup.provider : backup.path[1] };
            if (!row || !(root ? piProviderEntry(row, route, entry) : piDictEntry(row, route, entry))) return false;
            {
              const profile = root ? entry.options.config : piImageProfile(row.user, { settingsPath: backup.path });
              if (expression(profile) || (!root && !record(profile))) return false;
              const ops = [];
              for (const [name, state] of backup.fields) {
                // Never overwrite a value changed after our most recent write.
                if (!PI_IMAGE_KEYS.includes(name) || profile?.[name] !== state.applied) continue;
                ops.push(state.hadValue
                  ? { op: "set", path: [...backup.path, name], value: state.previous }
                  : { op: "unset", path: [...backup.path, name] });
              }
              if (ops.length > 0) await settings.mutate(row.ns, ops, row.revision);
            }
            return true;
          });
          if (restored) { applied.delete(key); removed.push(key); }
        } catch (error) {
          report("restore:" + key, "could not restore the PI image budget: " + String(error?.message ?? error));
        }
      }
      // Delete only restored/pruned entries; preserve another process's records
      // and this process's failures so a later restart can still restore them.
      for (const key of removed) { backupState.entries.delete(key); pending.delete(key); }
      await persistBackups();
    }
    async function restore() {
      if (!owner) return;
      try {
        await withBackupLock(backupPath, async () => {
          // Do not read destroyed services, but release our active claim. The
          // entries remain available to the next instance with this owner.
          loadBackups(!rootClosing(scope) && Boolean(scope.get("settings")));
          releaseBackup(backupState, token);
          if (!rootClosing(scope) && !backupState.claims.some(claim => claim.owner === owner)) await restorePass();
          await persistBackups();
        });
      } catch (error) { backupWarn("could not write the image budget backup at " + backupPath + ": " + String(error?.message ?? error)); }
      finally { backupState = undefined; }
    }
    worker = createSettingsWorker(scope, { run: flush, stop: restore,
      warn: error => report("worker", String(error?.message ?? error)),
      events: ["settings/document-updated", "llm/adapters-updated"] });
    void ready.then(available => {
      if (worker.closed || available === false) return;
      path = configPath();
      backupPath = path + ".image-budget-backup.json";
      owner = piBackupOwner(scope, path);
      mkdirSync(dirname(backupPath), { recursive: true });
      worker.start();
    }).catch(error => {
      if (!worker.closed) report("watch", "could not watch the image configuration: " + String(error?.message ?? error));
    });
  });
}
