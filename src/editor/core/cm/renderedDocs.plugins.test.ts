import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { java } from "@codemirror/lang-java";
import { useProject } from "@/platform/project";
import { setInvokeRoute } from "@/platform/tauriCore";
import { clipboardDocumentPath } from "./clipboard";
import { documentLanguage, renderDocComments, renderedDocsExtension, renderedDocAtTarget } from "./renderedDocs";
import { notifyRenderedDocsChanged } from "./renderedDocPlugins";

const DOC = ["/**", " * Books a room.", " */", "class Rooms {}"].join("\n");
const TRANSLATED = "<p>预订一个房间。</p>";

let view: EditorView | null = null;
let reply: string | null = null;
let calls: unknown[] = [];

beforeEach(() => {
  reply = null;
  calls = [];
  useProject.setState({ project: { root: "/proj", trusted: true } as never });
  setInvokeRoute((cmd, args) => {
    if (cmd === "plugin_rendered_doc") {
      calls.push(args);
      return Promise.resolve(reply);
    }
    return Promise.resolve(null);
  });
});

afterEach(() => {
  view?.destroy();
  view = null;
  setInvokeRoute(null);
  useProject.setState({ project: null });
});

function open(path = "/proj/src/A.java") {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: DOC,
      extensions: [
        java(),
        renderedDocsExtension,
        renderDocComments.of(true),
        clipboardDocumentPath.of(path),
        documentLanguage.of("java"),
      ],
    }),
  });
  return view;
}

const widget = (v: EditorView) => v.dom.querySelector<HTMLElement>(".cm-openidea-renderedDoc")!;

it("renders the plugin's translated HTML and toggles back when the answer changes", async () => {
  reply = TRANSLATED;
  const v = open();
  await vi.waitFor(() => expect(calls.length).toBe(1));
  expect(calls[0]).toMatchObject({
    path: "/proj/src/A.java",
    language: "java",
    style: "block",
    start: 0,
    end: DOC.indexOf("*/") + 2,
    text: DOC.slice(0, DOC.indexOf("*/") + 2),
  });
  await vi.waitFor(() => expect(widget(v).textContent).toContain("预订一个房间。"));
  expect(widget(v).innerHTML).toBe(TRANSLATED);

  // Right-click metadata follows the shown HTML: translated while the plugin's answer is active.
  const menu = renderedDocAtTarget(widget(v).querySelector("p"));
  expect(menu).toMatchObject({ path: "/proj/src/A.java", language: "java", translated: true });

  const measure = vi.spyOn(v, "requestMeasure");
  reply = null;
  notifyRenderedDocsChanged("/proj/src/A.java", ["*"]);
  await vi.waitFor(() => expect(widget(v).textContent).toContain("Books a room."));
  expect(calls.length).toBe(2);
  // The widget's height may have changed (translation shorter or longer): measure again.
  expect(measure).toHaveBeenCalled();
  const original = renderedDocAtTarget(widget(v).querySelector("p"));
  expect(original).toMatchObject({ translated: false });
  expect(widget(v).querySelector(".cm-openidea-renderedDocSections")).toBeNull();
});

it("sanitizes plugin HTML before showing it", async () => {
  reply = '<p>译文<script>alert(1)</script></p><img src="https://evil.test/x.png">';
  const v = open("/proj/src/B.java");
  await vi.waitFor(() => expect(widget(v).textContent).toContain("译文"));
  expect(widget(v).innerHTML).not.toContain("<script");
  expect(widget(v).innerHTML).not.toContain("<img");
});

it("shows nothing from the plugin in an untrusted project", async () => {
  useProject.setState({ project: { root: "/proj", trusted: false } as never });
  reply = TRANSLATED;
  const v = open("/proj/src/C.java");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls.length).toBe(0);
  expect(widget(v).textContent).toContain("Books a room.");
});
