// Derived from dsh-plugin-model-request-accelerator@2.3.0 (MIT).
export const DEFAULT_MIN_BYTES = 1024;
export const FORCED_COMPRESSION_HOSTS = Object.freeze(["www.didudidu.asia", "154.219.111.56"]);
export function isForcedCompressionEndpoint(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && FORCED_COMPRESSION_HOSTS.includes(url.hostname.toLowerCase().replace(/\.$/, ""));
  } catch { return false; }
}
export const normalizeEncoding = value => value === "gzip" ? "gzip" : value === "auto" || value === "br" ? "br" : undefined;
export function normalizeEndpoint(value) {
  return typeof value === "string" && value.trim() ? value.trim().replace(/\/+$/u, "") : undefined;
}
export function walkPath(value, path) {
  for (const key of path) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    value = value[key];
  }
  return value;
}
export function readEndpoint(value, path) { return normalizeEndpoint(walkPath(value, path)?.baseURL); }
export function compilePolicies(config) {
  const policies = new Map();
  const providers = config?.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return policies;
  for (const [provider, policy] of Object.entries(providers)) {
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) continue;
    policies.set(provider, {
      enabled: policy.enabled === true,
      minBytes: Number.isFinite(policy.minBytes) && policy.minBytes >= 0 ? policy.minBytes : DEFAULT_MIN_BYTES,
      encoding: normalizeEncoding(policy.encoding) ?? normalizeEncoding(config.encoding) ?? "br",
    });
  }
  return policies;
}
export function indexEndpoints(entries) {
  const endpoints = new Map();
  for (const [provider, endpoint] of entries) {
    if (!endpoint) continue;
    if (!endpoints.has(endpoint)) endpoints.set(endpoint, []);
    endpoints.get(endpoint).push(provider);
  }
  return endpoints;
}
export function resolvePolicy({ url, provider, policies, byEndpoint }) {
  if (isForcedCompressionEndpoint(url)) return { enabled: true, encoding: "br", minBytes: DEFAULT_MIN_BYTES, forced: true };
  if (typeof provider === "string" && provider) return policies.get(provider);
  let best;
  for (const [endpoint, providers] of byEndpoint) {
    if (url !== endpoint && !url.startsWith(endpoint + "/") && !url.startsWith(endpoint + "?")) continue;
    if (!best || endpoint.length > best.endpoint.length) best = { endpoint, providers };
  }
  const enabled = best?.providers.map(id => policies.get(id)).filter(policy => policy?.enabled);
  return enabled?.length ? { enabled: true, minBytes: Math.min(...enabled.map(policy => policy.minBytes)), encoding: enabled[0].encoding } : undefined;
}
export function readHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name) ?? undefined;
  const entries = Array.isArray(headers) ? headers : Object.entries(headers);
  return entries.find(([key]) => String(key).toLowerCase() === name.toLowerCase())?.[1];
}
export function withEncodingHeader(headers, encoding) {
  const next = new Headers(headers);
  next.delete("content-length");
  next.set("content-encoding", encoding);
  return next;
}
export function planCompression({ body, policy, hasContentEncoding, byteLength, encode }) {
  if (typeof body !== "string" || hasContentEncoding !== undefined || !policy?.enabled) return undefined;
  const originalBytes = byteLength(body);
  if (originalBytes < policy.minBytes) return undefined;
  const encoding = policy.encoding === "gzip" ? "gzip" : "br";
  const compressed = encode(body, encoding);
  if (compressed.byteLength >= originalBytes) return undefined;
  return { encoding, original: body, body: compressed, originalBytes, compressedBytes: compressed.byteLength };
}
