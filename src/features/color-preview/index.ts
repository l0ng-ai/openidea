/**
 * Color swatches in the editor gutter: literals and resolved `var()` usages (Settings › Editor › General › Gutter Icons),
 * also painted behind their text with Settings › Editor › General › Appearance › Show CSS color preview as background.
 */
import { intentionProviders, registerEditorContribution } from "@/editor/api";
import { pluginColorPreview } from "./pluginColors";
import { lspColorPreview } from "./lspColors";
import { colorPreviewGutter } from "./gutter";
import { colorPreviewBackgrounds } from "./background";
import { isMarkupLanguage, STYLE_SHEETS } from "./colors";
import { convertColorIntentions } from "./convert";
import { closeColorPickerFor, disposeColorPicker } from "./ColorPicker";
import { ViewPlugin } from "@codemirror/view";

export function activate(): () => void {
  const unregister = registerEditorContribution({
    id: "colorPreview.gutter",
    order: 59,
    extensions: (ctx) => [
      colorPreviewGutter(ctx),
      colorPreviewBackgrounds(ctx),
      pluginColorPreview(ctx),
      lspColorPreview(ctx),
      ViewPlugin.define((view) => ({ destroy: () => closeColorPickerFor(view) })),
    ],
  });
  const unregisterConvert = registerEditorContribution({
    id: "colorPreview.convert",
    extensions: ({ language }) =>
      STYLE_SHEETS.has(language) || isMarkupLanguage(language)
        ? intentionProviders.of((view) => convertColorIntentions(view, language))
        : [],
  });
  return () => {
    unregister();
    unregisterConvert();
    disposeColorPicker();
  };
}
