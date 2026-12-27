import { readFileSync, writeFileSync } from "node:fs";
import { migrateLegacy } from "../lib/migrate.js";
const options = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index], value = process.argv[index + 1];
  if (!["--legacy-images", "--legacy-settings", "--current", "--out"].includes(key) || !value) throw new Error("用法：node scripts/migrate-config.mjs --legacy-images FILE --legacy-settings FILE --out NEW_FILE");
  options.set(key, value);
}
if (!options.get("--out")) throw new Error("必须显式指定 --out；不自动读取或写入用户 profile");
const read = key => options.has(key) ? JSON.parse(readFileSync(options.get(key), "utf8")) : {};
const value = migrateLegacy({ legacyImages: read("--legacy-images"), legacySettings: read("--legacy-settings"), current: read("--current") });
writeFileSync(options.get("--out"), JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log("已生成独立配置候选；没有安装或更改旧插件。");
