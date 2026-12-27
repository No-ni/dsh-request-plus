// Isolated HTTP regression using the exact installed Host Connection registry/bridge.
// No user profile, application restart or model request; the source download is a fixture.
import assert from "node:assert/strict";
import { disposeHostContexts } from "./host-lifecycle.mjs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { createUpdater, updateRoutes, UPDATE_SOURCE } from "../lib/updates.js";
import { sha256 } from "../lib/update-package.js";
import { tarPackage } from "./pack-release.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const at = process.argv.indexOf("--host-modules");
if (at < 0 || !process.argv[at + 1]) throw new Error("supply --host-modules <actual DSH node_modules>");
const modules = resolve(process.argv[at + 1]);
const requireHost = createRequire(join(modules, "../package.json"));
const hostManifest = JSON.parse(await readFile(join(modules, "@deepseek-ai/dsh-client-connection/package.json"), "utf8"));
assert.equal(hostManifest.version, "0.3.0-rc.3", "review a changed bridge before claiming host compatibility");
const connection = await import(pathToFileURL(requireHost.resolve("@deepseek-ai/dsh-client-connection")));
const { Context } = await import(pathToFileURL(requireHost.resolve("@deepseek-ai/cordis")));
const task = await mkdtemp(join(root, ".cache/update-http-"));
const profileDir = join(task, "profile"), packageRoot = join(profileDir, "plugins/dsh-request-plus");
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const current = { ...manifest, version: "0.1.1" }, next = { ...manifest, version: "0.1.2" };
const files = new Map([["package.json", JSON.stringify(next)], ["lib/index.js", "export const name = 'request-plus';"],
  ["lib/client.js", "window.fixture = true;"], ["dsh.bundle.patch.yml", "[]"], ["LICENSE", "fixture"]]);
const bytes = tarPackage(files);
const release = { name: manifest.name, version: next.version, sha256: sha256(bytes), size: bytes.length,
  url: new URL("dsh-request-plus-0.1.2.tgz", UPDATE_SOURCE).href, notes: ["HTTP bridge regression"], publishedAt: "2026-12-27T00:00:00Z" };
const ctx = new Context(); let server, ctl, peer, webRoute, downloads = 0, checks = 0, advertised = release, failOfferAck = false, failedOfferAcks = 0;
const ok = label => { checks++; console.log("  OK " + label); };
const waitFor = async predicate => {
  for (let i = 0; i < 300; i++) { if (await predicate()) return; await new Promise(done => setTimeout(done, 10)); }
  throw new Error("isolated HTTP state did not settle");
};
try {
  await mkdir(packageRoot, { recursive: true }); await mkdir(join(profileDir, "node_modules"));
  await writeFile(join(packageRoot, "package.json"), JSON.stringify(current)); await writeFile(join(packageRoot, "old.txt"), "old version");
  await symlink(packageRoot, join(profileDir, "node_modules", manifest.name));
  const registration = JSON.stringify({ private: true, dependencies: { [manifest.name]: "link:" + packageRoot } });
  await writeFile(join(profileDir, "package.json"), registration);
  const updater = createUpdater({ profileDir, root: packageRoot, runningManifest: current, hostVersion: hostManifest.version,
    fetcher: async url => { if (url === UPDATE_SOURCE) return Response.json(advertised); assert.equal(url, release.url); downloads++; return new Response(bytes); } });
  ctx.reflect.provide("webServer", { register(route) { webRoute = route; return () => {}; } });
  await ctx.plugin(connection, {}); await waitFor(() => webRoute && ctx.get("connection"));
  peer = ctx.get("connection").browserPeer;
  const routes = updateRoutes(updater), legacy = { ...routes.find(route => route.path.endsWith("/check")), path: "/api/request-plus/updates/legacy" };
  delete legacy.requestBody;
  await ctx.plugin({ name: "request-plus-update-http-fixture", inject: ["connection"], apply(scope) {
    for (const route of [...routes, legacy]) scope.connection.fetch.register(route);
  } });
  server = createServer((req, res) => {
    if (failOfferAck && req.url === "/api/request-plus/updates/ack") {
      failOfferAck = false; failedOfferAcks++; req.resume();
      res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "temporary acknowledgement failure" })); return;
    }
    void webRoute.handler(req, res, peer).catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const address = "http://127.0.0.1:" + server.address().port;
  const fetcher = (path, init) => fetch(new URL(path, address), init);
  const post = (path, body) => fetcher(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const broken = await post(legacy.path, { automatic: false });
  assert.equal(broken.status, 400); assert.equal((await broken.json()).error, "更新请求格式无效");
  assert.equal((await updater.snapshot()).status, "idle");
  ok("exact RC3 registry and physical HTTP bridge reproduce the old missing-body 400");
  const clientSource = await readFile(join(root, "lib/client.js"), "utf8");
  const loadClient = () => {
    let client;
    vm.runInNewContext(clientSource, {
      window: { __ModuleLoader__: { load: ({ factory }) => { client = factory(() => ({})); } } }, URL, AbortController, setTimeout, clearTimeout,
    });
    return client;
  };
  let client = loadClient();
  ctl = client.createUpdateController({ fetcher });
  advertised = { ...release, version: current.version, url: new URL("dsh-request-plus-" + current.version + ".tgz", UPDATE_SOURCE).href };
  ctl.start(); await waitFor(() => ctl.getSnapshot().status === "current");
  await ctl.check(); await ctl.check();
  assert.equal(ctl.getSnapshot().status, "current"); assert.equal(ctl.getSnapshot().open, false);
  assert.equal(ctl.getSnapshot().installedVersion, current.version); assert.equal(downloads, 0);
  ok("repeated manual checks of the current release stay inline through the physical HTTP bridge");
  failOfferAck = true; advertised = release; await ctl.check();
  await waitFor(() => ctl.getSnapshot().open && ctl.getSnapshot().status === "available");
  await waitFor(() => failedOfferAcks === 1);
  ctl.stop(); ctl = client.createUpdateController({ fetcher }); ctl.start();
  await waitFor(async () => ctl.getSnapshot().status === "available" && !(await updater.check({ automatic: true })).prompt);
  assert.equal(ctl.getSnapshot().open, false);
  ok("failed offer acknowledgement retries over physical HTTP after HMR remount without reopening the prompt");
  assert.equal(ctl.getSnapshot().installedVersion, "0.1.1"); assert.equal(ctl.getSnapshot().latest.version, "0.1.2");
  await waitFor(async () => !(await updater.check({ automatic: true })).prompt);
  ok("manual offer discovered after a current startup sends its display acknowledgement through the real bridge");
  ctl.close(); assert.equal(ctl.getSnapshot().open, false);
  ctl.stop(); client = loadClient(); ctl = client.createUpdateController({ fetcher }); ctl.start();
  await waitFor(() => ctl.getSnapshot().status === "available"); assert.equal(ctl.getSnapshot().open, false);
  ok("a full renderer reload keeps the acknowledged manual offer closed in the same host process");
  await ctl.check(); assert.equal(ctl.getSnapshot().open, true); assert.equal(ctl.getSnapshot().status, "available");
  ok("manual checking reopens the acknowledged prompt with the installed version");
  const invalid = await fetcher("/api/request-plus/updates/check", { method: "POST", body: "null" }); assert.equal(invalid.status, 400);
  const stale = await post("/api/request-plus/updates/install", { version: "0.1.9", sha256: release.sha256 }); assert.equal(stale.status, 400);
  assert.match((await stale.json()).error, /信息已变化/); assert.equal(downloads, 0);
  peer = { principal: { kind: "service" } };
  const denied = await fetcher("/api/request-plus/updates"); assert.equal(denied.status, 403);
  peer = ctx.get("connection").browserPeer;
  ok("malformed requests, stale selections and non-owner principals cannot install");
  await ctl.install(); await updater.settled();
  await waitFor(() => ctl.getSnapshot().status === "installed");
  assert.equal(ctl.getSnapshot().installedVersion, "0.1.2"); assert.equal(ctl.getSnapshot().restartRequired, true); assert.equal(downloads, 1);
  for (const [path, data] of files) assert.equal(await readFile(join(packageRoot, path), "utf8"), data);
  assert.equal(await readFile(join(profileDir, "package.json"), "utf8"), registration);
  const journal = JSON.parse(await readFile(join(profileDir, ".request-plus/updates/install.json"), "utf8"));
  assert.equal(await readFile(join(journal.backup, "old.txt"), "utf8"), "old version");
  ok("POST install, verified download, backup, file switch and serial GET polling finish through the real bridge");
  assert.equal(ctl.getSnapshot().completion, true); assert.equal(ctl.getSnapshot().open, true); ctl.stop();
  ctl = client.createUpdateController({ fetcher }); ctl.start();
  await waitFor(() => ctl.getSnapshot().open && ctl.getSnapshot().completion);
  assert.equal(ctl.getSnapshot().installedVersion, next.version); assert.equal(ctl.getSnapshot().runningVersion, current.version);
  ok("a fresh renderer controller restores the pending completion after the package file switch");
  ctl.close(); await waitFor(async () => !(await updater.snapshot()).completionPending); ctl.stop();
  ctl = client.createUpdateController({ fetcher }); ctl.start();
  await waitFor(() => ctl.getSnapshot().status === "installed"); assert.equal(ctl.getSnapshot().open, false);
  ok("POST completion acknowledgement survives another renderer remount without another popup");
  await ctl.check(); assert.equal(ctl.getSnapshot().status, "current"); assert.equal(ctl.getSnapshot().restartRequired, true); assert.equal(ctl.getSnapshot().open, false);
  ok("manual checks close the completed dialog when the disk already has the latest version");
  const repeat = await post("/api/request-plus/updates/install", { version: next.version, sha256: release.sha256 }); assert.equal(repeat.status, 400);
  assert.match((await repeat.json()).error, /重启/); assert.equal(downloads, 1);
  ok("checking after installation reports the disk version and prevents another install before restart");
} finally {
  ctl?.stop();
  try {
    if (server) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  } finally {
    try { await disposeHostContexts([ctx]); }
    finally { await rm(task, { recursive: true, force: true }); }
  }
}
console.log("update host HTTP: " + checks + " checks passed (actual Connection " + hostManifest.version + ")");
