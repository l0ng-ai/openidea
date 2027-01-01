import type { EditorView } from "@codemirror/view";
import { expect, stubDesktop, test } from "./fixtures";

test("Method Hierarchy marks the classes that define the method and those that inherit it", async ({
  workbench: page,
}) => {
  const path = "/dev/acme-api/Animals.java";
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backend);
    docBackend().files.set(
      path,
      [
        "class Animal {",
        "  void speak() {}",
        "}",
        "class Dog extends Animal {",
        "  void speak() {}",
        "}",
        "class Puppy extends Dog {",
        "}",
      ].join("\n"),
    );
    const service = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ service)).editorService().openFile(path);
  }, path);
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("Puppy");
  await editor.evaluate((el) => {
    const view = (el as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    // Inside Animal.speak().
    view.dispatch({ selection: { anchor: view.state.doc.line(2).from + 9 } });
    view.focus();
  });
  await stubDesktop(page);
  await page.evaluate(async (path) => {
    const range = (line: number, col: number, endLine = line, endCol = col + 5) => ({
      start: { line, col },
      end: { line: endLine, col: endCol },
    });
    const symbol = (
      name: string,
      kind: string,
      at: [number, number, number, number],
      nameAt: [number, number],
      children: unknown[] = [],
    ) => ({
      name,
      detail: null,
      kind,
      range: range(at[0], at[1], at[2], at[3]),
      selection_range: range(nameAt[0], nameAt[1], nameAt[0], nameAt[1] + name.length),
      children,
    });
    const outline = [
      symbol("Animal", "class", [0, 0, 2, 1], [0, 6], [symbol("speak()", "method", [1, 2, 1, 17], [1, 7])]),
      symbol("Dog", "class", [3, 0, 5, 1], [3, 6], [symbol("speak()", "method", [4, 2, 4, 17], [4, 7])]),
      symbol("Puppy", "class", [6, 0, 7, 1], [6, 6]),
    ];
    const type = (name: string, line: number) => ({
      name,
      path,
      detail: "com.example.animals",
      kind: "class",
      range: range(line, 0),
      selectionRange: range(line, 6, line, 6 + name.length),
      fromRanges: [],
    });
    window.__ipc.handlers.doc_outline = () => outline;
    window.__ipc.handlers.lsp_rooted_type_hierarchy = ({ direction }) => ({
      items: direction === "outgoing" ? [type("Dog", 3)] : [],
    });
    window.__ipc.handlers.lsp_type_hierarchy = ({ pos, direction }) =>
      direction === "outgoing" && (pos as { line: number }).line === 3 ? [type("Puppy", 6)] : [];
    const actions = "/src/platform/actions.ts";
    await (await import(/* @vite-ignore */ actions)).executeAction("navigate.methodHierarchy");
  }, path);

  const tree = page.getByRole("tree", { name: "Method hierarchy" });
  const root = tree.getByRole("treeitem").filter({ hasText: "Animal" }).first();
  await expect(root).toContainText("defines speak()");
  const dog = tree.getByRole("treeitem").filter({ hasText: "Dog" }).first();
  await expect(dog).toContainText("defines speak()");
  await dog.click();
  await page.keyboard.press("ArrowRight");
  await expect(tree.getByRole("treeitem").filter({ hasText: "Puppy" })).toContainText("inherits speak()");
  await expect(page.getByRole("tab", { name: "Method Hierarchy of Animal.speak" })).toBeVisible();
});
