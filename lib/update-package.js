import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { readFile, writeFile, mkdir, rename, rm, realpath, lstat, access } from "node:fs/promises";
import { join, dirname, resolve, relative, isAbsolute, posix } from "node:path";
import * as nativePaths from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFileAtomic } from "./vendor/dsh-atomic-write.js";

const exec = promisify(execFile);

export const PACKAGE_NAME = "dsh-request-plus";
export const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
export const PUBLIC_FILES = ["lib", "dsh.bundle.patch.yml", "CHANGELOG.md", "LICENSE"];
export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export function versionParts(value) {
  if (typeof value !== "string" || value.length > 100) throw new Error("版本号无效");
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(value);
  if (!match) throw new Error("版本号无效");
  const numbers = match.slice(1, 4).map(Number), pre = match[4]?.split(".") ?? [];
  if (numbers.some(number => !Number.isSafeInteger(number)) || pre.some(part => /^\d+$/.test(part) && (part.length > 1 && part[0] === "0" || !Number.isSafeInteger(Number(part))))) throw new Error("版本号无效");
  return { numbers, pre };
}
export function compareVersions(left, right) {
  const a = versionParts(left), b = versionParts(right);
  for (let i = 0; i < 3; i++) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] > b.numbers[i] ? 1 : -1;
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    if (a.pre[i] === b.pre[i]) continue;
    if (a.pre[i] === undefined || b.pre[i] === undefined) return a.pre[i] === undefined ? -1 : 1;
    const an = /^\d+$/.test(a.pre[i]), bn = /^\d+$/.test(b.pre[i]);
    if (an !== bn) return an ? -1 : 1;
    return an ? Number(a.pre[i]) > Number(b.pre[i]) ? 1 : -1 : a.pre[i] > b.pre[i] ? 1 : -1;
  }
  return 0;
}
export function validateRelease(value, sourceUrl) {
  if (!value || value.name !== PACKAGE_NAME) throw new Error("更新清单的插件名称不匹配");
  versionParts(value.version);
  if (typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)) throw new Error("更新清单缺少有效的 SHA-256");
  const source = new URL(sourceUrl), url = new URL(value.url, source);
  if (source.protocol !== "https:" || url.protocol !== "https:" || url.origin !== source.origin || url.username || url.password || url.hash || url.search || !url.pathname.endsWith(".tgz")) throw new Error("安装包必须来自配置的 HTTPS 更新源");
  const size = value.size;
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_PACKAGE_BYTES) throw new Error("安装包大小超出限制");
  if (!Array.isArray(value.notes) || value.notes.length > 30 || value.notes.some(note => typeof note !== "string" || !note.trim() || note.length > 1000)) throw new Error("更新说明无效");
  if (typeof value.publishedAt !== "string" || value.publishedAt.length > 40 || !Number.isFinite(Date.parse(value.publishedAt))) throw new Error("发布日期无效");
  if (value.minDshVersion !== undefined) versionParts(value.minDshVersion);
  let github;
  if (value.github !== undefined) {
    const { repository, tag, commit } = value.github;
    if (typeof repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || repository.includes("..") || typeof tag !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(tag) || typeof commit !== "string" || !/^[a-f0-9]{40}$/.test(commit)) throw new Error("GitHub 源码标识无效");
    github = { repository, tag, commit, url: `https://github.com/${repository}/releases/tag/${encodeURIComponent(tag)}`, sourceUrl: `https://github.com/${repository}/tree/${commit}` };
  }
  return { name: PACKAGE_NAME, version: value.version, sha256: value.sha256, url: url.href, size,
    publishedAt: value.publishedAt, notes: [...value.notes], ...(value.minDshVersion ? { minDshVersion: value.minDshVersion } : {}), ...(github ? { github } : {}) };
}

function tarText(header, start, size) { return header.subarray(start, start + size).toString("utf8").split("\0", 1)[0]; }
function tarNumber(header, start, size) {
  const value = tarText(header, start, size).trim();
  if (value && !/^[0-7]+$/.test(value)) throw new Error("安装包 TAR 数值无效");
  return parseInt(value || "0", 8);
}
export function unpackPackage(bytes, release, currentManifest) {
  if (bytes.length !== release.size || sha256(bytes) !== release.sha256) throw new Error("安装包 SHA-256 或大小校验失败");
  let tar;
  try { tar = gunzipSync(bytes, { maxOutputLength: 32 * 1024 * 1024 }); } catch { throw new Error("安装包无法解压或超过限制"); }
  const files = new Map(); let count = 0, ended = false;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512); offset += 512;
    if (header.every(byte => byte === 0)) { if (tar.subarray(offset).some(byte => byte !== 0)) throw new Error("安装包包含异常尾部数据"); ended = true; break; }
    if (++count > 256) throw new Error("安装包文件数量超过限制");
    let checksum = 0; for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : header[i];
    if (checksum !== tarNumber(header, 148, 8)) throw new Error("安装包 TAR 校验失败");
    const prefix = tarText(header, 345, 155), name = (prefix ? prefix + "/" : "") + tarText(header, 0, 100);
    const size = tarNumber(header, 124, 12), type = tarText(header, 156, 1);
    if (!name.startsWith("package/") || name.includes("\\") || name.includes(":") || name.split("/").some(part => part === "." || part === ".." || part.startsWith("."))) throw new Error("安装包包含不安全路径");
    const path = name.slice(8).replace(/\/$/, "");
    if (type !== "" && type !== "0" && type !== "5") throw new Error("安装包不允许链接或特殊文件");
    if (size > 4 * 1024 * 1024 || offset + size > tar.length) throw new Error("安装包文件不完整或超过限制");
    if (type !== "5") {
      if (!path || !(path === "package.json" || PUBLIC_FILES.some(item => path === item || item === "lib" && path.startsWith("lib/")))) throw new Error("安装包包含非发布文件");
      if (files.has(path)) throw new Error("安装包包含重复文件");
      files.set(path, Buffer.from(tar.subarray(offset, offset + size)));
    } else if (size !== 0) throw new Error("安装包目录数据无效");
    offset += Math.ceil(size / 512) * 512;
  }
  if (!ended) throw new Error("安装包缺少完整结束标记");
  for (const path of ["package.json", "lib/index.js", "lib/client.js", "dsh.bundle.patch.yml", "LICENSE"]) if (!files.has(path)) throw new Error("安装包缺少必要文件：" + path);
  let manifest;
  try { manifest = JSON.parse(files.get("package.json").toString()); } catch { throw new Error("安装包清单无法读取"); }
  if (manifest.name !== PACKAGE_NAME || manifest.version !== release.version || manifest.type !== "module" || manifest.main !== "lib/index.js" || manifest.exports?.["./client"] !== "./lib/client.js" || manifest.dsh?.bundle?.patch !== "./dsh.bundle.patch.yml" || manifest.dsh?.client?.platform !== "web") throw new Error("安装包身份或入口不匹配");
  if (manifest.scripts && Object.keys(manifest.scripts).some(key => /^(preinstall|install|postinstall|prepare|prepublish)/.test(key))) throw new Error("安装包不允许安装脚本");
  for (const key of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    const ordered = obj => JSON.stringify(Object.entries(obj ?? {}).sort(([a], [b]) => a.localeCompare(b)));
    if (ordered(manifest[key]) !== ordered(currentManifest[key])) throw new Error("此更新改变了依赖，请通过宿主插件管理器安装");
  }
  for (const [path, content] of files) if (/\.[cm]?js$/.test(path)) {
    const source = content.toString();
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["'](\.[^"']+)["']/g)) {
      const dependency = posix.relative("/package", posix.resolve("/package", posix.dirname(path), match[1]));
      if (dependency.startsWith("..") || !files.has(dependency)) throw new Error("安装包缺少本地模块：" + dependency);
    }
  }
  return { files, manifest };
}

export async function validateInstallation(profileDir, packageRoot, operations = { readFile, realpath, lstat }) {
  const profile = await operations.realpath(profileDir), target = await operations.realpath(packageRoot), expected = join(profile, "plugins", PACKAGE_NAME);
  if (target !== expected || !(await operations.lstat(packageRoot)).isDirectory() || (await operations.lstat(packageRoot)).isSymbolicLink()) throw new Error("只支持当前 profile 内的独立安装副本");
  const link = join(profile, "node_modules", PACKAGE_NAME);
  if (!(await operations.lstat(link)).isSymbolicLink() || await operations.realpath(link) !== expected) throw new Error("宿主插件链接与安装副本不一致");
  const document = JSON.parse(await operations.readFile(join(profile, "package.json"), "utf8"));
  const spec = document.dependencies?.[PACKAGE_NAME];
  if (typeof spec !== "string" || !spec.startsWith("link:") || await operations.realpath(resolve(profile, spec.slice(5))) !== expected) throw new Error("宿主未登记此插件的本地安装副本");
  return { profile, target };
}

export async function installPackage({ profileDir, packageRoot, bytes, release, currentManifest, onPhase = () => {}, beforeCommit, fs = {} }) {
  const operations = { readFile, writeFile, mkdir, rename, rm, realpath, lstat, access, ...fs };
  const { files } = unpackPackage(bytes, release, currentManifest);
  const { profile, target } = await validateInstallation(profileDir, packageRoot, operations);
  const store = join(profile, ".request-plus", "updates"), id = randomUUID(), stage = join(dirname(target), ".request-plus-stage-" + id), backup = join(store, "backups", currentManifest.version + "-" + id);
  await operations.mkdir(join(store, "backups"), { recursive: true, mode: 0o700 });
  const journal = join(store, "install.json");
  const writeJournal = state => (fs.writeFileAtomic ?? writeFileAtomic)(journal,
    JSON.stringify({ from: currentManifest.version, to: release.version, sha256: release.sha256, target, backup, stage, state }) + "\n",
    { mode: 0o600, dirMode: 0o700 });
  let moved = false, committed = false;
  try {
    onPhase("preparing");
    await operations.mkdir(stage, { mode: 0o700 });
    for (const [path, content] of files) {
      const destination = resolve(stage, path), within = relative(stage, destination);
      if (within.startsWith("..") || isAbsolute(within)) throw new Error("安装路径越界");
      await operations.mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await operations.writeFile(destination, content, { mode: 0o644, flag: "wx" });
    }
    for (const path of files.keys()) if (/\.[cm]?js$/.test(path)) {
      try { await exec(process.execPath, ["--check", join(stage, path)], { timeout: 10000, maxBuffer: 64 * 1024 }); }
      catch { throw new Error("安装包 JavaScript 语法检查失败"); }
    }
    const disk = JSON.parse(await operations.readFile(join(target, "package.json"), "utf8"));
    if (disk.version !== currentManifest.version) throw new Error("安装版本已变化，请重新检查更新");
    await writeJournal("prepared");
    await beforeCommit?.();
    if (JSON.parse(await operations.readFile(join(target, "package.json"), "utf8")).version !== currentManifest.version) throw new Error("安装版本已变化，请重新检查更新");
    onPhase("installing");
    await operations.rename(target, backup); moved = true;
    await operations.rename(stage, target); committed = true;
    try { await writeJournal("installed"); } catch { /* The verified package and its backup are already in place. */ }
    return { version: release.version, restartRequired: true, backup: { from: currentManifest.version, to: release.version } };
  } catch (error) {
    if (moved && !committed) {
      onPhase("restoring");
      try { await operations.rename(backup, target); }
      catch { throw new Error("更新未完成且自动恢复失败；保留的旧版备份需手动恢复"); }
      await writeJournal("restored").catch(() => {});
    }
    throw error;
  } finally { await operations.rm(stage, { recursive: true, force: true }).catch(() => {}); }
}

export async function recoverInstallation(profileDir, { fs = {}, paths = nativePaths } = {}) {
  const operations = { readFile, realpath, access, rename, rm, ...fs };
  const profile = await operations.realpath(profileDir), store = paths.join(profile, ".request-plus", "updates");
  let record;
  try { record = JSON.parse(await operations.readFile(paths.join(store, "install.json"), "utf8")); } catch (error) { if (error.code === "ENOENT") return; throw new Error("更新恢复记录无法读取"); }
  const expected = paths.join(profile, "plugins", PACKAGE_NAME);
  if (!record || record.target !== expected || typeof record.backup !== "string" || paths.dirname(paths.resolve(record.backup)) !== paths.join(store, "backups") ||
      typeof record.stage !== "string" || paths.dirname(paths.resolve(record.stage)) !== paths.dirname(expected) ||
      !paths.basename(record.stage).startsWith(".request-plus-stage-")) throw new Error("更新恢复记录路径无效");
  if (record.state !== "prepared") return;
  try { await operations.access(expected); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await operations.rename(record.backup, expected);
  }
  await operations.rm(record.stage, { recursive: true, force: true });
}
