/* global document, localStorage, location, navigator, sessionStorage, window */
// Keep this independent of the module graph: a dependency can fail before main.tsx runs.
(() => {
  const zh = navigator.language.toLowerCase().startsWith("zh");
  const text = zh
    ? {
        title: "OpenIDEA 无法启动",
        report: "请复制下方详情，并附在 GitHub 问题中。",
        link: "报告问题",
        copy: "复制详情",
        copied: "已复制",
        retry: "重试",
        manual: "无法复制。请选择下方详情并手动复制。",
        details: "启动错误详情",
        timeout: "启动未在 60 秒内完成。",
        outdatedMac:
          "这台 Mac 的系统网页引擎过旧：OpenIDEA 的界面运行在 macOS 自带的 WebKit 引擎上，需要 macOS 12 Monterey 或更高版本（引擎为 Safari 15.4 或更新）。macOS 11 Big Sur 上请先通过「软件更新」安装最新的 Safari 更新，OpenIDEA 会加载 Apple 随该更新暂存的新版 WebKit；若系统引擎仍低于 Safari 15.4，则无法启动。",
        outdated:
          "系统的 WebKitGTK 版本过旧：OpenIDEA 需要较新的 WebKitGTK（webkit2gtk-4.1）。请通过系统的包管理器更新后重新打开 OpenIDEA。",
      }
    : {
        title: "OpenIDEA could not start",
        report: "Copy the details below and include them in a GitHub issue.",
        link: "Report an issue",
        copy: "Copy details",
        copied: "Copied",
        retry: "Try again",
        manual: "Could not copy. Select the details below and copy them.",
        details: "Startup error details",
        timeout: "Startup did not finish within 60 seconds.",
        outdatedMac:
          "The system web engine on this Mac is too old: OpenIDEA's interface runs on macOS's built-in WebKit and needs macOS 12 Monterey or later (Safari 15.4 or newer). On macOS 11 Big Sur, install the latest Safari update in Software Update; OpenIDEA then loads the newer WebKit Apple stages alongside it. Without that update the system engine is too old to start.",
        outdated:
          "The system's WebKitGTK is too old: OpenIDEA needs a recent WebKitGTK (webkit2gtk-4.1). Update it with your package manager, then open OpenIDEA again.",
      };
  // The bundle targets Safari 15.4 (vite.config.ts), so an older system web engine can't
  // even parse it. structuredClone came with Safari 15.4, and WebKit's user agent doesn't
  // name its version.
  const outdated = () => typeof structuredClone !== "function";
  let failed = false;
  let ready = false;
  const describe = (reason) => {
    try {
      if (typeof reason?.stack === "string") {
        const message = String(reason);
        return reason.stack.includes(message) ? reason.stack : `${message}\n${reason.stack}`;
      }
      if (typeof reason === "string") return reason;
      // WebKit's fetch / network TypeErrors carry no stack and serialise to "{}".
      if (reason instanceof Error || typeof reason?.message === "string") {
        const name = typeof reason.name === "string" ? reason.name : "Error";
        return `${name}: ${reason.message}`;
      }
      return JSON.stringify(reason) || String(reason);
    } catch {
      return "Unknown startup error";
    }
  };
  const show = (reason) => {
    if (failed || ready) return;
    failed = true;
    window.clearTimeout(timer);
    document.documentElement.dataset.boot = "failed";
    const render = () => {
      const panel = document.createElement("section");
      panel.id = "boot-error";
      panel.className = "splash boot-error";
      panel.setAttribute("role", "alert");
      const title = document.createElement("h1");
      title.textContent = text.title;
      const hint = document.createElement("p");
      hint.textContent = outdated()
        ? `${/Mac/.test(navigator.userAgent) ? text.outdatedMac : text.outdated} ${text.report}`
        : text.report;
      const details = document.createElement("textarea");
      details.readOnly = true;
      details.setAttribute("aria-label", text.details);
      details.value = `OpenIDEA startup failure\n${navigator.userAgent}\n\n${describe(reason)}`;
      const actions = document.createElement("div");
      actions.className = "boot-error-actions";
      const copy = document.createElement("button");
      copy.type = "button";
      copy.textContent = text.copy;
      const status = document.createElement("p");
      status.setAttribute("role", "status");
      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(details.value);
          status.textContent = text.copied;
        } catch {
          details.focus();
          details.select();
          status.textContent = text.manual;
        }
      });
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = text.retry;
      retry.addEventListener("click", () => location.reload());
      const report = document.createElement("a");
      report.href = "https://github.com/l0ng-ai/openidea/issues/new?template=bug_report.yml";
      report.target = "_blank";
      report.rel = "noreferrer";
      report.textContent = text.link;
      actions.append(copy, retry, report);
      panel.append(title, hint, details, actions, status);
      document.getElementById("splash")?.remove();
      window.dispatchEvent(new Event("openidea:splash-removed"));
      document.body.appendChild(panel);
      copy.focus();
    };
    if (document.body) render();
    else document.addEventListener("DOMContentLoaded", render, { once: true });
  };
  // The scripts ship with the app, so one that fails to load was a passing fault of the web
  // engine (WebView2 short of memory): load the page again, once, before giving up.
  const RELOADED = "openidea.bootReloaded";
  const reload = () => {
    if (failed || ready) return false;
    try {
      if (sessionStorage.getItem(RELOADED)) {
        sessionStorage.removeItem(RELOADED);
        return false;
      }
      sessionStorage.setItem(RELOADED, "1");
    } catch {
      return false;
    }
    failed = true;
    window.clearTimeout(timer);
    location.reload();
    return true;
  };
  const onError = (event) => {
    const target = event.target;
    if (target?.tagName === "SCRIPT" || (target?.tagName === "LINK" && target.rel === "modulepreload")) {
      if (!reload()) show(`Could not load startup script: ${target.src || target.href}`);
    } else if (event.error || event.message) {
      // ResizeObserver defers undelivered notifications to the next frame; startup can
      // continue. Blink reports the loop as a bare message, WebKit (Tauri on Linux) as an
      // Error object — ignore both. No genuine startup failure carries these engine strings.
      const message = event.error?.message ?? event.message;
      if (
        message === "ResizeObserver loop completed with undelivered notifications." ||
        message === "ResizeObserver loop limit exceeded"
      )
        return;
      show(event.error || `${event.message}\n${event.filename || ""}:${event.lineno || 0}:${event.colno || 0}`);
    }
  };
  // An unhandled rejection doesn't stop startup by itself (a failed background request
  // rejects too); keep the first one for the timeout report instead of failing on it.
  let rejection;
  const onRejection = (event) => {
    if (rejection === undefined) rejection = describe(event.reason);
  };
  const onBootError = (event) => show(event.detail);
  const onReady = () => {
    ready = true;
    window.clearTimeout(timer);
    try {
      sessionStorage.removeItem(RELOADED);
    } catch {
      /* storage unavailable */
    }
    window.removeEventListener("error", onError, true);
    window.removeEventListener("unhandledrejection", onRejection);
    window.removeEventListener("openidea:boot-error", onBootError);
    window.removeEventListener("openidea:boot-ready", onReady);
    window.removeEventListener("openidea:boot-question", onQuestion);
    window.removeEventListener("openidea:boot-answer", onAnswer);
    document.removeEventListener("visibilitychange", onVisibility);
  };
  // The timeout counts only while the window shows and nothing waits for the user: a hidden
  // or covered window gets no animation frames, and the splash waits for those to finish
  // startup; a question asked over the splash (Trust Project) holds it until answered.
  let remaining = 60_000;
  let armedAt = 0;
  let timer;
  let questions = 0;
  const arm = () => {
    if (failed || ready || timer !== undefined || document.hidden || questions > 0) return;
    armedAt = Date.now();
    timer = window.setTimeout(
      () => show(rejection === undefined ? text.timeout : `${text.timeout}\n\nUnhandled rejection: ${rejection}`),
      remaining,
    );
  };
  const pause = () => {
    if (timer === undefined) return;
    window.clearTimeout(timer);
    timer = undefined;
    remaining -= Date.now() - armedAt;
  };
  const onVisibility = () => (document.hidden ? pause() : arm());
  const onQuestion = () => {
    questions += 1;
    pause();
  };
  const onAnswer = () => {
    questions = Math.max(0, questions - 1);
    arm();
  };
  arm();
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("error", onError, true);
  window.addEventListener("unhandledrejection", onRejection);
  window.addEventListener("openidea:boot-error", onBootError);
  window.addEventListener("openidea:boot-ready", onReady);
  window.addEventListener("openidea:boot-question", onQuestion);
  window.addEventListener("openidea:boot-answer", onAnswer);
})();

// Runs before the app's CSS loads: restores the last theme (theme.ts stores it)
// so a new window starts in it instead of flashing the light default.
// An external file because the CSP forbids inline scripts.
try {
  const root = document.documentElement;
  const addStyle = (id, css) => {
    const style = document.createElement("style");
    style.id = id;
    style.textContent = css;
    document.head.appendChild(style);
  };
  const last = JSON.parse(localStorage.getItem("openidea.theme") ?? "null");
  if (last?.theme) root.dataset.theme = last.theme;
  if (last?.contrast) root.dataset.contrast = last.contrast;
  // A built-in palette theme (Solarized, One) over its light / dark base (tokens.css).
  if (typeof last?.colorTheme === "string" && /^[a-z][a-z0-9-]*$/.test(last.colorTheme))
    root.dataset.colorTheme = last.colorTheme;
  // A plugin theme's stylesheet (plugins/bridge.ts), so the workbench doesn't
  // show the built-in theme until the plugin host answers.
  const plugin = JSON.parse(localStorage.getItem("openidea.pluginTheme") ?? "null");
  if (typeof plugin?.id === "string" && typeof plugin.css === "string" && !/[<\\]|url\(/i.test(plugin.css)) {
    addStyle("openidea-plugin-theme", plugin.css);
    root.dataset.pluginTheme = plugin.id;
    root.dataset.pluginThemeKind = root.dataset.theme = plugin.kind === "light" ? "light" : "dark";
    delete root.dataset.contrast;
    delete root.dataset.colorTheme;
  }
  // The splash's frame, text and accent colours, resolved by theme.ts (splash.css).
  const colors = [
    ["--boot-frame", last?.frame],
    ["--boot-island", last?.island],
    ["--boot-fg", last?.fg],
    ["--boot-fg-strong", last?.fgStrong],
    ["--boot-accent", last?.accent],
  ].filter(([, v]) => typeof v === "string" && /^#[0-9a-f]{3,8}$/i.test(v));
  if (colors.length) addStyle("openidea-boot-colors", `:root { ${colors.map(([k, v]) => `${k}: ${v};`).join(" ")} }`);
} catch {
  /* storage unavailable */
}
// Restores the last window's background image, glass and compact mode on the splash before
// the app's settings load (appearanceRuntime.ts writes this). The image is read through the
// host, as the app does, and kept in a splash-only variable so the app's later apply doesn't
// flicker it away.
try {
  const saved = JSON.parse(localStorage.getItem("openidea.startupAppearance") ?? "null");
  const root = document.documentElement;
  if (saved && typeof saved.path === "string" && saved.path) {
    if (saved.compact === true) root.dataset.compact = "";
    const fills = { scale: ["cover", "no-repeat"], plain: ["auto", "no-repeat"], tile: ["auto", "repeat"] };
    const anchors = [
      "top-left",
      "top",
      "top-right",
      "left",
      "center",
      "right",
      "bottom-left",
      "bottom",
      "bottom-right",
    ];
    const number = (value, fallback, min, max) =>
      typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
    const opacity = number(saved.opacity, 15, 0, 100);
    const fill = fills[saved.fill] ?? fills.scale;
    const anchor = anchors.includes(saved.anchor) ? saved.anchor.replace("-", " ") : "center";
    root.style.setProperty("--splash-background-image-opacity", String(opacity / 100));
    root.style.setProperty("--splash-background-image-size", fill[0]);
    root.style.setProperty("--splash-background-image-repeat", fill[1]);
    root.style.setProperty("--splash-background-image-position", anchor);
    const glass = saved.glass;
    if (glass && glass.enabled === true) {
      root.dataset.glass = "";
      root.style.setProperty("--glass-ui-solidity", String(number(glass.uiSolidity, 30, 0, 100) / 100));
      root.style.setProperty("--glass-popup-solidity", String(number(glass.popupSolidity, 50, 0, 100) / 100));
      root.style.setProperty("--glass-blur", `${number(glass.blur, 24, 0, 40)}px`);
      root.style.setProperty("--glass-saturation", `${number(glass.saturation, 180, 100, 300)}%`);
    }
    const internals = window.__TAURI_INTERNALS__;
    if (typeof internals?.invoke === "function") {
      let splashImageUrl = "";
      let splashRemoved = false;
      const releaseSplashImage = () => {
        splashRemoved = true;
        if (splashImageUrl) URL.revokeObjectURL(splashImageUrl);
        splashImageUrl = "";
        root.style.removeProperty("--splash-background-image");
        delete root.dataset.splashImage;
        window.removeEventListener("openidea:boot-ready", releaseSplashImage);
        window.removeEventListener("openidea:splash-removed", releaseSplashImage);
      };
      window.addEventListener("openidea:boot-ready", releaseSplashImage);
      window.addEventListener("openidea:splash-removed", releaseSplashImage);
      // Base64-to-blob conversion runs on the main thread: a 7 MB 4K PNG added ~150 ms to
      // startup, while a 4K JPEG (~0.8 MB) added ~15 ms. Skip images that large on the splash.
      const MAX_SPLASH_IMAGE_BYTES = 4 * 1024 * 1024;
      Promise.resolve()
        .then(() => internals.invoke("fs_probe", { path: saved.path }).catch(() => null))
        .then((probe) => {
          if (probe && typeof probe.size === "number" && probe.size > MAX_SPLASH_IMAGE_BYTES) return null;
          return internals.invoke("fs_read_image", { path: saved.path });
        })
        .then((dataUrl) => {
          if (splashRemoved) return;
          if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return;
          const comma = dataUrl.indexOf(",");
          if (comma < 0) return;
          const header = dataUrl.slice(5, comma);
          const type = header.split(";")[0] || "application/octet-stream";
          const body = dataUrl.slice(comma + 1);
          let bytes;
          if (header.endsWith(";base64")) {
            const binary = atob(body);
            bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
          } else {
            bytes = new TextEncoder().encode(decodeURIComponent(body));
          }
          const url = URL.createObjectURL(new Blob([bytes], { type }));
          splashImageUrl = url;
          root.style.setProperty("--splash-background-image", `url("${url}")`);
          root.dataset.splashImage = "";
        })
        .catch(() => {});
    }
  }
} catch {
  /* storage unavailable or malformed */
}
// Settings windows (`settings-<parent>`) load this page too: splash.css drops the logo for them.
if (window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label?.startsWith("settings-")) {
  document.documentElement.dataset.window = "settings";
}
