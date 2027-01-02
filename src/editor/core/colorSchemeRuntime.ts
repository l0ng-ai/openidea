/**
 * Applies Settings › Editor › Color Scheme (scheme + attribute overrides) as one
 * stylesheet, and Editor › Font as the root's `--openidea-editor-*` font variables
 * and Typography Settings' `--fw-code` / `--fw-code-bold`, so every view of file text
 * follows them. Presentation Mode enlarges the font. When the IDE theme turns light or dark, a chosen
 * scheme of the other kind is switched back to the theme's own, unless it was chosen
 * in the same change as the theme (one Apply of both).
 */
import { Compartment, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useProject } from "@/platform/project";
import { editorFontVars, editorPrefs, fontWeightVars } from "@/platform/editorSettings";
import { schemeAfterThemeChange, schemeCss } from "@/platform/colorScheme";
import { call, commands, isTauri } from "@/platform/ipc";
import { wholePixelLetterSpacing } from "@/platform/fonts";
import { useSystemFontStore } from "@/platform/systemFonts";
import { useContributedSchemes } from "@/platform/themes";
import { isPresentationMode, presentationFont, usePresentationMode } from "@/workbench/presentationMode";

function fontVars(): Record<string, string> {
  const settings = useProject.getState().settings;
  const prefs = editorPrefs(settings);
  const large = isPresentationMode() ? presentationFont(settings?.editor) : null;
  const size = large ? `${large.fontSize}px` : "";
  const line = large ? `${large.lineHeight}px` : "";
  const fontSize = large?.fontSize ?? settings?.editor?.fontSize ?? 13;
  const spacing = prefs.wholePixelWidth
    ? wholePixelLetterSpacing(settings?.editor?.fontFamily, prefs.fallbackFont, fontSize)
    : null;
  const devicePixelRatio = typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
  // 1ch follows each editor's font size (zoom, Presentation Mode), so the spacing stays right.
  const letterSpacing =
    prefs.wholePixelWidth && spacing !== null
      ? `calc(round(down, 1ch + 0.01px, 1px / ${devicePixelRatio}) - 1ch)`
      : "0px";
  return {
    ...editorFontVars(settings),
    ...(large && { "--openidea-editor-font-size": size, "--openidea-editor-line-height": line }),
    // What a zoomed view adds its zoom to, over its own base size (`fontZoom`).
    "--openidea-presentation-size": size,
    "--openidea-presentation-line": line,
    "--openidea-editor-letter-spacing": letterSpacing,
    ...fontWeightVars(prefs.fontWeight, prefs.boldFontWeight),
  };
}

const remeasureTheme = EditorView.theme({});
const remeasureSlot = new Compartment();

/**
 * Makes a view read its line height again after the root's font variables changed.
 * `requestMeasure` skips it while the content's height is the same, as in a file shorter
 * than its pane; a theme change does not, so this turns an empty theme on or off.
 */
function remeasureFont(view: EditorView) {
  const slot = remeasureSlot.get(view.state);
  view.dispatch({
    effects:
      slot === undefined
        ? StateEffect.appendConfig.of(remeasureSlot.of(remeasureTheme))
        : remeasureSlot.reconfigure(slot === remeasureTheme ? [] : remeasureTheme),
  });
}

export function installColorScheme(): () => void {
  if (typeof document === "undefined") return () => {};
  const el = document.createElement("style");
  el.id = "openidea-editor-color-scheme";
  document.head.appendChild(el);
  const root = document.documentElement;
  const apply = () => {
    const settings = useProject.getState().settings;
    const prefs = editorPrefs(settings);
    const css = schemeCss(settings?.editor?.colorScheme, prefs.colorOverrides, undefined, prefs.customSchemes);
    if (el.textContent !== css) el.textContent = css;
    for (const [name, value] of Object.entries(fontVars()))
      if (!value) root.style.removeProperty(name);
      else if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
  };
  let kind = root.dataset.theme;
  // The scheme set by the latest settings change, until the next task: the theme's
  // `data-theme` change from the same change is observed before then.
  let picked: string | undefined;
  let clearPicked: ReturnType<typeof setTimeout> | undefined;
  const followTheme = () => {
    const next = root.dataset.theme;
    if (next === kind) return;
    const previous = kind;
    kind = next;
    const settings = useProject.getState().settings;
    if (!previous || !settings || (next !== "light" && next !== "dark")) return;
    if (picked !== undefined && picked === settings.editor?.colorScheme) return;
    const scheme = schemeAfterThemeChange(settings.editor?.colorScheme, next, editorPrefs(settings).customSchemes);
    if (scheme === null) return;
    if (!isTauri()) {
      useProject.setState({ settings: { ...settings, editor: { ...settings.editor, colorScheme: scheme } } });
      return;
    }
    call(commands.settingsSet("global", "editor.colorScheme", JSON.stringify(scheme))).then(
      (updated) => useProject.setState({ settings: updated }),
      (e) => console.warn("[color scheme] cannot follow the theme", e),
    );
  };
  apply();
  const unsubscribe = useProject.subscribe((s, prev) => {
    if (s.settings === prev.settings) return;
    apply();
    const scheme = s.settings?.editor?.colorScheme;
    if (scheme === prev.settings?.editor?.colorScheme) return;
    picked = scheme;
    clearTimeout(clearPicked);
    clearPicked = setTimeout(() => (picked = undefined));
  });
  const unsubscribePresentation = usePresentationMode.subscribe(() => {
    apply();
    for (const dom of document.querySelectorAll<HTMLElement>(".cm-editor")) {
      const view = EditorView.findFromDOM(dom);
      if (view) remeasureFont(view);
    }
  });
  // The installed font list arrives after startup and changes how a family resolves (`monoFontFamily`).
  const unsubscribeFonts = useSystemFontStore.subscribe(apply);
  // Theme plugins contribute schemes as they load, unload or update: re-apply while one is chosen.
  const unsubscribeSchemes = useContributedSchemes.subscribe(apply);
  // Whole-pixel character width depends on the display scale and the loaded faces.
  window.addEventListener("resize", apply);
  document.fonts?.addEventListener?.("loadingdone", apply);
  const observer =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          apply();
          followTheme();
        })
      : null;
  observer?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-contrast", "data-color-theme", "data-plugin-theme", "data-red-green"],
  });
  return () => {
    unsubscribe();
    unsubscribePresentation();
    unsubscribeFonts();
    unsubscribeSchemes();
    window.removeEventListener("resize", apply);
    document.fonts?.removeEventListener?.("loadingdone", apply);
    clearTimeout(clearPicked);
    observer?.disconnect();
    el.remove();
    for (const name of Object.keys(fontVars())) root.style.removeProperty(name);
  };
}
