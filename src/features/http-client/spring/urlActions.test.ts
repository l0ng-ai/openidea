import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { useProject } from "@/platform/project";
import { useContextMenuStore, type MenuItem } from "@/ui";
import { moduleDir } from "../endpointsWindow/model";
import { springControllers } from "./endpoints";
import { copyUrlAtCaret, springEditorExtension, urlActionsAtCaret } from "./editor";

const copied = vi.hoisted(() => [] as string[]);
vi.mock("@/platform/clipboard", () => ({ writeClipboardText: async (text: string) => void copied.push(text) }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...m,
    call: async (p: Promise<unknown>) => await p,
    commands: {
      ...m.commands,
      fsReadText: async (path: string) =>
        path.endsWith("/p/src/main/resources/application.properties")
          ? "server.port=9000\nserver.servlet.context-path=/shop\n"
          : null,
    },
  };
});

const JAVA = `@RestController
@RequestMapping("/api")
public class OrderController {
    static final String NAME = "orders";

    @GetMapping(value = {"/orders/{id}", "/o/{id}"}, produces = "application/json")
    public String one() { return "/not-a-mapping"; }

    @PostMapping(NAME)
    public void add() {}
}
`;

const KOTLIN = `@RestController
@RequestMapping("/api")
class OrderController {
    @GetMapping("/a", "/b")
    fun list() = "/nope"

    @RequestMapping(path = ["/c"], method = [RequestMethod.PUT])
    fun put() {}
}
`;

/** The source texts at the icon offsets. */
function iconed(source: string) {
  return springControllers(source)
    .flatMap((c) => [...c.urls, ...c.endpoints.flatMap((e) => e.urls)])
    .map((at) => source.slice(at, source.indexOf('"', at + 1) + 1));
}

const PATH = "/p/src/main/java/OrderController.java";

/** The editor, with the URL icons drawn, registered as the active one. */
async function withEditor(run: (view: EditorView) => Promise<void> | void) {
  const view = new EditorView({
    doc: JAVA,
    extensions: springEditorExtension({ doc: 1, path: PATH, language: "java", uiMode: null, readOnly: false }),
  });
  const handle = { view, ctx: { doc: 1, path: PATH, language: "java" } } as unknown as TextEditorHandle;
  _addEditor(handle);
  _setActiveEditor(handle);
  try {
    await vi.waitFor(() => expect(view.dom.querySelectorAll('button[aria-label="Actions for URL"]')).toHaveLength(3));
    await run(view);
  } finally {
    _removeEditor(handle);
    view.destroy();
  }
}

const labels = (items: MenuItem[]) => items.map((i) => ("label" in i && i.label) || ("action" in i && i.action));

describe("URL actions on a request mapping", () => {
  afterEach(() => {
    copied.length = 0;
    useContextMenuStore.setState({ menu: null });
  });

  it("marks only the path strings of mappings, in Java and Kotlin", () => {
    expect(iconed(JAVA)).toEqual(['"/api"', '"/orders/{id}"', '"/o/{id}"']);
    expect(iconed(KOTLIN)).toEqual(['"/api"', '"/a"', '"/b"', '"/c"']);
  });

  it.each([{ inlay: { urlPaths: false } }, { inlayHints: false }, { inlay: { disabledLanguages: ["java"] } }])(
    "hides the icons with %j in the inlay hint settings",
    async (editor) => {
      await withEditor(async (view) => {
        const icons = () => view.dom.querySelectorAll('button[aria-label="Actions for URL"]').length;
        useProject.setState({ settings: { editor } as never });
        await vi.waitFor(() => expect(icons()).toBe(0));
        useProject.setState({ settings: null });
        await vi.waitFor(() => expect(icons()).toBe(3));
      });
    },
  );

  it("copies the generated request's address, with server.port and the context path", async () => {
    await withEditor(async () => {
      await copyUrlAtCaret({ offset: JAVA.indexOf("/orders"), path: "/api/o/{id}" });
      await copyUrlAtCaret({ offset: JAVA.indexOf('"/api"') });
    });
    expect(copied).toEqual(["http://localhost:9000/shop/api/o/{{id}}", "http://localhost:9000/shop/api"]);
  });

  it("opens the popup at the caret and offers each path of the mapping", async () => {
    await withEditor((view) => {
      view.dispatch({ selection: { anchor: JAVA.indexOf("/orders") } });
      urlActionsAtCaret();
      const items = useContextMenuStore.getState().menu!.items.slice(1);
      expect(labels(items)).toEqual(["Copy Full URL", "Generate Request in HTTP Client", "http.showModuleEndpoints"]);
      const first = items[0] as { submenu: MenuItem[] };
      expect(labels(first.submenu)).toEqual(["/api/orders/{id}", "/api/o/{id}"]);
    });
  });

  it("takes a module to be the folder holding src/main", () => {
    expect(moduleDir("/r/core/src/main/java/A.java", null)).toBe("/r/core");
    expect(moduleDir("C:\\r\\app\\src\\main\\kotlin\\A.kt", null)).toBe("C:/r/app");
  });
});
