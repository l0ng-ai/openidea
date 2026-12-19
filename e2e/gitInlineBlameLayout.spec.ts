import type { EditorView } from "@codemirror/view";
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

test("inline blame keeps the caret row and the next row in place", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(async () => {
    const store = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ store);
    const root = "/dev/acme-api";
    useVcs.setState({ available: true, statusLoaded: true, root, repo: root, roots: [root] });
    window.__ipc.handlers.vcs_file_at = () => "Committed file";
    window.__ipc.handlers.vcs_blame = () => [
      { commit: "a".repeat(40), author: "Demo Author", timeMs: Date.UTC(2026, 4, 3), summary: "Add build" },
    ];
  });

  const content = editor.locator(".cm-content");
  await content.evaluate((element) => {
    const view = (element as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.line(1).to } });
  });
  const blame = content.locator(".cm-vcs-inline-blame-inner");
  const rows = () =>
    content.locator(".cm-line").evaluateAll((lines) =>
      lines.slice(0, 2).map((line) => {
        const { top, height } = line.getBoundingClientRect();
        return { top, height };
      }),
    );
  for (const [fontSize, lineHeight] of [
    [14, 20],
    [18, 22],
    [13, 16],
    [18, 16],
  ]) {
    const setBlame = (inlineBlame: boolean) =>
      page.evaluate(
        async ({ fontSize, lineHeight, inlineBlame }) => {
          const project = "/src/platform/project.ts";
          const { useProject } = await import(/* @vite-ignore */ project);
          const { settings } = useProject.getState();
          useProject.setState({
            settings: {
              ...settings,
              editor: { ...settings?.editor, fontFamily: "Menlo", fontSize, lineHeight },
              vcs: { git: { inlineBlame } },
            },
          });
        },
        { fontSize, lineHeight, inlineBlame },
      );

    await setBlame(false);
    await expect(blame).toHaveCount(0);
    await expect(content).toHaveCSS("font-size", `${fontSize}px`);
    await expect(content).toHaveCSS("line-height", `${lineHeight}px`);
    const before = await rows();
    await setBlame(true);
    await expect(blame).toBeVisible();
    expect(before).toHaveLength(2);
    expect(await rows(), `${fontSize}/${lineHeight}`).toEqual(before);
    await expect(editor.locator(".cm-cursor-primary")).toBeVisible();
  }
});

test("right-clicking the inline blame opens the editor menu", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(async () => {
    const store = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ store);
    const root = "/dev/acme-api";
    useVcs.setState({ available: true, statusLoaded: true, root, repo: root, roots: [root] });
    window.__ipc.handlers.vcs_file_at = () => "Committed file";
    window.__ipc.handlers.vcs_blame = () => [
      { commit: "a".repeat(40), author: "Demo Author", timeMs: Date.UTC(2026, 4, 3), summary: "Add build" },
    ];
    const project = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ project);
    const { settings } = useProject.getState();
    useProject.setState({ settings: { ...settings, vcs: { git: { inlineBlame: true } } } });
  });
  const content = editor.locator(".cm-content");
  await content.evaluate((element) => {
    const view = (element as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.line(1).to } });
  });
  const blame = content.locator(".cm-vcs-inline-blame-inner");
  await expect(blame).toBeVisible();
  await blame.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(menu.getByRole("menuitem", { name: /^Show Context Actions/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Select All" })).toHaveCount(0);
});
