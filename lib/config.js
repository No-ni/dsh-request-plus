export const IMAGE_DEFAULTS = Object.freeze({
  requestImageMaxBytes: 204800,
  requestImagePixelBudget: 1440000,
  maxRequestImageBytes: 3670016,
  maxRequestImages: 15,
  imageOffloadCountQuantum: 14,
  imageIdleSteps: 8,
});

export function plainConfig(value) {
  if (value === null || typeof value !== "object") return value;
  const live = Object.getOwnPropertySymbols(value).some(key => String(key).includes("cosmokit.volatile"));
  if (live && typeof value.get === "function") return plainConfig(value.get());
  if (Array.isArray(value)) return value.map(plainConfig);
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, plainConfig(field)]));
}

export function validateImages(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("图片设置必须是对象");
  for (const key of Object.keys(IMAGE_DEFAULTS)) {
    if (!Number.isSafeInteger(value[key]) || value[key] < (key === "imageIdleSteps" ? 0 : 1)) {
      throw new Error(key === "imageIdleSteps" ? "退役步数必须是非负整数" : "图片预算必须是正整数");
    }
  }
  if (value.imageOffloadCountQuantum > value.maxRequestImages) throw new Error("每批退役数量不能超过图片数量上限");
  if (value.requestImageMaxBytes > value.maxRequestImageBytes) throw new Error("单图大小目标不能超过单请求图片总大小");
  if (value.maxRequestImages > Math.floor(value.maxRequestImageBytes / 4)) throw new Error("图片总预算必须为每张图片至少保留 4 bytes 的 Base64 额度");
  return Object.fromEntries(Object.keys(IMAGE_DEFAULTS).map(key => [key, value[key]]));
}

export function imageOptimizationMode(config) {
  const value = plainConfig(config);
  if (value?.imageOptimizationMode === "auto" || value?.imageOptimizationMode === "manual") return value.imageOptimizationMode;
  // Existing custom values are explicit choices, including installations before modes existed.
  return Object.entries(IMAGE_DEFAULTS).some(([key, fallback]) =>
    value?.images?.[key] !== undefined && value.images[key] !== fallback) ? "manual" : "auto";
}

export function imageConfig(config) {
  const value = plainConfig(config);
  return validateImages(imageOptimizationMode(value) === "auto" ? { ...IMAGE_DEFAULTS }
    : { ...IMAGE_DEFAULTS, ...value?.images });
}
