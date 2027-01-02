// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const SCAN_DIRS = ["src", "public", "e2e", "crates"];
const SOURCE = /\.(?:css|tsx?|rs)$/;

/** Hand-cursor occurrences whose visual role is a link or a clickable editor gutter icon. */
const POINTER_OWNERS = new Set(
  (
    [
      ["src/editor/core/cm/codeLens.ts", ".cm-openidea-lensAction"],
      ["src/editor/core/cm/renderedDocs.ts", ".cm-openidea-docToggle"],
      ["src/editor/core/cm/renderedDocs.ts", ".cm-openidea-renderedDoc code[data-doc-link-target]"],
      ["src/editor/lsp/RenameErrorList.module.css", ".location"],
      ["src/editor/lsp/theme.ts", ".cm-lsp-diag-action"],
      ["src/editor/lsp/theme.ts", ".cm-lsp-navigation-modifier .cm-lsp-inlay-part:hover"],
      ["src/editor/lsp/RenameErrorList.module.css", ".location"],
      ["src/editor/navigation/LineMarkers.module.css", ".marker"],
      ["src/editor/navigation/LineMarkers.module.css", ".stubMarker"],
      ["src/features/agents/Session.module.css", ".crumb"],
      ["src/features/agents/Session.module.css", ".toolPath"],
      ["src/features/agents/Session.module.css", ".toolTitlePath"],
      ["src/features/agents/Session.module.css", ".toolCardFile"],
      ["src/features/agents/Session.module.css", ".previewFooter button"],
      ["src/features/agents/Swarm.module.css", ".ref"],
      ["src/features/build-tools/PomNavigation.module.css", ".managedMarker"],
      ["src/features/build/Build.module.css", ".detailLocation"],
      ["src/features/color-preview/ColorPreview.module.css", ".editable"],
      ["src/features/database/Database.module.css", ":global(.cm-openidea-db-banner-action)"],
      ["src/features/database/Database.module.css", ".filterPillClear"],
      ["src/features/database/Database.module.css", ".resultPagerCount"],
      ["src/features/debugger/editor/editor.module.css", ".inlineValuePart"],
      ["src/features/debugger/editor/editor.module.css", ".inlineShow"],
      ["src/features/debugger/ui/Overlays.module.css", ".bpMore"],
      ["src/features/debugger/ui/VariablesView.module.css", ".showValue"],
      ["src/features/github/timeline/comments/comments.module.css", ".author"],
      ["src/features/github/timeline/comments/comments.module.css", ".fileName"],
      ["src/features/django/DjangoTemplates.module.css", ".marker"],
      ["src/features/graphql/GraphQL.module.css", ".runMarker"],
      ["src/features/http-client/HttpClient.module.css", ".runMarker"],
      ["src/features/plugins/indexedMarkers.ts", ".cm-plugin-mapping-button"],
      ["src/features/run/Run.module.css", ".runMarker"],
      ["src/features/run/TomcatSession.module.css", ".urlButton"],
      ["src/features/services/Services.module.css", ".marker"],
      ["src/features/project-tree/ProjectView.module.css", ".unityNoticeActions button"],
      ["src/features/settings/keymap/Keymap.module.css", ".inherited"],
      ["src/features/vcs/ApplyPatch.module.css", ".chooseBase"],
      ["src/features/terminal/xtermInput.css", ".xterm.openidea-terminal-path-hover"],
      ["src/features/terminal/xtermInput.css", ".xterm.openidea-terminal-path-hover.enable-mouse-events"],
      ["src/features/settings/dialog/SettingsDialog.module.css", ".reset"],
      ["src/features/settings/languages/Sdk.module.css", ".psDialogReset"],
      ["src/features/vcs/CommitView.module.css", ".inspectionFix"],
      ["src/features/android-preview/AndroidPreview.module.css", ".zoomBtn"],
      ["src/features/android-preview/AndroidPreview.module.css", ".staticInspectWrapClickable"],
      ["src/features/android-preview/AndroidPreview.module.css", ".interactiveFrame"],
      ["src/workbench/Notifications.module.css", ".clear"],
      ["src/features/vcs/gutter.ts", ".cm-gutters.cm-vcs-overChange, .cm-gutters.cm-vcs-overChange *"],
      ["src/features/vcs/inlineBlame.ts", '.cm-vcs-inline-blame-inner[role="button"]'],
    ] as Array<[string, string]>
  ).map(([file, owner]) => `${file}\0${owner.toLowerCase()}`),
);

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "target" || entry.name === "dist") continue;
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (SOURCE.test(entry.name) && !/\.test\.[jt]sx?$/.test(entry.name)) yield path;
  }
}

function normalizeOwner(raw: string): string {
  const compact = raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/,$/, "");
  const objectKey = /^["'`](.*)["'`]\s*:$/.exec(compact);
  return objectKey?.[1] ?? compact;
}

/** The selector or style-object key owning a declaration, enough for a source audit (not a CSS parser). */
function ownerAt(lines: string[], line: number, column: number): string {
  for (let at = line; at >= Math.max(0, line - 24); at--) {
    const text = at === line ? lines[at]!.slice(0, column) : lines[at]!;
    const open = text.lastIndexOf("{");
    if (open < 0) continue;
    const before = text.slice(0, open);
    const owner = normalizeOwner(before.slice(before.lastIndexOf("}") + 1));
    if (owner) return owner;
  }
  return "<unknown>";
}

function pointerOwner(file: string, owner: string): boolean {
  const lower = owner.toLowerCase();
  if (lower.includes("link") || lower.includes("data-doc-ref")) return true;
  // A real anchor selector: `a`, `.markdown a`, `.prose a`, or `:global(a)`.
  if (/(?:^|[^\w-])a(?![\w-])/.test(lower)) return true;
  return POINTER_OWNERS.has(`${file}\0${lower}`);
}

it("keeps the hand cursor limited to links, link-styled text and clickable gutter icons", () => {
  const offenders: string[] = [];
  for (const scan of SCAN_DIRS) {
    for (const file of files(resolve(ROOT, scan))) {
      const source = readFileSync(file, "utf8");
      const lines = source.split("\n");
      for (let line = 0; line < lines.length; line++) {
        for (const match of lines[line]!.matchAll(/cursor\s*:\s*["']?pointer["']?/gi)) {
          const owner = ownerAt(lines, line, match.index);
          if (!pointerOwner(file.slice(ROOT.length + 1).replaceAll("\\", "/"), owner))
            offenders.push(`${file.slice(ROOT.length + 1).replaceAll("\\", "/")}:${line + 1} (${owner})`);
        }
      }
    }
  }
  expect(offenders).toEqual([]);
});
