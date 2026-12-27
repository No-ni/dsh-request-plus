import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (manifest.name !== "dsh-request-plus") throw new Error("包名不匹配");
function checkDirectory(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filename = join(directory, entry.name);
    if (entry.isDirectory()) checkDirectory(filename);
    else if (/\.[cm]?js$/.test(entry.name)) execFileSync(process.execPath, ["--check", filename], { stdio: "pipe" });
  }
}
for (const directory of ["lib", "scripts", "test"]) checkDirectory(join(root, directory));
const layer = readFileSync(join(root, "dsh.bundle.patch.yml"), "utf8");
if (/bili|compaction-basic|preset-|retryPolicy/.test(layer)) throw new Error("独立组合层不能包含旧代理或压缩接管规则");
console.log("本地构建检查通过；纯 JavaScript 源码即安装产物。");
