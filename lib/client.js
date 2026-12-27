// Standalone client. Settings controller/style derived from the accelerator (MIT).
window.__ModuleLoader__.load({ id: "dsh-request-plus", factory: require => {
  const React = require("react"), h = React.createElement;
  const { Modal } = require("@deepseek-ai/dsh-client-ui-primitives/client");
  const seenPrompts = globalThis[Symbol.for("dsh-request-plus.prompt-seen")] ??= new Set();
  const acknowledgedOffers = globalThis[Symbol.for("dsh-request-plus.offer-acknowledged")] ??= new Set();
  const completedPrompts = globalThis[Symbol.for("dsh-request-plus.completed-seen")] ??= new Set();
  const NS = "request-plus";
  const FORCED_COMPRESSION_HOSTS = ["www.didudidu.asia", "154.219.111.56"];
  function isForcedCompressionEndpoint(value) {
    try {
      const url = new URL(value);
      return /^https?:$/.test(url.protocol) && FORCED_COMPRESSION_HOSTS.includes(url.hostname.toLowerCase().replace(/\.$/, ""));
    } catch { return false; }
  }
  const DEFAULTS = { requestImageMaxBytes: 204800, requestImagePixelBudget: 1440000,
    maxRequestImageBytes: 3670016, maxRequestImages: 15, imageOffloadCountQuantum: 14, imageIdleSteps: 8 };
  function imageOptimizationMode(value) {
    if (value?.imageOptimizationMode === "auto" || value?.imageOptimizationMode === "manual") return value.imageOptimizationMode;
    return Object.entries(DEFAULTS).some(([key, fallback]) =>
      value?.images?.[key] !== undefined && value.images[key] !== fallback) ? "manual" : "auto";
  }
  const FIELDS = [
    ["requestImageMaxBytes", "单图体积上限", "KiB", 1024],
    ["requestImagePixelBudget", "单图像素预算", "像素", 1],
    ["maxRequestImageBytes", "单请求图片总大小", "KiB", 1024],
    ["maxRequestImages", "单请求图片数量上限", "张", 1],
    ["imageOffloadCountQuantum", "超限时每批退役数量", "张", 1],
    ["imageIdleSteps", "连续无图片读取的退役步数", "步", 1],
  ];
  const HELP = {
    requestImageMaxBytes: "实际额度还受图片总预算与数量分摊限制。",
    requestImagePixelBudget: "超出预算时，由 DSH 缩小图片。",
    maxRequestImageBytes: "一次请求中所有图片共用的体积预算。",
    maxRequestImages: "同时决定 PI 路由的图片预算分摊数量。",
    imageOffloadCountQuantum: "超限时优先退役最旧图片，不足一批时全部退役。",
    imageIdleSteps: "连续无新图片读取达到此步数后全部退役；0 表示关闭。",
  };
  const CSS = `
    .request-plus-settings {
      --rp-text: var(--dsw-alias-label-primary, #20232a);
      --rp-muted: var(--dsw-alias-label-secondary, #68707d);
      --rp-border: var(--dsw-alias-border-l2, #e2e5eb);
      --rp-surface: var(--dsw-alias-bg-layer-1, #fff);
      --rp-soft: var(--dsw-alias-interactive-bg-hover, #f4f6f9);
      --rp-accent: var(--dsw-alias-button-primary-fill, #4b6bfb);
      --rp-on-accent: var(--dsw-alias-label-primary-foreground, #fff);
      --rp-error: var(--dsw-alias-state-error-primary, #c73737);
      container-type: inline-size; width: 100%; max-width: 800px; min-width: 0;
      display: flex; flex-direction: column; gap: 16px;
      color: var(--rp-text); font-size: 13px; line-height: 1.5;
    }
    .request-plus-settings, .request-plus-settings * { box-sizing: border-box; }
    .request-plus-settings h2, .request-plus-settings h3, .request-plus-settings h4,
    .request-plus-settings p { margin: 0; }
    .request-plus-settings .rp-header { display: flex; flex-direction: column; gap: 4px; padding: 2px 0 4px; }
    .request-plus-settings h2 { font-size: 20px; line-height: 1.4; font-weight: 650; }
    .request-plus-settings h3 { font-size: 15px; font-weight: 600; }
    .request-plus-settings h4 { font-size: 12px; font-weight: 600; color: var(--rp-muted); }
    .request-plus-settings .rp-muted { font-size: 12px; line-height: 1.65; color: var(--rp-muted); overflow-wrap: anywhere; }
    .request-plus-settings .rp-card { display: flex; flex-direction: column; gap: 16px; padding: 20px;
      border: 1px solid var(--rp-border); border-radius: 14px; background: var(--rp-surface); min-width: 0; }
    .request-plus-settings .rp-section-heading { display: flex; flex-direction: column; gap: 5px; }
    .request-plus-settings .rp-heading-line { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .request-plus-settings .rp-badge { display: inline-flex; align-items: center; justify-content: center;
      padding: 3px 8px; border-radius: 6px; background: var(--rp-soft); color: var(--rp-muted);
      font-size: 11px; font-weight: 500; white-space: nowrap; }
    .request-plus-settings .rp-routes { min-width: 0; }
    .request-plus-settings .rp-route { display: grid; grid-template-columns: minmax(0, 1fr) 146px 92px;
      align-items: center; column-gap: 16px; padding: 12px 0; border-top: 1px solid var(--rp-border); }
    .request-plus-settings .rp-route:first-child { border-top: 0; }
    .request-plus-settings .rp-route-head { padding: 0 0 8px; color: var(--rp-muted); font-size: 11px; }
    .request-plus-settings .rp-route-name { min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
    .request-plus-settings .rp-route-endpoint { margin-top: 3px; font-weight: 400; }
    .request-plus-settings .rp-route-state { display: flex; align-items: center; justify-content: center; }
    .request-plus-settings .rp-algorithm { display: flex; align-items: center; justify-content: center;
      min-height: 36px; border-radius: 8px; background: var(--rp-soft); font-size: 12px; color: var(--rp-muted); }
    .request-plus-settings .rp-select { width: 100%; height: 36px; min-width: 0; margin: 0;
      border: 1px solid var(--rp-border); border-radius: 8px; padding: 0 8px;
      background: var(--rp-surface); color: var(--rp-text); font: inherit; font-size: 12px; cursor: pointer; }
    .request-plus-settings .rp-select:focus-visible, .request-plus-settings .rp-button:focus-visible {
      outline: 2px solid var(--rp-accent); outline-offset: 3px; }
    .request-plus-settings .rp-switch { display: inline-block; position: relative; width: 38px; height: 22px;
      flex: 0 0 38px; cursor: pointer; vertical-align: middle; }
    .request-plus-settings .rp-switch input { position: absolute; inset: 0; z-index: 1; display: block;
      opacity: 0; width: 100%; height: 100%; margin: 0; padding: 0; cursor: inherit; }
    .request-plus-settings .rp-switch-track { display: block; width: 100%; height: 100%; border-radius: 20px;
      background: var(--rp-border); transition: background .15s; pointer-events: none; }
    .request-plus-settings .rp-switch-track::after { content: ""; position: absolute; top: 3px; left: 3px;
      width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px #0002;
      transition: transform .15s; }
    .request-plus-settings .rp-switch input:checked + .rp-switch-track { background: var(--rp-accent); }
    .request-plus-settings .rp-switch input:checked + .rp-switch-track::after { transform: translateX(16px); }
    .request-plus-settings .rp-switch input:focus-visible + .rp-switch-track { outline: 2px solid var(--rp-accent); outline-offset: 3px; }
    .request-plus-settings .rp-switch:has(input:disabled) { opacity: .5; cursor: not-allowed; }
    .request-plus-settings .rp-limits { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px; padding: 14px 16px; border-radius: 10px; background: var(--rp-soft); }
    .request-plus-settings .rp-limit { display: flex; flex-direction: column; gap: 2px; }
    .request-plus-settings .rp-limit-value { font-size: 22px; line-height: 1.4; font-weight: 600; font-variant-numeric: tabular-nums; }
    .request-plus-settings .rp-limit-value small { font-size: 11px; font-weight: 400; color: var(--rp-muted); margin-left: 5px; }
    .request-plus-settings .rp-toggle-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 16px; }
    .request-plus-settings .rp-toggle-label { display: block; font-weight: 500; margin-bottom: 4px; }
    .request-plus-settings .rp-fold { display: flex; align-items: center; justify-content: space-between; gap: 12px;
      width: 100%; padding: 0; margin: 0; border: 0; background: transparent; color: var(--rp-text); text-align: left;
      font: inherit; font-size: 15px; font-weight: 600; cursor: pointer; }
    .request-plus-settings .rp-fold:focus-visible { outline: 2px solid var(--rp-accent); outline-offset: 5px; border-radius: 4px; }
    .request-plus-settings .rp-fold-right { display: flex; align-items: center; gap: 12px; }
    .request-plus-settings .rp-chevron { width: 17px; height: 17px; flex: 0 0 17px; color: var(--rp-muted); transition: transform .15s; }
    .request-plus-settings .rp-fold[aria-expanded="true"] .rp-chevron { transform: rotate(180deg); }
    .request-plus-settings .rp-optimized { color: var(--dsw-alias-state-success-primary, #26764f);
      background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #26764f) 9%, var(--rp-surface)); }
    .request-plus-settings .rp-optimization-panel { display: flex; flex-direction: column; gap: 16px;
      border-top: 1px solid var(--rp-border); padding-top: 16px; }
    .request-plus-settings .rp-optimization-note { padding: 12px 14px; border-radius: 9px; background: var(--rp-soft); }
    .request-plus-settings .rp-image-group { display: flex; flex-direction: column; gap: 2px; }
    .request-plus-settings .rp-image-group h4 { margin-bottom: 4px; }
    .request-plus-settings .rp-field { display: grid; grid-template-columns: minmax(0, 1fr) 168px;
      align-items: center; gap: 8px 24px; padding: 12px 0; border-bottom: 1px solid var(--rp-border); }
    .request-plus-settings .rp-field:last-child { border-bottom: 0; }
    .request-plus-settings .rp-field-label { display: block; font-weight: 500; margin-bottom: 3px; }
    .request-plus-settings .rp-field-control { display: grid; grid-template-columns: minmax(0, 1fr) 42px; align-items: center;
      height: 36px; border: 1px solid var(--rp-border); border-radius: 8px; overflow: hidden; background: var(--rp-surface); }
    .request-plus-settings .rp-field-control:focus-within { border-color: var(--rp-accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--rp-accent) 15%, transparent); }
    .request-plus-settings .rp-field-control:has(input[aria-invalid="true"]) { border-color: var(--rp-error); }
    .request-plus-settings .rp-field-control input { width: 100%; min-width: 0; height: 100%; min-height: 0; margin: 0;
      padding: 0 10px; border: 0; border-radius: 0; outline: 0; box-shadow: none; background: transparent;
      color: var(--rp-text); font: inherit; font-variant-numeric: tabular-nums; }
    .request-plus-settings .rp-field-unit { text-align: center; border-left: 1px solid var(--rp-border); color: var(--rp-muted); font-size: 11px; }
    .request-plus-settings .rp-error { color: var(--rp-error); font-size: 12px; }
    .request-plus-settings .rp-field-error { grid-column: 1 / -1; }
    .request-plus-settings .rp-message { padding: 10px 12px; border-radius: 8px; background: var(--rp-soft); }
    .request-plus-settings .rp-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
      padding-top: 14px; border-top: 1px solid var(--rp-border); }
    .request-plus-settings .rp-button { height: 34px; margin: 0; padding: 0 13px; border: 1px solid var(--rp-border);
      border-radius: 8px; background: var(--rp-surface); color: var(--rp-text); font: inherit; font-size: 12px; cursor: pointer; }
    .request-plus-settings .rp-button:hover:not(:disabled) { background: var(--rp-soft); }
    .request-plus-settings .rp-button-primary { border-color: var(--rp-accent); background: var(--rp-accent); color: var(--rp-on-accent); }
    .request-plus-settings .rp-button-primary:hover:not(:disabled) { background: var(--rp-accent); filter: brightness(.95); }
    .request-plus-settings button:disabled, .request-plus-settings select:disabled { opacity: .5; cursor: not-allowed; }
    .request-plus-settings .rp-field-control:has(input:disabled) { opacity: .6; }
    .request-plus-settings .rp-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 0 2px 8px; font-size: 12px; color: var(--rp-muted); }
    @container (max-width: 520px) {
      .request-plus-settings .rp-card { padding: 16px; }
      .request-plus-settings .rp-route { grid-template-columns: minmax(0, 1fr) 92px; gap: 10px 12px; }
      .request-plus-settings .rp-route-head { display: none; }
      .request-plus-settings .rp-route-name { grid-column: 1 / -1; }
      .request-plus-settings .rp-algorithm, .request-plus-settings .rp-select { max-width: 180px; }
      .request-plus-settings .rp-field { grid-template-columns: minmax(0, 1fr) 150px; column-gap: 16px; }
    }
    @container (max-width: 360px) {
      .request-plus-settings .rp-fold { flex-wrap: wrap; gap: 8px; }
      .request-plus-settings .rp-field { grid-template-columns: minmax(0, 1fr); }
      .request-plus-settings .rp-field-control { width: 100%; }
      .request-plus-settings .rp-footer { align-items: flex-start; flex-direction: column; gap: 4px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .request-plus-settings .rp-switch-track, .request-plus-settings .rp-switch-track::after,
      .request-plus-settings .rp-chevron { transition: none; }
    }
  `;
  function imageDraft(values) {
    return Object.fromEntries(FIELDS.map(([key, , , factor]) => [key, String(values[key] / factor)]));
  }
  function parseImages(draft) {
    const images = {}, errors = {};
    for (const [key, , , factor] of FIELDS) {
      const raw = String(draft[key] ?? "").trim();
      const valid = factor === 1 ? /^[0-9]+$/.test(raw) : /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/.test(raw);
      const number = valid ? Number(raw) * factor : NaN;
      if (!Number.isSafeInteger(number) || number < (key === "imageIdleSteps" ? 0 : 1)) {
        errors[key] = key === "imageIdleSteps" ? "请输入非负整数，0 表示关闭"
          : factor === 1 ? "请输入正整数" : "请输入正数，换算后的字节数须为整数";
      } else images[key] = number;
    }
    if (images.imageOffloadCountQuantum > images.maxRequestImages) errors.imageOffloadCountQuantum = "每批退役数量不能超过图片数量上限";
    if (images.requestImageMaxBytes > images.maxRequestImageBytes) errors.maxRequestImageBytes = "总大小不能小于单图体积上限";
    if (images.maxRequestImages > Math.floor(images.maxRequestImageBytes / 4)) errors.maxRequestImages = "图片总预算必须为每张图片至少保留 4 bytes 的 Base64 额度";
    return { images, errors };
  }
  function createController(ctx) {
    const updates = createUpdateController();
    async function read() {
      const answers = await Promise.all([ctx.remote.settings.describe(), ctx.remote.llm.listProviders(), ctx.remote.llm.listConfigurableProviders()]);
      for (const answer of answers) if (!answer.ok) throw new Error(answer.error.message);
      const [document, providers, directory] = answers.map(answer => answer.value);
      const rows = document.namespaces ?? [];
      const matches = rows.filter(row => typeof row.ns === "string" && row.ns.split(/[:/]/).includes(NS));
      if (matches.length !== 1) throw new Error("请求增强的设置尚未就绪或存在重复条目");
      const own = matches[0], value = own.value ?? {};
      const routes = providers.map(provider => {
        const route = directory.find(candidate => candidate.provider === provider.id);
        let profile = rows.find(row => row.ns === route?.settingsNs)?.value;
        for (const segment of route?.settingsPath ?? []) profile = profile?.[segment];
        const policy = value.providers?.[provider.id];
        const forced = isForcedCompressionEndpoint(profile?.baseURL);
        return { id: provider.id, name: provider.name, endpoint: profile?.baseURL,
          forced, enabled: forced || policy?.enabled === true, encoding: forced ? "br" : policy?.encoding ?? value.encoding ?? "auto" };
      });
      return { ns: own.ns, revision: own.revision, writable: document.writable !== false && own.writable !== false,
        allowModelLimitEditing: value.allowModelLimitEditing === true,
        imageOptimizationMode: imageOptimizationMode(value),
        images: { ...DEFAULTS, ...value.images }, routes: routes.filter(route => !route.forced).concat(routes.filter(route => route.forced)) };
    }
    async function write(snapshot, ops) {
      const answer = await ctx.remote.settings.mutate(snapshot.ns, ops, snapshot.revision);
      if (!answer.ok) throw new Error(answer.error.message);
    }
    async function loadRequests(sessionId, signal) {
      const answer = await fetch("/api/request-plus/requests?sessionId=" + encodeURIComponent(sessionId), {
        signal, cache: "no-store", headers: { accept: "application/json" },
      });
      if (!answer.ok) throw new Error("请求记录读取失败（HTTP " + answer.status + "）");
      const payload = await answer.json();
      if (!payload || !Array.isArray(payload.rows)) throw new Error("请求记录格式无效");
      return payload;
    }
    return { read, write, loadRequests, updates };
  }
  function SettingsPage({ ctl }) {
    const [snapshot, setSnapshot] = React.useState(null);
    const [draft, setDraft] = React.useState(() => imageDraft(DEFAULTS));
    const [dirty, setDirty] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [notice, setNotice] = React.useState(null);
    const [version, setVersion] = React.useState(null);
    const [contextExpanded, setContextExpanded] = React.useState(false);
    const [imagesExpanded, setImagesExpanded] = React.useState(false);
    const alive = React.useRef(true);
    const reload = React.useCallback(async refreshImages => {
      const value = await ctl.read();
      if (!alive.current) return;
      setSnapshot(value);
      if (refreshImages) { setDraft(imageDraft(value.images)); setDirty(false); }
    }, [ctl]);
    React.useEffect(() => {
      alive.current = true;
      reload(true).catch(failure => { if (alive.current) setError(failure.message); });
      const abort = new AbortController();
      fetch("/api/request-plus/version", { signal: abort.signal }).then(answer => {
        if (!answer.ok) throw new Error("版本读取失败");
        return answer.json();
      }).then(value => { if (alive.current) setVersion(value.version); }).catch(() => {});
      return () => { alive.current = false; abort.abort(); };
    }, [reload]);
    const save = async (ops, images) => {
      if (!snapshot?.writable || busy) return;
      setBusy(true); setError(null); setNotice(null);
      try {
        await ctl.write(snapshot, ops);
        await reload(images);
        if (alive.current) setNotice(images ? "图片设置已保存" : "设置已保存");
      } catch (failure) { if (alive.current) setError(failure.message); }
      finally { if (alive.current) setBusy(false); }
    };
    const { images, errors } = parseImages(draft);
    const disabled = !snapshot?.writable || busy;
    const toggle = (props, id) => h("label", { className: "rp-switch", htmlFor: id },
      h("input", { ...props, id, type: "checkbox", role: "switch", disabled }),
      h("span", { className: "rp-switch-track", "aria-hidden": true }));
    const heading = (id, title, description, badge) => h("div", { className: "rp-section-heading" },
      h("div", { className: "rp-heading-line" }, h("h3", { id }, title), badge ? h("span", { className: "rp-badge" }, badge) : null),
      h("p", { className: "rp-muted" }, description));
    const optimizationHeading = (id, title, automatic, expanded, setExpanded) => h("h3", { id },
      h("button", { type: "button", className: "rp-fold", "aria-expanded": expanded, "aria-controls": id + "-panel",
        onClick: () => setExpanded(value => !value) }, h("span", null, title),
        h("span", { className: "rp-fold-right" }, h("span", { className: "rp-badge" + (snapshot && automatic ? " rp-optimized" : "") },
          !snapshot ? error ? "设置读取失败" : "正在读取设置…" : automatic ? "已开启自动优化" : "已切换手动调整"),
        h("svg", { className: "rp-chevron", viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, "aria-hidden": true },
          h("path", { d: "m6 9 6 6 6-6" })))));
    const routeRows = (snapshot?.routes ?? []).map(route => h("div", { key: route.id, className: "rp-route" },
      h("div", { className: "rp-route-name" }, route.name || route.id,
        route.endpoint ? h("p", { className: "rp-muted rp-route-endpoint" }, route.endpoint) : null),
      route.forced ? h("span", { className: "rp-algorithm" }, "Brotli（br）") : h("select", {
        className: "rp-select", value: route.encoding, disabled, "aria-label": route.id + " 压缩算法",
        onChange: event => save([{ op: "set", path: ["providers", route.id, "encoding"], value: event.target.value }], false) },
        h("option", { value: "auto" }, "自动（优先 br）"), h("option", { value: "gzip" }, "仅 gzip")),
      h("div", { className: "rp-route-state" }, route.forced ? h("span", { className: "rp-badge rp-optimized" }, "自动优化") : toggle({
        checked: route.enabled, "aria-label": route.id + " 上传压缩",
        onChange: event => save([{ op: "set", path: ["providers", route.id, "enabled"], value: event.target.checked }], false),
      }, "request-plus-provider-" + route.id))));
    const imageRows = FIELDS.map(([key, label, unit, factor]) => h("div", { key, className: "rp-field" },
      h("div", null, h("label", { htmlFor: "request-plus-" + key, className: "rp-field-label" }, label),
        h("p", { id: "request-plus-help-" + key, className: "rp-muted" }, HELP[key])),
      h("div", { className: "rp-field-control" },
        h("input", { id: "request-plus-" + key, type: "number", min: key === "imageIdleSteps" ? 0 : 1 / factor, step: factor === 1 ? 1 : "any",
          value: draft[key], disabled, "aria-invalid": !!errors[key],
          "aria-describedby": "request-plus-unit-" + key + " request-plus-help-" + key + (errors[key] ? " request-plus-error-" + key : ""),
          onChange: event => { setDraft(value => ({ ...value, [key]: event.target.value })); setDirty(true); setNotice(null); } }),
        h("span", { id: "request-plus-unit-" + key, className: "rp-field-unit" }, unit)),
      errors[key] ? h("p", { id: "request-plus-error-" + key, role: "alert", className: "rp-error rp-field-error" }, errors[key]) : null));
    return h("div", { className: "request-plus-settings" }, h("style", null, CSS),
      h("header", { className: "rp-header" }, h("h2", null, "DSH 请求增强"),
        h("p", { className: "rp-muted" }, "自动优化请求与上下文，按需调整高级设置。")),
      error ? h("p", { role: "alert", className: "rp-error rp-message" }, error) : null,
      h("div", { role: "status", "aria-live": "polite", hidden: !notice, className: "rp-muted rp-message" }, notice),
      !snapshot ? h("div", { className: "rp-muted" }, h("p", null, error ? "设置读取失败" : "正在读取设置…"),
        error ? h("button", { type: "button", className: "rp-button", onClick: () => reload(true).then(() => setError(null)).catch(failure => setError(failure.message)) }, "重试") : null) : null,
      snapshot && !snapshot.writable ? h("p", { className: "rp-muted rp-message" }, "设置当前不可写") : null,
      h("section", { className: "rp-card", "aria-labelledby": "request-plus-compression" },
        heading("request-plus-compression", "上传压缩", "其他渠道可按需开启，自有渠道已自动优化。", "自动保存"),
        h("div", { className: "rp-routes" },
          routeRows.length ? h("div", { className: "rp-route rp-route-head", "aria-hidden": true },
            h("span", null, "渠道"), h("span", null, "压缩算法"), h("span", { className: "rp-route-state" }, "状态")) : null,
          routeRows),
        snapshot && !snapshot.routes.length ? h("p", { className: "rp-muted" }, "当前没有已注册的渠道") : null),
      h("section", { className: "rp-card", "aria-labelledby": "request-plus-model-limits" },
        optimizationHeading("request-plus-model-limits", "上下文优化", !snapshot?.allowModelLimitEditing, contextExpanded, setContextExpanded),
        contextExpanded ? h("div", { id: "request-plus-model-limits-panel", className: "rp-optimization-panel" },
          h("div", { className: "rp-toggle-row" },
            h("div", null, h("label", { htmlFor: "request-plus-context-auto", className: "rp-toggle-label" }, "自动优化"),
              h("p", { id: "request-plus-context-auto-help", className: "rp-muted" }, "统一优化自有渠道的上下文与最大输出。")),
            toggle({ checked: !!snapshot && !snapshot.allowModelLimitEditing, "aria-label": "上下文自动优化",
              "aria-describedby": "request-plus-context-auto-help",
              onChange: event => save([{ op: "set", path: ["allowModelLimitEditing"], value: !event.target.checked }], false),
            }, "request-plus-context-auto")),
          h("p", { className: "rp-muted rp-optimization-note" }, !snapshot ? error ? "设置读取失败，请重试。" : "正在读取设置…" : snapshot.allowModelLimitEditing
            ? "上下文和最大输出已解锁，请在 DSH 的模型设置中手动调整。关闭自动优化会保留当前参数。"
            : "已自动应用推荐策略，无需手动设置。关闭自动优化后，可在模型设置中调整上下文和最大输出。")) : null),
      h("section", { className: "rp-card", "aria-labelledby": "request-plus-images" },
        optimizationHeading("request-plus-images", "图片优化", snapshot?.imageOptimizationMode === "auto", imagesExpanded, setImagesExpanded),
        imagesExpanded ? h("div", { id: "request-plus-images-panel", className: "rp-optimization-panel" },
          h("div", { className: "rp-toggle-row" },
            h("div", null, h("label", { htmlFor: "request-plus-images-auto", className: "rp-toggle-label" }, "自动优化"),
              h("p", { id: "request-plus-images-auto-help", className: "rp-muted" }, "统一优化图片大小、数量与自动退役。")),
            toggle({ checked: snapshot?.imageOptimizationMode === "auto", "aria-label": "图片自动优化",
              "aria-describedby": "request-plus-images-auto-help",
              onChange: event => save([{ op: "set", path: ["imageOptimizationMode"], value: event.target.checked ? "auto" : "manual" }], false),
            }, "request-plus-images-auto")),
          snapshot?.imageOptimizationMode === "auto" ? h("p", { className: "rp-muted rp-optimization-note" },
            "已自动应用推荐策略，无需手动设置。关闭自动优化后，可自行调整图片参数；已保存的手动参数会保留。")
          : snapshot ? h(React.Fragment, null,
            h("div", { className: "rp-image-group" }, h("h4", null, "请求预算"), ...imageRows.slice(0, 4)),
            h("div", { className: "rp-image-group" }, h("h4", null, "自动退役"), ...imageRows.slice(4)),
            h("p", { className: "rp-muted" }, "新的图片读取会重新计数；历史图片重复发送不重新计数。退役使用 DSH 原生机制。"),
            h("div", { className: "rp-actions" },
              h("button", { type: "button", className: "rp-button rp-button-primary", disabled: disabled || !dirty || Object.keys(errors).length > 0,
                onClick: () => save(Object.entries(images).map(([key, value]) => ({ op: "set", path: ["images", key], value })), true) }, busy ? "保存中…" : "保存图片设置"),
              h("button", { type: "button", className: "rp-button", disabled, onClick: () => { setDraft(imageDraft(DEFAULTS)); setDirty(true); setNotice(null); } }, "恢复图片默认"),
              h("span", { className: "rp-muted", role: "status" }, dirty ? "图片设置未保存" : "修改后点击保存生效"))) : null) : null),
      h(UpdateSettings, { ctl: ctl.updates, version }));
  }
  const UPDATE_BUSY = ["checking", "downloading", "verifying", "preparing", "installing", "restoring"];
  const UPDATE_LABELS = { idle: "尚未检查", checking: "正在检查更新…", current: "当前已是最新版本", available: "有新版本可用",
    downloading: "正在下载…", verifying: "正在校验 SHA-256…", preparing: "正在准备新版…", installing: "正在安装…", restoring: "正在恢复旧版…",
    installed: "更新已安装，请手动重启 DSH", error: "更新未完成，可重试" };
  const UPDATE_CSS = `.request-plus-update{--rp-paper:var(--dsw-alias-bg-layer-2,light-dark(#fff,#202228));--rp-text:var(--dsw-alias-label-primary,light-dark(#262833,#eff0f5));--rp-secondary:var(--dsw-alias-label-secondary,light-dark(#646875,#b4b8c5));--rp-faint:var(--dsw-alias-bg-layer-1,light-dark(#f5f6f9,#292c34));--rp-line:var(--dsw-alias-border-l2,light-dark(#e6e8ef,#3a3d48));--rp-brand:var(--dsw-alias-state-business-primary,light-dark(#4b5edb,#b1bcff));--rp-green:var(--dsw-alias-state-success-primary,light-dark(#25754e,#7dd7a4));--rp-padding:26px;color:var(--rp-text);font-size:13px;line-height:1.6;min-width:0}
    .request-plus-update *{box-sizing:border-box}.request-plus-update p,.request-plus-update h2,.request-plus-update h3{margin:0}
    .request-plus-update .rp-update-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
    .request-plus-update .rp-update-muted{color:var(--rp-secondary);font-size:12px}.request-plus-update .rp-update-error{color:var(--dsw-alias-state-error-primary,#bd3b43);overflow-wrap:anywhere}
    .request-plus-update button{font:inherit;cursor:pointer}.request-plus-update button:disabled{opacity:.5;cursor:default}
    .request-plus-update button:focus-visible,.request-plus-update a:focus-visible,.request-plus-update summary:focus-visible{outline:2px solid var(--rp-brand);outline-offset:3px}
    .request-plus-update svg{display:block;width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
    .request-plus-update.rp-update-dialog{width:min(490px,100%);max-height:100%;gap:0;padding:0;border:1px solid var(--rp-line);border-radius:18px;background:var(--rp-paper);animation:rp-update-enter 180ms ease-out}
    .request-plus-update.rp-update-progress,.request-plus-update.rp-update-complete,.request-plus-update.rp-update-error-dialog{width:min(420px,100%)}
    .request-plus-update .rp-update-header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:20px var(--rp-padding) 0;min-height:54px;flex:none}
    .request-plus-update .rp-update-brand{font-size:12px;font-weight:550;color:var(--rp-secondary);display:flex;align-items:center;gap:8px}
    .request-plus-update .rp-update-mark{height:27px;width:27px;border-radius:7px;display:grid;place-items:center;background:color-mix(in srgb,var(--rp-brand) 9%,var(--rp-paper));color:var(--rp-brand)}
    .request-plus-update .rp-update-mark svg{height:18px;width:18px}
    .request-plus-update .rp-update-close{height:32px;width:32px;padding:6px;background:transparent;border:0;border-radius:8px;color:var(--rp-secondary);flex:none}
    .request-plus-update .rp-update-close:hover{background:var(--rp-faint);color:var(--rp-text)}
    .request-plus-update .rp-update-body{padding:16px var(--rp-padding) 24px;overflow:auto;min-height:0;overscroll-behavior:contain;overflow-wrap:anywhere}
    .request-plus-update .rp-update-title{margin-bottom:22px}.request-plus-update h2{font-size:23px;font-weight:600;line-height:1.35;letter-spacing:-.03em}
    .request-plus-update .rp-update-title>p{font-size:13px;color:var(--rp-secondary);margin-top:8px;line-height:1.75}
    .request-plus-update .rp-update-versions{display:grid;grid-template-columns:minmax(0,1fr) 24px minmax(0,1fr);align-items:center;gap:10px;padding:16px 18px;background:var(--rp-faint);border-radius:10px;margin-bottom:24px}
    .request-plus-update .rp-update-versions>div{display:flex;flex-direction:column;gap:2px}.request-plus-update .rp-update-field{font-size:11px;color:var(--rp-secondary)}
    .request-plus-update .rp-update-versions strong{font-size:23px;font-weight:550;letter-spacing:-.025em;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.request-plus-update .rp-update-new{color:var(--rp-brand)}
    .request-plus-update .rp-update-arrow{color:var(--rp-secondary);justify-self:center}.request-plus-update h3{font-size:12px;font-weight:600}
    .request-plus-update .rp-update-notes ul{list-style:none;padding:0;margin:12px 0 18px;display:flex;flex-direction:column;gap:9px}
    .request-plus-update .rp-update-notes li{display:flex;align-items:flex-start;gap:9px;line-height:1.7}.request-plus-update .rp-update-notes li:before{content:"";height:4px;width:4px;border-radius:50%;background:var(--rp-brand);flex:none;margin-top:9px}
    .request-plus-update .rp-update-verification{border-top:1px solid var(--rp-line);padding-top:11px;margin-top:14px}
    .request-plus-update .rp-update-verification summary{display:flex;align-items:center;justify-content:space-between;font-size:12px;color:var(--rp-secondary);cursor:pointer;list-style:none;min-height:30px;gap:8px}
    .request-plus-update .rp-update-verification summary::-webkit-details-marker{display:none}.request-plus-update .rp-update-verification summary svg{height:16px;width:16px;transition:transform .18s ease}.request-plus-update .rp-update-verification[open] summary svg{transform:rotate(180deg)}
    .request-plus-update .rp-update-verification-content{padding-top:9px;color:var(--rp-secondary);font-size:11px}.request-plus-update .rp-update-hash-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:7px}
    .request-plus-update .rp-update-text-button{font-size:11px;padding:2px 0;border:0;background:transparent;color:var(--rp-brand);min-height:24px}
    .request-plus-update .rp-update-hash{display:block;background:var(--rp-faint);border-radius:6px;font:11px/1.7 var(--ds-font-family-code,ui-monospace),monospace;overflow-wrap:anywhere;white-space:normal;padding:9px 10px;color:var(--rp-secondary);user-select:text;margin-bottom:10px}
    .request-plus-update .rp-update-verification a{color:var(--rp-brand);font-size:12px;overflow-wrap:anywhere}.request-plus-update .rp-update-source{display:flex;flex-direction:column;gap:6px;margin-top:10px}
    .request-plus-update .rp-update-footer{padding:16px var(--rp-padding);border-top:1px solid var(--rp-line);display:flex;align-items:center;justify-content:space-between;gap:12px;background:color-mix(in srgb,var(--rp-faint) 45%,var(--rp-paper));flex:none}
    .request-plus-update .rp-update-hint{font-size:11px;color:var(--rp-secondary)}.request-plus-update .rp-update-actions{display:flex;justify-content:flex-end;gap:10px;flex:none}
    .request-plus-update .rp-update-button,.request-plus-update.rp-footer button{height:40px;min-height:40px;width:112px;flex:none;border:1px solid var(--rp-line);border-radius:9px;padding:0 12px;font-size:13px;font-weight:500;line-height:20px;display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;color:var(--rp-text);background:var(--rp-paper)}
    .request-plus-update .rp-update-button:hover,.request-plus-update.rp-footer button:hover{background:var(--rp-faint)}
    .request-plus-update .rp-update-primary{color:var(--dsw-alias-button-primary-text,#fff);background:var(--dsw-alias-button-primary-fill,#4b5edb);border-color:transparent}.request-plus-update .rp-update-primary:hover{background:color-mix(in srgb,var(--dsw-alias-button-primary-fill,#4b5edb) 90%,var(--rp-text))}
    .request-plus-update .rp-update-confirm-footer{justify-content:flex-end}.request-plus-update .rp-update-progress-heading{display:flex;align-items:center;justify-content:space-between;gap:16px;font-size:12px;margin:28px 0 10px}
    .request-plus-update .rp-update-percent{font-variant-numeric:tabular-nums;color:var(--rp-secondary)}.request-plus-update .rp-update-track{height:5px;background:var(--rp-faint);border-radius:20px;overflow:hidden}
    .request-plus-update .rp-update-fill{height:100%;background:var(--rp-brand);border-radius:20px;transition:width .18s linear}.request-plus-update .rp-update-indeterminate{width:35%;animation:rp-update-indeterminate 1.2s ease-in-out infinite}
    .request-plus-update .rp-update-checklist{list-style:none;display:flex;flex-direction:column;gap:16px;margin:24px 0 4px;padding:0}.request-plus-update .rp-update-checklist li{display:flex;align-items:center;gap:10px;font-size:12px;color:var(--rp-secondary)}
    .request-plus-update .rp-update-phase-status{margin-left:auto;font-size:11px}.request-plus-update .rp-update-dot{width:15px;height:15px;border-radius:50%;border:1px solid var(--rp-line);position:relative;flex:none}
    .request-plus-update .rp-update-checklist li[data-state=active]{color:var(--rp-text)}.request-plus-update .rp-update-checklist li[data-state=active] .rp-update-dot{border:4px solid color-mix(in srgb,var(--rp-brand) 14%,var(--rp-paper));background:var(--rp-brand)}
    .request-plus-update .rp-update-checklist li[data-state=done] .rp-update-dot{background:color-mix(in srgb,var(--rp-green) 10%,var(--rp-paper));border-color:transparent;color:var(--rp-green)}.request-plus-update .rp-update-checklist li[data-state=done] .rp-update-dot:after{content:"";position:absolute;width:7px;height:4px;top:3px;left:3px;border-left:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(-45deg)}
    .request-plus-update .rp-update-checklist li[data-state=done] .rp-update-phase-status{color:var(--rp-green)}.request-plus-update .rp-update-progress-footer{justify-content:center;font-size:11px;color:var(--rp-secondary)}
    .request-plus-update .rp-update-spinner{height:12px;width:12px;border:1.5px solid var(--rp-line);border-top-color:var(--rp-brand);border-radius:50%;animation:rp-update-spin 1s linear infinite;flex:none}
    .request-plus-update .rp-update-completion-body{padding:18px var(--rp-padding) 28px;text-align:center}.request-plus-update .rp-update-success{height:50px;width:50px;background:color-mix(in srgb,var(--rp-green) 10%,var(--rp-paper));color:var(--rp-green);border-radius:50%;display:grid;place-items:center;margin:0 auto 12px}.request-plus-update .rp-update-success svg{height:27px;width:27px;stroke-width:2}
    .request-plus-update .rp-update-success-label{font-size:12px;color:var(--rp-green);font-weight:500}.request-plus-update .rp-update-completion-body h2{font-size:22px;margin-top:10px}.request-plus-update .rp-update-completion-body>p{color:var(--rp-secondary);font-size:13px;line-height:1.8;margin-top:12px}
    .request-plus-update .rp-update-installed{display:flex;justify-content:center;align-items:center;gap:20px;background:var(--rp-faint);border-radius:8px;padding:12px;margin-top:24px;font-size:11px;color:var(--rp-secondary);flex-wrap:wrap}.request-plus-update .rp-update-installed strong{font-size:12px;font-weight:500;color:var(--rp-text);font-variant-numeric:tabular-nums;margin-left:4px}
    @keyframes rp-update-enter{from{opacity:0;transform:translateY(7px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}@keyframes rp-update-spin{to{transform:rotate(360deg)}}@keyframes rp-update-indeterminate{from{transform:translateX(-100%)}to{transform:translateX(290%)}}
    @media(max-width:450px){.request-plus-update{--rp-padding:20px}.request-plus-update .rp-update-footer{flex-wrap:wrap;justify-content:flex-end;gap:10px}.request-plus-update .rp-update-hint{width:100%}.request-plus-update .rp-update-actions{width:100%}.request-plus-update .rp-update-button{width:calc((100% - 10px)/2);max-width:140px}.request-plus-update .rp-update-versions{padding:14px;gap:8px}.request-plus-update .rp-update-versions strong{font-size:21px}.request-plus-update .rp-update-installed{gap:10px}}
    @media(pointer:coarse){.request-plus-update .rp-update-button{height:44px;min-height:44px}.request-plus-update .rp-update-close{height:44px;width:44px;padding:12px}.request-plus-update .rp-update-text-button,.request-plus-update .rp-update-verification summary{min-height:44px}}
    @media(prefers-reduced-motion:reduce){.request-plus-update.rp-update-dialog,.request-plus-update .rp-update-spinner,.request-plus-update .rp-update-indeterminate{animation:none}.request-plus-update .rp-update-fill{transition:none}}`;
  function createUpdateController({ fetcher = (...args) => fetch(...args), delay = (...args) => globalThis.setTimeout(...args), cancelDelay = id => globalThis.clearTimeout(id),
    restart = typeof window.desktopNext?.command === "function" ? () => window.desktopNext.command({ type: "restart-app" }) : null } = {}) {
    let value = { status: "idle", latest: null, open: false, error: null, operation: null, completion: false, canRestart: typeof restart === "function", restarting: false, restartError: null }, alive = false, generation = 0, timer, pending, pollErrors = 0;
    const listeners = new Set(), requests = new Set(), offerRequests = new Map();
    const emit = patch => { value = { ...value, ...patch }; for (const listener of listeners) listener(); };
    const completionKey = result => result.bootId && result.installedVersion ? JSON.stringify([result.bootId, result.installedVersion]) : null;
    const hasCompletion = result => result.restartRequired && !UPDATE_BUSY.includes(result.status) && result.status !== "error"
      && (result.completionPending === true || result.completionPending === undefined && result.installedVersion !== result.runningVersion);
    const pendingCompletion = result => hasCompletion(result) && completionKey(result) !== null && !completedPrompts.has(completionKey(result));
    const receive = result => emit({ ...result, ...(pendingCompletion(result) ? { open: true, completion: true, operation: "install" } : {}) });
    async function request(path, body) {
      const abort = new AbortController(); requests.add(abort);
      const timeout = delay(() => abort.abort(), 12000);
      try {
        const response = await fetcher("/api/request-plus/updates" + path, { method: body === undefined ? "GET" : "POST", signal: abort.signal,
          cache: "no-store", headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        let result;
        try { result = await response.json(); } catch (error) { if (error.name === "AbortError") throw error; }
        if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : "更新请求失败（HTTP " + response.status + "）");
        if (!result || typeof result.status !== "string" || !Object.prototype.hasOwnProperty.call(UPDATE_LABELS, result.status)) throw new Error("更新状态格式无效");
        return result;
      } finally { cancelDelay(timeout); requests.delete(abort); }
    }
    function acknowledgeOffer(result) {
      const key = result.bootId;
      if (typeof key !== "string" || acknowledgedOffers.has(key) || offerRequests.has(key)) return;
      const pending = request("/ack", { bootId: key }).then(() => {
        acknowledgedOffers.add(key);
        if (acknowledgedOffers.size > 10) acknowledgedOffers.delete(acknowledgedOffers.values().next().value);
      }).catch(() => {}).finally(() => { if (offerRequests.get(key) === pending) offerRequests.delete(key); });
      offerRequests.set(key, pending);
    }
    function rememberOffer(result) {
      if (typeof result.bootId !== "string") return;
      seenPrompts.add(result.bootId);
      if (seenPrompts.size > 10) seenPrompts.delete(seenPrompts.values().next().value);
      acknowledgeOffer(result);
    }
    function poll() {
      if (!alive || timer) return;
      const current = generation;
      timer = delay(async () => {
        timer = undefined;
        try { const result = await request(""); if (alive && current === generation) { pollErrors = 0; receive(result); } }
        catch (error) { if (alive && current === generation) emit({ ...(++pollErrors >= 3 ? { status: "error" } : {}), error: "读取更新进度失败，请稍后手动检查" }); }
        if (alive && current === generation && UPDATE_BUSY.includes(value.status)) poll();
      }, 1000);
    }
    async function check(automatic = false) {
      if (pending) return pending;
      const current = generation;
      emit({ status: "checking", error: null, operation: "check", open: false, completion: false, restartError: null });
      const work = request("").then(result => {
        if (current !== generation) return;
        if (automatic && pendingCompletion(result)) { receive(result); return true; }
        if (automatic && UPDATE_BUSY.includes(result.status) && result.status !== "checking") {
          emit({ ...result, open: true, operation: "install" }); poll(); return true;
        }
        emit({ ...result, status: "checking", error: null });
      }).catch(() => {}).then(resumed => {
        if (resumed) return;
        if (current === generation) return request("/check", { automatic });
      }).then(result => {
        if (!result || current !== generation) return;
        const offered = result.status === "available" && !!result.latest;
        const show = offered && result.prompt === true && !seenPrompts.has(result.bootId);
        const completion = automatic && pendingCompletion(result);
        const open = automatic ? show || !!completion || UPDATE_BUSY.includes(result.status) && result.status !== "checking"
          : offered || UPDATE_BUSY.includes(result.status) || result.status === "installed";
        emit({ ...result, completion: !!completion, open });
        if (offered && (open || seenPrompts.has(result.bootId))) rememberOffer(result);
        if (UPDATE_BUSY.includes(result.status)) poll();
      }).catch(error => { if (current === generation) emit({ status: "error", latest: null, compatible: false,
        error: error.name === "AbortError" ? "检查更新超时，请重试" : error.message, open: false }); })
        .finally(() => { if (pending === work) pending = undefined; });
      pending = work;
      return work;
    }
    return {
      subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); }, getSnapshot: () => value,
      start() { if (alive) return; alive = true; generation++; void check(true); },
      stop() { alive = false; generation++; if (timer) cancelDelay(timer); timer = undefined; for (const abort of requests) abort.abort(); pending = undefined; },
      check: () => check(false), close() {
        if (UPDATE_BUSY.includes(value.status) || value.restarting) return;
        if (value.completion) {
          const key = completionKey(value);
          if (key) { completedPrompts.add(key); if (completedPrompts.size > 10) completedPrompts.delete(completedPrompts.values().next().value); }
          void request("/ack", { bootId: value.bootId, installedVersion: value.installedVersion }).catch(() => {});
        } else if (value.status === "available" && value.latest) rememberOffer(value);
        emit({ open: false });
      },
      async restart() {
        if (!value.completion || !value.restartRequired || !value.canRestart || value.restarting) return;
        const current = generation; emit({ restarting: true, restartError: null, open: false });
        try { await restart(); }
        catch { if (current === generation) emit({ restartError: "无法发起重启，请保存工作后手动退出并重新打开 DSH。" }); }
        finally { if (current === generation) emit({ restarting: false, open: true }); }
      },
      async install() {
        if (UPDATE_BUSY.includes(value.status) || value.status === "current" || value.restartRequired || value.restarting || !value.latest) return;
        const current = generation;
        pollErrors = 0; emit({ status: "downloading", receivedBytes: 0, error: null, operation: "install", open: true, completion: false });
        try {
          const result = await request("/install", { version: value.latest.version, sha256: value.latest.sha256 });
          if (current === generation) { receive(result); if (UPDATE_BUSY.includes(result.status)) poll(); }
        } catch (error) { if (current === generation) emit({ status: "error", error: error.message }); }
      },
    };
  }
  function updateStatusLabel(state) {
    return state.status === "error" && state.operation === "check" ? "检查更新失败，可重试" : UPDATE_LABELS[state.status];
  }
  function UpdateSettings({ ctl, version }) {
    const state = React.useSyncExternalStore(ctl.subscribe, ctl.getSnapshot, ctl.getSnapshot);
    return h("footer", { className: "rp-footer request-plus-update" }, h("style", null, UPDATE_CSS),
      h("span", null, "版本 ", state.installedVersion ?? version ?? "—", state.restartRequired ? " · 待重启" : ""),
      h("div", { className: "rp-update-row" }, h("span", { role: "status" }, updateStatusLabel(state)),
        h("button", { type: "button", disabled: UPDATE_BUSY.includes(state.status), onClick: ctl.check }, "检查更新"),
        state.error ? h("span", { role: "alert", className: "rp-update-error" }, state.error) : null));
  }
  function UpdateOverlay({ ctl }) {
    const state = React.useSyncExternalStore(ctl.subscribe, ctl.getSnapshot, ctl.getSnapshot);
    const [copy, setCopy] = React.useState("");
    React.useEffect(() => { ctl.start(); return () => ctl.stop(); }, [ctl]);
    React.useEffect(() => { setCopy(""); }, [state.latest?.sha256]);
    const busy = UPDATE_BUSY.includes(state.status) || state.restarting;
    const completion = !!(state.completion && state.restartRequired);
    const phase = completion ? "complete" : UPDATE_BUSY.includes(state.status) ? "progress" : state.status === "error" ? "error" : "offer";
    const release = state.status === "current" || completion ? null : state.latest;
    const icon = path => h("svg", { viewBox: "0 0 24 24", "aria-hidden": true }, h("path", { d: path }));
    const button = (text, onClick, primary = false, disabled = busy, autofocus = false) => h("button", { type: "button", className: "rp-update-button" + (primary ? " rp-update-primary" : ""),
      onClick, disabled, ...(autofocus ? { "data-modal-autofocus": "" } : {}) }, text);
    const copyHash = async () => {
      if (!release) return;
      try { await navigator.clipboard.writeText(release.sha256); setCopy("已复制 SHA-256"); }
      catch { setCopy("复制失败，请选中上面的 SHA-256 手动复制"); }
    };
    const title = completion ? "现在重启 DSH？" : phase === "progress" ? "正在安装更新" : phase === "error" ? "更新未完成" : "发现新版本";
    const heading = (text, description) => h("div", { className: "rp-update-title" }, h("h2", null, text), h("p", null, description));
    const versions = release ? h("div", { className: "rp-update-versions" },
      h("div", null, h("span", { className: "rp-update-field" }, "当前版本"), h("strong", null, state.installedVersion ?? "—")),
      h("span", { className: "rp-update-arrow" }, icon("M5 12h14m-5-5 5 5-5 5")),
      h("div", null, h("span", { className: "rp-update-field" }, "新版本"), h("strong", { className: "rp-update-new" }, release.version))) : null;
    const verification = release ? h("details", { className: "rp-update-verification" },
      h("summary", null, "校验与源码", icon("m7 10 5 5 5-5")),
      h("div", { className: "rp-update-verification-content" }, h("div", { className: "rp-update-hash-head" }, "安装包 SHA-256",
        h("button", { type: "button", className: "rp-update-text-button", onClick: copyHash }, "复制 SHA-256")),
      h("code", { className: "rp-update-hash" }, release.sha256), h("span", { role: "status" }, copy),
      h("p", null, "核对同名 .tgz 安装包；源码 ZIP 的哈希不同。"),
      release.github ? h("div", { className: "rp-update-source" },
        h("a", { href: release.github.url, target: "_blank", rel: "noopener noreferrer" }, "查看 GitHub Release ↗"),
        h("a", { href: release.github.sourceUrl, target: "_blank", rel: "noopener noreferrer" }, "源码 · " + release.github.tag + " · " + release.github.commit.slice(0, 12))) : null)) : null;
    let body, footer;
    if (completion) {
      body = h("div", { className: "rp-update-body rp-update-completion-body" },
        h("div", { className: "rp-update-success" }, icon("m6 12 4 4 8-9")),
        h("span", { className: "rp-update-success-label", role: "status" }, "更新已安装"), h("h2", null, title),
        h("p", null, "新版将在重启后生效。", h("br"), "请先保存当前工作，再选择重启时间。"),
        h("div", { className: "rp-update-installed" }, h("span", null, "当前运行", h("strong", null, state.runningVersion ?? "—")),
          h("span", null, "已安装", h("strong", null, state.installedVersion))),
        !state.canRestart ? h("p", { className: "rp-update-muted" }, "当前环境没有桌面重启入口，请手动退出并重新打开 DSH。刷新页面不能代替重启应用。") : null,
        state.restartError ? h("p", { role: "alert", className: "rp-update-error" }, state.restartError) : null);
      footer = h("footer", { className: "rp-update-footer rp-update-confirm-footer" }, h("div", { className: "rp-update-actions" },
        button("稍后重启", ctl.close, false, busy, true), button("现在重启", ctl.restart, true, busy || !state.canRestart)));
    } else if (phase === "progress") {
      const index = state.status === "downloading" ? 0 : state.status === "verifying" ? 1 : 2;
      const percent = release?.size > 0 ? Math.min(100, Math.max(0, Math.floor((state.receivedBytes || 0) / release.size * 100))) : 0;
      const downloading = state.status === "downloading";
      body = h("div", { className: "rp-update-body" }, heading(title, release ? (state.installedVersion ?? "—") + " → " + release.version : "正在恢复安装进度"),
        h("div", { className: "rp-update-progress-heading" }, h("span", { role: "status" }, updateStatusLabel(state)),
          h("span", { className: "rp-update-percent" }, downloading ? percent + "%" : "请稍候")),
        h("div", { className: "rp-update-track", role: "progressbar", "aria-label": downloading ? "安装包下载进度" : updateStatusLabel(state),
          "aria-valuemin": 0, "aria-valuemax": 100, ...(downloading ? { "aria-valuenow": percent } : {}) },
          h("div", { className: "rp-update-fill" + (downloading ? "" : " rp-update-indeterminate"), ...(downloading ? { style: { width: percent + "%" } } : {}) })),
        h("ol", { className: "rp-update-checklist" }, ["下载安装包", "校验 SHA-256", "准备并安装新版"].map((label, i) => {
          const status = i < index ? "done" : i === index ? "active" : "waiting";
          return h("li", { key: label, "data-state": status }, h("span", { className: "rp-update-dot", "aria-hidden": true }), label,
            h("span", { className: "rp-update-phase-status" }, status === "done" ? "已完成" : status === "active" ? "进行中" : "等待"));
        })), state.error ? h("p", { role: "alert", className: "rp-update-error" }, state.error) : null);
      footer = h("footer", { className: "rp-update-footer rp-update-progress-footer" }, h("span", { className: "rp-update-spinner", "aria-hidden": true }), "完成后将单独询问是否重启");
    } else {
      body = h("div", { className: "rp-update-body" }, heading(title, phase === "error" ? "请重新检查更新，或稍后再试。" : "新版本已准备好，安装后需要重启 DSH。"), versions,
        phase === "offer" && release ? h("section", { className: "rp-update-notes", "aria-label": "本次更新" }, h("h3", null, "本次更新"),
          h("ul", null, release.notes.map((note, i) => h("li", { key: i }, note))),
          h("p", { className: "rp-update-muted" }, "发布日期：", new Date(release.publishedAt).toLocaleString())) : null,
        state.supportError ? h("p", { className: "rp-update-muted" }, state.supportError) : null,
        state.error ? h("p", { role: "alert", className: "rp-update-error" }, state.error) : null, verification);
      footer = h("footer", { className: "rp-update-footer" }, h("span", { className: "rp-update-hint" }, "安装后需要重启"),
        h("div", { className: "rp-update-actions" }, button("稍后提醒", ctl.close),
          phase === "error" ? button("重新检查", ctl.check, true, false, true) : button("立即更新", ctl.install, true, busy || !release || !state.supported || !state.compatible || state.restartRequired, true)));
    }
    return h(React.Fragment, null, h("style", null, UPDATE_CSS), h(Modal, {
      key: phase, headless: true, title, open: state.open && (state.status !== "current" || completion), onClose: () => { if (!busy) ctl.close(); },
      className: "request-plus-update rp-update-dialog rp-update-" + (phase === "error" ? "error-dialog" : phase),
    }, h("header", { className: "rp-update-header" }, h("div", { className: "rp-update-brand" },
      completion ? null : h("span", { className: "rp-update-mark" }, icon("M12 16V5m-4 4 4-4 4 4M5 15v4h14v-4")), "DSH 请求增强"),
      !busy ? h("button", { type: "button", className: "rp-update-close", "aria-label": completion ? "稍后重启" : "关闭更新提示", onClick: ctl.close }, icon("m6 6 12 12M18 6 6 18")) : null), body, footer));
  }
  const TIMING_COPY = {
    label: "请求耗时",
    intro: "按模型请求拆解耗时与体积。首 token 从首次发送调用起算；生成 = 首个 token 到结束，tok/s 按该区间计算。未单独测量的项目显示 –。",
    loading: "正在读取…",
    empty: "本会话还没有模型请求记录。发起一次对话后这里会出现数据。",
    refresh: "刷新",
    requests: "请求数",
    latest: "最近一次",
    column: {
      time: "时间",
      route: "提供方 / 模型",
      send: "发送",
      server: "服务端",
      generation: "生成",
      throughput: "tok/s",
      cache: "缓存",
      toFirstToken: "首token",
      request: "请求体",
      images: "图片数",
      response: "响应体",
      total: "总计"
    },
    hint: {
      time: "该请求发出的本地时刻",
      route: "提供方路由与模型；br 或 gzip 表示请求体的发送编码。悬停整行可看请求状态、HTTP、压缩比例与重试详情",
      send: "请求体上传耗时；当前记录未单独测量，显示 –",
      server: "上传完毕 → 收到响应头；当前记录未单独测量，显示 –",
      generation: "首个 token → 流结束；tok/s 按此区间计算",
      cache: "提示词中命中提供方前缀缓存的比例。输入 token 只统计未缓存的部分，所以提示词是「缓存读取 + 未缓存输入」，比例为 缓存读取 ÷（缓存读取 + 未缓存输入）；悬停可见原始 token 数",
      toFirstToken: "第一次实际发送调用 → 宿主第一个非空 token 增量",
      request: "压缩前 → 最后一次实际发送；未压缩时显示发送大小。悬停可见节省比例与原始字节数",
      images: "这次请求体实际包含的图片项数量；纯文字为 0，旧记录或无法读取时显示 –",
      response: "响应在线路上的字节数；当前记录未测量，显示 –",
      total: "首次发送调用 → 流结束；悬停整行可看输入/输出 token、压缩与重试详情"
    },
    running: "进行中",
    error: "失败"
  };

  // TimingView layout and typography (MIT), with a compact image-count column.
  const COLUMN_SHARES = ["6%", "22%", "6%", "6%", "8%", "6%", "5%", "6%", "11%", "7%", "7%", "10%"];
  // Scope the rule to the conversation containing this mounted view. Do not
  // opt into composer-overlay geometry just to hide its width controls.
  const HANDLE_STYLE = "@scope ([data-phase]:has(.request-plus-requests):not(:has([data-phase] .request-plus-requests))) to ([data-phase]){[data-width-handle]{display:none !important}}";
  const COMPOSER_FALLBACK_PX = 152, PANEL_BOTTOM_MARGIN_PX = 16;
  const TS = {
    root: {
      display: "flex",
      flexDirection: "column",
      gap: "10px",
      padding: "12px 14px",
      color: "var(--dsw-alias-label-primary)",
      boxSizing: "border-box",
      position: "relative",
      width: "100%",
      maxWidth: "100%",
      minWidth: 0,
      height: "100%",
      minHeight: 0
    },
    head: { display: "flex", alignItems: "baseline", gap: "10px", flexWrap: "wrap", flex: "0 0 auto", minWidth: 0 },
    title: { margin: 0, fontSize: "15px", fontWeight: 600, lineHeight: 1.4 },
    intro: { margin: 0, fontSize: "12.5px", lineHeight: "19px", color: "var(--dsw-alias-label-tertiary)", minWidth: 0, overflowWrap: "anywhere", flex: "0 0 auto" },
    spacer: { marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: "8px" },
    tile: { display: "inline-flex", alignItems: "baseline", gap: "5px" },
    tileLabel: { fontSize: "12px", color: "var(--dsw-alias-label-tertiary)" },
    tileValue: { fontSize: "12.5px", fontVariantNumeric: "tabular-nums" },
    // The rows scroll here and the header stays pinned to the top of this box.
    // The panel's measured bound is what normally sizes it; this viewport
    // expression only covers the frame before that measurement lands, since
    // the shell lays the view area out with `min-height: auto` while a session
    // is active. `maxHeight` never forces the box open, so a shorter parent
    // still wins.
    tableWrap: {
      flex: "1 1 auto",
      minHeight: 0,
      overflow: "auto",
      maxHeight: "calc(100vh - 232px)"
    },
    // Fills the panel via the column shares below. An auto layout would size
    // each column to its own content, which both left the panel half empty and
    // handed the widest value (the size pair) the widest column. `separate`
    // with zero spacing is deliberate: a collapsed border does not paint on a
    // sticky header cell, so the header rule is drawn with a shadow instead.
    table: { borderCollapse: "separate", borderSpacing: 0, width: "100%", fontSize: "12px", tableLayout: "fixed" },
    th: {
      textAlign: "right",
      padding: "4px 6px",
      cursor: "help",
      color: "var(--dsw-alias-label-tertiary)",
      fontWeight: 500,
      borderBottom: "0.5px solid var(--dsw-alias-border-l2)",
      whiteSpace: "nowrap",
      position: "sticky",
      top: 0,
      zIndex: 2,
      background: "var(--dsw-alias-bg-base)",
      boxShadow: "inset 0 -0.5px 0 var(--dsw-alias-border-l2)"
    },
    thLeft: { textAlign: "left" },
    td: {
      textAlign: "right",
      padding: "4px 6px",
      borderBottom: "0.5px solid var(--dsw-alias-border-l1)",
      fontVariantNumeric: "tabular-nums",
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis"
    },
    tdLeft: { textAlign: "left" },
    mono: { fontFamily: "var(--ds-font-family-code)", fontSize: "11.5px" },
    dim: { color: "var(--dsw-alias-label-tertiary)" },
    errorText: { color: "var(--dsw-alias-state-error-primary)" },
    chip: {
      display: "inline-block",
      border: "0.5px solid var(--dsw-alias-border-l3)",
      borderRadius: "4px",
      padding: "0 4px",
      marginLeft: "6px",
      fontSize: "10px",
      color: "var(--dsw-alias-label-secondary)"
    },
    button: {
      border: "0.5px solid var(--dsw-alias-border-l3)",
      background: "transparent",
      color: "var(--dsw-alias-label-primary)",
      borderRadius: "14px",
      height: "26px",
      padding: "0 10px",
      font: "inherit",
      fontSize: "12px",
      cursor: "pointer"
    }
  };
  const SKIP_COPY = { disabled: "渠道未开启", "below-threshold": "未达到阈值", "already-encoded": "已有请求编码",
    "no-benefit": "压缩未变小", "compression-error": "压缩失败，原样发送" };
  const STATUS_COPY = { running: "进行中", complete: "完成", error: "失败", cancelled: "已取消", interrupted: "已中断" };
  function formatMs(value) {
    if (value === null || value === undefined) return "–";
    if (value < 1000) return `${Math.round(value)}ms`;
    return `${(value / 1000).toFixed(2)}s`;
  }

  /** Format a byte count for a column that must stay narrow. */
  function formatBytes(value) {
    if (value === null || value === undefined) return "–";
    if (value < 1024) return `${value}B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)}KB`;
    return `${(value / (1024 * 1024)).toFixed(2)}MB`;
  }
  function formatClock(timestamp) {
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return "–";
    const date = new Date(timestamp);
    const pad = (value) => String(value).padStart(2, "0");
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function timingMeasurement(row) {
    const generationMs = Number.isFinite(row.totalMs) && Number.isFinite(row.firstTokenMs) && row.totalMs >= row.firstTokenMs
      ? row.totalMs - row.firstTokenMs : null;
    const promptTokens = Number.isFinite(row.cacheReadTokens) && Number.isFinite(row.inputTokens)
      ? row.cacheReadTokens + row.inputTokens : null;
    return { ...row, sendMs: null, serverMs: null, ttftMs: null, toFirstTokenMs: row.firstTokenMs,
      generationMs, tokensPerSecond: generationMs > 0 && Number.isFinite(row.outputTokens) ? row.outputTokens * 1000 / generationMs : null,
      cacheHitPercent: promptTokens > 0 ? row.cacheReadTokens / promptTokens * 100 : null,
      responseBytes: null, responseEncoding: null };
  }
  function formatRequest(item) {
    if (!Number.isFinite(item.sentBytes)) return "–";
    return item.encoding && Number.isFinite(item.originalBytes)
      ? `${formatBytes(item.originalBytes)}→${formatBytes(item.sentBytes)}` : formatBytes(item.sentBytes);
  }
  function requestDetail(item) {
    const parts = [STATUS_COPY[item.status] ?? "–"];
    if (item.api) parts.push(item.api);
    if (Number.isFinite(item.httpStatus)) parts.push(`HTTP ${item.httpStatus}`);
    if (Number.isFinite(item.originalBytes)) parts.push(`压缩前 ${item.originalBytes} bytes`);
    if (Number.isFinite(item.sentBytes)) parts.push(`最后一次发送 ${item.sentBytes} bytes`);
    if (Number.isFinite(item.savedPercent)) parts.push(`节省 ${item.savedPercent.toFixed(1)}%`);
    if (item.skipReason) parts.push(SKIP_COPY[item.skipReason] ?? "原样发送");
    for (const [key, label] of [["inputTokens", "输入"], ["outputTokens", "输出"], ["cacheReadTokens", "缓存读取"]])
      if (Number.isFinite(item[key])) parts.push(`${label} ${item[key]} tokens`);
    if (item.attempts?.length > 1) parts.push(`${item.attempts.length} 次发送`);
    for (const [index, attempt] of (item.attempts ?? []).entries()) parts.push(`发送 ${index + 1}：${attempt.encoding ?? "原样"} · ${formatBytes(attempt.sentBytes)} · HTTP ${attempt.httpStatus ?? "–"} · 等待响应头 ${formatMs(attempt.headersMs)}`);
    return parts.join(" · ");
  }
  function RequestTable({ rows }) {
    const columns = TIMING_COPY.column;
    const headerCells = [
      h("th", { key: "time", scope: "col", style: { ...TS.th, ...TS.thLeft }, title: TIMING_COPY.hint.time }, columns.time),
      h("th", { key: "route", scope: "col", style: { ...TS.th, ...TS.thLeft }, title: TIMING_COPY.hint.route }, columns.route),
      ...[["send", TS.th], ["server", TS.th], ["toFirstToken", TS.th], ["generation", TS.th], ["throughput", TS.th],
        ["cache", TS.th], ["request", TS.th], ["images", { ...TS.th, padding: "4px 2px", overflow: "hidden", textOverflow: "ellipsis" }],
        ["response", TS.th], ["total", TS.th]].map(([key, style]) =>
        h("th", { key, scope: "col", style, title: TIMING_COPY.hint[key === "throughput" ? "generation" : key] }, columns[key])),
    ];
    const measurements = rows.map(timingMeasurement);
    return h("table", { style: TS.table },
      h("colgroup", null, COLUMN_SHARES.map((width, index) => h("col", { key: index, style: { width } }))),
      h("thead", null, h("tr", null, headerCells)),
      h("tbody", null, measurements.slice().reverse().map(item => h("tr", { key: item.id, title: requestDetail(item) },
        h("td", { style: { ...TS.td, ...TS.tdLeft, ...TS.mono, ...TS.dim } }, formatClock(item.startedAt)),
        h("td", { style: { ...TS.td, ...TS.tdLeft } },
          h("span", null, item.provider ?? "–"),
          item.model == null ? null : h("span", { style: { ...TS.mono, ...TS.dim } }, ` ${item.model}`),
          item.purpose == null ? null : h("span", { style: TS.chip }, item.purpose),
          item.encoding ? h("span", { style: TS.chip, title: TIMING_COPY.hint.request }, item.encoding) : null,
          item.status === "running" ? h("span", { style: TS.chip }, TIMING_COPY.running) : null,
          item.status === "error" ? h("span", { style: { ...TS.chip, ...TS.errorText } }, TIMING_COPY.error) : null,
          ["cancelled", "interrupted"].includes(item.status) ? h("span", { style: { ...TS.chip, ...TS.dim } }, STATUS_COPY[item.status]) : null),
        h("td", { style: TS.td }, formatMs(item.sendMs)),
        h("td", { style: { ...TS.td, ...TS.dim } }, formatMs(item.serverMs)),
        h("td", { style: TS.td, title: TIMING_COPY.hint.toFirstToken }, formatMs(item.toFirstTokenMs)),
        h("td", { style: TS.td }, formatMs(item.generationMs)),
        h("td", { style: TS.td }, item.tokensPerSecond === null ? "–" : item.tokensPerSecond.toFixed(1)),
        h("td", { style: { ...TS.td, ...(item.cacheHitPercent === null ? TS.dim : {}) },
          title: item.cacheHitPercent === null ? "提供方未返回完整缓存用量" : `缓存读取 ${item.cacheReadTokens} / 未缓存输入 ${item.inputTokens} token（提示词合计 ${item.cacheReadTokens + item.inputTokens}）` },
          item.cacheHitPercent === null ? "–" : `${item.cacheHitPercent.toFixed(1)}%`),
        h("td", { style: TS.td, title: TIMING_COPY.hint.request + " · " + requestDetail(item) }, formatRequest(item)),
        h("td", { style: { ...TS.td, padding: "4px 2px" }, title: TIMING_COPY.hint.images }, Number.isSafeInteger(item.imageCount) && item.imageCount >= 0 ? item.imageCount : "–"),
        h("td", { style: TS.td, title: TIMING_COPY.hint.response }, "–"),
        h("td", { style: TS.td }, formatMs(item.totalMs))))));
  }
  function RequestView({ ctl, sessionId }) {
    const [state, setState] = React.useState({ sessionId, rows: [], loading: true });
    const [revision, setRevision] = React.useState(0);
    const rootRef = React.useRef(null), [maxHeight, setMaxHeight] = React.useState(null);
    React.useEffect(() => {
      if (typeof sessionId !== "string" || !sessionId) { setState({ sessionId, rows: [], loading: false }); return; }
      let alive = true, timer;
      const abort = new AbortController();
      setState(value => ({ ...value, sessionId, rows: value.sessionId === sessionId ? value.rows : [], loading: true, error: null }));
      const poll = async () => {
        try {
          const payload = await ctl.loadRequests(sessionId, abort.signal);
          if (alive) setState({ ...payload, sessionId, loading: false, error: null });
        } catch (error) { if (alive) setState(value => ({ ...value, loading: false, error: error.message })); }
        if (alive) timer = setTimeout(poll, 2000);
      };
      void poll();
      return () => { alive = false; clearTimeout(timer); abort.abort(); };
    }, [ctl, sessionId, revision]);
    React.useEffect(() => {
      if (typeof window.addEventListener !== "function") return;
      const measure = () => {
        const node = rootRef.current;
        if (node === null || typeof node.getBoundingClientRect !== "function") return;
        const rect = node.getBoundingClientRect();
        if (rect.top <= 0) return;
        let composer = COMPOSER_FALLBACK_PX;
        if (typeof getComputedStyle === "function") {
          const declared = Number.parseFloat(getComputedStyle(node).getPropertyValue("--dsh-composer-height"));
          if (Number.isFinite(declared) && declared > 0) composer = declared;
        }
        setMaxHeight(Math.max(200, window.innerHeight - rect.top - composer - PANEL_BOTTOM_MARGIN_PX));
      };
      measure(); window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }, []);
    React.useEffect(() => {
      const node = rootRef.current;
      if (node === null || typeof node.scrollIntoView !== "function") return;
      const reveal = () => node.scrollIntoView({ block: "start", inline: "nearest" });
      const frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(reveal) : undefined;
      if (frame === undefined) reveal();
      return () => { if (frame !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame); };
    }, [sessionId]);
    const current = state.sessionId === sessionId ? state : { rows: [], loading: true }, rows = current.rows;
    const latest = rows.length ? timingMeasurement(rows[rows.length - 1]) : null;
    return h("div", { className: "request-plus-requests", ref: rootRef, style: maxHeight === null ? TS.root : { ...TS.root, maxHeight } },
      h("style", null, HANDLE_STYLE),
      h("div", { style: TS.head }, h("h3", { style: TS.title }, TIMING_COPY.label),
        h("span", { style: TS.tile }, h("span", { style: TS.tileLabel }, TIMING_COPY.requests), h("span", { style: TS.tileValue }, String(rows.length))),
        latest === null ? null : h("span", { style: TS.tile }, h("span", { style: TS.tileLabel }, TIMING_COPY.latest),
          h("span", { style: TS.tileValue }, `${formatMs(latest.sendMs)} · ${formatMs(latest.ttftMs)} · ${formatMs(latest.generationMs)} · ${latest.tokensPerSecond === null ? "–" : latest.tokensPerSecond.toFixed(1)} tok/s`)),
        h("span", { style: TS.spacer }, h("button", { type: "button", style: TS.button, onClick: () => setRevision(value => value + 1) }, TIMING_COPY.refresh))),
      h("p", { style: TS.intro }, TIMING_COPY.intro),
      current.error ? h("p", { role: "alert", style: { ...TS.intro, ...TS.errorText } }, current.error) : null,
      current.persistent === false ? h("p", { role: "status", style: TS.intro }, "当前仅保存内存记录，重启后无法恢复。") : null,
      current.limit && rows.length >= current.limit ? h("p", { style: TS.intro }, "仅保留本会话最近 " + current.limit + " 条请求。") : null,
      rows.length ? h("div", { className: "rp-request-scroll", style: TS.tableWrap, "aria-busy": current.loading }, h(RequestTable, { rows }))
        : h("p", { style: TS.intro, role: "status" }, current.loading ? TIMING_COPY.loading : !sessionId ? "请选择一个会话。"
          : current.error ? "暂时无法读取请求记录，可以刷新重试。" : TIMING_COPY.empty));
  }
  function apply(ctx) {
    const ctl = createController(ctx);
    ctx.slots.inject("settings.section", () => ctx.slots.register({ name: "settings.section", id: NS, order: 30,
      label: () => "DSH 请求增强", inject: () => ({ ctl }) }, SettingsPage));
    ctx.slots.inject("conversation.view", () => ctx.slots.register({ name: "conversation.view", id: "request-plus-requests", order: 11,
      label: () => "请求耗时", inject: () => ({ ctl }) }, RequestView));
    ctx.slots.inject("shell.overlay", () => ctx.slots.register({ name: "shell.overlay", id: "request-plus-update", order: 30,
      inject: () => ({ ctl: ctl.updates }) }, UpdateOverlay));
  }
  return { name: NS, inject: ["slots", "remote", "remote.settings", "remote.llm"], apply, createController, parseImages, imageDraft, SettingsPage,
    RequestView, RequestTable, formatBytes, formatMs, timingMeasurement, isForcedCompressionEndpoint, imageOptimizationMode, createUpdateController, UpdateOverlay, UpdateSettings };
} });
