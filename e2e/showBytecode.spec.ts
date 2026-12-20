import type { EditorView } from "@codemirror/view";
import { expect, stubDesktop, test } from "./fixtures";

// `javap -c -p -v` of the class below, compiled by javac 21.
const JAVAP =
  'Classfile /dev/acme-api/target/classes/com/acme/Orders$Line.class\n  Compiled from "Orders.java"\nclass com.acme.Orders$Line\n  minor version: 0\n  major version: 65\n  flags: (0x0020) ACC_SUPER\n  this_class: #8                          // com/acme/Orders$Line\n  super_class: #2                         // java/lang/Object\n  interfaces: 0, fields: 1, methods: 2, attributes: 3\nConstant pool:\n   #1 = Methodref          #2.#3          // java/lang/Object."<init>":()V\n   #2 = Class              #4             // java/lang/Object\n   #3 = NameAndType        #5:#6          // "<init>":()V\n   #4 = Utf8               java/lang/Object\n   #5 = Utf8               <init>\n   #6 = Utf8               ()V\n   #7 = Fieldref           #8.#9          // com/acme/Orders$Line.qty:I\n   #8 = Class              #10            // com/acme/Orders$Line\n   #9 = NameAndType        #11:#12        // qty:I\n  #10 = Utf8               com/acme/Orders$Line\n  #11 = Utf8               qty\n  #12 = Utf8               I\n  #13 = Utf8               Code\n  #14 = Utf8               LineNumberTable\n  #15 = Utf8               total\n  #16 = Utf8               (I)I\n  #17 = Utf8               SourceFile\n  #18 = Utf8               Orders.java\n  #19 = Utf8               NestHost\n  #20 = Class              #21            // com/acme/Orders\n  #21 = Utf8               com/acme/Orders\n  #22 = Utf8               InnerClasses\n  #23 = Utf8               Line\n{\n  int qty;\n    descriptor: I\n    flags: (0x0000)\n\n  com.acme.Orders$Line();\n    descriptor: ()V\n    flags: (0x0000)\n    Code:\n      stack=1, locals=1, args_size=1\n         0: aload_0\n         1: invokespecial #1                  // Method java/lang/Object."<init>":()V\n         4: return\n      LineNumberTable:\n        line 4: 0\n\n  int total(int);\n    descriptor: (I)I\n    flags: (0x0000)\n    Code:\n      stack=2, locals=2, args_size=2\n         0: aload_0\n         1: getfield      #7                  // Field qty:I\n         4: iload_1\n         5: imul\n         6: ireturn\n      LineNumberTable:\n        line 7: 0\n}\nSourceFile: "Orders.java"\nNestHost: class com/acme/Orders\nInnerClasses:\n  static #23= #8 of #20;                  // Line=class com/acme/Orders$Line of class com/acme/Orders\n';

async function openOrders(page: import("@playwright/test").Page, classFile: unknown) {
  const path = "/dev/acme-api/src/main/java/com/acme/Orders.java";
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backend);
    docBackend().files.set(
      path,
      [
        "package com.acme;",
        "",
        "public class Orders {",
        "  static class Line {",
        "    int qty;",
        "    int total(int price) {",
        "      return qty * price;",
        "    }",
        "  }",
        "}",
      ].join("\n"),
    );
    const service = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ service)).editorService().openFile(path);
  }, path);
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("static class Line");
  await editor.evaluate((el) => {
    const view = (el as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    // Inside Line.total().
    view.dispatch({ selection: { anchor: view.state.doc.line(7).from + 8 } });
    view.focus();
  });
  await stubDesktop(page);
  await page.evaluate(
    async ({ classFile, javap }) => {
      const range = (l1: number, c1: number, l2: number, c2: number) => ({
        start: { line: l1, col: c1 },
        end: { line: l2, col: c2 },
      });
      const symbol = (name: string, kind: string, r: ReturnType<typeof range>, children: unknown[] = []) => ({
        name,
        detail: null,
        kind,
        range: r,
        selection_range: r,
        children,
      });
      window.__ipc.handlers.doc_outline = () => [
        symbol("Orders", "class", range(2, 0, 9, 1), [
          symbol("Line", "class", range(3, 2, 8, 3), [symbol("total(int)", "method", range(5, 4, 7, 5))]),
        ]),
      ];
      window.__ipc.handlers.run_configs = () => [];
      window.__ipc.handlers.java_class_file = () => classFile;
      const backend = "/src/editor/core/backend.ts";
      const { docBackend } = await import(/* @vite-ignore */ backend);
      window.__ipc.handlers.lsp_virtual_document = ({ uri }) => {
        // The browser workbench's documents live in memory.
        docBackend().files.set(uri, javap);
        return {
          uri,
          text: javap,
          title: "Orders$Line.javap",
          description: "/dev/acme-api/target/classes/com/acme/Orders$Line.class",
          languageId: "plaintext",
          decompiled: false,
          encoding: "utf-8",
          hasBom: false,
          canReloadEncoding: false,
        };
      };
      const actions = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ actions)).executeAction("view.showBytecode");
    },
    { classFile, javap: JAVAP },
  );
}

test("Show Bytecode opens the javap output of the nested class at the caret", async ({ workbench: page }) => {
  await openOrders(page, {
    kind: "found",
    path: "/dev/acme-api/target/classes/com/acme/Orders$Line.class",
    stale: false,
  });
  const bytecode = page.locator(".cm-content").filter({ hasText: "class com.acme.Orders$Line" });
  await expect(bytecode).toBeVisible();
  await expect(bytecode).toHaveAttribute("aria-readonly", "true");
  await expect(bytecode).toContainText("major version: 65");
  await expect(page.getByRole("contentinfo", { name: "Status bar" })).toContainText("com.acme");
  const asked = await page.evaluate(() => window.__ipc.calls.find((c) => c.cmd === "java_class_file")?.args);
  expect(asked).toMatchObject({
    module: "",
    test: false,
    source: "/dev/acme-api/src/main/java/com/acme/Orders.java",
    binaryName: "com.acme.Orders$Line",
  });
});

test("Show Bytecode offers to build instead of showing an outdated class", async ({ workbench: page }) => {
  await openOrders(page, {
    kind: "found",
    path: "/dev/acme-api/target/classes/com/acme/Orders$Line.class",
    stale: true,
  });
  await expect(page.getByText("Orders$Line changed since it was compiled")).toBeVisible();
  await expect(page.getByRole("button", { name: "Build Module" })).toBeVisible();
  await expect(page.locator(".cm-content").filter({ hasText: "Constant pool" })).toHaveCount(0);
});
