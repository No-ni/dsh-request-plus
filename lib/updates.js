import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { PACKAGE_NAME, MAX_PACKAGE_BYTES, compareVersions, validateRelease, validateInstallation, installPackage, recoverInstallation } from "./update-package.js";

export const UPDATE_SOURCE = "https://106.15.33.121/plugin-updates/dsh-request-plus/latest.json";
const shared = Symbol.for("dsh-request-plus.updates.v1");
// Older updaters remain alive across HMR. Keep completion acknowledgements outside
// their closures so the first upgrade can also survive a full renderer reload.
const completionAcknowledgements = globalThis[Symbol.for("dsh-request-plus.completion-ack.v1")] ??= new Set();
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

export async function readDownload(url, { limit, timeout, fetcher = globalThis.fetch, onProgress = () => {} }) {
  const abort = new AbortController(), timer = setTimeout(() => abort.abort(), timeout);
  let reader;
  try {
    const answer = await fetcher(url, { signal: abort.signal, redirect: "error", cache: "no-store", headers: { accept: url.endsWith(".json") ? "application/json" : "application/octet-stream" } });
    if (!answer.ok) throw new Error("更新源暂时不可用（HTTP " + answer.status + "）");
    const declared = Number(answer.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > limit) throw new Error("更新下载超过大小限制");
    if (!answer.body) throw new Error("更新源返回空响应");
    reader = answer.body.getReader(); const parts = []; let size = 0;
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("更新下载超过大小限制");
      parts.push(Buffer.from(value)); onProgress(size);
    }
    return Buffer.concat(parts, size);
  } catch (error) {
    if (abort.signal.aborted) throw new Error("更新源连接超时，请稍后重试");
    if (/更新/.test(error.message)) throw error;
    throw new Error("无法连接更新源，请检查网络后重试");
  } finally {
    clearTimeout(timer); await reader?.cancel().catch(() => {});
  }
}

export function createUpdater({ profileDir, root = packageRoot, runningManifest, hostVersion, source = UPDATE_SOURCE, fetcher, installer = installPackage }) {
  let state = { bootId: randomUUID(), runningVersion: runningManifest.version, installedVersion: runningManifest.version,
    status: "idle", source, latest: null, checkedAt: null, error: null, supported: false, supportError: null,
    restartRequired: false, receivedBytes: 0 };
  let checkPromise, installPromise, automaticChecked = false, automaticClaimed = false, acknowledgedVersion;
  const set = patch => { state = { ...state, ...patch }; };
  const ready = (async () => {
    try {
      await recoverInstallation(profileDir);
      await validateInstallation(profileDir, root);
      set({ supported: true });
    } catch (error) { set({ supportError: error.message }); }
  })();
  async function refreshDisk() {
    const disk = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    if (disk.name !== PACKAGE_NAME) throw new Error("当前安装包身份不匹配");
    set({ installedVersion: disk.version, restartRequired: disk.version !== runningManifest.version });
    return disk;
  }
  const snapshot = async () => { await ready; await refreshDisk().catch(() => {});
    return structuredClone({ ...state, completionPending: state.restartRequired && state.installedVersion !== acknowledgedVersion }); };
  async function check({ automatic = false } = {}) {
    await ready;
    if (automatic && automaticChecked) {
      await checkPromise;
      return { ...await snapshot(), prompt: !automaticClaimed && state.status === "available" && !state.restartRequired };
    }
    if (automatic) automaticChecked = true;
    if (installPromise) return { ...await snapshot(), prompt: false };
    if (!checkPromise) {
      set({ status: "checking", error: null, latest: null, compatible: false });
      checkPromise = (async () => {
        try {
          const disk = await refreshDisk();
          const data = await readDownload(source, { limit: 64 * 1024, timeout: 7000, fetcher });
          let document; try { document = JSON.parse(data.toString()); } catch { throw new Error("更新清单格式无效"); }
          const latest = validateRelease(document, source);
          const compatible = !latest.minDshVersion || hostVersion && compareVersions(hostVersion, latest.minDshVersion) >= 0;
          set({ latest, checkedAt: new Date().toISOString(), status: compareVersions(latest.version, disk.version) > 0 ? "available" : "current",
            compatible: !!compatible, error: compatible ? null : "此版本需要 DSH " + latest.minDshVersion + " 或更新版本" });
        } catch (error) { set({ status: "error", error: error.message }); }
      })().finally(() => { checkPromise = null; });
    }
    await checkPromise;
    return { ...await snapshot(), prompt: (!automatic || !automaticClaimed) && state.status === "available" && !state.restartRequired };
  }
  async function install(selection) {
    await ready;
    if (installPromise) throw new Error("更新正在进行，请等待完成");
    if (checkPromise) throw new Error("正在检查更新，请稍后重试");
    if (!state.supported) throw new Error(state.supportError || "当前安装方式需要通过宿主插件管理器更新");
    const release = state.latest;
    if (!release || selection?.version !== release.version || selection?.sha256 !== release.sha256) throw new Error("更新信息已变化，请重新检查");
    if (!state.compatible) throw new Error(state.error || "宿主版本不兼容");
    const disk = await refreshDisk();
    if (state.restartRequired) throw new Error("新版已安装，请重启 DSH 后再更新");
    if (compareVersions(release.version, disk.version) <= 0) throw new Error("当前已是此版本或更高版本");
    // Re-check after the asynchronous disk read; concurrent callers share one installation.
    if (installPromise) throw new Error("更新正在进行，请等待完成");
    set({ status: "downloading", error: null, receivedBytes: 0 });
    installPromise = (async () => {
      try {
        const bytes = await readDownload(release.url, { limit: Math.min(release.size, MAX_PACKAGE_BYTES), timeout: 30000, fetcher,
          onProgress: receivedBytes => set({ receivedBytes }) });
        set({ status: "verifying" });
        await installer({ profileDir, packageRoot: root, bytes, release, currentManifest: disk, onPhase: status => set({ status }) });
        set({ status: "installed", installedVersion: release.version, restartRequired: true });
      } catch (error) { set({ status: "error", error: error.message }); }
    })().finally(() => { installPromise = null; });
    return snapshot();
  }
  return { snapshot, check, install, acknowledge: async (bootId, installedVersion) => {
    if (bootId !== state.bootId) throw new Error("启动标识已变化");
    if (installedVersion !== undefined) {
      await refreshDisk();
      if (!state.restartRequired || installedVersion !== state.installedVersion) throw new Error("安装版本已变化，请重新读取更新状态");
      acknowledgedVersion = installedVersion;
    } else automaticClaimed = true;
    return snapshot();
  },
    settled: async () => { await ready; await checkPromise; await installPromise; return snapshot(); } };
}

function readHostVersion() {
  const require = createRequire(import.meta.url);
  try { return require("@deepseek-ai/dsh/package.json").version; } catch {}
  return undefined;
}
export function updateRoutes(updater) {
  const completionKey = state => JSON.stringify([state.bootId, state.installedVersion]);
  const withCompletion = state => ({ ...state, completionPending: state.completionPending ??
    (state.restartRequired === true && !completionAcknowledgements.has(completionKey(state))) });
  const route = (path, methods, handler) => ({ path: "/api/request-plus/updates" + path, methods, requestBody: "buffered",
    fetch: async request => {
      try {
        let body;
        if (request.method === "POST") {
          const text = await request.text(); if (Buffer.byteLength(text) > 1024) throw new Error("更新请求过大");
          try { body = JSON.parse(text); } catch { throw new Error("更新请求格式无效"); }
          if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("更新请求格式无效");
        }
        return Response.json(withCompletion(await handler(body)), { headers: { "cache-control": "no-store" } });
      } catch (error) { return Response.json({ error: error.message }, { status: 400, headers: { "cache-control": "no-store" } }); }
    } });
  return [route("", ["GET"], () => updater.snapshot()), route("/check", ["POST"], body => {
    if (body.automatic !== undefined && typeof body.automatic !== "boolean") throw new Error("更新请求格式无效");
    return updater.check({ automatic: body.automatic === true });
  }), route("/install", ["POST"], body => updater.install(body)), route("/ack", ["POST"], body => {
    if (body.installedVersion !== undefined && typeof body.installedVersion !== "string") throw new Error("更新请求格式无效");
    return (async () => {
      if (body.installedVersion !== undefined) {
        const state = await updater.snapshot();
        if (body.bootId !== state.bootId) throw new Error("启动标识已变化");
        if (!state.restartRequired || body.installedVersion !== state.installedVersion) throw new Error("安装版本已变化，请重新读取更新状态");
      }
      const state = await updater.acknowledge(body.bootId, body.installedVersion);
      if (body.installedVersion !== undefined) {
        completionAcknowledgements.add(completionKey(state));
        if (completionAcknowledgements.size > 10) completionAcknowledgements.delete(completionAcknowledgements.values().next().value);
      }
      return state;
    })();
  })];
}
export function installUpdates(ctx) {
  ctx.inject(["profileContext", "connection"], scope => {
    const profile = scope.get("profileContext"); if (!profile?.dir) return;
    scope.effect(() => {
      let disposed = false;
      const registration = (async () => {
        const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
        const stores = globalThis[shared] ??= new Map();
        let updater = stores.get(profile.dir);
        if (!updater) { updater = createUpdater({ profileDir: profile.dir, runningManifest: manifest, hostVersion: readHostVersion() }); stores.set(profile.dir, updater); }
        if (disposed) return [];
        return updateRoutes(updater).map(route => scope.connection.fetch.register(route));
      })().catch(error => { scope.logger?.warn?.("request-plus: updates unavailable: " + error.message); return []; });
      return async () => { disposed = true; for (const dispose of await registration) if (typeof dispose === "function") dispose(); };
    });
  });
}
