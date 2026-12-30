import type { ComponentType } from "react";
import { activate as editor } from "./editor/core";
import { activate as agents } from "./features/agents";
import { activateEditorWindow, EditorWindow } from "./editor/core/EditorWindow";
import { installLocaleSync } from "./features/app/locale";
import { installMenuBridge } from "./features/app/menuBridge";
import { trackRuntimeSettings } from "./features/settings/runtime";
import { activate as vim } from "./features/vim";
import { installKeyboardDispatcher } from "./platform/keymap";
import { activateList } from "./windowBoot";
import { registerOverlay } from "./workbench/contributions";
import { LanguagePopupHost } from "./workbench/LanguagePopup";

/**
 * Lightweight editor window of project window `parent`: one file or agent conversation, sharing
 * the parent's documents, language servers and agents, with no workbench chrome.
 */
export function bootEditorWindow(parent: string): ComponentType {
  activateList("editor window", [
    ["locale", installLocaleSync],
    ["settings", trackRuntimeSettings],
    ["vim", vim],
    ["menu", installMenuBridge],
    ["editor", editor],
    ["agents", agents],
    // The composer's code language list; the workbench gets it from the settings feature.
    ["languagePopup", () => registerOverlay({ id: "workbench.languagePopup", component: LanguagePopupHost })],
    ["editorWindow", () => activateEditorWindow(parent)],
  ]);
  installKeyboardDispatcher();
  return EditorWindow;
}
