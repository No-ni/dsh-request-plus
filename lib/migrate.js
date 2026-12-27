import { IMAGE_DEFAULTS, validateImages } from "./config.js";

/** Explicit offline import; never reads a user profile or mutates the old plugin. */
export function migrateLegacy({ legacyImages = {}, legacySettings = {}, current = {} } = {}) {
  const images = validateImages({ ...IMAGE_DEFAULTS,
    ...Object.fromEntries(Object.keys(IMAGE_DEFAULTS).filter(key => key in legacyImages).map(key => [key, legacyImages[key]])),
    ...current.images });
  const providers = {};
  for (const source of [legacySettings.providers, current.providers]) {
    for (const [id, value] of Object.entries(source ?? {})) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const policy = {};
      if (typeof value.enabled === "boolean") policy.enabled = value.enabled;
      if (Number.isSafeInteger(value.minBytes) && value.minBytes >= 0) policy.minBytes = value.minBytes;
      if (["auto", "gzip"].includes(value.encoding)) policy.encoding = value.encoding;
      providers[id] = { ...providers[id], ...policy };
    }
  }
  const encoding = current.encoding ?? legacySettings.encoding ?? "auto";
  if (!["auto", "gzip"].includes(encoding)) throw new Error("压缩算法必须为 auto 或 gzip");
  return { encoding, providers, images };
}
