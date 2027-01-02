import type { Page } from "@playwright/test";
import type { AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const TASK: AgentTask = {
  id: "chip-alignment",
  title: "Chip alignment",
  provider: "codex",
  status: "ready",
  isolation: "local",
  model: null,
  cwd: "/dev/acme-api",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: [],
  commands: [],
  usage: null,
  queue: [],
};

const LONG_URL =
  "https://docs.example.com/very/long/documentation/path/that/must/truncate/with/ellipsis/inside/the/chip";

async function setChatTypography(
  page: Page,
  { chatUseUiFont, chatFontSize }: { chatUseUiFont: boolean; chatFontSize: number },
) {
  await page.evaluate(
    async ({ chatUseUiFont, chatFontSize }) => {
      const projectPath = "/src/platform/project.ts";
      const zoomPath = "/src/features/agents/fontZoom.ts";
      const { useProject } = await import(projectPath);
      const { resetAllAgentFontZoom } = await import(zoomPath);
      const settings = useProject.getState().settings;
      useProject.setState({
        settings: {
          ...settings,
          appearance: { ...settings?.appearance, useCustomFont: false, uiFontSize: 13 },
          editor: {
            ...settings?.editor,
            general: { ...settings?.editor?.general, wheelZoom: true },
          },
          agents: {
            ...settings?.agents,
            chatUseUiFont,
            chatFontSize,
            chatFontFamily: "Inter",
          },
        },
      });
      resetAllAgentFontZoom();
    },
    { chatUseUiFont, chatFontSize },
  );
}

interface ChipMetrics {
  baselineDiff: number;
  linesBaselineDiff: number | null;
  chipHeight: number;
  iconWidth: number;
}

async function measureChips(page: Page): Promise<{
  prLink: ChipMetrics;
  fileRef: ChipMetrics;
  truncatedLink: ChipMetrics;
  composerLink: ChipMetrics;
}> {
  return page.evaluate(() => {
    const baselineY = (el: Element, atStart: boolean) => {
      const probe = document.createElement("span");
      probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline;";
      if (atStart) el.prepend(probe);
      else el.append(probe);
      const y = probe.getBoundingClientRect().bottom;
      probe.remove();
      return y;
    };

    const measure = (lineRoot: Element, chip: Element): ChipMetrics => {
      const name = chip.querySelector("[class*='_name_']")!;
      const lines = chip.querySelector("[class*='_lines_']");
      const icon = chip.querySelector("svg")!;
      const outBaseline = baselineY(lineRoot, true);
      const nameBaseline = baselineY(name, false);
      const linesBaseline = lines ? baselineY(lines, false) : null;
      return {
        baselineDiff: +(nameBaseline - outBaseline).toFixed(2),
        linesBaselineDiff: linesBaseline === null ? null : +(linesBaseline - outBaseline).toFixed(2),
        chipHeight: +chip.getBoundingClientRect().height.toFixed(1),
        iconWidth: +icon.getBoundingClientRect().width.toFixed(1),
      };
    };

    const bubbles = [...document.querySelectorAll("[class*='_user_']")];
    const prBubble = bubbles[0]!;
    const fileBubble = bubbles[1]!;
    const truncBubble = bubbles[2]!;
    const cmLine = document.querySelector(".cm-line")!;

    return {
      prLink: measure(prBubble.querySelector("[class*='_text_']")!, prBubble.querySelector("button[data-link-url]")!),
      fileRef: measure(
        fileBubble.querySelector("[class*='_text_']")!,
        fileBubble.querySelector("button[data-ref-path]")!,
      ),
      truncatedLink: measure(
        truncBubble.querySelector("[class*='_text_']")!,
        truncBubble.querySelector("button[data-link-url]")!,
      ),
      composerLink: measure(cmLine, cmLine.querySelector("[data-link-url]")!),
    };
  });
}

test("inline link and file reference chips align with surrounding text baseline across font sizes and zoom", async ({
  workbench: page,
}) => {
  await page.evaluate(
    async ({ task, longUrl }) => {
      const storePath = "/src/features/agents/store.ts";
      const store = await import(storePath);
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([
          [
            task.id,
            [
              {
                type: "user",
                text: "question: will https://github.com/acme/acme-api/pull/62003 fix this issue?",
                attachments: [],
              },
              {
                type: "user",
                text: "Also check @src/index.ts:10-20 before merging.",
                attachments: [],
              },
              {
                type: "user",
                text: `See ${longUrl} for details.`,
                attachments: [],
              },
            ],
          ],
        ]),
        unread: new Set(),
        docked: null,
        sessionLocation: "editor",
      });
      store.openTask(task.id);
      store.updateComposer(task.id, {
        text: "Check https://github.com/acme/acme-api/pull/62003 before merging ",
        files: [],
        images: [],
      });
    },
    { task: TASK, longUrl: LONG_URL },
  );

  const session = page.locator("[class*='_session_']").first();
  await expect(session.locator("button[data-link-url]").first()).toBeVisible();
  await expect(session.locator(".cm-line [data-link-url]").first()).toBeVisible();

  // Default 13px interface font.
  await setChatTypography(page, { chatUseUiFont: true, chatFontSize: 13 });
  await expect
    .poll(async () => {
      const m = await measureChips(page);
      return [
        Math.abs(m.prLink.baselineDiff) <= 1,
        Math.abs(m.fileRef.baselineDiff) <= 1,
        Math.abs(m.fileRef.linesBaselineDiff ?? 99) <= 1,
        Math.abs(m.truncatedLink.baselineDiff) <= 1,
        Math.abs(m.composerLink.baselineDiff) <= 1,
        m.prLink.chipHeight === 20,
        m.truncatedLink.iconWidth === 14,
      ];
    })
    .toEqual([true, true, true, true, true, true, true]);

  // Larger custom Agent chat font (20px, zoom 0): chips scale up and stay on the baseline.
  await setChatTypography(page, { chatUseUiFont: false, chatFontSize: 20 });
  await expect
    .poll(async () => {
      const m = await measureChips(page);
      return [
        Math.abs(m.prLink.baselineDiff) <= 1,
        Math.abs(m.fileRef.baselineDiff) <= 1,
        Math.abs(m.fileRef.linesBaselineDiff ?? 99) <= 1,
        Math.abs(m.truncatedLink.baselineDiff) <= 1,
        Math.abs(m.composerLink.baselineDiff) <= 1,
        m.prLink.chipHeight >= 27,
        m.composerLink.chipHeight >= 27,
        m.truncatedLink.iconWidth === 14,
      ];
    })
    .toEqual([true, true, true, true, true, true, true, true]);

  // Per-tab font zoom (+8px on default 13px): chips scale up and stay on the baseline.
  await setChatTypography(page, { chatUseUiFont: true, chatFontSize: 13 });
  const stream = session.locator("[class*='_stream_']").first();
  for (let i = 0; i < 8; i++) {
    await stream.dispatchEvent("wheel", {
      ctrlKey: true,
      deltaY: -100,
      bubbles: true,
      cancelable: true,
    });
  }
  await expect(session.getByRole("group", { name: "Agent font size" }).getByRole("status")).toHaveText(
    "Font size: 21 px",
  );
  await expect
    .poll(async () => {
      const m = await measureChips(page);
      return [
        Math.abs(m.prLink.baselineDiff) <= 1,
        Math.abs(m.fileRef.baselineDiff) <= 1,
        Math.abs(m.composerLink.baselineDiff) <= 1,
        m.prLink.chipHeight >= 29,
        m.composerLink.chipHeight >= 29,
      ];
    })
    .toEqual([true, true, true, true, true]);
});
