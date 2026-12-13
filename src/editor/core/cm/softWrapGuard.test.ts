// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../../..");

/** The app's own sources, tests left out, by `src/`-relative path. */
function sources(): Array<{ path: string; text: string }> {
  return readdirSync(resolve(root, "src"), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !/\.test\.[jt]sx?$/.test(file))
    .map((file) => {
      const path = `src/${file.replaceAll("\\", "/")}`;
      return { path, text: readFileSync(resolve(root, path), "utf8") };
    });
}

/**
 * Views that may wrap with plain `EditorView.lineWrapping`: plain text, where wrapped parts start
 * at the left edge (IDEA doesn't indent them either). Code views use `codeSoftWraps`, so they keep
 * "Use original line's indent for wrapped parts".
 */
const PLAIN_TEXT_WRAPS: Record<string, string> = {
  "src/editor/core/cm/prefs.ts": "codeSoftWraps itself",
  "src/features/plugins/views/logEditor.tsx": "log output",
  "src/features/services/logEditor.tsx": "log output",
  "src/features/agents/Composer.tsx": "agent prompt",
  "src/editor/TextField.tsx": "single-value text fields",
};

it("wraps code views through codeSoftWraps, which keeps the line's indent", { timeout: 30_000 }, () => {
  const offenders = sources()
    .filter(({ path, text }) => !(path in PLAIN_TEXT_WRAPS) && text.includes("EditorView.lineWrapping"))
    .map(({ path }) => path);
  expect(offenders, "wrap code with codeSoftWraps (editor/core/cm/prefs.ts), or list a plain-text view here").toEqual(
    [],
  );
});

/**
 * `display: inline-block` in CodeMirror code, per file: atomic widgets only. An inline-block wraps
 * as one box, so text drawn as one (a mark made inline-block to fill the line height) ignores a
 * soft-wrapped line's hanging indent. Paint such backgrounds with a layer instead, as the diff's
 * word highlights do (`diffWords` in features/vcs/cm.ts).
 */
const WIDGET_INLINE_BLOCKS: Record<string, { count: number; why: string }> = {
  "src/features/search/bookmarks/gutter.ts": { count: 1, why: "gutter spacer marker" },
  "src/features/vcs/inlineBlame.ts": { count: 1, why: "inline blame widget at the line end" },
  "src/features/vcs/cm.ts": { count: 1, why: "the 2px bar of a fragment empty on this side (a widget)" },
  "src/features/vcs/mergeGutters.ts": {
    count: 1,
    why: "the merge panes' 2px bar of a word empty on this side (a widget)",
  },
  "src/editor/core/cm/iconArea.ts": { count: 1, why: "gutter icon spacer" },
  "src/editor/core/cm/codeLens.ts": { count: 1, why: "inline code lens widget" },
  "src/editor/core/cm/stickyScroll.ts": { count: 1, why: "sticky header, outside the lines" },
  "src/editor/lsp/diagnostics.ts": { count: 1, why: "the zero-width diagnostic point's ::after" },
  "src/features/viewers/markdown/livePreview/theme.ts": {
    count: 4,
    why: "atomic Live Preview widgets (bullet, horizontal rule, fence badge, inline math)",
  },
};

it("keeps inline-block to widgets in CodeMirror code, never to text marks", { timeout: 30_000 }, () => {
  const found: Record<string, number> = {};
  for (const { path, text } of sources()) {
    if (!text.includes("@codemirror/view")) continue;
    const count = text.match(/display\s*[:=]\s*["']inline-block["']/g)?.length ?? 0;
    if (count) found[path] = count;
  }
  const allowed = Object.fromEntries(Object.entries(WIDGET_INLINE_BLOCKS).map(([path, { count }]) => [path, count]));
  expect(
    found,
    "an inline-block text mark ignores soft-wrap indentation: paint it with a layer, or list a widget here",
  ).toEqual(allowed);
});
