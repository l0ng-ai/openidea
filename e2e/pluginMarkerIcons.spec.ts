import { expect, stubDesktop, test } from "./fixtures";

test("plugin markers render names and package SVG variants and keep the indexed target chooser", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const pluginsPath = "/src/features/plugins/backend.ts";
    const storePath = "/src/features/plugins/store.ts";
    const projectionPath = "/src/features/plugins/projection.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const { pluginsBackend, setPluginsBackend } = await import(pluginsPath);
    const { usePlugins } = await import(storePath);
    const { syncUiContributions } = await import(projectionPath);
    const source = "/dev/acme-api/markers.txt";
    const files = docBackend().files;
    files.set(source, "run marker\nbuiltin marker\npackage marker\n😀 mapping key\n");
    files.set("/dev/acme-api/target-a.txt", "first target\n");
    files.set("/dev/acme-api/target-b.txt", "second target\n");
    const range = { start: { line: 0, col: 0 }, end: { line: 0, col: 5 } };
    window.__ipc.handlers.plugin_line_markers = () => ({
      markers: [
        { pluginId: "hello", line: 0, icon: "run", tooltip: "Run marker", target: null },
        { pluginId: "hello", line: 1, icon: "database", tooltip: "Database marker", target: null },
        { pluginId: "hello", line: 2, icon: "icons/resource.svg", tooltip: "Package marker", target: null },
      ],
      late: [],
    });
    window.__ipc.handlers.plugin_navigation_markers = () => [
      {
        path: source,
        version: 0,
        markers: [
          {
            range: { start: { line: 3, col: 3 }, end: { line: 3, col: 10 } },
            targets: ["target-a.txt", "target-b.txt"].map((name) => ({ path: `/dev/acme-api/${name}`, range })),
          },
        ],
      },
    ];
    window.__ipc.handlers.fs_read_text = (args) => files.get(String(args.path)) ?? "";
    window.__ipc.handlers.fs_probe = () => ({ size: 64, binary: false, tooLarge: false });
    window.__ipc.handlers.window_is_fullscreen = () => false;
    const base = pluginsBackend();
    setPluginsBackend({
      ...base,
      assets: async () => [
        [
          "markerIcon/resource/light",
          '<svg viewBox="0 0 16 16"><rect width="12" height="12" x="2" y="2" fill="#087faa"/></svg>',
        ],
        ["markerIcon/resource/dark", '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#5bd1e8"/></svg>'],
      ],
    });
    const { ui, plugins } = usePlugins.getState();
    syncUiContributions(
      [
        ...ui,
        {
          pluginId: "hello",
          point: "markerIcons",
          key: "resource",
          decl: { id: "resource", icon: "icons/resource.svg" },
        },
      ],
      plugins,
    );
    await editorService().openFile(source);
  });
  const markers = page.locator(".cm-openidea-iconArea");
  await expect(markers.locator('[title="Run marker"] svg')).toHaveAttribute("data-icon", "gutter-run");
  await expect(markers.locator('[title="Database marker"] svg')).toHaveAttribute("data-icon", "database");
  const custom = markers.locator('[title="Package marker"] svg');
  await expect(custom).toHaveAttribute("data-icon", /^ext:pluginIcon\/hello\//);
  // CodeMirror clips every gutter column to its width (`overflow: hidden`), so an icon wider than
  // the column loses its edges: each line-marker icon stays inside the shared icon area.
  const outside = await markers.evaluate((column) => {
    const bounds = column.getBoundingClientRect();
    return [...column.querySelectorAll("svg")].filter((svg) => {
      const box = svg.getBoundingClientRect();
      return box.left < bounds.left - 0.5 || box.right > bounds.right + 0.5;
    }).length;
  });
  expect(outside).toBe(0);
  await page.evaluate(async () => {
    const path = "/src/workbench/theme.ts";
    await (await import(path)).setTheme("dark");
  });
  await expect(custom.locator("circle")).toBeVisible();
  await expect(custom.locator("rect")).toBeHidden();
  await page.screenshot({ path: test.info().outputPath("markers-dark.png"), animations: "disabled" });
  await page.evaluate(async () => {
    const path = "/src/workbench/theme.ts";
    await (await import(path)).setTheme("light");
  });
  await expect(custom.locator("rect")).toBeVisible();
  await expect(custom.locator("circle")).toBeHidden();
  await page.screenshot({ path: test.info().outputPath("markers-light.png"), animations: "disabled" });
  await markers.locator('button[aria-label^="Go to mapping:"]').click();
  const chooser = page.getByRole("dialog", { name: "Choose Mapping Target" });
  await expect(chooser.getByRole("option")).toHaveCount(2);
  await page.screenshot({ path: test.info().outputPath("markers-chooser.png"), animations: "disabled" });
  await chooser.getByRole("option").filter({ hasText: "target-a.txt" }).click();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const path = "/src/workbench/contributions.ts";
        return (await import(path)).editorService().activePath();
      }),
    )
    .toBe("/dev/acme-api/target-a.txt");
});

test("plugin gutter action button updates icon and tooltip after running its command", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/review.rs";
    const files = docBackend().files;
    files.set(source, "fn review() {}\n");
    let reviewed = false;
    window.__ipc.handlers.plugin_language_visuals = () => ({
      version: 1,
      injections: [],
      colors: [],
      gutterActions: [
        [
          "review",
          {
            line: 0,
            icon: reviewed ? "implemented" : "run",
            tooltip: reviewed ? "Reviewed" : "Mark reviewed",
            command: "toggle",
            argument: null,
          },
        ],
      ],
    });
    window.__ipc.handlers.lsp_execute_command = () => {
      reviewed = true;
      return null;
    };
    window.__ipc.handlers.fs_read_text = (args) => files.get(String(args.path)) ?? "";
    window.__ipc.handlers.fs_probe = () => ({ size: 32, binary: false, tooLarge: false });
    window.__ipc.handlers.window_is_fullscreen = () => false;
    await editorService().openFile(source);
  });
  const button = page.locator(".cm-openidea-iconArea .cm-plugin-gutter-action");
  await expect(button).toHaveAttribute("aria-label", "Mark reviewed");
  await expect(button).toHaveAttribute("title", "Mark reviewed");
  await expect(button.locator("svg")).toHaveAttribute("data-icon", "gutter-run");
  await page.screenshot({ path: test.info().outputPath("gutter-action-before.png"), animations: "disabled" });
  await button.click();
  await expect(button).toHaveAttribute("aria-label", "Reviewed");
  await expect(button).toHaveAttribute("title", "Reviewed");
  await expect(button.locator("svg")).toHaveAttribute("data-icon", "gutter-implemented");
  await page.screenshot({ path: test.info().outputPath("gutter-action-after.png"), animations: "disabled" });
});

test("a plugin list picked from a gutter button drops down from that button, compact and untitled", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const bridgePath = "/src/features/plugins/bridge.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const { handlePluginEvent } = await import(bridgePath);
    const source = "/dev/acme-api/contract.rs";
    const files = docBackend().files;
    files.set(source, "fn first() {}\nfn service() {}\n");
    const action = (icon: string, tooltip: string, command: string) => ({
      line: 1,
      icon,
      tooltip,
      command,
      argument: null,
    });
    window.__ipc.handlers.plugin_language_visuals = () => ({
      version: 1,
      injections: [],
      colors: [],
      gutterActions: [
        ["impl", action("implemented", "Go to implementation", "impl")],
        ["logs", action("run", "Open logs", "logs")],
      ],
    });
    window.__ipc.handlers.plugin_answer_prompt = () => true;
    window.__ipc.handlers.lsp_execute_command = () =>
      new Promise((resolve) => {
        handlePluginEvent({
          type: "promptRequested",
          pluginId: "logs",
          promptId: "p1",
          prompt: {
            kind: "quickPick",
            title: "",
            multiple: false,
            anchor: { path: source, line: 1 },
            items: ["CK", "CK FWS", "INVOKE", "INVOKE FWS"].map((label) => ({ key: label, label, description: null })),
          },
        });
        window.__ipc.handlers.plugin_answer_prompt = () => {
          resolve(null);
          return true;
        };
      });
    window.__ipc.handlers.fs_read_text = (args) => files.get(String(args.path)) ?? "";
    window.__ipc.handlers.fs_probe = () => ({ size: 32, binary: false, tooLarge: false });
    window.__ipc.handlers.window_is_fullscreen = () => false;
    await editorService().openFile(source);
  });
  const logs = page.locator('.cm-plugin-gutter-action[aria-label="Open logs"]');
  await expect(logs).toBeVisible();
  await logs.click();
  const list = page.getByTestId("list-popup");
  await expect(list.getByRole("option")).toHaveText(["CK", "CK FWS", "INVOKE", "INVOKE FWS"]);
  await expect(list.locator("[class*=listHeader]")).toHaveCount(0);
  const button = (await logs.boundingBox())!;
  const popup = (await list.boundingBox())!;
  expect(Math.abs(popup.x - button.x)).toBeLessThanOrEqual(8);
  expect(popup.y).toBeGreaterThanOrEqual(button.y + button.height - 2);
  expect(popup.y).toBeLessThanOrEqual(button.y + button.height + 12);
  expect(popup.width).toBeLessThan(320);
  await page.screenshot({ path: test.info().outputPath("gutter-pick-at.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
});
