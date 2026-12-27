import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { proseEditorAttributes } from "@/platform/ime";

/** CodeMirror reads the platform when it loads, so each platform needs its own copy of the module. */
async function autocorrectOn(platform: string, system: string, touch = false) {
  vi.stubGlobal("navigator", {
    platform,
    userAgent: `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36`,
    vendor: "",
    maxTouchPoints: 0,
  });
  try {
    const url = `${pathToFileURL("node_modules/@codemirror/view/dist/index.js").href}?${encodeURIComponent(platform)}`;
    const { EditorView } = (await import(/* @vite-ignore */ url)) as typeof import("@codemirror/view");
    const view = new EditorView({ extensions: EditorView.contentAttributes.of(proseEditorAttributes(touch)) });
    const value = view.contentDOM.getAttribute("autocorrect");
    view.destroy();
    return value;
  } finally {
    vi.unstubAllGlobals();
  }
}

it("leaves autocorrect unset on Windows, where Chromium loses input method commits with it off (#14195)", async () => {
  expect(await autocorrectOn("Win32", "Windows NT 10.0; Win64; x64")).toBeNull();
  expect(await autocorrectOn("Win32", "Windows NT 10.0; Win64; x64", true)).toBe("on");
});

it("keeps autocorrect off elsewhere", async () => {
  expect(await autocorrectOn("MacIntel", "Macintosh; Intel Mac OS X 10_15_7")).toBe("off");
  expect(await autocorrectOn("Linux x86_64", "X11; Linux x86_64")).toBe("off");
});
