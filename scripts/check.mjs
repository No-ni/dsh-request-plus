import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readdirSync } from "node:fs";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
execFileSync(process.execPath, [join(root, "scripts/build.mjs")], { stdio: "inherit" });
execFileSync(process.execPath, ["--test", ...readdirSync(join(root, "test")).filter(name => name.endsWith(".test.mjs")).map(name => join(root, "test", name))], { stdio: "inherit", timeout: 60000 });
