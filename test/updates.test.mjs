import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm, readdir, rename, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { gunzipSync, gzipSync } from "node:zlib";
import { sha256, compareVersions, validateRelease, unpackPackage, installPackage, recoverInstallation } from "../lib/update-package.js";
import { createUpdater, readDownload, UPDATE_SOURCE, updateRoutes } from "../lib/updates.js";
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
  for (const extra of ["README.md", "AGENTS.md", "docs/private.md", "lib/../../outside", "lib/.env"]) {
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
  assert.equal([...unpacked.files.keys()].some(path => /^(README\.md|docs|test|scripts|AGENT|\.agents)/.test(path)), false);
  assert.equal(a.release.github.commit, options.commit);
});

test("update routes declare the host body mode and reject malformed or oversized JSON before calling the updater", async () => {
  const calls = [];
  const routes = updateRoutes({ snapshot: async () => ({ status: "current" }), check: async body => { calls.push(body); return { status: "current" }; } });
  assert.ok(routes.every(route => route.requestBody === "buffered"));
  const check = routes.find(route => route.path.endsWith("/check"));
  for (const body of ["", "{", "null", "[]", "true", '{"automatic":"false"}']) {
    const response = await check.fetch(new Request("https://fixture.invalid" + check.path, { method: "POST", body }));
    assert.equal(response.status, 400); assert.equal((await response.json()).error, "更新请求格式无效");
  }
  const large = await check.fetch(new Request("https://fixture.invalid" + check.path, { method: "POST", body: JSON.stringify({ automatic: false, extra: "中".repeat(350) }) }));
  assert.equal(large.status, 400); assert.match((await large.json()).error, /过大/); assert.equal(calls.length, 0);
  const response = await check.fetch(new Request("https://fixture.invalid" + check.path, { method: "POST", body: '{"automatic":false}' }));
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store"); assert.deepEqual(calls, [{ automatic: false }]);
});

test("a failed recheck clears the previous offer and cannot install stale release metadata", async t => {
  const local = await fixture(t), bytes = tarPackage(files()); let fail = false, installs = 0;
  const updater = createUpdater({ ...local, runningManifest: current, hostVersion: "0.3.0-rc.3", installer: async () => installs++,
    fetcher: async () => { if (fail) throw new Error("offline"); return Response.json(metadata(bytes)); } });
  const first = await updater.check(); assert.equal(first.status, "available");
  fail = true; const second = await updater.check(); assert.equal(second.status, "error"); assert.equal(second.latest, null);
  await assert.rejects(updater.install(first.latest), /信息已变化/); assert.equal(installs, 0);
});

async function loadClient(React = {}) {
  let client;
  vm.runInNewContext(await readFile(new URL("../lib/client.js", import.meta.url), "utf8"), {
    window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => React); } } }, URL, AbortController, setTimeout, clearTimeout,
  });
  return client;
}
test("a manual offer after a current startup is acknowledged once and stays closed after a full renderer reload", async t => {
  const local = await fixture(t), bytes = tarPackage(files()); let available = false, acknowledgements = 0;
  const updater = createUpdater({ ...local, runningManifest: current, hostVersion: "0.3.0-rc.3",
    fetcher: async () => Response.json({ ...metadata(bytes), version: available ? next.version : current.version }) });
  const routes = updateRoutes(updater), fetcher = async (path, init) => {
    if (path.endsWith("/ack")) acknowledgements++;
    return routes.find(route => route.path === path).fetch(new Request("https://fixture.invalid" + path, init));
  };
  const settle = async check => { for (let count = 0; count < 200; count++) { try { await check(); return; } catch (error) { if (count === 199) throw error; } await tick(); } };
  const first = (await loadClient()).createUpdateController({ fetcher }); first.start();
  await settle(() => assert.equal(first.getSnapshot().status, "current")); assert.equal(first.getSnapshot().open, false); assert.equal(acknowledgements, 0);
  available = true; await first.check(); assert.equal(first.getSnapshot().open, true); first.close();
  await settle(async () => assert.equal((await updater.check({ automatic: true })).prompt, false)); assert.equal(acknowledgements, 1); first.stop();
  const reloaded = (await loadClient()).createUpdateController({ fetcher }); reloaded.start();
  await settle(() => assert.equal(reloaded.getSnapshot().status, "available")); assert.equal(reloaded.getSnapshot().open, false);
  await reloaded.check(); assert.equal(reloaded.getSnapshot().open, true); reloaded.close(); await tick();
  assert.equal(acknowledgements, 2, "a new renderer confirms its manual display once while manual reopen remains available"); reloaded.stop();
});
test("failed offer acknowledgement retries on close while successful manual reopen does not send another acknowledgement", async () => {
  const client = await loadClient(); let acknowledgements = 0;
  const state = { status: "available", bootId: "offer-ack-retry", latest: metadata(tarPackage(files())), prompt: false };
  const ctl = client.createUpdateController({ fetcher: async path => {
    if (path.endsWith("/ack") && ++acknowledgements === 1) return Response.json({ error: "temporary failure" }, { status: 503 });
    return Response.json(state);
  } });
  await ctl.check(); for (let count = 0; count < 4; count++) await tick(); assert.equal(acknowledgements, 1);
  ctl.close(); for (let count = 0; count < 4; count++) await tick(); assert.equal(acknowledgements, 2);
  await ctl.check(); assert.equal(ctl.getSnapshot().open, true); ctl.close(); await tick(); assert.equal(acknowledgements, 2); ctl.stop();
});

test("failed automatic offer acknowledgement retries after HMR remount without reopening and suppresses full reload after success", async () => {
  const client = await loadClient(); let acknowledgements = 0, acknowledged = false;
  const settle = async check => { for (let count = 0; count < 200; count++) { try { check(); return; } catch (error) { if (count === 199) throw error; } await tick(); } };
  const state = { status: "available", bootId: "automatic-offer-ack-retry", latest: metadata(tarPackage(files())) };
  const fetcher = async path => {
    if (path.endsWith("/ack")) {
      if (++acknowledgements === 1) return Response.json({ error: "temporary failure" }, { status: 503 });
      acknowledged = true;
    }
    return Response.json({ ...state, prompt: !acknowledged });
  };
  const first = client.createUpdateController({ fetcher }); first.start();
  await settle(() => assert.equal(acknowledgements, 1)); assert.equal(first.getSnapshot().open, true); first.stop();
  const remounted = client.createUpdateController({ fetcher }); remounted.start();
  await settle(() => assert.equal(acknowledgements, 2));
  assert.equal(remounted.getSnapshot().open, false); remounted.stop();
  const freshClient = await loadClient(), reloaded = freshClient.createUpdateController({ fetcher }); reloaded.start();
  await settle(() => assert.equal(reloaded.getSnapshot().status, "available"));
  assert.equal(reloaded.getSnapshot().open, false); assert.equal(acknowledgements, 2); reloaded.stop();
});
test("completed installation stays pending until the exact boot/version is acknowledged and a cold restart clears it", async t => {
  const local = await fixture(t), bytes = tarPackage(files());
  const updater = createUpdater({ ...local, runningManifest: current, hostVersion: "0.3.0-rc.3",
    fetcher: async url => url.endsWith(".json") ? Response.json(metadata(bytes)) : new Response(bytes) });
  await updater.check(); await updater.install(metadata(bytes));
  const done = await updater.settled(); assert.equal(done.completionPending, true);
  await assert.rejects(updater.acknowledge("other", next.version), /启动/);
  await assert.rejects(updater.acknowledge(done.bootId, current.version), /安装版本/);
  assert.equal((await updater.snapshot()).completionPending, true);
  await updater.acknowledge(done.bootId, next.version);
  assert.equal((await updater.snapshot()).completionPending, false);
  assert.equal((await updater.check()).completionPending, false);
  const cold = createUpdater({ ...local, runningManifest: next, hostVersion: "0.3.0-rc.3" });
  assert.equal((await cold.snapshot()).restartRequired, false); assert.equal((await cold.snapshot()).completionPending, false);
});
test("new routes retain completion acknowledgement for a pre-upgrade updater across renderer reloads", async () => {
  const state = { status: "installed", bootId: "legacy-host", installedVersion: next.version, runningVersion: current.version, restartRequired: true };
  const legacy = { snapshot: async () => state, acknowledge: async bootId => { assert.equal(bootId, state.bootId); return state; } };
  const routes = updateRoutes(legacy), snapshot = routes[0], ack = routes.find(route => route.path.endsWith("/ack"));
  const get = () => snapshot.fetch(new Request("https://fixture.invalid" + snapshot.path)).then(res => res.json());
  assert.equal((await get()).completionPending, true);
  for (const installedVersion of [false, current.version]) {
    const response = await ack.fetch(new Request("https://fixture.invalid" + ack.path, { method: "POST", body: JSON.stringify({ bootId: state.bootId, installedVersion }) }));
    assert.equal(response.status, 400); assert.equal((await get()).completionPending, true);
  }
  const response = await ack.fetch(new Request("https://fixture.invalid" + ack.path, { method: "POST", body: JSON.stringify({ bootId: state.bootId, installedVersion: next.version }) }));
  assert.equal(response.status, 200); assert.equal((await response.json()).completionPending, false);
  const reloaded = updateRoutes(legacy)[0];
  assert.equal((await (await reloaded.fetch(new Request("https://fixture.invalid" + reloaded.path))).json()).completionPending, false);
});
test("client restores completion after remount without another source check, acknowledges later and keeps manual current checks inline", async () => {
  const client = await loadClient(); let checks = 0, acknowledgements = 0;
  const state = { status: "current", bootId: "completion-fixture", installedVersion: next.version, runningVersion: current.version,
    restartRequired: true, completionPending: true, latest: metadata(tarPackage(files())) };
  const fetcher = async (url, init) => {
    if (url.endsWith("/ack")) { acknowledgements++; assert.deepEqual(JSON.parse(init.body), { bootId: state.bootId, installedVersion: next.version }); }
    if (url.endsWith("/check")) checks++;
    return Response.json(state);
  };
  const ctl = client.createUpdateController({ fetcher }); ctl.start(); for (let i = 0; i < 5; i++) await tick();
  assert.equal(ctl.getSnapshot().open, true); assert.equal(ctl.getSnapshot().completion, true); assert.equal(checks, 0); ctl.stop();
  const remounted = client.createUpdateController({ fetcher }); remounted.start(); for (let i = 0; i < 5; i++) await tick();
  assert.equal(remounted.getSnapshot().open, true); remounted.close(); await tick(); assert.equal(acknowledgements, 1); remounted.stop();
  const acknowledged = client.createUpdateController({ fetcher }); acknowledged.start(); for (let i = 0; i < 5; i++) await tick();
  assert.equal(acknowledged.getSnapshot().open, false); await acknowledged.check(); assert.equal(acknowledged.getSnapshot().open, false); acknowledged.stop();
});
test("client restores legacy-host completion and a pending installation before its terminal poll", async () => {
  const client = await loadClient(), timers = new Map(); let sequence = 0, phase = "downloading", checks = 0;
  const ctl = client.createUpdateController({ delay: (callback, ms) => { const id = ++sequence; timers.set(id, { callback, ms }); return id; }, cancelDelay: id => timers.delete(id),
    fetcher: async url => { if (url.endsWith("/check")) checks++; return Response.json({ status: phase, bootId: "legacy-completion-fixture", installedVersion: phase === "installed" ? next.version : current.version,
      runningVersion: current.version, restartRequired: phase === "installed", latest: metadata(tarPackage(files())) }); } });
  ctl.start(); for (let i = 0; i < 5; i++) await tick(); assert.equal(ctl.getSnapshot().open, true); assert.equal(checks, 0);
  ctl.close(); assert.equal(ctl.getSnapshot().open, true); phase = "installed";
  const poll = [...timers].find(([, timer]) => timer.ms === 1000); timers.delete(poll[0]); await poll[1].callback();
  assert.equal(ctl.getSnapshot().completion, true); assert.equal(ctl.getSnapshot().open, true); assert.equal(timers.size, 0); ctl.stop();
});
test("restart is user-triggered, single-flight and keeps completion open after cancellation or failure", async () => {
  const client = await loadClient(); let restarts = 0, release, fail = false;
  const restart = async () => { restarts++; if (fail) throw new Error("native failure"); await new Promise(done => { release = done; }); };
  const ctl = client.createUpdateController({ restart, fetcher: async () => Response.json({ status: "installed", bootId: "restart-fixture", installedVersion: next.version,
    runningVersion: current.version, restartRequired: true, completionPending: true }) });
  await ctl.restart(); assert.equal(restarts, 0); ctl.start(); for (let i = 0; i < 5; i++) await tick(); assert.equal(restarts, 0);
  const pending = ctl.restart(); await ctl.restart(); assert.equal(restarts, 1); assert.equal(ctl.getSnapshot().restarting, true);
  ctl.close(); assert.equal(ctl.getSnapshot().open, false); release(); await pending;
  assert.equal(ctl.getSnapshot().open, true); assert.equal(ctl.getSnapshot().restarting, false);
  fail = true; await ctl.restart(); assert.match(ctl.getSnapshot().restartError, /手动退出/); assert.equal(ctl.getSnapshot().open, true); ctl.stop();
});
test("update dialogs separate offer, live progress and completion, with two clear actions and collapsed verification", async () => {
  const React = { Modal: "Modal", Fragment: "Fragment", createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useSyncExternalStore: (_subscribe, read) => read(), useState: () => ["", () => {}], useEffect: () => {} };
  const client = await loadClient(React), latest = metadata(tarPackage(files()));
  const render = state => client.UpdateOverlay({ ctl: { subscribe() {}, getSnapshot: () => state, close() {}, install() {}, restart() {}, check() {} } });
  const walk = node => !node || typeof node !== "object" ? [] : [node, ...(node.children ?? []).flat(Infinity).flatMap(walk)];
  const text = node => typeof node === "string" ? node : (node?.children ?? []).flat(Infinity).map(text).join("");
  const state = { open: true, status: "available", latest, installedVersion: current.version, supported: true, compatible: true };
  const offer = walk(render(state)), offerDialog = offer.find(node => node.type === "Modal");
  assert.equal(offerDialog.props.open, true); assert.equal(offerDialog.props.key, "offer");
  assert.equal(offer.find(node => node.type === "details").props.open, undefined);
  assert.deepEqual(offer.filter(node => node.type === "footer").flatMap(walk).filter(node => node.type === "button").map(text), ["稍后提醒", "立即更新"]);
  const progress = walk(render({ ...state, status: "downloading", receivedBytes: latest.size / 2 }));
  assert.equal(progress.find(node => node.type === "Modal").props.key, "progress");
  assert.equal(progress.find(node => node.props.role === "progressbar").props["aria-valuenow"], 50);
  assert.equal(progress.filter(node => node.type === "footer").flatMap(walk).filter(node => node.type === "button").length, 0);
  const done = walk(render({ ...state, status: "current", completion: true, restartRequired: true, canRestart: true, runningVersion: current.version, installedVersion: next.version }));
  assert.equal(done.find(node => node.type === "Modal").props.key, "complete");
  assert.equal(done.find(node => node.type === "Modal").props.open, true);
  assert.equal(done.some(node => node.type === "details"), false);
  assert.deepEqual(done.filter(node => node.type === "footer").flatMap(walk).filter(node => node.type === "button").map(text), ["稍后重启", "现在重启"]);
  assert.equal(walk(render({ ...state, status: "current" })).find(node => node.type === "Modal").props.open, false);
});
test("live verification has indeterminate progress, install failures retain retry and no native bridge explains manual restart", async () => {
  const React = { Modal: "Modal", Fragment: "Fragment", createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useSyncExternalStore: (_subscribe, read) => read(), useState: () => ["", () => {}], useEffect: () => {} };
  const client = await loadClient(React), latest = metadata(tarPackage(files()));
  const walk = node => !node || typeof node !== "object" ? [] : [node, ...(node.children ?? []).flat(Infinity).flatMap(walk)];
  const state = { open: true, status: "verifying", latest };
  const render = state => client.UpdateOverlay({ ctl: { subscribe() {}, getSnapshot: () => state, close() {}, install() {}, restart() {}, check() {} } });
  assert.equal(walk(render(state)).find(node => node.props.role === "progressbar").props["aria-valuenow"], undefined);
  const failed = walk(render({ ...state, status: "error", error: "校验失败" }));
  assert.equal(failed.find(node => node.props.role === "alert").children[0], "校验失败");
  assert.equal(failed.find(node => node.type === "button" && node.children[0] === "重新检查").props.disabled, false);
  const done = walk(render({ ...state, status: "installed", completion: true, restartRequired: true, canRestart: false }));
  assert.equal(done.find(node => node.type === "button" && node.children[0] === "现在重启").props.disabled, true);
  assert.equal(done.some(node => node.type === "p" && node.children.some(child => typeof child === "string" && child.includes("手动退出"))), true);
});
test("current release stays inline on startup and repeated manual checks, including pending restart", async () => {
  const client = await loadClient();
  for (const restartRequired of [false, true]) {
    let acknowledgements = 0;
    const ctl = client.createUpdateController({ fetcher: async (url) => {
      if (url.endsWith("/ack")) acknowledgements++;
      return Response.json({ status: "current", installedVersion: "0.1.1", runningVersion: restartRequired ? "0.1.0" : "0.1.1",
        latest: metadata(tarPackage(files())), restartRequired, prompt: false });
    } });
    ctl.start(); for (let i = 0; i < 5; i++) await tick();
    assert.equal(ctl.getSnapshot().status, "current"); assert.equal(ctl.getSnapshot().open, false);
    for (let i = 0; i < 2; i++) {
      await ctl.check(); assert.equal(ctl.getSnapshot().open, false); assert.equal(ctl.getSnapshot().status, "current");
      assert.equal(ctl.getSnapshot().installedVersion, "0.1.1"); assert.equal(ctl.getSnapshot().restartRequired, restartRequired);
    }
    assert.equal(acknowledgements, 0); ctl.stop();
  }
});
test("manual checking opens an available offer and closes an old offer when the source becomes current", async () => {
  const client = await loadClient(); let status = "available";
  const ctl = client.createUpdateController({ fetcher: async () => Response.json({ status, installedVersion: "0.1.0",
    latest: metadata(tarPackage(files())), prompt: false, supported: true, compatible: status === "available" }) });
  await ctl.check(); assert.equal(ctl.getSnapshot().open, true); assert.equal(ctl.getSnapshot().status, "available");
  status = "current"; await ctl.check(); assert.equal(ctl.getSnapshot().open, false); assert.equal(ctl.getSnapshot().status, "current");
  status = "available"; await ctl.check(); assert.equal(ctl.getSnapshot().open, true); ctl.stop();
});
test("client startup, close/manual reopen, acknowledgement and stable subscriptions survive a rapid unmount/remount", async () => {
  const client = await loadClient(); let checks = 0, acknowledgements = 0, shown = false;
  const ctl = client.createUpdateController({ fetcher: async (url, init) => {
    if (url.endsWith("/ack")) { acknowledgements++; shown = true; return Response.json({ status: "available" }); }
    if (init.method === "GET") {
      await tick(); if (init.signal.aborted) throw new DOMException("aborted", "AbortError");
      return Response.json({ status: "idle", installedVersion: "0.1.1" });
    }
    checks++; await tick();
    if (init.signal.aborted) throw new DOMException("aborted", "AbortError");
    return Response.json({ status: "available", bootId: "fixture", prompt: !shown, latest: metadata(tarPackage(files())) });
  } });
  let renders = 0; const dispose = ctl.subscribe(() => renders++);
  assert.equal(ctl.getSnapshot(), ctl.getSnapshot()); ctl.start(); ctl.stop(); ctl.start();
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(ctl.getSnapshot().open, true); assert.equal(acknowledgements, 1); assert.equal(checks, 1);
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
    if (!installs) return Response.json({ status: "idle", installedVersion: "0.1.1" });
    polls++; return Response.json({ status: "installed", restartRequired: true });
  } });
  ctl.start(); for (let i = 0; i < 5; i++) await tick(); await ctl.check();
  await Promise.all([ctl.install(), ctl.install()]); assert.equal(installs, 1);
  const poll = [...timers].find(([, value]) => value.ms === 1000); timers.delete(poll[0]); await poll[1].callback();
  assert.equal(polls, 1); assert.equal(maxActive, 1); assert.equal(ctl.getSnapshot().restartRequired, true); assert.equal(timers.size, 0);
  ctl.stop(); assert.equal(timers.size, 0);
});

test("first check failure retains the readable installed version, clears stale offers and manual retry recovers", async () => {
  const client = await loadClient(); let fail = true;
  const ctl = client.createUpdateController({ fetcher: async (url, init) => {
    if (init.method === "GET") return Response.json({ status: "available", installedVersion: "0.1.1", runningVersion: "0.1.1", latest: metadata(tarPackage(files())), supported: true, compatible: true });
    assert.deepEqual(JSON.parse(init.body), { automatic: false });
    return fail ? Response.json({ error: "更新请求格式无效" }, { status: 400 }) : Response.json({ status: "current", installedVersion: "0.1.1", runningVersion: "0.1.1", latest: null });
  } });
  await ctl.check();
  assert.equal(ctl.getSnapshot().installedVersion, "0.1.1"); assert.equal(ctl.getSnapshot().status, "error");
  assert.equal(ctl.getSnapshot().operation, "check"); assert.equal(ctl.getSnapshot().latest, null); assert.equal(ctl.getSnapshot().open, false);
  fail = false; await ctl.check(); assert.equal(ctl.getSnapshot().status, "current"); assert.equal(ctl.getSnapshot().error, null); assert.equal(ctl.getSnapshot().open, false);
  ctl.stop();
});

test("empty, non-JSON and malformed update responses produce readable errors without losing the known version", async () => {
  const client = await loadClient();
  for (const [makeResponse, expected] of [
    [() => Response.json(null, { status: 400 }), "更新请求失败（HTTP 400）"],
    [() => new Response("", { status: 503 }), "更新请求失败（HTTP 503）"],
    [() => new Response("<html>unavailable</html>", { status: 502 }), "更新请求失败（HTTP 502）"],
    [() => Response.json(null), "更新状态格式无效"],
    [() => Response.json({ status: "unknown" }), "更新状态格式无效"],
    [() => new Response("not json"), "更新状态格式无效"],
  ]) {
    const ctl = client.createUpdateController({ fetcher: async (_url, init) => init.method === "GET"
      ? Response.json({ status: "current", installedVersion: "0.1.1" }) : makeResponse() });
    await ctl.check(); assert.equal(ctl.getSnapshot().error, expected); assert.equal(ctl.getSnapshot().installedVersion, "0.1.1"); assert.equal(ctl.getSnapshot().open, false); ctl.stop();
  }
});
