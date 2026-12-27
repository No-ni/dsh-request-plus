import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { withFileLock, writeFileAtomic } from "./vendor/dsh-atomic-write.js";

// Keep the existing symbol so old and new HMR generations serialize together.
const QUEUES = Symbol.for("request-plus.pi-image-backup-queue");
const ROOT = Symbol.for("cordis.root");
export const rootClosing = scope => [4, 5].includes(scope[ROOT]?.fiber?.state);

export function queueOutsideHmr(scope, flush) {
  const enqueue = () => queueMicrotask(flush), executing = scope.get("hmr")?.executing;
  if (executing?.exit) executing.exit(enqueue); else enqueue();
}

/** Queue whole transactions in this process, then use the official cross-process lock. */
export function withBackupLock(path, operation) {
  if (!path) return Promise.resolve().then(operation);
  let key = resolve(path);
  try { key = resolve(realpathSync(dirname(key)), basename(key)); } catch {}
  const queues = globalThis[QUEUES] ??= new Map();
  const task = (queues.get(key) ?? Promise.resolve()).then(() => withFileLock(path, operation));
  const tail = task.catch(() => {}); queues.set(key, tail);
  return task.finally(() => {
    if (queues.get(key) !== tail) return;
    queues.delete(key);
    if (!queues.size && globalThis[QUEUES] === queues) delete globalThis[QUEUES];
  });
}

/** Read only under the transaction lock; unreadable files must retain their evidence. */
export function readBackupDocument(path, empty, warn = () => {}) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return empty();
    if (!(error instanceof SyntaxError)) throw error;
    const aside = path + ".corrupt-" + randomUUID();
    renameSync(path, aside); warn("moved the unreadable backup to " + aside);
    return empty();
  }
}

export async function writeBackupDocument(path, state, empty = false) {
  if (!path) return;
  if (empty) await rm(path, { force: true });
  else await writeFileAtomic(path, JSON.stringify(state) + "\n", { mode: 0o600, dirMode: 0o700 });
}

export function liveClaims(claims, valid = () => true) {
  return (Array.isArray(claims) ? claims : []).filter(claim => {
    if (typeof claim?.token !== "string" || !Number.isSafeInteger(claim.pid) || claim.pid < 1 || claim.pid > 2147483647 || !valid(claim)) return false;
    try { process.kill(claim.pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
  });
}
export function claimBackup(state, token, owner) {
  if (!state.claims.some(claim => claim.token === token)) state.claims.push({ token, pid: process.pid, ...(owner === undefined ? {} : { owner }) });
}
export function releaseBackup(state, token) { state.claims = state.claims.filter(claim => claim.token !== token); }
export const latestBackupOwner = (state, token) => state.claims.at(-1)?.token === token;

/** One worker lifecycle for reconciliation, including teardown outside host HMR transactions. */
export function createSettingsWorker(scope, { run, stop, observe, warn, events = [], detached = () => rootClosing(scope) }) {
  let ready = false, closed = false, queued = false, running;
  function schedule() {
    if (closed) return;
    observe?.(); queued = true;
    if (!ready || running) return;
    queueOutsideHmr(scope, () => {
      if (closed || running) return;
      running = (async () => {
        while (queued && !closed) { queued = false; try { await run(); } catch (error) { warn(error); } }
      })().finally(() => { running = undefined; if (queued && !closed) schedule(); });
    });
  }
  for (const event of events) scope.on(event, schedule);
  scope.inject?.(["configEditor"], schedule);
  scope.effect(() => () => {
    closed = true; queued = false;
    const finish = async () => { await running; if (ready) await stop(); };
    if (detached() || scope.get("hmr")?.executing?.getStore?.()) { queueOutsideHmr(scope, () => void finish().catch(warn)); return; }
    return finish().catch(warn);
  });
  return { schedule, start() { if (!closed) { ready = true; schedule(); } }, get closed() { return closed; }, get ready() { return ready; } };
}

/** Re-read the namespace on each revision conflict; other failures remain route-local. */
export async function retrySettings(operation, attempts = 4) {
  for (let retry = 0; retry < attempts; retry++) {
    try { return await operation(); }
    catch (error) { if (error.code !== "SETTINGS_CONFLICT" || retry === attempts - 1) throw error; }
  }
}
