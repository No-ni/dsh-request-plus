import z from "@deepseek-ai/schemastery";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { IMAGE_DEFAULTS, imageConfig } from "./config.js";
import { installCompression } from "./compression.js";
import { installRequestHistory, validSessionId } from "./request-history.js";
import { installModelLimits } from "./model-limits.js";
import { installNativeCache } from "./native-cache.js";
import { installImageBudgetDefaults } from "./image-budget.js";
import { installImageOffloadBatching, installIdleImageOffload } from "./image-offload.js";
import { installUpdates } from "./updates.js";

export const name = "request-plus";
export const inject = [];
export const Config = z.object({
  allowModelLimitEditing: z.boolean().default(false).volatile(),
  imageOptimizationMode: z.union([z.const("auto"), z.const("manual")]).volatile(),
  providers: z.dict(z.object({
    enabled: z.boolean().default(false),
    minBytes: z.number().step(1).min(0).default(1024),
    encoding: z.union([z.const("auto"), z.const("gzip")]),
  })).default({}).volatile(),
  encoding: z.union([z.const("auto"), z.const("gzip")]).default("auto").volatile(),
  images: z.object(Object.fromEntries(Object.entries(IMAGE_DEFAULTS).map(([key, value]) =>
    [key, z.number().step(1).min(key === "imageIdleSteps" ? 0 : 1).default(value)]))).default(IMAGE_DEFAULTS).volatile(),
});

export function apply(ctx, config) {
  installUpdates(ctx);
  let lastConfigError;
  const readImages = () => {
    try { const value = imageConfig(config); lastConfigError = undefined; return value; }
    catch (error) {
      if (error.message !== lastConfigError) ctx.logger?.warn?.("request-plus: invalid image settings: " + error.message);
      lastConfigError = error.message;
      return undefined;
    }
  };
  ctx.inject(["settings"], scope => scope.effect(() => scope.settings.configure({ auto: true })));
  const history = installRequestHistory(ctx);
  installNativeCache(ctx);
  installModelLimits(ctx, config);
  installCompression(ctx, config, history);
  ctx.inject(["profileContext"], scope => {
    const profile = scope.get("profileContext");
    if (typeof profile?.dir !== "string") return;
    installImageBudgetDefaults(scope, { ready: Promise.resolve(true),
      configPath: () => join(profile.dir, ".request-plus", "settings"), readConfig: readImages });
  });
  installImageOffloadBatching(ctx, readImages);
  installIdleImageOffload(ctx, readImages);
  ctx.inject(["connection"], scope => scope.connection.fetch.register({ requestBody: "buffered",
    path: "/api/request-plus/version", methods: ["GET"],
    fetch: async () => {
      const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
      return Response.json({ version: manifest.version, distribution: "local" });
    },
  }));
  ctx.inject(["connection"], scope => scope.connection.fetch.register({ requestBody: "buffered",
    path: "/api/request-plus/requests", methods: ["GET"],
    fetch: async request => {
      const sessionId = new URL(request.url).searchParams.get("sessionId");
      if (!validSessionId(sessionId)) return Response.json({ error: "请指定有效的会话" }, { status: 400 });
      return Response.json(await history.snapshot(sessionId), { headers: { "cache-control": "no-store" } });
    },
  }));
}
