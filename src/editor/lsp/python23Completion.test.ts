import { EditorState } from "@codemirror/state";
import { afterEach, describe, expect, it } from "vitest";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "@/editor/core/cm/languages";
import { setInvokeRoute } from "@/platform/tauriCore";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { _clearPython23CompletionCache, python23CompletionSource } from "./python23Completion";
import { lspDoc } from "./lsp";

const python = await loadSupport(findLanguageDescription("Python", "legacy.py")!);

function context(text: string) {
  const state = completedSyntaxState(
    EditorState.create({
      doc: text,
      extensions: [
        python!,
        lspDoc.of({ doc: 1, path: "C:/project/legacy.py", language: "python", uiMode: "Python", readOnly: false }),
      ],
    }),
  );
  const pos = state.doc.length;
  return {
    state,
    pos,
    explicit: true,
    aborted: false,
    matchBefore: (regexp: RegExp) => {
      const before = state.sliceDoc(0, pos);
      const match = regexp.exec(before);
      return match ? { from: pos - match[0].length, to: pos, text: match[0] } : null;
    },
  } as Parameters<typeof python23CompletionSource>[0];
}

afterEach(() => {
  setInvokeRoute(null);
  useProject.setState({ settings: null });
  _clearPython23CompletionCache();
});

describe("Python 2.3 completion fallback", () => {
  it("offers Python 2.3 builtins and names from the current file", async () => {
    useProject.setState({
      settings: { languages: { python: { interpreter: "C:/Python23/python.exe" } } } as unknown as Settings,
    });
    setInvokeRoute((command, args) => {
      if (command === "sdk_python_interpreter") return Promise.resolve({ version: "2.3.7" });
      if (command === "sdk_python_sys_path") return Promise.resolve(["C:/Python23/Lib", "C:/Tribon"]);
      if (command === "fs_read_dir") {
        const path = (args as { path: string }).path;
        const names = path.endsWith("Python23/Lib")
          ? ["os.py"]
          : path.endsWith("/wxPython")
            ? ["wx.py"]
            : ["kcs_ui.py", "kcs_ui.pyc", "wxPython"];
        return Promise.resolve(names.map((name) => ({ name, kind: name === "wxPython" ? "dir" : "file" })));
      }
      if (command === "fs_read_text") {
        const path = (args as { path: string }).path;
        return Promise.resolve(
          path.endsWith("wx.py")
            ? "def GetApp():\n    pass\n"
            : "def Request():\n    pass\nclass CursorType(object):\n    pass\n",
        );
      }
      return Promise.resolve(null);
    });

    const result = await python23CompletionSource(context("from math import sqrt\nprint 'ready'\nanswer = 42\nraw"));

    expect(result?.options.map((option) => option.label)).toContain("raw_input");
    for (const name of ["basestring", "bool", "dict", "enumerate", "object", "property", "super", "WindowsError"])
      expect(result?.options.map((option) => option.label)).toContain(name);
    expect(result?.options.map((option) => option.label)).toContain("sqrt");
    expect(result?.options.map((option) => option.label)).toContain("answer");
    expect(result?.from).toBe("from math import sqrt\nprint 'ready'\nanswer = 42\n".length);

    const module = await python23CompletionSource(context("import ti"));
    expect(module?.options.map((item) => item.label)).toContain("time");
    const builtinMembers = await python23CompletionSource(context("import time\ntime."));
    expect(builtinMembers?.options.map((item) => item.label)).toContain("sleep");
    const thirdPartyMembers = await python23CompletionSource(context("import kcs_ui\nkcs_ui."));
    expect(thirdPartyMembers?.options.map((item) => item.label)).toContain("Request");
    expect(thirdPartyMembers?.options.map((item) => item.label)).toContain("CursorType");
    const aliasedMembers = await python23CompletionSource(context("import kcs_ui as kcs\nkcs."));
    expect(aliasedMembers?.options.map((item) => item.label)).toContain("Request");
    const nestedPackageMembers = await python23CompletionSource(context("from wxPython.wx import Get"));
    expect(nestedPackageMembers?.options.map((item) => item.label)).toContain("GetApp");
  });

  it("does not offer Python 2.3 names for a modern interpreter", async () => {
    useProject.setState({
      settings: { languages: { python: { interpreter: "C:/Python312/python.exe" } } } as unknown as Settings,
    });
    setInvokeRoute((command) => Promise.resolve(command === "sdk_python_interpreter" ? { version: "3.12.8" } : null));

    await expect(python23CompletionSource(context("raw"))).resolves.toBeNull();
  });
});
