/* The start-up splash's logo: the app icon chosen in Settings › Appearance › App icon,
   else the bundled one. Loaded after #splash so it updates the logo before first paint,
   without waiting for the app's module graph. */
(() => {
  const internals = window.__TAURI_INTERNALS__;
  if (typeof internals?.invoke !== "function") return;
  // Settings windows load this page too, with the splash logo hidden: nothing to replace.
  if (document.documentElement?.dataset?.window === "settings") return;
  // Written by src/platform/appIcon.ts: without a custom icon the bundled logo shows right away.
  try {
    if (!window.localStorage.getItem("openidea.customAppIcon")) return;
  } catch {
    return;
  }
  const logos = [...document.querySelectorAll("img.splash-logo")];
  if (!logos.length) return;
  const bundled = logos.map((logo) => logo.getAttribute("src"));
  const show = () => {
    for (const logo of logos) logo.style.visibility = "";
  };
  // Keep the bundled logo from flashing while the stored icon is read.
  for (const logo of logos) logo.style.visibility = "hidden";
  const fallback = window.setTimeout(show, 500);
  Promise.resolve()
    .then(() => internals.invoke("app_icon_preview"))
    .then((png) => {
      if (typeof png !== "string" || !png) return;
      const src = `data:image/png;base64,${png}`;
      for (const [i, logo] of logos.entries()) {
        logo.addEventListener(
          "error",
          () => {
            const original = bundled[i];
            if (original) logo.src = original;
          },
          { once: true },
        );
        logo.src = src;
      }
    })
    .catch(() => {})
    .then(() => {
      window.clearTimeout(fallback);
      show();
    });
})();
