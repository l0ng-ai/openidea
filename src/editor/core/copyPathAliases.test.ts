import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { eclipseMacos } from "@/platform/keymaps/eclipse-macos";
import { eclipseWindows } from "@/platform/keymaps/eclipse-windows";
import { intellijMacos } from "@/platform/keymaps/intellij-macos";
import { intellijWindows } from "@/platform/keymaps/intellij-windows";
import { vscodeMacos } from "@/platform/keymaps/vscode-macos";
import { registerEditorActions } from "./actions";

const ALIASES: [string, string][] = [
  ["CopyPaths", "editor.copyPathReference"],
  ["CopyAbsolutePath", "project.copyAbsolutePath"],
  ["CopyFileName", "project.copyFileName"],
  ["CopyPathWithLineNumber", "editor.copyPathWithLineNumber"],
  ["CopyContentRootPath", "project.copyRelativePath"],
  ["CopySourceRootPath", "project.copySourceRootPath"],
  ["JsonCopyPointer", "editor.copyJsonPointer"],
];

let dispose: (() => void) | undefined;

beforeAll(() => {
  dispose = registerEditorActions();
});
afterAll(() => dispose?.());

describe("Copy Path IDEA aliases", () => {
  it.each(ALIASES)("maps IDEA's %s to %s", (ideaId, id) => expect(IDEA_ACTIONS[ideaId]).toBe(id));

  it.each([intellijMacos, intellijWindows, eclipseMacos, eclipseWindows, vscodeMacos])(
    "keeps the path actions visible in the keymap",
    (keymap) => {
      for (const [, id] of ALIASES) {
        if (
          id === "editor.copyPathWithLineNumber" ||
          id === "editor.copyAbsolutePathWithLineNumber" ||
          id === "editor.copyJsonPointer"
        )
          expect(keymap[id]).toEqual([]);
      }
    },
  );
});
