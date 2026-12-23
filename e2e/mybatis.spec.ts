import { expect, test, stubDesktop } from "./fixtures";

const base = "/dev/acme-api";
const java = base + "/inventory/src/main/java/com/demo/mapper/ProductMapper.java";
const xml = base + "/inventory/src/main/resources/mapper/support/ProductMapper.xml";
const other = base + "/legacy/src/main/resources/mapper/legacy/ProductMapper.xml";
const config = base + "/service/src/main/java/com/demo/InventoryConfiguration.java";
const code = "package com.demo.mapper;\n\npublic interface ProductMapper {\n    String findName(long id);\n}";
const mapping =
  '<mapper namespace="com.demo.mapper.ProductMapper">\n    <select id="findName" resultType="String">\n        SELECT name FROM product WHERE id = #{id}\n    </select>\n</mapper>';
const dao =
  '@MapperScan(basePackages={InventoryConfiguration.BASE},sqlSessionFactoryRef="inventoryFactory") class InventoryConfiguration { static final String BASE="com.demo.mapper"; static final String XML="classpath*:mapper/support/**/*.xml"; void init(){factory.setMapperLocations(new Resolver().getResources(XML));} }';

for (const mode of [
  "editor",
  "call",
  "split",
  "history",
  "left",
  "unified",
  "xml-diff",
  "call-diff",
  "call-no-xml",
] as const)
  test(`Mapper method gestures in ${mode}`, async ({ workbench: page }, info) => {
    await stubDesktop(page);
    await page.setViewportSize({ width: mode === "history" ? 1040 : 1340, height: 800 });
    await page.evaluate(
      async ({ base, java, xml, other, config, dao, code, mapping, mode }) => {
        const backendPath = "/src/editor/core/backend.ts";
        const { docBackend } = await import(backendPath);
        const backend = docBackend() as import("../src/editor/core/backend").MemoryBackend;
        const keymap = "/src/platform/keymap.ts";
        (await import(keymap)).applyKeymapSettings("intellij-macos", {});
        const themeMod = "/src/workbench/theme.ts";
        await (await import(themeMod)).setTheme(mode === "history" ? "dark" : "light");
        const files: Record<string, string> = { [java]: code, [xml]: mapping, [other]: mapping, [config]: dao };
        if (mode === "call-no-xml") {
          delete files[xml];
          delete files[other];
        }
        const servicePath = base + "/ProductService.java";
        files[servicePath] =
          "class ProductService {\n String get(ProductMapper mapper) {\n  return mapper.findName(42);\n }\n}";
        const source = mode.startsWith("call") ? servicePath : mode === "xml-diff" ? xml : java;
        const historical = (path: string) => files[path]?.replace("findName", "findOldName") ?? null;
        for (const [path, text] of Object.entries(files)) backend.files.set(path, text);
        const virtualPath = "/src/platform/virtualDocs.ts";
        const { gitRevisionOf } = await import(virtualPath);
        const open = backend.openVirtual.bind(backend);
        backend.openVirtual = async (uri) => {
          const rev = gitRevisionOf(uri);
          if (rev) backend.files.set(uri, historical(rev.path) ?? "");
          return open(uri);
        };
        const ipc = window.__ipc;
        Object.assign(ipc.handlers, {
          find_files_named: ({ name }: { name: string }) =>
            Object.keys(files).filter((p) => (mode !== "history" || p !== xml) && p.endsWith("/" + name)),
          fs_read_texts: ({ paths }: { paths: string[] }) => paths.map((p) => files[p]),
          fs_probe: () => ({ size: 100, binary: false, tooLarge: false }),
          vcs_file_at: ({ path }: { path: string }) => historical(path),
          lsp_virtual_document: ({ uri }: { uri: string }) => {
            const rev = gitRevisionOf(uri)!;
            return {
              uri,
              text: historical(rev.path),
              title: rev.path.split("/").pop(),
              languageId: rev.path.endsWith(".java") ? "java" : "xml",
              description: "HEAD",
              decompiled: false,
              encoding: "utf-8",
            };
          },
          vcs_revision_files: () => Object.keys(files).map((p) => p.slice(base.length + 1)),
          vcs_file_mode: () => "100644",
          vcs_diff_hunks: () => [],
          search_start: ({ onEvent }: { onEvent: unknown }) => {
            ipc.send(onEvent, { type: "file", file: { path: config, matches: [] } });
            ipc.send(onEvent, { type: "done", summary: { cancelled: false } });
          },
          lsp_goto_implementation: () => [],
          lsp_goto: ({ kind }: { kind: string }) =>
            kind === "definition"
              ? [{ path: java, range: { start: { line: 3, col: 11 }, end: { line: 3, col: 19 } } }]
              : [],
          lsp_references: () => ({
            locations: ["Order.java", "Caller.java"].map((name) => ({
              path: base + "/" + name,
              range: { start: { line: 0, col: 2 }, end: { line: 0, col: 10 } },
            })),
            incomplete: null,
          }),
        });
        const vcs = "/src/features/vcs/store.ts";
        (await import(vcs)).useVcs.setState({ root: base, roots: [base] });
        const service = "/src/workbench/contributions.ts";
        const { editorService } = await import(service);
        if (mode === "editor" || mode === "call") {
          await editorService().openFile(source, { focus: true });
          return;
        }
        const input = "/src/features/vcs/diffInput.ts";
        const { openDiff } = await import(input);
        await openDiff({
          path: source,
          left: { type: "rev", rev: "HEAD" },
          right: mode === "history" ? { type: "rev", rev: "abc123" } : { type: "worktree" },
          mode: mode === "unified" ? "unified" : "split",
        });
      },
      { base, java, xml, other, config, dao, code, mapping, mode },
    );
    const old = mode === "history" || mode === "left";
    const method = old ? "findOldName" : "findName";
    const pane = mode === "split" || mode.endsWith("-diff") ? ".cm-merge-b " : old ? ".cm-merge-a " : "";
    const click = async (prefix: string, implementation: boolean) => {
      const line = page
        .locator(prefix + ".cm-content:visible .cm-line")
        .filter({ hasText: method })
        .first();
      await expect(line).toBeVisible();
      const pos = await line.evaluate((el, name) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode;
          const i = node.textContent?.indexOf(name) ?? -1;
          if (i < 0) continue;
          const range = document.createRange();
          range.setStart(node, i);
          range.setEnd(node, i + name.length);
          const rect = range.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
        throw Error("missing identifier");
      }, method);
      await page.keyboard.down("Meta");
      if (implementation) await page.keyboard.down("Alt");
      await page.mouse.click(pos.x, pos.y);
      await page.keyboard.up("Alt");
      await page.keyboard.up("Meta");
    };
    const location = () =>
      page.evaluate(async () => {
        const service = "/src/workbench/contributions.ts";
        const ed = (await import(service)).editorService();
        const mod = "/src/platform/virtualDocs.ts";
        const path = ed.activePath() ?? "";
        const rev = (await import(mod)).gitRevisionOf(path);
        return [rev?.path ?? path, rev?.revision ?? null, ed.activeCursor()?.line];
      });
    const calls = async (prefix: string, label: string) => {
      await click(prefix, false);
      const popup = page.getByRole("dialog", { name: "Usages" });
      await expect(popup.getByTestId("usage-row")).toHaveCount(2, { timeout: 6500 });
      await expect(popup).toContainText("Caller.java");
      const query = await page.evaluate(
        () => window.__ipc.calls.filter((c) => c.cmd === "lsp_references").at(-1)?.args,
      );
      expect(query).toMatchObject({ pos: { line: 3 } });
      await page.screenshot({ path: info.outputPath(label + ".png") });
      await page.keyboard.press("Escape");
      await expect(popup).toBeHidden();
    };
    if (mode === "call-no-xml") {
      await click(pane, false);
      await expect.poll(location, { timeout: 6000 }).toEqual([java, null, 3]);
      return;
    }
    if (mode === "xml-diff") {
      await calls(pane, "xml-diff-usages");
      await click(pane, true);
      await expect.poll(location, { timeout: 6000 }).toEqual([java, null, 3]);
      return;
    }
    await calls(pane, "java-usages");
    await click(pane, true);
    await expect.poll(location, { timeout: 6000 }).toEqual([xml, old ? "HEAD" : null, 1]);
    await page.screenshot({ path: info.outputPath("xml.png") });
    await calls("", "xml-usages");
    await click("", true);
    await expect.poll(location, { timeout: 6000 }).toEqual([java, old ? "HEAD" : null, 3]);
  });
