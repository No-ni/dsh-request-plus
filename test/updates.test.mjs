import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm, readdir, rename, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { gunzipSync, gzipSync } from "node:zlib";
import { sha256, compareVersions, validateRelease, unpackPackage, installPackage, recoverInstallation } from "../lib/update-package.js";
import { createUpdater, readDownload, UPDATE_SOURCE } from "../lib/updates.js";
import { tarPackage, buildRelease } from "../scripts/pack-release.mjs";

const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const current = { ...manifest, version: "0.1.0" }, next = { ...manifest, version: "0.1.1" };
const files = () => new Map([["package.json", JSON.stringify(next)], ["lib/index.js", "export const name = 'request-plus';"],
  ["lib/client.js", "window.fixture = true;"], ["dsh.bundle.patch.yml", "[]"], ["LICENSE", "fixture"]]);
const metadata = bytes => ({ name: manifest.name, version: "0.1.1", url: new URL("dsh-request-plus-0.1.1.tgz", UPDATE_SOURCE).href,
  sha256: sha256(bytes), size: bytes.length, notes: ["更新测试"], publishedAt: "2026-12-27T00:00:00.000Z", minDshVersion: "0.3.0-rc.3",
  github: { repository: "No-ni/dsh-request-plus", tag: "v0.1.1", commit: "a".repeat(40) } });
async function fixture(t) {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "request-plus-update-"))), root = join(profile, "plugins", manifest.name);
  t.after(() => rm(profile, { recursive: true, force: true }));
  await mkdir(root, { recursive: true }); await mkdir(join(profile, "node_modules"));
  await writeFile(join(root, "package.json"), JSON.stringify(current)); await writeFile(join(root, "old.txt"), "old version");
  await symlink(root, join(profile, "node_modules", manifest.name));
  const document = JSON.stringify({ dependencies: { [manifest.name]: "link:" + root }, private: true });
  await writeFile(join(profile, "package.json"), document);
  return { profileDir: profile, packageRoot: root, root, profile, document };
}
const request = bytes => ({ bytes, release: validateRelease(metadata(bytes), UPDATE_SOURCE), currentManifest: current });
const tick = () => new Promise(resolve => setImmediate(resolve));

test("release versions follow semver, including prerelease ordering and invalid values", () => {
  for (const [a, b, expected] of [["0.1.10", "0.1.9", 1], ["0.3.0-rc.3", "0.3.0-rc.2", 1], ["0.3.0", "0.3.0-rc.9", 1],
    ["1.0.0-beta.2", "1.0.0-beta.10", -1], ["1.0.0+build", "1.0.0", 0], ["1.0.0-a", "1.0.0-1", 1]]) assert.equal(compareVersions(a, b), expected);
  for (const value of ["v1.0.0", "1.0", "01.0.0", "1.0.0-01", "9007199254740992.0.0"]) assert.throws(() => compareVersions(value, "0.1.0"));
});
test("manifest trusts only bounded fields, same-origin HTTPS archive and valid source identifiers", () => {
  const raw = metadata(tarPackage(files())), value = validateRelease({ ...raw, token: "private", github: { ...raw.github, token: "private" } }, UPDATE_SOURCE);
  assert.equal(JSON.stringify(value).includes("private"), false); assert.match(value.github.sourceUrl, /tree\/a{40}$/);
  for (const patch of [{ name: "other" }, { sha256: "bad" }, { size: 9 * 1024 * 1024 }, { url: "http://106.15.33.121/a.tgz" },
    { url: "https://other.invalid/a.tgz" }, { url: "https://user:secret@106.15.33.121/a.tgz" }, { url: raw.url + "?secret=x" },
    { notes: ["x".repeat(1001)] }, { publishedAt: "bad" }, { github: { ...raw.github, commit: "main" } }]) assert.throws(() => validateRelease({ ...raw, ...patch }, UPDATE_SOURCE));
});
test("archive rejects corrupted hashes, private files, traversal, duplicate entries, links and changed dependencies", () => {
  const bytes = tarPackage(files()); assert.equal(unpackPackage(bytes, request(bytes).release, current).manifest.version, next.version);
  assert.throws(() => unpackPackage(Buffer.from(bytes).fill(1, 0, 1), request(bytes).release, current), /SHA-256/);
  for (const extra of ["AGENTS.md", "docs/private.md", "lib/../../outside", "lib/.env"]) {
    const entries = files(); entries.set(extra, "private"); const bad = tarPackage(entries); assert.throws(() => unpackPackage(bad, request(bad).release, current));
  }
  for (const patch of [{ name: "other" }, { version: "0.1.2" }, { dependencies: { newDependency: "*" } }, { scripts: { postinstall: "bad" } }, { main: "bad.js" }]) {
    const entries = files(); entries.set("package.json", JSON.stringify({ ...next, ...patch }));
    const bad = tarPackage(entries); assert.throws(() => unpackPackage(bad, request(bad).release, current));
  }
  const duplicate = tarPackage([...files(), ["lib/client.js", "duplicate"]]); assert.throws(() => unpackPackage(duplicate, request(duplicate).release, current), /重复/);
  const tar = gunzipSync(bytes); tar[156] = 50; tar.fill(32, 148, 156);
  const sum = tar.subarray(0, 512).reduce((a, b) => a + b, 0); tar.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  const link = gzipSync(tar); assert.throws(() => unpackPackage(link, request(link).release, current), /链接/);
});
test("bounded downloads enforce HTTP, stream limits, redirect policy and a finite deadline", async () => {
  let init;
  assert.equal((await readDownload(UPDATE_SOURCE, { limit: 10, timeout: 100, fetcher: async (_, options) => { init = options; return new Response("ok"); } })).toString(), "ok");
  assert.equal(init.redirect, "error");
  await assert.rejects(readDownload(UPDATE_SOURCE, { limit: 10, timeout: 100, fetcher: async () => new Response("bad", { status: 503 }) }), /503/);
  await assert.rejects(readDownload(UPDATE_SOURCE, { limit: 2, timeout: 100, fetcher: async () => new Response("long") }), /大小/);
  await assert.rejects(readDownload(UPDATE_SOURCE, { limit: 10, timeout: 10, fetcher: (_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) }), /超时/);
});
test("successful installation retains a complete old version, leaves profile registration untouched and removes staging", async t => {
  const local = await fixture(t), bytes = tarPackage(files()), phases = [];
  const result = await installPackage({ ...local, ...request(bytes), onPhase: phase => phases.push(phase) });
  assert.equal(result.restartRequired, true); assert.equal(JSON.parse(await readFile(join(local.root, "package.json"))).version, "0.1.1");
  assert.deepEqual(phases, ["preparing", "installing"]); assert.equal(await readFile(join(local.profile, "package.json"), "utf8"), local.document);
  const backups = await readdir(join(local.profile, ".request-plus/updates/backups")); assert.equal(backups.length, 1);
  assert.equal(await readFile(join(local.profile, ".request-plus/updates/backups", backups[0], "old.txt"), "utf8"), "old version");
  assert.deepEqual(await readdir(join(local.profile, "plugins")), [manifest.name]);
});
test("bad JavaScript and failed directory switch leave or restore the old version", async t => {
  const local = await fixture(t), entries = files(); entries.set("lib/index.js", "invalid { JS"); const malformed = tarPackage(entries);
  await assert.rejects(installPackage({ ...local, ...request(malformed) }), /语法/);
  const bytes = tarPackage(files()); let failOnce = true;
  await assert.rejects(installPackage({ ...local, ...request(bytes), fs: { rename: async (from, to) => {
    if (from.includes(".request-plus-stage-") && to === local.root && failOnce) { failOnce = false; throw new Error("switch failure"); }
    return rename(from, to);
  } } }), /switch failure/);
  assert.equal(await readFile(join(local.root, "old.txt"), "utf8"), "old version");
  assert.equal(JSON.parse(await readFile(join(local.root, "package.json"))).version, current.version);
  assert.deepEqual(await readdir(join(local.profile, "plugins")), [manifest.name]);
});
test("installer rejects a workspace link and version races before touching the old directory", async t => {
  const local = await fixture(t), bytes = tarPackage(files());
  await assert.rejects(installPackage({ ...local, ...request(bytes), packageRoot: join(local.profile, "workspace") }));
  await writeFile(join(local.root, "package.json"), JSON.stringify({ ...current, version: "0.1.9" }));
  await assert.rejects(installPackage({ ...local, ...request(bytes) }), /版本已变化/);
  assert.equal(await readFile(join(local.root, "old.txt"), "utf8"), "old version");
});
test("prepared installation recovery restores a missing target and rejects paths escaping its backup store", async t => {
  const local = await fixture(t), store = join(local.profile, ".request-plus/updates"), backup = join(store, "backups/fixture"), stage = join(local.profile, "plugins/.request-plus-stage-fixture");
  await mkdir(join(store, "backups"), { recursive: true }); await mkdir(stage);
  await rename(local.root, backup); const journal = { state: "prepared", target: local.root, backup, stage };
  await writeFile(join(store, "install.json"), JSON.stringify(journal)); await recoverInstallation(local.profile);
  assert.equal(await readFile(join(local.root, "old.txt"), "utf8"), "old version");
  await writeFile(join(store, "install.json"), JSON.stringify({ ...journal, backup: join(store, "backups/../outside") }));
  await assert.rejects(recoverInstallation(local.profile), /路径/);
});
test("startup check shares work, acknowledgement prevents HMR/reconnect prompts, manual checks still work and profiles differ", async t => {
  const local = await fixture(t), bytes = tarPackage(files()); let calls = 0;
  const updater = createUpdater({ ...local, runningManifest: current, hostVersion: "0.3.0-rc.3", fetcher: async () => { calls++; await tick(); return Response.json(metadata(bytes)); } });
  const [a, b] = await Promise.all([updater.check({ automatic: true }), updater.check({ automatic: true })]);
  assert.equal(calls, 1); assert.equal(a.prompt, true); assert.equal(b.prompt, true);
  await updater.acknowledge(a.bootId); assert.equal((await updater.check({ automatic: true })).prompt, false); assert.equal(calls, 1);
  assert.equal((await updater.check()).prompt, true); assert.equal(calls, 2);
  const cold = createUpdater({ ...local, runningManifest: current, hostVersion: "0.3.0-rc.3", fetcher: async () => Response.json(metadata(bytes)) });
  assert.notEqual((await cold.snapshot()).bootId, a.bootId); assert.equal((await cold.check({ automatic: true })).prompt, true);
  const detached = await updater.snapshot(); detached.latest.notes.push("tamper"); assert.equal((await updater.snapshot()).latest.notes.length, 1);
});
test("network errors are nonblocking, incompatible hosts and stale choices cannot install, concurrent installs do not duplicate", async t => {
  const local = await fixture(t), bytes = tarPackage(files());
  const failed = createUpdater({ ...local, runningManifest: current, fetcher: async () => { throw new Error("secret network detail"); } });
  const failure = await failed.check({ automatic: true }); assert.equal(failure.prompt, false); assert.equal(failure.status, "error"); assert.equal(failure.error.includes("secret"), false);
  const incompatible = createUpdater({ ...local, runningManifest: current, hostVersion: "0.3.0-rc.2", fetcher: async () => Response.json(metadata(bytes)) });
  await incompatible.check(); await assert.rejects(incompatible.install(metadata(bytes)), /需要 DSH/);
  let download = 0;
  const updater = createUpdater({ ...local, runningManifest: current, hostVersion: "0.3.0-rc.3", fetcher: async url => {
    if (url.endsWith(".json")) return Response.json(metadata(bytes)); download++; await tick(); return new Response(bytes);
  } });
  const value = await updater.check(); await assert.rejects(updater.install({ version: "0.1.2", sha256: value.latest.sha256 }), /信息已变化/);
  const attempts = await Promise.allSettled([updater.install(value.latest), updater.install(value.latest)]);
  assert.equal(attempts.filter(item => item.status === "fulfilled").length, 1); assert.equal(attempts.filter(item => item.status === "rejected").length, 1);
  const installed = await updater.settled(); assert.equal(download, 1); assert.equal(installed.status, "installed"); assert.equal(installed.restartRequired, true);
  assert.equal((await updater.check({ automatic: true })).prompt, false);
});
test("release pack is reproducible, includes runtime only and binds the actual source commit", async t => {
  const out = await mkdtemp(join(tmpdir(), "request-plus-pack-")); t.after(() => rm(out, { recursive: true, force: true }));
  const root = new URL("../", import.meta.url).pathname, options = { root, out, repository: "No-ni/dsh-request-plus", commit: "a".repeat(40), publishedAt: "2026-12-27T00:00:00Z" };
  const a = await buildRelease(options), b = await buildRelease(options); assert.equal(a.release.sha256, b.release.sha256);
  const unpacked = unpackPackage(a.bytes, a.release, manifest);
  assert.equal([...unpacked.files.keys()].some(path => /^(docs|test|scripts|AGENT|\.agents)/.test(path)), false);
  assert.equal(a.release.github.commit, options.commit);
});

async function loadClient() {
  let client;
  vm.runInNewContext(await readFile(new URL("../lib/client.js", import.meta.url), "utf8"), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => ({})); } } }, URL, AbortController, setTimeout, clearTimeout,
  });
  return client;
}
test("client startup, close/manual reopen, acknowledgement and stable subscriptions survive a rapid unmount/remount", async () => {
  const client = await loadClient(); let checks = 0, acknowledgements = 0, shown = false;
  const ctl = client.createUpdateController({ fetcher: async (url, init) => {
    if (url.endsWith("/ack")) { acknowledgements++; shown = true; return Response.json({ status: "available" }); }
    checks++; await tick();
    if (init.signal.aborted) throw new DOMException("aborted", "AbortError");
    return Response.json({ status: "available", bootId: "fixture", prompt: !shown, latest: metadata(tarPackage(files())) });
  } });
  let renders = 0; const dispose = ctl.subscribe(() => renders++);
  assert.equal(ctl.getSnapshot(), ctl.getSnapshot()); ctl.start(); ctl.stop(); ctl.start();
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(ctl.getSnapshot().open, true); assert.equal(acknowledgements, 1); assert.equal(checks, 2);
  ctl.close(); assert.equal(ctl.getSnapshot().open, false); await ctl.check(); assert.equal(ctl.getSnapshot().open, true);
  ctl.stop(); dispose(); assert.ok(renders > 0);
});
test("client polling is serial, finishes after install and disposal aborts its active request", async () => {
  const client = await loadClient(), timers = new Map(); let sequence = 0, polls = 0, installs = 0, active = 0, maxActive = 0;
  const delay = (callback, ms) => { const id = ++sequence; timers.set(id, { callback, ms }); return id; }, cancelDelay = id => timers.delete(id);
  const ctl = client.createUpdateController({ delay, cancelDelay, fetcher: async (url, init) => {
    active++; maxActive = Math.max(maxActive, active); await tick(); active--;
    if (url.endsWith("/install")) { installs++; return Response.json({ status: "downloading", latest: metadata(tarPackage(files())) }); }
    if (url.endsWith("/ack")) return Response.json({ status: "available" });
    if (url.endsWith("/check")) return Response.json({ status: "available", prompt: false, latest: metadata(tarPackage(files())) });
    polls++; return Response.json({ status: "installed", restartRequired: true });
  } });
  ctl.start(); for (let i = 0; i < 5; i++) await tick(); await ctl.check();
  await Promise.all([ctl.install(), ctl.install()]); assert.equal(installs, 1);
  const poll = [...timers].find(([, value]) => value.ms === 1000); timers.delete(poll[0]); await poll[1].callback();
  assert.equal(polls, 1); assert.equal(maxActive, 1); assert.equal(ctl.getSnapshot().restartRequired, true); assert.equal(timers.size, 0);
  ctl.stop(); assert.equal(timers.size, 0);
});
