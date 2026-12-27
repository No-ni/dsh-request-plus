import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withBackupLock, writeBackupDocument, readBackupDocument, retrySettings } from "../lib/backup-store.js";
const exec = promisify(execFile);

test("actual archive, recovery and official atomic modules handle Windows paths and interference", async () => {
  const { stdout } = await exec(process.execPath, ["--experimental-vm-modules", new URL("./fixtures/windows-runtime.mjs", import.meta.url).pathname], { timeout: 10000 });
  assert.deepEqual(JSON.parse(stdout), { archive: true, recovery: true, renameRetries: true, lockTakeover: true, unprovenLocksPreserved: true });
});
test("whole backup transactions serialize even when an in-process owner exceeds the official lock deadline", async t => {
  const root = await mkdtemp(join(tmpdir(), "request-plus-backup-test-")); t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "backup.json"), order = [];
  const first = withBackupLock(file, async () => { order.push("first"); await delay(2100); await writeBackupDocument(file, { entries: ["first"] }); });
  const second = withBackupLock(file, async () => { order.push("second"); const state = readBackupDocument(file, () => assert.fail()); state.entries.push("second"); await writeBackupDocument(file, state); });
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first", "second"]); assert.deepEqual(JSON.parse(await readFile(file)), { entries: ["first", "second"] });
  assert.equal((await stat(file)).mode & 0o777, 0o600); assert.deepEqual(await readdir(root), ["backup.json"]);
});
test("corrupt backups are quarantined, failed transactions release their lock and subsequent writes succeed", async t => {
  const root = await mkdtemp(join(tmpdir(), "request-plus-backup-test-")); t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "backup.json"); await writeFile(file, "{broken");
  await assert.rejects(withBackupLock(file, async () => { assert.deepEqual(readBackupDocument(file, () => ({ entries: [] })), { entries: [] }); throw new Error("operation failed"); }), /operation failed/);
  await withBackupLock(file, () => writeBackupDocument(file, { entries: ["recovered"] }));
  const names = await readdir(root); assert.equal(names.filter(name => name.includes(".corrupt-")).length, 1); assert.equal(names.some(name => name.endsWith(".lock")), false);
  assert.equal(await readFile(join(root, names.find(name => name.includes(".corrupt-"))), "utf8"), "{broken");
});
test("Settings conflict retry reads each new revision and stops on other failures", async () => {
  let revision = 1, attempts = 0; const observed = [];
  const result = await retrySettings(async () => { const current = revision; observed.push(current); if (++attempts < 4) { revision++; throw Object.assign(new Error("conflict"), { code: "SETTINGS_CONFLICT" }); } return current; });
  assert.equal(result, 4); assert.deepEqual(observed, [1, 2, 3, 4]); attempts = 0;
  await assert.rejects(retrySettings(() => { attempts++; throw new Error("permission failure"); }), /permission failure/); assert.equal(attempts, 1);
});
