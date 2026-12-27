// Execute the actual runtime modules with Windows paths and controlled filesystem errors.
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tarPackage } from "../../scripts/pack-release.mjs";

const disk = new Map(), renames = [], deleted = [];
let renameErrors = [], permanentRenameError, accessError, lockPermissionError, windowsContention = false;
const error = code => Object.assign(new Error(code), { code });
const key = filename => win32.normalize(filename);
const files = {
  async readFile(filename, encoding) { if (!disk.has(key(filename))) throw error("ENOENT"); const value = disk.get(key(filename)); return encoding ? String(value) : Buffer.from(value); },
  async writeFile(filename, content, options) {
    if (lockPermissionError && filename.endsWith(".lock")) throw error("EPERM");
    if (options?.flag === "wx" && disk.has(key(filename))) throw error(windowsContention ? "EPERM" : "EEXIST");
    disk.set(key(filename), content);
  },
  async rename(from, to) {
    const code = permanentRenameError ?? renameErrors.shift();
    renames.push({ from, to, previous: disk.get(key(to)), code });
    if (code) throw error(code);
    if (!disk.has(key(from))) throw error("ENOENT");
    disk.set(key(to), disk.get(key(from))); disk.delete(key(from));
  },
  async rm(filename) { deleted.push(filename); disk.delete(key(filename)); },
  async mkdir() {},
  async lstat(filename) { if (!disk.has(key(filename))) throw error("ENOENT"); return { isDirectory: () => true, isSymbolicLink: () => false }; },
  async access(filename) { if (accessError) throw error(accessError); if (!disk.has(key(filename))) throw error("ENOENT"); },
  async realpath(filename) { return win32.resolve(filename); },
};
const fakeProcess = { platform: "win32", pid: 321, execPath: process.execPath,
  kill(pid) { if ([999990, 999991, 999992].includes(pid)) throw error("ESRCH"); if (pid === 888888) throw error("EPERM"); } };
const context = vm.createContext({ Buffer, URL, process: fakeProcess, setTimeout: callback => { queueMicrotask(callback); return 0; }, clearTimeout() {} });
const modules = new Map();
async function moduleAt(filename) {
  if (modules.has(filename)) return modules.get(filename);
  const mod = new vm.SourceTextModule(await readFile(filename, "utf8"), { context, identifier: filename });
  modules.set(filename, mod); return mod;
}
async function link(specifier, parent) {
  if (!specifier.startsWith("node:")) return moduleAt(fileURLToPath(new URL(specifier, pathToFileURL(parent.identifier))));
  if (modules.has(specifier)) return modules.get(specifier);
  const namespace = specifier === "node:path" ? { ...win32, default: win32 }
    : specifier === "node:fs/promises" ? { ...files, default: files }
    : specifier === "node:timers/promises" ? { setTimeout: async () => {} }
    : await import(specifier);
  const mod = new vm.SyntheticModule(Object.keys(namespace), function () { for (const [name, value] of Object.entries(namespace)) this.setExport(name, value); }, { context });
  modules.set(specifier, mod); return mod;
}
const update = await moduleAt(fileURLToPath(new URL("../../lib/update-package.js", import.meta.url)));
await update.link(link); await update.evaluate();
const atomic = modules.get(fileURLToPath(new URL("../../lib/vendor/dsh-atomic-write.js", import.meta.url))).namespace;
const runtime = update.namespace;
const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
const next = { ...manifest, version: "0.1.8" }, current = { ...manifest, version: "0.1.7" };
const entries = new Map([["package.json", JSON.stringify(next)], ["lib/index.js", 'import { value } from "./nested/config.js"; export { value };'],
  ["lib/nested/config.js", 'export { value } from "../values.js";'], ["lib/values.js", "export const value = 1;"],
  ["lib/client.js", "window.fixture = true;"], ["dsh.bundle.patch.yml", "[]"], ["LICENSE", "fixture"]]);
const bytes = tarPackage(entries), release = { version: next.version, size: bytes.length, sha256: runtime.sha256(bytes) };
assert.equal(runtime.unpackPackage(bytes, release, current).files.size, entries.size);
entries.delete("lib/values.js"); const incomplete = tarPackage(entries);
assert.throws(() => runtime.unpackPackage(incomplete, { ...release, size: incomplete.length, sha256: runtime.sha256(incomplete) }, current), /缺少本地模块/);

const profile = "C:\\Profiles\\default", target = win32.join(profile, "plugins", manifest.name);
const store = win32.join(profile, ".request-plus", "updates"), journal = win32.join(store, "install.json");
const record = { state: "prepared", target, backup: win32.join(store, "backups", "0.1.7-fixture"), stage: win32.join(profile, "plugins", ".request-plus-stage-fixture") };
disk.set(journal, JSON.stringify(record)); disk.set(record.backup, "old directory"); disk.set(record.stage, "staged directory");
await runtime.recoverInstallation(profile);
assert.equal(disk.get(target), "old directory"); assert.equal(disk.has(record.stage), false);
disk.set(journal, JSON.stringify({ ...record, state: "installed" })); await runtime.recoverInstallation(profile);
disk.set(journal, JSON.stringify({ ...record, stage: win32.join(profile, "plugins", "unrelated") }));
await assert.rejects(runtime.recoverInstallation(profile), /路径无效/);
disk.set(journal, JSON.stringify({ ...record, backup: win32.join(profile, "outside") }));
await assert.rejects(runtime.recoverInstallation(profile), /路径无效/);
disk.set(journal, JSON.stringify(record)); accessError = "EPERM";
const beforePermission = renames.length;
await assert.rejects(runtime.recoverInstallation(profile), { code: "EPERM" });
assert.equal(renames.length, beforePermission); accessError = undefined;

const filename = win32.join(profile, "settings.json"); disk.clear(); disk.set(filename, "old complete document"); renames.length = 0;
renameErrors = ["EACCES", "EPERM", "EBUSY"];
await atomic.writeFileAtomic(filename, "new complete document", { mode: 0o600, dirMode: 0o700 });
assert.equal(renames.length, 4); assert.ok(renames.every(call => call.previous === "old complete document"));
assert.equal(disk.get(filename), "new complete document"); assert.equal([...disk.keys()].some(name => name.endsWith(".tmp")), false);
renames.length = 0; permanentRenameError = "EACCES";
await assert.rejects(atomic.writeFileAtomic(filename, "incomplete replacement", { mode: 0o600 }), { code: "EACCES" });
assert.equal(renames.length, 9); assert.equal(disk.get(filename), "new complete document");
assert.equal([...disk.keys()].some(name => name.endsWith(".tmp")), false); permanentRenameError = undefined;

const lock = filename + ".lock", dead = "999990\n", claim = lock + ".takeover-" + createHash("sha256").update(dead).digest("hex").slice(0, 16);
disk.set(lock, dead); disk.set(claim, "999991\n"); windowsContention = true;
assert.equal(await atomic.withFileLock(filename, async () => "recovered", { waitMs: 100 }), "recovered");
assert.equal(disk.has(lock), false); assert.equal(disk.has(claim), false);
for (const holder of ["321\n", "888888\n", "incomplete"]) {
  disk.set(lock, holder);
  await assert.rejects(atomic.withFileLock(filename, () => assert.fail("must not steal a live or unproven lock"), { waitMs: 0 }), { code: "FILE_LOCK_TIMEOUT" });
  assert.equal(disk.get(lock), holder); disk.delete(lock);
}
lockPermissionError = true;
await assert.rejects(atomic.withFileLock(filename, () => assert.fail(), { waitMs: 100 }), { code: "EPERM" });
process.stdout.write(JSON.stringify({ archive: true, recovery: true, renameRetries: true, lockTakeover: true, unprovenLocksPreserved: true }) + "\n");
