import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const CATALOGS = Symbol.for("dsh-request-plus.model-catalog.v1");
const loaders = new WeakMap();

function catalogEntry() {
  const host = import.meta.resolve("@deepseek-ai/dsh-llm-pi-ai");
  const manifest = findPackageJSON("@earendil-works/pi-ai/providers/all", host);
  if (!manifest) throw new Error("PI model catalog package is unavailable");
  const metadata = JSON.parse(readFileSync(manifest, "utf8"));
  const exported = metadata.exports?.["./providers/all"] ?? metadata.exports?.["./providers/*"];
  const choose = value => typeof value === "string" ? value : value && typeof value === "object"
    ? choose(value.node ?? value.import ?? value.default) : undefined;
  const entry = choose(exported);
  if (!entry?.startsWith("./")) throw new Error("PI model catalog export is unavailable");
  return pathToFileURL(join(dirname(manifest), entry.replaceAll("*", "all"))).href;
}
function catalogReader({ getBuiltinModels }) {
  if (typeof getBuiltinModels !== "function") throw new Error("PI model catalog reader is unavailable");
  return provider => getBuiltinModels(provider);
}

/** Share the exact installed public PI catalog across features and HMR generations. */
export async function loadModelCatalog() {
  const url = catalogEntry();
  const cache = globalThis[CATALOGS] ??= new Map();
  let pending = cache.get(url);
  if (!pending) {
    pending = import(url).then(catalogReader);
    cache.set(url, pending);
    void pending.catch(() => { if (cache.get(url) === pending) cache.delete(url); });
  }
  return pending;
}

/** A failed load is retryable; an unavailable provider is never an empty catalog. */
export function createCatalogReader(loader = loadModelCatalog, warn = () => {}) {
  let read;
  return {
    async load() {
      if (read) return true;
      let pending = loaders.get(loader);
      if (!pending) {
        pending = Promise.resolve().then(loader).then(value => {
          if (typeof value !== "function") throw new Error("PI model catalog reader is unavailable");
          return value;
        });
        loaders.set(loader, pending);
        void pending.catch(() => { if (loaders.get(loader) === pending) loaders.delete(loader); });
      }
      try { read = await pending; return true; }
      catch (error) { warn(error); return false; }
    },
    models(provider) {
      if (!read) return { available: false, models: [] };
      try {
        const models = read(provider);
        if (!Array.isArray(models) || models.some(model => !model || typeof model.id !== "string")) throw new Error("PI model catalog is invalid for " + provider);
        return { available: true, models };
      } catch (error) { warn(error); return { available: false, models: [] }; }
    },
  };
}
