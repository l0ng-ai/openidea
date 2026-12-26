import { useId, useRef } from "react";
import { useSettingFocus } from "../components/settingFocus";
import type {
  MarkdownDefaultViewMode,
  MarkdownPreviewLayout,
  MarkdownSoftLineBreaks,
  MdxExecutionPolicy,
} from "@/bindings";
import { NumberInput, Row, Section, Select, SettingToggle } from "../components/Form";
import { useSetting } from "../components/context";

/** Languages & Frameworks › Markdown, after IDEA's: application-level, preview font size follows the editor font until set. */
export function MarkdownPage() {
  const id = useId();
  const fontRowRef = useRef<HTMLDivElement>(null);
  const [defaultViewMode, setDefaultViewMode] = useSetting<MarkdownDefaultViewMode>(
    "languages.markdown.defaultViewMode",
  );
  const [layout, setLayout] = useSetting<MarkdownPreviewLayout>("languages.markdown.previewLayout");
  const [size, setSize] = useSetting<number | null>("languages.markdown.previewFontSize");
  const [softLineBreaks, setSoftLineBreaks] = useSetting<MarkdownSoftLineBreaks>("languages.markdown.softLineBreaks");
  const [mdxExecution, setMdxExecution] = useSetting<MdxExecutionPolicy>("languages.markdown.mdxExecution");
  const [editorSize] = useSetting<number>("editor.fontSize");
  const [runCommands] = useSetting<boolean>("languages.markdown.runCommands");
  const [directory, setDirectory] = useSetting<"project" | "file" | null>("languages.markdown.commandDirectory");

  useSettingFocus("previewFontSize", fontRowRef, () => document.getElementById(id));

  return (
    <>
      <Section title="Preview">
        <Row
          label="Default view mode"
          hint="Mode used when opening or restoring a Markdown tab. Remember last used follows the last layout you picked."
        >
          <Select
            value={defaultViewMode}
            options={DEFAULT_VIEW_MODES}
            onChange={setDefaultViewMode}
            aria-label="Default view mode"
          />
        </Row>
        <Row label="Preview layout">
          <Select value={layout} options={PREVIEW_LAYOUTS} onChange={setLayout} aria-label="Preview layout" />
        </Row>
        <div ref={fontRowRef}>
          <Row
            label="Preview font size"
            htmlFor={id}
            hint="Also used by Markdown cells in Jupyter notebooks. Defaults to the editor font size, independent of the UI font size."
          >
            <NumberInput
              id={id}
              value={size ?? editorSize}
              onChange={setSize}
              min={8}
              max={72}
              integer
              unit="px"
              aria-label="Preview font size"
            />
          </Row>
        </div>
        <Row
          label="Soft line breaks"
          hint="Choose whether a single newline inside a paragraph collapses into a space or renders as a line break."
        >
          <Select
            value={softLineBreaks}
            options={SOFT_LINE_BREAK_OPTIONS}
            onChange={setSoftLineBreaks}
            aria-label="Soft line breaks"
          />
        </Row>
        <SettingToggle
          k="languages.markdown.balanceTableColumns"
          label="Balance table column widths"
          hint="Distributes wide table columns by content density so a single long cell does not squeeze neighboring columns. Turn off to use standard browser table layout."
        />
        <Row
          label="MDX component execution"
          hint="Evaluates JSX expressions and workspace imports inside a sandboxed frame. Disabled in Restricted Mode."
        >
          <Select
            value={mdxExecution}
            options={MDX_EXECUTION_OPTIONS}
            onChange={setMdxExecution}
            aria-label="MDX component execution"
          />
        </Row>
      </Section>
      <Section title="Commands">
        <SettingToggle
          k="languages.markdown.runCommands"
          label="Detect commands that can be run right from Markdown files"
        />
        <Row label="Run commands from" disabled={!runCommands}>
          <Select<"project" | "file">
            value={directory ?? ("" as "project")}
            options={DIRECTORY_OPTIONS}
            onChange={setDirectory}
            disabled={!runCommands}
            aria-label="Run commands from"
          />
        </Row>
      </Section>
    </>
  );
}

const DEFAULT_VIEW_MODES = [
  { value: "remember", label: "Remember last used" },
  { value: "editor", label: "Editor Only" },
  { value: "split", label: "Editor and Preview" },
  { value: "live", label: "Live Preview" },
  { value: "preview", label: "Preview Only" },
] as const;

const PREVIEW_LAYOUTS = [
  { value: "sideBySide", label: "Side by side" },
  { value: "stacked", label: "Stacked" },
] as const;

const SOFT_LINE_BREAK_OPTIONS = [
  { value: "standard", label: "Standard Markdown" },
  { value: "break", label: "Break on single newline" },
] as const;

const MDX_EXECUTION_OPTIONS = [
  { value: "ask", label: "Ask before running" },
  { value: "trusted", label: "Run automatically in trusted projects" },
  { value: "off", label: "Disabled" },
] as const;

const DIRECTORY_OPTIONS = [
  { value: "project", label: "Project directory" },
  { value: "file", label: "Markdown file parent directory" },
] as const;
