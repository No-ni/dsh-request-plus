const record = value => value !== null && typeof value === "object" && !Array.isArray(value) && !Object.hasOwn(value, "__jsExpr");
const at = (value, path) => path.reduce((node, key) => node?.[key], value);
const IMAGE_FIELDS = ["requestImageMaxBytes", "requestImagePixelBudget", "maxRequestImageBytes", "requestImageBudgetCount"];

/** Resolve PI dict identity from the loaded runtime, including a custom namespace. */
export function piDictEntry(row, route, entry) {
  const runtime = entry?.fiber?.runtime;
  return row?.ns === route?.settingsNs && Array.isArray(route?.settingsPath) && route.settingsPath.length === 2 &&
    route.settingsPath[0] === "providers" && typeof route.provider === "string" && route.settingsPath[1] === route.provider &&
    (route.settingsNs === "llm-pi-ai" || entry?.options?.id === row.ns && runtime?.name === "llm-pi-ai" &&
      runtime.Config?.dict?.providers?.type === "dict" && runtime.Config.dict.providers.meta?.volatile === true);
}

/** Independent PI rows require the provider and the loaded volatile image schema. */
export function piProviderEntry(row, route, entry) {
  const runtime = entry?.fiber?.runtime, fields = runtime?.Config?.dict;
  return row?.ns === route?.settingsNs && Array.isArray(route?.settingsPath) && route.settingsPath.length === 0 &&
    entry?.options?.id === row.ns && runtime?.name === "llm-pi-ai-provider" && fields?.provider?.type === "string" &&
    fields.provider.meta?.required === true && IMAGE_FIELDS.every(key => fields[key]?.type === "number" && fields[key].meta?.volatile === true) &&
    record(entry.options.config) && typeof route.provider === "string" && entry.options.config.provider === route.provider;
}

/** Authored PI profiles, with schema-proved independent rows and expression guards. */
export function modelProfile(row, route, entry) {
  if (!record(row) || !record(route) || row.ns !== route.settingsNs || !Array.isArray(route.settingsPath)) return;
  if (piDictEntry(row, route, entry)) {
    const user = at(row.user, route.settingsPath), authored = at(entry?.options?.config, route.settingsPath) ?? user;
    const value = at(row.value, route.settingsPath);
    if (record(authored) && record(value)) return { authored, value, user: record(user) ? user : {} };
  } else if (piProviderEntry(row, route, entry) && record(row.value)) {
    return { authored: entry.options.config, value: row.value, user: record(row.user) ? row.user : {} };
  }
}
