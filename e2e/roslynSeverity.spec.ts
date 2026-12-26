/**
 * Roslyn's "Suppress or configure issues" (#7646). The host is stubbed at the IPC layer (no
 * language server runs; `crates/ide-host/tests/roslyn_editorconfig.rs` runs the real one): the
 * spec checks that the entries are listed by group and the chosen one is resolved and applied.
 */
import { expect, ipcCalls, openFromTree, stubDesktop, test } from "./fixtures";

const SHOTS = process.env.E2E_SHOTS;

test("severity entries open from the intention and apply from the keyboard", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(() => {
    const entry = (group: string, title: string) => ({
      title,
      kind: "quickfix",
      data: { CodeActionPath: ["Suppress or configure issues", group, title] },
    });
    const levels = ["None", "Silent", "Suggestion", "Warning", "Error"];
    window.__ipc.handlers.lsp_code_action_query = () => ({
      actions: [
        {
          title: "Suppress or configure issues",
          kind: "quickfix",
          isPreferred: false,
          disabledReason: null,
          edit: null,
          command: {
            title: "Suppress or configure issues",
            command: "roslyn.client.nestedCodeAction",
            arguments: [
              {
                NestedCodeActions: [
                  entry("Suppress CS8618", "in Source"),
                  ...levels.map((level) => entry("Configure CS8618 severity", level)),
                ],
              },
            ],
          },
          data: null,
          server: 1,
        },
      ],
      advertisedKinds: null,
    });
    window.__ipc.handlers.lsp_resolve_code_action = (args) => ({ ...(args.action as object), edit: { files: [] } });
    window.__ipc.handlers.lsp_resolve_command = () => null;
    window.__ipc.handlers.lsp_execute_code_action = () => [];
  });
  await editor.locator(".cm-line", { hasText: "return order.toDto()" }).click();
  await page.keyboard.press("Alt+Enter");
  const intentions = page.getByRole("dialog", { name: "Intentions", exact: true });
  await intentions.getByRole("option", { name: "Suppress or configure issues" }).click();

  const popup = page.getByRole("dialog", { name: "Suppress or configure issues", exact: true });
  await expect(popup.getByRole("option")).toHaveText(["in Source", "None", "Silent", "Suggestion", "Warning", "Error"]);
  await expect(popup.getByText("Configure CS8618 severity")).toBeVisible();
  await expect(popup.getByRole("listbox")).toBeFocused();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/a3-severity-list.png`, animations: "disabled" });
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(popup).toHaveCount(0);
  await expect
    .poll(() => ipcCalls(page, "lsp_execute_code_action"))
    .toMatchObject([
      {
        action: {
          title: "Error",
          data: { CodeActionPath: [expect.any(String), "Configure CS8618 severity", "Error"] },
        },
      },
    ]);
});
