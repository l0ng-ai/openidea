/**
 * Editor › General and its sub-pages, after IntelliJ IDEA / PyCharm 2025:
 * Auto Import, Appearance, Breadcrumbs, Code Completion, Code Folding, Editor
 * Tabs, Gutter Icons, Rich-Text Copy, Smart Keys, Sticky Lines; plus Code
 * Editing and Inlay Hints. Every option is read by `editor/core` or
 * `editor/lsp` through `platform/editorSettings`.
 */
import { useEffect, useId, useState } from "react";
import clsx from "clsx";
import type { AiSelection } from "@/bindings";
import { useDocumentationSettings, updateDocumentationSettings } from "@/platform/documentationSettings";
import { modelServices, useModelServices, ModelPicker } from "@/workbench/modelServices";
import {
  MAX_CODE_INSIGHT_FILE_SIZE_MB,
  MAX_VERTICAL_SCROLL_OFFSET,
  OPT_IN_GUTTER_ICON_GROUPS,
  gutterIconGroupOn,
} from "@/platform/editorSettings";
import { commands, isTauri } from "@/platform/ipc";
import { Button, Checkbox, Icon, Radio, type IconName } from "@/ui";
import { executeAction } from "@/platform/actions";
import { Row, SearchLabel, Select, Toggle } from "../../components/Form";
import { useLabelMatch, useLiveExternal, usePageContext, useSearchQuery, useSetting } from "../../components/context";
import { labelMatches } from "../../model/pages";
import { editorPage } from "./kit";
import { InlayHintsPanel, inlayHintLabels } from "./InlayHintsPanel";
import styles from "./Editor.module.css";
import { tx } from "@/platform/i18n";

const P = "editor";
const ms = (key: string, max = 5000) => ({ kind: "number" as const, key, min: 0, max, unit: "ms" });

/** Language names for per-language lists (Breadcrumbs, Inlay Hints). */
export function useLanguages(): Array<{ id: string; name: string }> {
  const [langs, setLangs] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => {
    let live = true;
    const languages = isTauri()
      ? commands.languages()
      : import("@/editor/core/backend").then(({ docBackend }) => docBackend().languages());
    void languages
      .then(
        (list) =>
          live && setLangs(list.map((l) => ({ id: l.id, name: l.name })).sort((a, b) => a.name.localeCompare(b.name))),
      )
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return langs;
}

/** Checkbox list over the languages, storing the unchecked ones in `key`. */
function LanguageChecks({ k, label, disabled }: { k: string; label: string; disabled?: boolean }) {
  const [off, setOff] = useSetting<string[]>(k);
  const langs = useLanguages().filter((l) => !["plaintext", "log", "diff"].includes(l.id));
  const matched = useLabelMatch(label);
  if (!langs.length) return null;
  return (
    <div className={matched ? styles.matched : undefined}>
      <div className={styles.note}>
        <SearchLabel text={label} />
      </div>
      <div className={styles.grid}>
        {[0, 1].map((col) => (
          <div key={col} className={styles.column}>
            {langs
              .filter((_, i) => i % 2 === col)
              .map((l) => (
                <div key={l.id} className={styles.check}>
                  <Checkbox
                    checked={!off.includes(l.id)}
                    disabled={disabled}
                    label={l.name}
                    onChange={(on) => setOff(on ? off.filter((x) => x !== l.id) : [...off, l.id])}
                  />
                </div>
              ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function BreadcrumbLanguages() {
  const [show] = useSetting<boolean>(`${P}.breadcrumbs.show`);
  return <LanguageChecks k={`${P}.breadcrumbs.disabledLanguages`} label="Show breadcrumbs for:" disabled={!show} />;
}

function StickyLanguages() {
  const [show] = useSetting<boolean>(`${P}.stickyScroll`);
  return (
    <LanguageChecks
      k={`${P}.codeEditing.stickyLinesDisabledLanguages`}
      label="Show sticky lines for:"
      disabled={!show}
    />
  );
}

function InlayLanguages() {
  const [on] = useSetting<boolean>(`${P}.inlayHints`);
  return <LanguageChecks k={`${P}.inlay.disabledLanguages`} label="Show inlay hints for:" disabled={!on} />;
}

function InlineCompletionLanguages() {
  const [on] = useSetting<boolean>(`${P}.inlineCompletion.enabled`);
  return (
    <LanguageChecks k={`${P}.inlineCompletion.disabledLanguages`} label="Show inline completion for:" disabled={!on} />
  );
}

function InlinePromptLanguages() {
  const [on] = useSetting<boolean>(`${P}.inlinePrompt.enabled`);
  return <LanguageChecks k={`${P}.inlinePrompt.disabledLanguages`} label="Show inline prompting for:" disabled={!on} />;
}

/** The provider and model inline prompting asks; unset falls back to the first enabled model. */
function InlinePromptModel() {
  const field = useModelServices(modelServices);
  if (!field.available || !field.value) return null;
  const data = field.value;
  const services = data.services
    .map((s) => ({ ...s, models: s.models.filter((m) => m.enabled) }))
    .filter((s) => s.models.length);
  if (!services.length) {
    return (
      <div>
        <p className={styles.note}>{tx("No model provider is configured yet")}</p>
        <Button icon="plus" onClick={() => void executeAction("file.settings", "agents.modelServices")}>
          {tx("Add Provider")}
        </Button>
      </div>
    );
  }
  const selection = data.bindings.inlinePrompt as AiSelection | undefined;
  const current = services.find((s) => s.id === selection?.serviceId);
  const change = (value?: AiSelection) => {
    const bindings = { ...data.bindings };
    if (value) bindings.inlinePrompt = value;
    else delete bindings.inlinePrompt;
    void field.set({ ...data, bindings });
  };
  return (
    <div>
      <Select
        aria-label="Provider"
        disabled={field.saving}
        value={current?.id ?? ""}
        options={[
          { value: "", label: "First enabled model" },
          ...services.map((s) => ({ value: s.id, label: s.name })),
        ]}
        onChange={(id) => {
          if (id === current?.id) return;
          const first = services.find((s) => s.id === id)?.models[0];
          change(first ? { serviceId: id, model: first.id, protocol: first.protocol, overrides: {} } : undefined);
        }}
      />
      {current && selection && (
        <ModelPicker models={current.models} selection={selection} onChange={change} disabled={field.saving} />
      )}
    </div>
  );
}

function QuickDocPopupToggle() {
  const page = usePageContext();
  const openInPopup = useDocumentationSettings((s) => s.openInPopup);
  const preference = useLiveExternal(page.pageId, "openInPopup", openInPopup, async (value) => {
    updateDocumentationSettings({ openInPopup: value });
    return value;
  });
  return <Toggle label="Open quick documentation in popup" checked={preference.value} onChange={preference.set} />;
}

const WHEEL_ZOOM_LABEL = "Change font size with Ctrl/Command+Mouse Wheel";

const GENERAL = editorPage({
  id: "editor.general",
  title: "General",
  order: 20,
  projectScope: true,
  keywords: ["mouse", "scroll", "wrap", "trailing spaces", "save"],
  sections: [
    {
      title: "Markdown Images",
      items: [
        {
          t: "text",
          key: `${P}.general.markdownImageFolder`,
          label: "Image folder",
          hint: "Relative to the Markdown file.",
        },
        {
          t: "text",
          key: `${P}.general.markdownImageNamePattern`,
          label: "Image name pattern",
          hint: "For clipboard images: {timestamp} becomes YYYYMMDD-HHmmss. Source file names are preserved.",
        },
      ],
    },
    {
      title: "Mouse Control",
      items: [
        {
          t: "check",
          key: `${P}.general.wheelZoom`,
          label: WHEEL_ZOOM_LABEL,
          children: [
            {
              t: "radio",
              key: `${P}.general.wheelZoomScope`,
              label: WHEEL_ZOOM_LABEL,
              layout: "options-only",
              options: [
                { value: "active", label: "Active editor" },
                { value: "all", label: "All editors" },
              ],
            },
          ],
        },
        { t: "check", key: `${P}.general.dragAndDrop`, label: "Enable drag-and-drop functionality in editor" },
      ],
    },
    {
      title: "Soft Wraps",
      items: [
        {
          t: "check",
          key: `${P}.softWrap`,
          label: "Soft-wrap files",
          inline: {
            kind: "text",
            key: `${P}.general.softWrapFiles`,
            label: "File patterns",
            placeholder: "*.md; *.txt",
            hint: "Use ; to separate patterns. * matches every file.",
          },
          children: [
            { t: "check", key: `${P}.general.softWrapIndent`, label: "Use original line's indent for wrapped parts" },
            {
              t: "check",
              key: `${P}.general.softWrapAtMargin`,
              label: 'Wrap at the "Hard wrap at" column',
              hint: "The column is set in Code Style. An editor narrower than that still wraps at its edge.",
            },
          ],
        },
      ],
    },
    {
      title: "Virtual Space",
      items: [{ t: "check", key: `${P}.general.scrollPastEnd`, label: "Show virtual space at file bottom" }],
    },
    {
      title: "Scrolling",
      items: [
        {
          t: "radio",
          key: `${P}.general.caretScroll`,
          label: "When caret is moved",
          layout: "stacked",
          options: [
            { value: "center", label: "Prefer scrolling editor canvas to keep caret line centered" },
            { value: "minimize", label: "Prefer moving caret line to minimize editor scrolling" },
          ],
        },
        {
          t: "number",
          key: `${P}.general.verticalScrollOffset`,
          label: "Vertical scroll offset",
          min: 0,
          max: MAX_VERTICAL_SCROLL_OFFSET,
          hint: "Lines to keep visible above and below the caret.",
        },
      ],
    },
    {
      title: "Caret Movement",
      items: [
        {
          t: "select",
          key: `${P}.general.wordMoveStops`,
          label: "When moving by words",
          options: [
            { value: "current", label: "Jump to the current word boundaries" },
            { value: "neighbor", label: "Jump to the next/previous word boundaries" },
            { value: "start", label: "Always jump to the word start" },
            { value: "end", label: "Always jump to the word end" },
            { value: "both", label: "Stop at both word boundaries" },
          ],
        },
      ],
    },
    {
      title: "Gutter",
      items: [
        {
          t: "check",
          key: `${P}.general.highlightModifiedLines`,
          label: "Highlight modified lines in the gutter",
          children: [
            {
              t: "check",
              key: `${P}.general.highlightModifiedLinesInScrollbar`,
              label: "Highlight modified lines in error stripe on the scrollbar",
            },
          ],
        },
      ],
    },
    {
      title: "Large Files",
      items: [
        {
          t: "number",
          key: `${P}.maxCodeInsightFileSizeMb`,
          label: "Maximum file size for code insight",
          min: 1,
          max: MAX_CODE_INSIGHT_FILE_SIZE_MB,
          unit: "MiB",
          hint: "Reopen files to apply the new limit.",
        },
      ],
    },
    {
      title: "Save Files",
      items: [
        {
          t: "check",
          key: "files.trimTrailingWhitespace",
          label: "Remove trailing spaces on:",
          inline: {
            kind: "select",
            key: `${P}.general.stripTrailingScope`,
            options: [
              { value: "modified", label: "Modified lines" },
              { value: "all", label: "All lines" },
            ],
          },
          children: [
            { t: "check", key: `${P}.general.keepTrailingOnCaretLine`, label: "Keep trailing spaces on caret line" },
          ],
        },
        {
          t: "check",
          key: `${P}.general.removeTrailingBlankLines`,
          label: "Remove trailing blank lines at the end of saved files",
        },
        { t: "check", key: "files.ensureFinalNewline", label: "Ensure every saved file ends with a line break" },
        {
          t: "check",
          key: `${P}.formatOnSave`,
          label: "Reformat code on save",
          hint: "Runs the language server's formatter before an explicit save (Actions on Save).",
        },
      ],
    },
  ],
});

const AUTO_IMPORT = editorPage({
  id: "editor.general.autoImport",
  title: "Auto Import",
  order: 0,
  keywords: ["import", "organize imports", "unambiguous", "paste", "python", "popup"],
  sections: [
    {
      items: [
        {
          t: "select",
          key: `${P}.autoImport.importsOnPaste`,
          label: "Insert imports on paste",
          options: [
            { value: "always", label: "Always" },
            { value: "ask", label: "Ask" },
            { value: "never", label: "Never" },
          ],
        },
        {
          t: "check",
          key: `${P}.autoImport.addUnambiguous`,
          label: "Add unambiguous imports on the fly",
          hint: "Applies the import quick fix of an unresolved reference when the language server offers exactly one.",
        },
        {
          t: "check",
          key: `${P}.autoImport.optimizeOnTheFly`,
          label: "Optimize imports on the fly",
          hint: "Runs Optimize Imports when the file has no errors, unless it would change the caret line.",
        },
      ],
    },
    {
      title: "Python",
      items: [
        {
          t: "check",
          key: `${P}.autoImport.showImportPopup`,
          label: "Show import popup",
          hint: "Automatically display an import popup dialog when typing the name of a class that lacks an import statement",
        },
        {
          t: "radio",
          key: `${P}.autoImport.preferredImportStyle`,
          label: "Preferred import style",
          layout: "stacked",
          options: [
            { value: "from", label: "from <module> import <name>" },
            { value: "import", label: "import <module>.<name>" },
          ],
          hint: "Applies when the language server offers both styles. basedpyright and pyright currently offer from <module> import <name> only.",
        },
      ],
    },
  ],
});

const APPEARANCE = editorPage({
  id: "editor.general.appearance",
  title: "Appearance",
  order: 1,
  keywords: ["caret", "line numbers", "whitespace", "indent guides", "distraction free", "zen", "color preview"],
  sections: [
    {
      title: "Caret",
      items: [
        {
          t: "check",
          key: `${P}.appearance.caretBlinking`,
          label: "Caret blinking (ms):",
          inline: { kind: "number", key: `${P}.appearance.caretBlinkPeriod`, min: 100, max: 2000 },
        },
        { t: "check", key: `${P}.appearance.smoothCaretBlinking`, label: "Use smooth caret blinking" },
        { t: "check", key: `${P}.appearance.blockCaret`, label: "Use block caret" },
        {
          t: "check",
          key: `${P}.appearance.smoothCaretMovement`,
          label: "Use smooth caret movement",
          inline: {
            kind: "select",
            key: `${P}.appearance.caretMovementStyle`,
            options: [
              { value: "snappy", label: "Snappy" },
              { value: "gliding", label: "Gliding" },
            ],
          },
        },
      ],
    },
    {
      title: "Code Structure",
      items: [
        {
          t: "check",
          key: `${P}.appearance.hardWrapGuides`,
          label: "Show hard wrap and visual guides (configured in Code Style options)",
        },
        {
          t: "check",
          key: `${P}.appearance.lineNumbers`,
          label: "Show line numbers",
          inline: {
            kind: "select",
            key: `${P}.appearance.lineNumberMode`,
            options: [
              { value: "absolute", label: "Absolute" },
              { value: "relative", label: "Relative" },
              { value: "hybrid", label: "Hybrid" },
            ],
          },
        },
        { t: "check", key: `${P}.appearance.methodSeparators`, label: "Show method separators" },
        { t: "check", key: `${P}.appearance.colorPreviewBackground`, label: "Show CSS color preview as background" },
        {
          t: "check",
          key: `${P}.appearance.indentGuides`,
          label: "Show indent guides",
          children: [
            {
              t: "check",
              key: `${P}.appearance.rainbowIndentGuides`,
              label: "Rainbow indent guides",
              children: [{ t: "check", key: `${P}.appearance.rainbowIndentGuidesFill`, label: "Fill indent levels" }],
            },
          ],
        },
      ],
    },
    {
      title: "Presentation",
      items: [
        {
          t: "check",
          key: `${P}.showWhitespace`,
          label: "Show whitespaces",
          children: [
            { t: "check", key: `${P}.appearance.whitespaceLeading`, label: "Leading" },
            { t: "check", key: `${P}.appearance.whitespaceInner`, label: "Inner" },
            { t: "check", key: `${P}.appearance.whitespaceTrailing`, label: "Trailing" },
          ],
        },
        {
          t: "check",
          key: `${P}.appearance.renderDocComments`,
          label: "Render documentation comments",
        },
        {
          t: "number",
          key: `${P}.appearance.distractionFreeWidth`,
          label: "Distraction free mode text width:",
          min: 20,
          max: 500,
          unit: "chars",
        },
      ],
    },
    {
      title: "Code Assistance",
      items: [
        { t: "check", key: `${P}.appearance.intentionBulb`, label: "Show intention bulb" },
        {
          t: "check",
          key: `${P}.appearance.agentSelectionButton`,
          label: "Show the Send to Agent button next to selected code",
        },
      ],
    },
  ],
});

const BREADCRUMBS = editorPage({
  id: "editor.general.breadcrumbs",
  title: "Breadcrumbs",
  order: 2,
  sections: [
    {
      items: [
        {
          t: "check",
          key: `${P}.breadcrumbs.show`,
          label: "Show breadcrumbs:",
          hint: "The project path is always shown in the status bar navigation bar.",
          children: [
            {
              t: "radio",
              key: `${P}.breadcrumbs.placement`,
              label: "",
              options: [
                { value: "top", label: "Top" },
                { value: "bottom", label: "Bottom" },
              ],
            },
          ],
        },
        { t: "custom", label: "Show breadcrumbs for:", keywords: ["languages"], component: BreadcrumbLanguages },
      ],
    },
  ],
});

const COMPLETION_MATCH_CASE_LABEL = "Match case:";
const COMPLETION_CASE_OPTIONS = [
  { value: "first", label: "First letter only" },
  { value: "all", label: "All letters" },
] as const;

function CompletionMatchCase() {
  const [matchCase, setMatchCase] = useSetting<boolean>(`${P}.completion.matchCase`);
  const [caseSensitivity, setCaseSensitivity] = useSetting<string>(`${P}.completion.caseSensitivity`);
  const selected = caseSensitivity === "all" ? "all" : "first";
  const name = useId();
  const matched = useLabelMatch(COMPLETION_MATCH_CASE_LABEL);

  return (
    <div className={clsx(styles.check, matched && styles.matched)} data-search-match={matched || undefined}>
      <Checkbox
        checked={!!matchCase}
        onChange={setMatchCase}
        label={<SearchLabel text={COMPLETION_MATCH_CASE_LABEL} />}
      />
      <span
        className={clsx(styles.inline, styles.inlineChoices)}
        role="radiogroup"
        aria-label={tx(COMPLETION_MATCH_CASE_LABEL)}
      >
        {COMPLETION_CASE_OPTIONS.map((option) => (
          <Radio
            key={option.value}
            name={name}
            checked={option.value === selected}
            onChange={() => setCaseSensitivity(option.value)}
            disabled={!matchCase}
            label={<SearchLabel text={option.label} />}
          />
        ))}
      </span>
    </div>
  );
}

const COMPLETION = editorPage({
  id: "editor.general.codeCompletion",
  title: "Code Completion",
  order: 3,
  keywords: ["autocomplete", "suggestions", "case sensitive", "parameter info", "popup", "sort", "parentheses"],
  sections: [
    {
      items: [
        {
          t: "custom",
          label: COMPLETION_MATCH_CASE_LABEL,
          keywords: COMPLETION_CASE_OPTIONS.map((option) => option.label),
          component: CompletionMatchCase,
        },
        {
          t: "check",
          key: `${P}.completion.autoInsertSingle`,
          label: "Automatically insert single suggestions",
          hint: "When Basic Completion (⌃Space) finds only one suggestion.",
        },
        {
          t: "check",
          key: `${P}.completion.sortAlphabetically`,
          label: "Sort suggestions alphabetically",
          hint: "Also toggled by Sort by name in the completion popup.",
        },
        {
          t: "check",
          key: `${P}.completion.autoPopup`,
          label: "Show suggestions as you type",
          children: [
            {
              t: "check",
              key: `${P}.completion.insertOnSpecialKeys`,
              label: "Insert selected suggestion by pressing space, dot, or other context-dependent keys",
            },
          ],
        },
        {
          t: "check",
          key: `${P}.completion.showDocumentation`,
          label: "Show the documentation popup in",
          inline: ms(`${P}.completion.documentationDelay`),
        },
        {
          t: "check",
          key: `${P}.completion.insertParentheses`,
          label: "Insert parentheses automatically when applicable",
          hint: "Function and method suggestions get (); the caret goes inside unless there are no parameters.",
        },
      ],
    },
    {
      title: "Parameter Info",
      items: [
        {
          t: "check",
          key: `${P}.completion.parameterInfo`,
          label: "Show the parameter info popup in",
          inline: ms(`${P}.completion.parameterInfoDelay`),
        },
        {
          t: "check",
          key: `${P}.completion.showFullMethodSignatures`,
          label: "Show full method signatures",
          hint: "Show the method name and return type in the parameter info popup.",
        },
      ],
    },
  ],
});

const FOLDING = editorPage({
  id: "editor.general.codeFolding",
  title: "Code Folding",
  order: 4,
  keywords: ["fold", "collapse"],
  sections: [
    {
      items: [
        {
          t: "check",
          key: `${P}.folding.showOutline`,
          label: "Show code folding outline",
          children: [{ t: "check", key: `${P}.folding.showBottomArrows`, label: "Show bottom arrows" }],
          inline: {
            kind: "select",
            key: `${P}.folding.outlineVisibility`,
            options: [
              { value: "hover", label: "On hover" },
              { value: "always", label: "Always" },
            ],
          },
        },
      ],
    },
    {
      title: "Fold by default:",
      items: [
        { t: "check", key: `${P}.folding.fileHeader`, label: "File header" },
        { t: "check", key: `${P}.folding.imports`, label: "Imports" },
        { t: "check", key: `${P}.folding.docComments`, label: "Documentation comments" },
        { t: "check", key: `${P}.folding.methodBodies`, label: "Method bodies" },
        { t: "check", key: `${P}.folding.goShortBlocks`, label: "Short Go error guards and case clauses" },
      ],
    },
  ],
});

const TABS = editorPage({
  id: "editor.general.editorTabs",
  title: "Editor Tabs",
  order: 5,
  keywords: ["tab limit", "preview tab", "close button", "pinned", "squeeze", "rows", "vertical tabs"],
  sections: [
    {
      title: "Appearance",
      items: [
        {
          t: "select",
          key: `${P}.tabs.placement`,
          label: "Tab placement",
          options: [
            { value: "top", label: "Top" },
            { value: "bottom", label: "Bottom" },
            { value: "left", label: "Left" },
            { value: "right", label: "Right" },
            { value: "none", label: "None" },
          ],
        },
        {
          t: "custom",
          label: "Group tabs by module",
          keywords: ["group", "module", "project"],
          component: GroupByModule,
        },
        {
          t: "custom",
          label: "Show tabs in:",
          keywords: ["One row", "Scroll the tabs panel", "Squeeze tabs", "Multiple rows"],
          component: TabRows,
        },
        { t: "check", key: `${P}.tabs.pinnedSeparateRow`, label: "Show pinned tabs in a separate row" },
        { t: "check", key: `${P}.tabs.smallLabels`, label: "Use small font for labels" },
        { t: "check", key: `${P}.tabs.showFileIcon`, label: "Show file icon" },
        { t: "check", key: `${P}.tabs.showExtension`, label: "Show file extension" },
        {
          t: "check",
          key: `${P}.tabs.showDirectoryForNonUnique`,
          label: "Show directory for non-unique file names",
        },
        { t: "check", key: `${P}.tabs.markModified`, label: "Mark modified (*)" },
        { t: "check", key: `${P}.tabs.showFullPathOnHover`, label: "Show full path on mouse hover" },
        {
          t: "custom",
          label: "Close button position:",
          keywords: ["Right", "Left", "None"],
          component: CloseButtonPosition,
        },
      ],
    },
    {
      title: "Tab Order",
      items: [
        { t: "check", key: `${P}.tabs.sortAlphabetically`, label: "Sort tabs alphabetically" },
        { t: "check", key: `${P}.tabs.openAtEnd`, label: "Open new tabs at the end" },
      ],
    },
    {
      title: "Opening Policy",
      items: [{ t: "check", key: `${P}.tabs.previewTab`, label: "Enable preview tab" }],
    },
    {
      title: "Closing Policy",
      items: [
        { t: "number", key: `${P}.tabs.tabLimit`, label: "Tab limit", min: 1, max: 100 },
        {
          t: "radio",
          key: `${P}.tabs.closingPolicy`,
          label: "When the tab limit is reached",
          layout: "stacked",
          options: [
            { value: "unchanged", label: "Close non-modified files first" },
            { value: "lru", label: "Close least recently used files" },
          ],
        },
        {
          t: "radio",
          key: `${P}.tabs.activateOnClose`,
          label: "When the current tab is closed, activate",
          layout: "stacked",
          options: [
            { value: "left", label: "The tab on the left" },
            { value: "right", label: "The tab on the right" },
            { value: "mru", label: "Most recently opened tab" },
          ],
        },
      ],
    },
  ],
});

const GROUP_BY_MODULE_LABEL = "Group tabs by module";

/** Group tabs by module: tabs placed left or right list each module's tabs under its name. */
function GroupByModule() {
  const [on, setOn] = useSetting<boolean>(`${P}.tabs.groupByModule`);
  const [placement] = useSetting<string>(`${P}.tabs.placement`);
  const matched = useLabelMatch(GROUP_BY_MODULE_LABEL);
  return (
    <>
      <div className={clsx(styles.check, matched && styles.matched)} data-search-match={matched || undefined}>
        <Checkbox
          checked={!!on}
          disabled={placement !== "left" && placement !== "right"}
          onChange={setOn}
          label={<SearchLabel text={GROUP_BY_MODULE_LABEL} />}
        />
      </div>
      <div className={styles.checkHint}>{tx("Applies to tabs placed left or right.")}</div>
    </>
  );
}

/** Show tabs in: one row (scroll or squeeze when they don't fit) or multiple rows. */
function TabRows() {
  const [multiple, setMultiple] = useSetting<boolean>(`${P}.tabs.multipleRows`);
  const [overflow, setOverflow] = useSetting<string>(`${P}.tabs.oneRowOverflow`);
  const [placement] = useSetting<string>(`${P}.tabs.placement`);
  const matched = useLabelMatch("Show tabs in:");
  const rowsName = useId();
  const overflowName = useId();
  // Vertical (left / right) tabs always scroll in one column.
  const disabled = placement === "none" || placement === "left" || placement === "right";
  const radio = (name: string, label: string, checked: boolean, onChange: () => void, off = disabled) => (
    <label className={clsx(styles.radio, off && styles.dim)}>
      <input type="radio" name={name} checked={checked} disabled={off} onChange={onChange} />
      <SearchLabel text={label} />
    </label>
  );
  return (
    <div
      className={clsx(styles.radioBlock, styles.stackedRadioBlock, matched && styles.matched)}
      role="radiogroup"
      aria-label={tx("Show tabs in")}
    >
      <div className={clsx(styles.radioLabel, disabled && styles.dim)}>
        <SearchLabel text="Show tabs in" />:
      </div>
      <div className={clsx(styles.radios, styles.stackedRadios)}>
        {radio(rowsName, "One row, and if tabs don't fit:", !multiple, () => setMultiple(false))}
        <div
          className={clsx(styles.children, styles.tabOverflowChoices)}
          role="radiogroup"
          aria-label={tx("If tabs don't fit")}
        >
          {radio(
            overflowName,
            "Scroll the tabs panel",
            overflow !== "squeeze",
            () => setOverflow("scroll"),
            disabled || multiple,
          )}
          {radio(
            overflowName,
            "Squeeze tabs",
            overflow === "squeeze",
            () => setOverflow("squeeze"),
            disabled || multiple,
          )}
        </div>
        {radio(rowsName, "Multiple rows", multiple, () => setMultiple(true))}
      </div>
    </div>
  );
}

const CLOSE_POSITIONS = [
  { value: "right", label: "Right" },
  { value: "left", label: "Left" },
  { value: "none", label: "None" },
];

/** Close button position: `showCloseButton` off is "None", else `closeButtonPosition`. */
function CloseButtonPosition() {
  const [show, setShow] = useSetting<boolean>(`${P}.tabs.showCloseButton`);
  const [position, setPosition] = useSetting<string>(`${P}.tabs.closeButtonPosition`);
  return (
    <Row label="Close button position">
      <Select
        value={show ? (position === "left" ? "left" : "right") : "none"}
        options={CLOSE_POSITIONS}
        aria-label="Close button position"
        onChange={(v) => {
          setShow(v !== "none");
          if (v !== "none") setPosition(v);
        }}
      />
    </Row>
  );
}

const GUTTER_OPTIONS: ReadonlyArray<{ id: string; label: string; icon?: IconName; keywords?: string[] }> = [
  {
    id: "run",
    label: "Run configurations and tests",
    icon: "gutter-run",
    keywords: ["Run", "run configurations", "test"],
  },
  { id: "bookmarks", label: "Bookmarks", icon: "bookmark" },
  {
    id: "inheritors",
    label: "Implemented and overridden declarations",
    icon: "gutter-implemented",
    keywords: ["Implemented and overridden", "implementations", "subclasses", "inheritors"],
  },
  {
    id: "supers",
    label: "Implementing and overriding methods",
    icon: "gutter-implementing",
    keywords: ["Implementing and overriding", "super method", "overrides", "implements"],
  },
  { id: "colors", label: "Color preview", keywords: ["color", "swatch", "colour"] },
  {
    id: "springRequests",
    label: "Spring request mappings",
    icon: "gutter-spring-request",
    keywords: ["Spring", "HTTP", "API"],
  },
  { id: "recursion", label: "Recursive call", icon: "gutter-recursive", keywords: ["recursion", "recursive"] },
  { id: "lambda", label: "Lambda", icon: "gutter-lambda", keywords: ["lambda", "functional interface"] },
];

const GUTTER = editorPage({
  id: "editor.general.gutterIcons",
  title: "Gutter Icons",
  order: 6,
  sections: [
    {
      items: [
        { t: "check", key: `${P}.showGutterIcons`, label: "Show gutter icons" },
        {
          t: "custom",
          label: "Gutter Icons",
          keywords: GUTTER_OPTIONS.flatMap(({ label, keywords }) => [label, ...(keywords ?? [])]),
          component: GutterIconList,
        },
      ],
    },
  ],
});

function GutterIconList() {
  const [disabled, setDisabled] = useSetting<string[]>(`${P}.gutterIconsDisabled`);
  const [enabled, setEnabled] = useSetting<string[]>(`${P}.gutterIconsEnabled`);
  const [master] = useSetting<boolean>(`${P}.showGutterIcons`);
  const query = useSearchQuery();
  return (
    <ul role="list" aria-label={tx("Gutter Icons")} className={styles.gutterIconList}>
      {GUTTER_OPTIONS.map(({ id, label, icon }) => {
        const matched = labelMatches(label, query);
        return (
          <li
            key={id}
            className={clsx(styles.gutterIconRow, matched && styles.matched)}
            data-search-match={matched || undefined}
          >
            <span className={styles.gutterIconPreview} aria-hidden>
              {icon ? <Icon name={icon} size={16} /> : <span className={styles.gutterSwatch} />}
            </span>
            <Checkbox
              className={styles.gutterIconChoice}
              checked={gutterIconGroupOn({ gutterIconsDisabled: disabled, gutterIconsEnabled: enabled }, id)}
              disabled={!master}
              label={<SearchLabel text={label} />}
              onChange={(on) => {
                const optIn = OPT_IN_GUTTER_ICON_GROUPS.includes(id);
                const [list, set] = optIn ? [enabled, setEnabled] : [disabled, setDisabled];
                set(on === optIn ? [...list, id] : list.filter((x) => x !== id));
              }}
            />
          </li>
        );
      })}
    </ul>
  );
}

const RICH_COPY = editorPage({
  id: "editor.general.richTextCopy",
  title: "Rich-Text Copy",
  order: 8,
  sections: [
    {
      items: [
        {
          t: "check",
          key: `${P}.general.richTextCopy`,
          label: "Copy as rich text by default",
          hint: "Copied code keeps the editor's syntax colors and font when pasted into documents and mail.",
        },
      ],
    },
  ],
});

const SMART_KEYS = editorPage({
  id: "editor.general.smartKeys",
  title: "Smart Keys",
  order: 9,
  keywords: [
    "brackets",
    "quotes",
    "home",
    "end",
    "camel humps",
    "copy",
    "cut",
    "clipboard",
    "line",
    "paste",
    "whitespace",
    "indent",
    "brace",
    "reformat",
    "semicolon",
    "case",
    "snake case",
    "camel case",
  ],
  sections: [
    {
      items: [
        { t: "check", key: `${P}.smartKeys.smartHome`, label: "Home moves caret to first non-whitespace character" },
        { t: "check", key: `${P}.smartKeys.endOnBlankLine`, label: "End on blank line moves caret to indent position" },
        {
          t: "check",
          key: `${P}.smartKeys.pairBrackets`,
          label: "Insert paired brackets (), [], {}",
          hint: "Also pairs <> for generics where the syntax says a type starts.",
        },
        { t: "check", key: `${P}.smartKeys.pairQuotes`, label: "Insert pair quote" },
        {
          t: "check",
          key: `${P}.smartKeys.camelHumps`,
          label: 'Use "CamelHumps" words',
          hint: "⌥← / ⌥→ and ⌥⌫ stop at humps of camelCase names.",
        },
        { t: "check", key: `${P}.smartKeys.surroundSelection`, label: "Surround selection on typing quote or brace" },
        { t: "check", key: `${P}.smartKeys.tabOutOfPair`, label: "Jump outside closing bracket/quote with Tab" },
        {
          t: "check",
          key: `${P}.smartKeys.semicolonAtStatementEnd`,
          label: "Move ';' typed before ')' to the end of the statement",
          hint: "In foo(bar|), typing ; gives foo(bar);|. Only when nothing but ) follows the caret; not in for headers, strings or comments.",
        },
        { t: "check", key: `${P}.smartKeys.simultaneousTagEditing`, label: "Simultaneous <tag></tag> editing" },
        { t: "check", key: `${P}.smartKeys.reformatBlockOnTypingBrace`, label: "Reformat block on typing '}'" },
      ],
    },
    {
      title: "Line Copy and Paste",
      items: [
        {
          t: "check",
          key: `${P}.smartKeys.copyLineWhenNoSelection`,
          label: "Don't copy/cut the current line when invoking Copy or Cut with no selection",
          invert: true,
          children: [
            {
              t: "check",
              key: `${P}.smartKeys.selectCopiedLine`,
              label: "Don't select the copied line after invoking Copy with no selection",
              invert: true,
            },
          ],
        },
        {
          t: "select",
          key: `${P}.smartKeys.linePasteMode`,
          label: "When pasting a line copied with no selection",
          options: [
            { value: "above", label: "Paste above the caret line" },
            { value: "caret", label: "Paste at the caret line" },
            { value: "trim", label: "Trim if pasted in the middle of a line" },
          ],
        },
      ],
    },
    {
      title: "Enter",
      items: [
        { t: "check", key: `${P}.smartKeys.smartIndent`, label: "Smart indent" },
        { t: "check", key: `${P}.smartKeys.insertDocStub`, label: "Insert documentation comment stub" },
      ],
    },
    {
      items: [
        {
          t: "select",
          key: `${P}.smartKeys.backspaceUnindent`,
          label: "Unindent on Backspace",
          options: [
            { value: "autoindent", label: "To proper indent position" },
            { value: "nearest", label: "To nearest indent position" },
            { value: "none", label: "Disabled" },
          ],
        },
        {
          t: "select",
          key: `${P}.smartKeys.reformatOnPaste`,
          label: "Reformat on paste",
          options: [
            { value: "none", label: "None" },
            { value: "indentBlock", label: "Indent Block" },
            { value: "indentEachLine", label: "Indent Each Line" },
          ],
        },
        {
          t: "check",
          key: `${P}.smartKeys.escapeOnPaste`,
          label: "Escape text on paste in string literals",
        },
      ],
    },
    {
      title: "JavaDoc",
      items: [{ t: "check", key: `${P}.smartKeys.closeJavadocTags`, label: "Automatically insert closing tag" }],
    },
    {
      title: "JSON",
      items: [
        { t: "check", key: `${P}.smartKeys.jsonCommaOnEnter`, label: "Insert missing comma on Enter" },
        {
          t: "check",
          key: `${P}.smartKeys.jsonQuoteNames`,
          label: "Automatically add quotes to property names when typing ':'",
        },
      ],
    },
    {
      title: "Ruby",
      items: [
        {
          t: "check",
          key: `${P}.smartKeys.rubyInterpolationOnHash`,
          label: "Start Ruby interpolation in strings on '#'",
        },
      ],
    },
    {
      title: "JavaScript",
      items: [
        {
          t: "check",
          key: `${P}.smartKeys.templateStringOnBrace`,
          label: "Automatically replace string literal with template string on typing '${'",
        },
      ],
    },
    {
      title: "Python",
      items: [
        { t: "check", key: `${P}.smartKeys.insertPythonSelf`, label: "Insert 'self' when defining a method" },
        {
          t: "check",
          key: `${P}.smartKeys.parenthesizePythonOnEnter`,
          label: "Use parentheses instead of backslashes for breaking lines",
        },
      ],
    },
    {
      title: "Markdown",
      items: [
        {
          t: "check",
          key: `${P}.smartKeys.markdownTableNavigation`,
          label: "Use Tab/Shift+Tab to navigate table cells",
        },
      ],
    },
    {
      title: "YAML",
      items: [
        { t: "check", key: `${P}.smartKeys.yamlExpandKeysOnPaste`, label: "Auto expand key sequences upon paste" },
      ],
    },
    {
      title: "Cycle Identifier Case",
      items: [
        { t: "check", key: `${P}.smartKeys.cycleCase.snake`, label: "snake_case" },
        { t: "check", key: `${P}.smartKeys.cycleCase.screaming`, label: "SCREAMING_SNAKE_CASE" },
        { t: "check", key: `${P}.smartKeys.cycleCase.kebab`, label: "kebab-case" },
        { t: "check", key: `${P}.smartKeys.cycleCase.camel`, label: "camelCase" },
        { t: "check", key: `${P}.smartKeys.cycleCase.pascal`, label: "PascalCase" },
      ],
    },
  ],
});

const INLINE_COMPLETION = editorPage({
  id: "editor.general.inlineCompletion",
  title: "Inline Completion",
  order: 7,
  keywords: ["ghost text", "inline suggestions", "full line completion", "copilot"],
  sections: [
    {
      items: [
        {
          t: "note",
          text: "Gray suggestions at the caret from language servers that support inline completion. Tab accepts a suggestion, Escape dismisses it.",
        },
        {
          t: "check",
          key: `${P}.inlineCompletion.enabled`,
          label: "Enable inline completion",
          children: [
            {
              t: "check",
              key: `${P}.inlineCompletion.onlyOnPause`,
              label: "Show only when typing pauses for",
              inline: ms(`${P}.inlineCompletion.pauseMs`, 3000),
            },
          ],
        },
      ],
    },
    {
      title: "Languages",
      items: [{ t: "custom", label: "Show inline completion for:", component: InlineCompletionLanguages }],
    },
  ],
});

const INLINE_PROMPT = editorPage({
  id: "editor.general.inlinePrompt",
  title: "Inline Prompting",
  order: 8,
  keywords: ["ai", "prompt", "inline", "generate", "rewrite", "assistant"],
  sections: [
    {
      items: [
        {
          t: "note",
          text: "Ask a model to write or rewrite code right at the caret, as in IntelliJ. The trigger opens a prompt bar above the line; Enter sends it and the reply appears as a preview — Enter accepts it, Escape restores what was there.",
        },
        {
          t: "check",
          key: `${P}.inlinePrompt.enabled`,
          label: "Enable inline prompting",
          children: [
            {
              t: "custom",
              label: "Model",
              component: InlinePromptModel,
            },
          ],
        },
      ],
    },
    {
      title: "Languages",
      items: [{ t: "custom", label: "Show inline prompting for:", component: InlinePromptLanguages }],
    },
  ],
});

const STICKY = editorPage({
  id: "editor.general.stickyLines",
  title: "Sticky Lines",
  order: 10,
  keywords: ["sticky scroll", "Markdown"],
  sections: [
    {
      items: [
        {
          t: "check",
          key: `${P}.stickyScroll`,
          label: "Show sticky lines while scrolling",
          children: [
            { t: "number", key: `${P}.codeEditing.stickyLinesMax`, label: "Maximum number of lines", min: 1, max: 20 },
          ],
        },
        { t: "custom", label: "Show sticky lines for:", keywords: ["languages"], component: StickyLanguages },
      ],
    },
  ],
});

const CODE_EDITING = editorPage({
  id: "editor.codeEditing",
  title: "Code Editing",
  order: 21,
  keywords: [
    "highlight",
    "quick documentation",
    "hover",
    "error",
    "diagnostic",
    "source",
    "tooltip",
    "popup",
    "tool window",
    "pin",
    "keep this documentation",
    "auto-update",
  ],
  sections: [
    {
      title: "Highlight on Caret Movement",
      items: [
        { t: "check", key: `${P}.codeEditing.highlightUsages`, label: "Usages of element at caret" },
        { t: "check", key: `${P}.codeEditing.highlightBraces`, label: "Matched brace" },
        { t: "check", key: `${P}.codeEditing.highlightSelection`, label: "Occurrences of selected text" },
      ],
    },
    {
      title: "Quick Documentation",
      items: [
        {
          t: "check",
          key: `${P}.codeEditing.quickDocOnHover`,
          label: "Show quick documentation on hover",
          children: [
            {
              t: "number",
              key: `${P}.codeEditing.quickDocDelay`,
              label: "Tooltip delay",
              min: 100,
              max: 5000,
              unit: "ms",
            },
          ],
        },
        {
          t: "custom",
          label: "Open quick documentation in popup",
          keywords: ["popup", "F1", "tool window"],
          component: QuickDocPopupToggle,
        },
      ],
    },
    {
      title: "Error Highlighting",
      items: [
        {
          t: "check",
          key: `${P}.codeEditing.nextErrorErrorsOnly`,
          label: "Next error action goes to high priority problems only",
        },
        {
          t: "check",
          key: `${P}.codeEditing.showDiagnosticSourceOnHover`,
          label: "Show diagnostic source and code on hover",
          hint: "Shows the language server and rule code beneath each problem in editor tooltips. The Problems tool window always shows them.",
        },
      ],
    },
  ],
});

const CODE_VISION_POSITIONS = [
  { value: "top", label: "Top" },
  { value: "right", label: "Right" },
];

const INLAY_HINTS = editorPage({
  id: "editor.inlayHints",
  title: "Inlay Hints",
  order: 33,
  keywords: [
    "hints",
    "code vision",
    "code lens",
    "usages",
    "inheritors",
    "implementations",
    "code author",
    "parameter hints",
    "type hints",
  ],
  sections: [
    {
      items: [
        { t: "check", key: "editor.inlayHints", label: "Show inlay hints" },
        {
          t: "custom",
          label: "Inlay hint preview",
          keywords: inlayHintLabels,
          component: InlayHintsPanel,
        },
      ],
    },
    {
      title: "Code Vision",
      items: [
        {
          t: "check",
          key: `${P}.inlay.codeVision`,
          label: "Show Code Vision",
          children: [
            {
              t: "check",
              key: `${P}.inlay.codeVisionUsages`,
              label: "Usages",
              children: [
                {
                  t: "select",
                  key: `${P}.inlay.codeVisionUsagesPosition`,
                  label: "Position",
                  options: CODE_VISION_POSITIONS,
                },
                { t: "check", key: `${P}.inlay.codeVisionNoUsages`, label: "Show “no usages”" },
              ],
            },
            {
              t: "check",
              key: `${P}.inlay.codeVisionInheritors`,
              label: "Inheritors",
              children: [
                {
                  t: "select",
                  key: `${P}.inlay.codeVisionInheritorsPosition`,
                  label: "Position",
                  options: CODE_VISION_POSITIONS,
                },
              ],
            },
            {
              t: "check",
              key: `${P}.inlay.codeVisionAuthor`,
              label: "Code author",
              children: [
                {
                  t: "select",
                  key: `${P}.inlay.codeVisionAuthorPosition`,
                  label: "Position",
                  options: CODE_VISION_POSITIONS,
                },
              ],
            },
          ],
        },
      ],
    },
    { title: "Languages", items: [{ t: "custom", label: "Show inlay hints for:", component: InlayLanguages }] },
  ],
});

export const GENERAL_PAGES = [
  GENERAL,
  AUTO_IMPORT,
  APPEARANCE,
  BREADCRUMBS,
  COMPLETION,
  FOLDING,
  TABS,
  GUTTER,
  INLINE_COMPLETION,
  INLINE_PROMPT,
  RICH_COPY,
  SMART_KEYS,
  STICKY,
  CODE_EDITING,
  INLAY_HINTS,
];
