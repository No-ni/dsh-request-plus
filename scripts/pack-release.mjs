import { readFile, readdir, lstat, mkdir, writeFile } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { PUBLIC_FILES, sha256, validateRelease, unpackPackage } from "../lib/update-package.js";
import { UPDATE_SOURCE } from "../lib/updates.js";

export function tarPackage(files) {
  const blocks = [];
  for (const [path, raw] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    const content = Buffer.from(raw), name = "package/" + path;
    if (Buffer.byteLength(name) > 100) throw new Error("发布文件路径过长");
    const header = Buffer.alloc(512), octal = (number, offset, length) => header.write(number.toString(8).padStart(length - 1, "0") + "\0", offset, length, "ascii");
    header.write(name); octal(0o644, 100, 8); octal(0, 108, 8); octal(0, 116, 8);
    octal(content.length, 124, 12); octal(0, 136, 12); header.fill(32, 148, 156); header.write("0", 156);
    header.write("ustar\0", 257); header.write("00", 263);
    const sum = header.reduce((a, b) => a + b, 0); header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(header, content, Buffer.alloc((512 - content.length % 512) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}
export async function buildRelease({ root, out, repository, commit, source = UPDATE_SOURCE, publishedAt = new Date().toISOString() }) {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")), files = new Map();
  async function add(path) {
    const stat = await lstat(join(root, path));
    if (stat.isSymbolicLink()) throw new Error("发布文件不允许符号链接");
    if (stat.isDirectory()) { for (const item of (await readdir(join(root, path))).sort()) await add(path + "/" + item); }
    else if (stat.isFile()) files.set(path, await readFile(join(root, path)));
    else throw new Error("发布文件类型无效");
  }
  await add("package.json"); for (const path of PUBLIC_FILES) await add(path);
  const bytes = tarPackage(files), filename = manifest.name + "-" + manifest.version + ".tgz";
  const changelog = await readFile(join(root, "CHANGELOG.md"), "utf8");
  const section = changelog.split("## " + manifest.version)[1]?.split(/\n## /)[0];
  if (!section) throw new Error("CHANGELOG 缺少当前版本");
  const notes = section.split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2));
  const release = validateRelease({ name: manifest.name, version: manifest.version, url: new URL(filename, source).href,
    size: bytes.length, sha256: sha256(bytes), publishedAt, notes, minDshVersion: "0.3.0-rc.3", github: { repository, tag: "v" + manifest.version, commit } }, source);
  unpackPackage(bytes, release, manifest);
  await mkdir(out, { recursive: true });
  await writeFile(join(out, filename), bytes);
  await writeFile(join(out, "SHA256SUMS"), release.sha256 + "  " + filename + "\n");
  await writeFile(join(out, "latest.json"), JSON.stringify(release, null, 2) + "\n");
  return { release, filename, bytes };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url))), option = (name, fallback) => {
    const at = process.argv.indexOf(name); return at < 0 ? fallback : process.argv[at + 1];
  };
  if (execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim()) throw new Error("先提交已验证的源码，再生成可核对的发布包");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const result = await buildRelease({ root, out: resolve(option("--out", join(root, ".cache", "release"))), repository: option("--repository", "No-ni/dsh-request-plus"), commit });
  console.log(JSON.stringify({ version: result.release.version, filename: result.filename, sha256: result.release.sha256, commit }, null, 2));
}
