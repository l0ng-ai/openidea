import { readFileSync } from "node:fs";
import { useMemo } from "react";
import { addContributedSnippets, SettingsPageFocusContext, type SettingsPageFocus } from "@/workbench/contributions";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LiveTemplatesPage, groupTemplates } from "../settings/LiveTemplatesPage";
import { PostfixPage } from "../settings/PostfixPage";
import { EmmetPage } from "../settings/EmmetPage";
import { postfixTemplatesFor } from "../postfix/model";
import { FileTemplatesPage } from "../settings/FileTemplatesPage";
import { NewFileDialogHost } from "../files/NewFileDialog";
import { openNewFileDialog } from "../files/newFileState";
import { ChooserHost } from "../popup/Chooser";
import { showChooser } from "../popup/store";
import { BUILTIN_TEMPLATES } from "../live/builtins";
import { removeTemplate, saveTemplate, useLiveTemplates } from "../live/store";
import { updatePostfixSettings, usePostfixSettings } from "../postfix/store";
import { EMMET_KEY, updateEmmetSettings, useEmmetSettings } from "../emmet/store";
import {
  reloadFileTemplates,
  removeFileTemplate,
  resetInclude,
  saveFileTemplate,
  saveInclude,
  setTemplateScheme,
  useFileTemplates,
} from "../files/store";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import type { ProjectInfo } from "@/platform/ipc";

function FocusedPage({ focus, consume }: SettingsPageFocus) {
  const value = useMemo<SettingsPageFocus>(() => ({ focus, consume }), [focus, consume]);
  return (
    <SettingsPageFocusContext.Provider value={value}>
      <LiveTemplatesPage />
    </SettingsPageFocusContext.Provider>
  );
}

describe("settings pages", () => {
  it("groups and filters live templates", () => {
    const groups = groupTemplates(BUILTIN_TEMPLATES, "psvm");
    expect(groups.map(([group, templates]) => [group, templates.map((t) => t.abbrev)])).toEqual([
      ["Java", ["psvm"]],
      ["Kotlin", ["psvma", "psvmo"]],
    ]);
  });

  it("opens a live template for editing with the keyboard", async () => {
    const user = userEvent.setup();
    render(<LiveTemplatesPage />);
    const java = screen.getByRole("group", { name: "Java" });
    const toggle = within(java).getByRole("button", { name: "Collapse Java" });
    toggle.focus();
    await user.tab();
    expect(within(java).getByRole("checkbox", { name: "Enable psvm" })).toHaveFocus();
    await user.tab();
    const template = within(java).getByRole("button", { name: /psvm/ });
    expect(template).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(template).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Abbreviation")).toHaveValue("psvm");
  });

  it("folds and expands a language group", () => {
    render(<LiveTemplatesPage />);
    const java = screen.getByRole("group", { name: "Java" });
    const toggle = within(java).getByRole("button", { name: "Collapse Java" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    // IDEA-style hierarchy: the group node shows a chevron + folder; template rows carry no icon.
    expect(toggle.querySelector('[class*="groupChevron"]')).toBeInTheDocument();
    expect(toggle.querySelector('[class*="groupIcon"]')).toBeInTheDocument();
    const psvm = within(java).getByRole("button", { name: /psvm/ });
    expect(psvm.querySelectorAll("svg")).toHaveLength(0);
    expect(within(java).getByText("psvm")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(java).queryByText("psvm")).toBeNull();

    // Filtering reveals matches even when their group is folded, and disables toggling so a
    // stray click cannot change fold state that only surfaces after the filter is cleared.
    fireEvent.change(screen.getByLabelText("Filter templates"), { target: { value: "psvm" } });
    const filteredJava = screen.getByRole("group", { name: "Java" });
    const filteredToggle = within(filteredJava).getByRole("button", { name: "Collapse Java" });
    expect(within(filteredJava).getByText("psvm")).toBeInTheDocument();
    expect(filteredToggle).toBeDisabled();
    fireEvent.click(filteredToggle);
    fireEvent.change(screen.getByLabelText("Filter templates"), { target: { value: "" } });
    expect(screen.getByRole("group", { name: "Java" }).querySelector('[aria-expanded="false"]')).toBeInTheDocument();
    expect(within(screen.getByRole("group", { name: "Java" })).queryByText("psvm")).toBeNull();
  });

  it("reveals the group of a template opened by id", async () => {
    saveTemplate({
      id: "user.folded",
      group: "Folded group",
      abbrev: "folded",
      description: "",
      body: "$END$",
      contexts: ["any"],
    });
    const consume = vi.fn();
    const page = (focus: string | null) => <FocusedPage focus={focus} consume={consume} />;
    const view = render(page(null));
    try {
      const group = screen.getByRole("group", { name: "Folded group" });
      fireEvent.click(within(group).getByRole("button", { name: /^Collapse / }));
      expect(within(group).queryByText("folded")).toBeNull();

      view.rerender(page("user.folded"));
      await waitFor(() => {
        expect(consume).toHaveBeenCalledOnce();
        expect(within(screen.getByRole("group", { name: "Folded group" })).getByText("folded")).toBeInTheDocument();
      });
      expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("folded");
    } finally {
      view.unmount();
      removeTemplate("user.folded");
    }
  });

  it("reveals a template moved into a folded group", () => {
    const id = "user.moved";
    saveTemplate({ id, group: "User", abbrev: "move-template", description: "", body: "$END$", contexts: ["any"] });
    const view = render(<LiveTemplatesPage />);
    try {
      const java = screen.getByRole("group", { name: "Java" });
      fireEvent.click(within(java).getByRole("button", { name: "Collapse Java" }));
      fireEvent.click(screen.getByText("move-template"));
      fireEvent.change(screen.getByLabelText("Group"), { target: { value: "Java" } });
      expect(within(java).getByText("move-template")).toBeVisible();
    } finally {
      view.unmount();
      removeTemplate(id);
    }
  });

  it("edits a live template", () => {
    render(<LiveTemplatesPage />);
    fireEvent.click(screen.getAllByText("psvm")[0]!);
    const desc = screen.getByLabelText("Description") as HTMLInputElement;
    fireEvent.change(desc, { target: { value: "Main method" } });
    expect(useLiveTemplates.getState().templates.find((t) => t.id === "java.psvm")?.description).toBe("Main method");
    expect(screen.getByText("Restore Default")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Restore Default"));
    expect(useLiveTemplates.getState().templates.find((t) => t.id === "java.psvm")?.description).toBe("main() method");
  });

  it("duplicates a custom live template and selects the editable copy", () => {
    const source = {
      id: "user.duplicate-source",
      group: "Custom group",
      abbrev: "duplicate-me",
      description: "Source template",
      body: "const $NAME$ = $VALUE$;$END$",
      contexts: ["typescript", "sql-statement"],
      variables: [
        { name: "NAME", defaultValue: '"name"' },
        { name: "VALUE", defaultValue: '"value"' },
      ],
      enabled: false,
      scope: "any" as const,
    };
    saveTemplate(source);
    const previousIds = new Set(useLiveTemplates.getState().templates.map((t) => t.id));
    let copyId: string | undefined;
    const view = render(<LiveTemplatesPage />);
    try {
      fireEvent.click(screen.getByText(source.abbrev));
      const duplicate = screen.getByRole("button", { name: "Duplicate Template" });
      expect(duplicate).toBeEnabled();
      fireEvent.click(duplicate);

      const copy = useLiveTemplates.getState().templates.find((t) => !previousIds.has(t.id));
      if (!copy) throw new Error("Duplicate was not created");
      copyId = copy.id;
      expect(copy).toEqual({ ...source, id: copy.id, abbrev: "ABBREVIATION" });
      expect(useLiveTemplates.getState().custom.templates[copy.id]).toEqual(copy);
      expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("ABBREVIATION");
      expect(screen.getByLabelText("Abbreviation")).toHaveValue("ABBREVIATION");
      expect(screen.getByLabelText("Description")).toHaveValue(source.description);
      expect(screen.getByLabelText("Description")).toBeEnabled();
      expect(screen.getByLabelText("Group")).toHaveValue(source.group);
      expect(screen.getByLabelText("Template text")).toHaveValue(source.body);
      expect(screen.getByText("TypeScript, SQL: Statement")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Define" }));
      const dialog = screen.getByRole("dialog", { name: "Contexts" });
      const languages = within(dialog).getByRole("group", { name: "Languages" });
      expect(within(languages).getByRole("checkbox", { name: "TypeScript" })).toBeChecked();
      expect(within(languages).getByRole("checkbox", { name: "Python" })).not.toBeChecked();
      expect(
        within(within(dialog).getByRole("group", { name: "SQL" })).getByRole("checkbox", { name: "Statement" }),
      ).toBeChecked();
      expect(screen.getByLabelText("NAME default value")).toHaveValue('"name"');
      expect(screen.getByLabelText("VALUE default value")).toHaveValue('"value"');
    } finally {
      view.unmount();
      removeTemplate(source.id);
      if (copyId) removeTemplate(copyId);
    }
  });

  it("picks known contexts and round-trips custom ones", () => {
    const id = "user.context-picker";
    saveTemplate({
      id,
      group: "User",
      abbrev: "ctx-picker",
      description: "",
      body: "$END$",
      contexts: ["python-statement", "plugin.custom"],
    });
    const contexts = () => useLiveTemplates.getState().templates.find((t) => t.id === id)?.contexts;
    const view = render(<LiveTemplatesPage />);
    try {
      fireEvent.click(screen.getByText("ctx-picker"));
      expect(screen.getByText("Python: Statement, plugin.custom")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Define" }));
      const dialog = screen.getByRole("dialog", { name: "Contexts" });
      const python = within(dialog).getByRole("group", { name: "Python" });
      expect(within(python).getByRole("checkbox", { name: "Statement" })).toBeChecked();
      expect(within(python).getByRole("checkbox", { name: "Expression" })).not.toBeChecked();
      expect(within(dialog).getByLabelText("Custom contexts")).toHaveValue("plugin.custom");

      fireEvent.click(within(python).getByRole("checkbox", { name: "Expression" }));
      expect(contexts()).toEqual(["python-statement", "plugin.custom", "python-expression"]);
      fireEvent.click(within(python).getByRole("checkbox", { name: "Statement" }));
      expect(contexts()).toEqual(["plugin.custom", "python-expression"]);

      fireEvent.change(within(dialog).getByLabelText("Custom contexts"), {
        target: { value: "plugin.custom, feature.scope" },
      });
      expect(contexts()).toEqual(["python-expression", "plugin.custom", "feature.scope"]);
      expect(screen.getByText("Python: Expression, plugin.custom, feature.scope")).toBeInTheDocument();

      // Closing and reopening keeps the selected boxes and the custom ids.
      fireEvent.click(screen.getByRole("button", { name: "Define" }));
      expect(screen.queryByRole("dialog", { name: "Contexts" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Define" }));
      const reopened = screen.getByRole("dialog", { name: "Contexts" });
      expect(within(reopened).getByLabelText("Custom contexts")).toHaveValue("plugin.custom, feature.scope");
      expect(
        within(within(reopened).getByRole("group", { name: "Python" })).getByRole("checkbox", { name: "Expression" }),
      ).toBeChecked();
    } finally {
      view.unmount();
      removeTemplate(id);
    }
  });

  it("unfolds the destination group when adding or duplicating a template", () => {
    saveTemplate({
      id: "user.fold-source",
      group: "Fold group",
      abbrev: "foldme",
      description: "",
      body: "$END$",
      contexts: ["any"],
    });
    const previousIds = new Set(useLiveTemplates.getState().templates.map((t) => t.id));
    const created: string[] = [];
    const view = render(<LiveTemplatesPage />);
    try {
      fireEvent.click(screen.getByText("foldme"));
      const group = screen.getByRole("group", { name: "Fold group" });
      fireEvent.click(within(group).getByRole("button", { name: /^Collapse / }));
      expect(within(group).getByRole("button", { name: /^Expand / })).toHaveAttribute("aria-expanded", "false");

      // Duplicate into a folded group: it unfolds and the copy is rendered/selected.
      fireEvent.click(screen.getByRole("button", { name: "Duplicate Template" }));
      let unfolded = screen.getByRole("group", { name: "Fold group" });
      expect(within(unfolded).getByRole("button", { name: /^Collapse / })).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("ABBREVIATION");

      // Fold again, then add: the new row is likewise revealed in the same group.
      unfolded = screen.getByRole("group", { name: "Fold group" });
      fireEvent.click(within(unfolded).getByRole("button", { name: /^Collapse / }));
      expect(within(unfolded).getByRole("button", { name: /^Expand / })).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(screen.getByRole("button", { name: "Add Template" }));
      unfolded = screen.getByRole("group", { name: "Fold group" });
      expect(within(unfolded).getByRole("button", { name: /^Collapse / })).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("abbr");

      created.push(
        ...useLiveTemplates
          .getState()
          .templates.filter((t) => !previousIds.has(t.id))
          .map((t) => t.id),
      );
    } finally {
      view.unmount();
      removeTemplate("user.fold-source");
      for (const id of created) removeTemplate(id);
    }
  });

  it("selects the template it was opened on (Save as Live Template)", async () => {
    saveTemplate({
      id: "user.saved",
      group: "User",
      abbrev: "abbr",
      description: "",
      body: "go($$x);",
      contexts: ["typescript"],
    });
    const consume = vi.fn();
    const page = (focus: string | null) => <FocusedPage focus={focus} consume={consume} />;
    const view = render(page(null));
    try {
      fireEvent.change(screen.getByLabelText("Filter templates"), { target: { value: "psvm" } });
      expect(screen.getByText("Select a template to edit it")).toBeInTheDocument();
      view.rerender(page("user.saved"));
      await waitFor(() => expect(consume).toHaveBeenCalledOnce());
      expect(screen.getByLabelText("Filter templates")).toHaveValue("");
      expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("abbr");
      expect(screen.getByLabelText("Template text")).toHaveValue("go($$x);");
    } finally {
      view.unmount();
      removeTemplate("user.saved");
    }
  });

  it("shows nothing selected when opened on a template that is gone", async () => {
    const consume = vi.fn();
    const view = render(<FocusedPage focus="user.missing" consume={consume} />);
    await waitFor(() => expect(consume).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { pressed: true })).toBeNull();
    expect(screen.getByText("Select a template to edit it")).toBeInTheDocument();
    view.unmount();
  });

  it("toggles postfix templates", () => {
    render(<PostfixPage />);
    fireEvent.click(screen.getByLabelText("Enable .if"));
    expect(usePostfixSettings.getState().disabled).toContain("ts.if");
    fireEvent.click(screen.getByLabelText("Enable .if"));
    expect(usePostfixSettings.getState().disabled).not.toContain("ts.if");
  });

  it("configures Emmet expansion and previews its output", () => {
    const previous = { ...useEmmetSettings.getState() };
    const view = render(<EmmetPage />);
    try {
      expect(screen.getByLabelText("Enable Emmet")).toBeChecked();
      expect(screen.getByRole("radio", { name: "Tab" })).toBeChecked();
      const preview = screen.getByRole("region", { name: "Emmet preview" });
      expect(preview).toHaveTextContent('<li class="item"></li>');
      expect(preview).toHaveTextContent("margin: 10px;");
      fireEvent.click(screen.getByRole("radio", { name: "Enter" }));
      expect(useEmmetSettings.getState().expandKey).toBe("Enter");
      expect(JSON.parse(localStorage.getItem(EMMET_KEY)!)).toMatchObject({ enabled: true, expandKey: "Enter" });
      fireEvent.click(screen.getByLabelText("Enable Emmet for unknown CSS properties"));
      expect(useEmmetSettings.getState().expandUnknown).toBe(false);
      expect(JSON.parse(localStorage.getItem(EMMET_KEY)!).expandUnknown).toBe(false);
      fireEvent.click(screen.getByLabelText("Enable Emmet"));
      expect(useEmmetSettings.getState().enabled).toBe(false);
      expect(screen.getByRole("radio", { name: "Enter" })).toBeDisabled();
      expect(screen.getByLabelText("Enable Emmet for unknown CSS properties")).toBeDisabled();
    } finally {
      updateEmmetSettings({
        enabled: previous.enabled,
        expandKey: previous.expandKey,
        expandUnknown: previous.expandUnknown,
      });
      view.unmount();
    }
  });

  it("previews a template that depends on the enclosing function", () => {
    render(<PostfixPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Go" }));
    fireEvent.click(screen.getByText(".rr"));
    expect(screen.getByRole("region", { name: "Template preview" })).toHaveTextContent(
      "if expr != nil { return expr }",
    );
  });

  it("previews a template that uses the expression's text", () => {
    render(<PostfixPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Java" }));
    fireEvent.click(screen.getByText(".soutv"));
    expect(screen.getByRole("region", { name: "Template preview" })).toHaveTextContent(/println\("(\S+) = " \+ \1\);/);
  });

  it("adds, edits and removes a postfix template of the selected language", () => {
    const view = render(<PostfixPage />);
    try {
      fireEvent.click(screen.getByRole("tab", { name: "Java" }));
      expect(screen.getByRole("button", { name: "Remove Template" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Add Template" }));
      const editor = screen.getByRole("region", { name: "Edit postfix template" });
      fireEvent.change(within(editor).getByRole("textbox", { name: "Key" }), { target: { value: "new" } });
      fireEvent.change(within(editor).getByRole("textbox", { name: "Template text" }), {
        target: { value: "$EXPR$ $NAME$ = new $EXPR$();$END$" },
      });
      fireEvent.change(within(editor).getByRole("textbox", { name: "NAME expression" }), {
        target: { value: "suggestVariableName()" },
      });
      expect(usePostfixSettings.getState().custom).toEqual([
        expect.objectContaining({
          group: "java",
          key: "new",
          body: "$EXPR$ $NAME$ = new $EXPR$();$END$",
          variables: [{ name: "NAME", expression: "suggestVariableName()" }],
        }),
      ]);
      expect(screen.getByRole("button", { name: ".new" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(screen.getByRole("button", { name: "Remove Template" }));
      expect(usePostfixSettings.getState().custom).toEqual([]);
      expect(screen.queryByRole("button", { name: ".new" })).toBeNull();
      const selected = screen.getByRole("button", { pressed: true });
      expect(selected).toHaveAttribute("tabindex", "0");
      const key = selected.getAttribute("aria-label")!.slice(1);
      const remainingEditor = screen.getByRole("region", { name: "Edit postfix template" });
      expect(within(remainingEditor).getByRole("textbox", { name: "Key" })).toHaveValue(key);
    } finally {
      view.unmount();
      updatePostfixSettings({ custom: [], overrides: {} });
    }
  });

  it("keeps a remaining postfix template keyboard-reachable after removing one", () => {
    const view = render(<PostfixPage />);
    try {
      fireEvent.click(screen.getByRole("tab", { name: "Java" }));
      fireEvent.click(screen.getByRole("button", { name: "Add Template" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove Template" }));
      const selected = screen.getByRole("button", { pressed: true });
      expect(selected).toHaveAttribute("tabindex", "0");
      selected.focus();
      expect(selected).toHaveFocus();
      fireEvent.keyDown(screen.getByRole("list", { name: "Postfix templates" }), { key: "ArrowUp" });
      const moved = screen.getByRole("button", { pressed: true });
      expect(moved).not.toBe(selected);
      expect(moved).toHaveAttribute("tabindex", "0");
      expect(moved).toHaveFocus();
    } finally {
      view.unmount();
      updatePostfixSettings({ custom: [], overrides: {} });
    }
  });

  it("highlights an edited built-in postfix template over the mono key style", () => {
    const view = render(<PostfixPage />);
    try {
      const row = () => screen.getByRole("button", { name: ".if" });
      expect(row().querySelector('[class*="modified"]')).toBeNull();
      fireEvent.change(screen.getByRole("textbox", { name: "Description" }), { target: { value: "If condition" } });
      expect(row().querySelector('[class*="modified"]')).toBeInTheDocument();
      fireEvent.click(screen.getByText("Restore Default"));
      expect(row().querySelector('[class*="modified"]')).toBeNull();
      const css = readFileSync("src/features/templates/settings/Settings.module.css", "utf8");
      const rule = css.indexOf(".mono.modified");
      expect(rule).toBeGreaterThan(-1);
      expect(css.slice(rule, css.indexOf("}", rule))).toContain("color: var(--link);");
    } finally {
      view.unmount();
      updatePostfixSettings({ custom: [], overrides: {} });
    }
  });

  it("edits and restores a built-in postfix template with expression types", () => {
    const view = render(<PostfixPage />);
    try {
      const editor = screen.getByRole("region", { name: "Edit postfix template" });
      const description = within(editor).getByRole("textbox", { name: "Description" });
      fireEvent.change(description, { target: { value: "If condition" } });
      expect(usePostfixSettings.getState().overrides["ts.if"]?.description).toBe("If condition");
      const boolean = within(editor).getByRole("checkbox", { name: "Boolean value" });
      fireEvent.click(boolean);
      expect(usePostfixSettings.getState().overrides["ts.if"]?.expressionTypes).toEqual(["boolean"]);
      expect(screen.getByText("Restore Default")).toBeInTheDocument();

      fireEvent.click(screen.getByText("Restore Default"));
      expect(usePostfixSettings.getState().overrides).toEqual({});
      expect(description).toHaveValue("if (expr)");
      expect(screen.queryByText("Restore Default")).toBeNull();
      expect(boolean).not.toBeChecked();
    } finally {
      view.unmount();
      updatePostfixSettings({ custom: [], overrides: {} });
    }
  });

  it("duplicates a postfix template into an editable custom copy", () => {
    const view = render(<PostfixPage />);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Duplicate Template" }));
      const copy = usePostfixSettings.getState().custom[0];
      expect(copy).toEqual(
        expect.objectContaining({
          group: "ts",
          key: "if",
          description: "if (expr)",
          body: "if ($EXPR$) {\n\t$END$\n}",
          statement: true,
        }),
      );
      expect(copy?.id.startsWith("custom.ts.")).toBe(true);
      expect(screen.getByRole("button", { pressed: true })).toHaveTextContent(".if");
      expect(screen.getByRole("button", { name: "Remove Template" })).toBeEnabled();
      expect(screen.getByRole("region", { name: "Edit postfix template" })).toBeInTheDocument();
    } finally {
      view.unmount();
      updatePostfixSettings({ custom: [], overrides: {} });
    }
  });

  it("keeps a built-in template's behavior when duplicating it", () => {
    const view = render(<PostfixPage />);
    try {
      fireEvent.click(screen.getByText(".not"));
      fireEvent.click(screen.getByRole("button", { name: "Duplicate Template" }));
      const tsCopy = usePostfixSettings.getState().custom.at(-1)!;
      expect(tsCopy.wrapCompound).toBe(true);
      expect(
        postfixTemplatesFor("typescript", new Set<string>(), [tsCopy]).find((t) => t.id === tsCopy.id)?.wrapCompound,
      ).toBe(true);

      fireEvent.click(screen.getByText(".null"));
      fireEvent.click(screen.getByRole("button", { name: "Duplicate Template" }));
      expect(usePostfixSettings.getState().custom.at(-1)!.wrapCompound).toBe("loose");

      fireEvent.click(screen.getByRole("tab", { name: "Go" }));
      fireEvent.click(screen.getByText(".rr"));
      fireEvent.click(screen.getByRole("button", { name: "Duplicate Template" }));
      const goCopy = usePostfixSettings.getState().custom.at(-1)!;
      expect(goCopy.sourceId).toBe("go.rr");
      expect(
        postfixTemplatesFor("go", new Set<string>(), [goCopy])
          .find((t) => t.id === goCopy.id)
          ?.values?.("err"),
      ).toEqual({ ERROR: "err", RETURN: "return err" });

      fireEvent.click(screen.getByRole("tab", { name: "Java" }));
      fireEvent.click(screen.getByText(".var"));
      fireEvent.click(screen.getByRole("button", { name: "Duplicate Template" }));
      const javaCopy = usePostfixSettings.getState().custom.at(-1)!;
      expect(javaCopy.action).toBe("refactor.extractVariable");
      expect(postfixTemplatesFor("java", new Set<string>(), [javaCopy]).find((t) => t.id === javaCopy.id)?.action).toBe(
        "refactor.extractVariable",
      );
    } finally {
      view.unmount();
      updatePostfixSettings({ custom: [], overrides: {} });
    }
  });

  it("hides postfix variables the template fills in itself", () => {
    render(<PostfixPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Go" }));
    fireEvent.click(screen.getByText(".rr"));
    const editor = screen.getByRole("region", { name: "Edit postfix template" });
    expect(within(editor).queryByRole("textbox", { name: "ERROR default value" })).toBeNull();
    expect(within(editor).queryByRole("textbox", { name: "RETURN default value" })).toBeNull();

    fireEvent.click(screen.getByText(".varCheckError"));
    const checkEditor = screen.getByRole("region", { name: "Edit postfix template" });
    expect(within(checkEditor).getByRole("textbox", { name: "NAME default value" })).toBeInTheDocument();
    expect(within(checkEditor).queryByRole("textbox", { name: "ERR default value" })).toBeNull();
  });

  it("renders file templates", () => {
    render(<FileTemplatesPage />);
    expect(screen.getByText("Kotlin Class/File")).toBeInTheDocument();
  });

  it("edits includes and code templates in their tabs", () => {
    render(<FileTemplatesPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Includes" }));
    fireEvent.change(screen.getByLabelText("Include body"), { target: { value: "// header" } });
    expect(useFileTemplates.getState().includes.find((f) => f.name === "File Header")?.body).toBe("// header");
    fireEvent.click(screen.getByText("Restore Default"));
    expect(useFileTemplates.getState().includes.find((f) => f.name === "File Header")?.body).toBe("");
    fireEvent.click(screen.getByRole("tab", { name: "Code" }));
    expect(screen.getByText("JUnit5 Test Method")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Code template body"), { target: { value: "@Test\nvoid t() {}\n" } });
    expect(useFileTemplates.getState().codeTemplates[0]?.body).toBe("@Test\nvoid t() {}\n");
    fireEvent.click(screen.getByText("Restore Default"));
  });

  it("keeps a project scheme seeded from Default", () => {
    useProject.setState({ project: { root: "/proj", name: "proj" } as unknown as ProjectInfo });
    reloadFileTemplates();
    saveInclude({ name: "File Header", body: "// default" });
    setTemplateScheme("project");
    expect(useFileTemplates.getState().scheme).toBe("project");
    expect(useFileTemplates.getState().includes[0]?.body).toBe("// default");
    saveInclude({ name: "File Header", body: "// project" });
    setTemplateScheme("default");
    expect(useFileTemplates.getState().includes[0]?.body).toBe("// default");
    setTemplateScheme("project");
    expect(useFileTemplates.getState().includes[0]?.body).toBe("// project");
    setTemplateScheme("default");
    resetInclude("File Header");
    useProject.setState({ project: null });
    reloadFileTemplates();
  });
});

describe("dialogs", () => {
  it("previews both Rust module layouts for the same input", () => {
    render(<NewFileDialogHost />);
    act(() => openNewFileDialog({ directory: "/p", templateId: "rust" }));
    const name = screen.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "demo/src/HttpClient" } });
    expect(name).toHaveAccessibleDescription(/demo\/src\/http_client\.rs$/);
    fireEvent.keyDown(name, { key: "ArrowDown" });
    expect(name).toHaveAccessibleDescription(/demo\/src\/http_client\/mod\.rs$/);
  });

  it("offers Exception inside New Java Class", () => {
    render(<NewFileDialogHost />);
    act(() => openNewFileDialog({ directory: "/p/src/main/java/com/acme" }));
    expect(screen.queryByText("Exception")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Java Class"));
    expect(screen.getByText("Exception")).toBeInTheDocument();
    expect(screen.getByText("Class")).toBeInTheDocument();
  });

  it("shows the template chooser then the name step", () => {
    render(<NewFileDialogHost />);
    act(() => openNewFileDialog({ directory: "/p/src/main/kotlin/com/acme" }));
    fireEvent.click(screen.getByText("Kotlin Class/File"));
    expect(screen.getByLabelText("Name")).toBeInTheDocument();
    expect(screen.getByText("Data class")).toBeInTheDocument();
  });

  it("prefills fixed names and follows the kind's extension", () => {
    render(<NewFileDialogHost />);
    act(() => openNewFileDialog({ directory: "/p", templateId: "dockerfile" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Dockerfile");
    act(() => openNewFileDialog({ directory: "/p", templateId: "stylesheet" }));
    expect(screen.getByLabelText("Name")).toHaveAttribute("placeholder", "Name (.css)");
    fireEvent.keyDown(screen.getByLabelText("Name"), { key: "ArrowDown" });
    expect(screen.getByLabelText("Name")).toHaveAttribute("placeholder", "Name (.scss)");
  });

  it("names an ad-hoc template from another feature", () => {
    render(<NewFileDialogHost />);
    act(() =>
      openNewFileDialog({
        directory: "/p",
        template: {
          id: "http-request",
          name: "HTTP Request",
          icon: "file-http",
          extension: "http",
          nameStyle: "asis",
          kinds: [{ id: "request", label: "HTTP Request", body: "GET /\n" }],
        },
      }),
    );
    expect(screen.getByRole("dialog", { name: "New HTTP Request" })).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveAttribute("placeholder", "Name (.http)");
  });

  it("chooser filters by typing and picks with Enter", () => {
    let picked = "";
    render(<ChooserHost />);
    act(() =>
      showChooser({
        title: "Test",
        anchor: { x: 0, y: 0 },
        filterable: true,
        items: [
          { key: "a", label: "fori" },
          { key: "b", label: "iter" },
        ],
        onPick: (i) => (picked = i.key),
      }),
    );
    const body = screen.getByRole("dialog").querySelector("[tabindex='0']")!;
    fireEvent.keyDown(body, { key: "i" });
    fireEvent.keyDown(body, { key: "t" });
    fireEvent.keyDown(body, { key: "Enter" });
    expect(picked).toBe("b");
  });

  it("chooser picks by mnemonic and skips section rows", () => {
    let picked = "";
    render(<ChooserHost />);
    act(() =>
      showChooser({
        title: "Surround With",
        anchor: { x: 0, y: 0 },
        mnemonics: true,
        items: [
          { key: "if", label: "if", mnemonic: "1" },
          { key: "s", label: "Live templates", section: true },
          { key: "t", label: "T", detail: "tag", mnemonic: "T", mnemonicIndex: 0 },
        ],
        onPick: (i) => (picked = i.key),
      }),
    );
    const body = screen.getByRole("dialog").querySelector("[tabindex='0']")!;
    fireEvent.keyDown(body, { key: "ArrowDown" });
    fireEvent.keyDown(body, { key: "Enter" });
    expect(picked).toBe("t");
    act(() =>
      showChooser({
        title: "Surround With",
        anchor: { x: 0, y: 0 },
        mnemonics: true,
        items: [
          { key: "if", label: "if", mnemonic: "1" },
          { key: "t", label: "T", mnemonic: "T", mnemonicIndex: 0 },
        ],
        onPick: (i) => (picked = i.key),
      }),
    );
    fireEvent.keyDown(screen.getByRole("dialog").querySelector("[tabindex='0']")!, { key: "t" });
    expect(picked).toBe("t");
  });
});

it("shows plugin snippets as read-only live templates and duplicates them as editable user templates", () => {
  const off = addContributedSnippets([
    {
      id: "plugin-snippet:test:file:0",
      pluginName: "SQL plugin",
      language: "sql",
      prefixes: ["selectrows"],
      body: "SELECT ${1:column}$0",
      description: "Select rows",
    },
  ]);
  const previousIds = new Set(useLiveTemplates.getState().templates.map((t) => t.id));
  let copyId: string | undefined;
  const view = render(<LiveTemplatesPage />);
  try {
    fireEvent.click(screen.getByText("selectrows"));
    expect(screen.getByLabelText("Description")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove Template" })).toBeDisabled();
    expect(screen.getByLabelText("Enable selectrows")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Define" })).toBeDisabled();

    const duplicate = screen.getByRole("button", { name: "Duplicate Template" });
    expect(duplicate).toBeEnabled();
    fireEvent.click(duplicate);
    const copy = useLiveTemplates.getState().templates.find((t) => !previousIds.has(t.id));
    if (!copy) throw new Error("Duplicate was not created");
    copyId = copy.id;
    expect(copy).toMatchObject({
      id: expect.stringMatching(/^user\./),
      group: "SQL plugin",
      abbrev: "ABBREVIATION",
      description: "Select rows",
      body: "SELECT $P1$$END$",
      contexts: ["sql"],
      scope: "any",
      variables: [{ name: "P1", defaultValue: '"column"' }],
    });
    expect(copy).not.toHaveProperty("pluginOrigin");
    expect(useLiveTemplates.getState().custom.templates[copy.id]).toEqual(copy);
    expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("ABBREVIATION");
    expect(screen.getByLabelText("Description")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Remove Template" })).toBeEnabled();

    act(() => off());
    expect(screen.queryByText("selectrows")).toBeNull();
    expect(screen.getByRole("button", { pressed: true })).toHaveTextContent("ABBREVIATION");
    expect(screen.getByLabelText("Template text")).toHaveValue("SELECT $P1$$END$");
  } finally {
    act(() => off());
    view.unmount();
    if (copyId) removeTemplate(copyId);
  }
});

it("translates built-in templates and keeps the texts of the user's own", async () => {
  const live = { ...BUILTIN_TEMPLATES[0]!, id: "mine", abbrev: "mine", group: "User", description: "Python File" };
  const file = { ...useFileTemplates.getState().templates[0]!, id: "mine", name: "Stylesheet" };
  saveTemplate(live);
  saveFileTemplate(file);
  try {
    await setLocale("zh");
    const page = render(<LiveTemplatesPage />);
    expect(screen.getByRole("group", { name: "HTTP 请求" })).toBeInTheDocument();
    expect(within(screen.getByRole("group", { name: "User" })).getByText("Python File")).toBeInTheDocument();
    page.unmount();
    render(<FileTemplatesPage />);
    expect(screen.getByText("Java 类")).toBeInTheDocument();
    expect(screen.getByText("Stylesheet")).toBeInTheDocument();
  } finally {
    _resetI18nForTests();
    removeTemplate("mine");
    removeFileTemplate("mine");
  }
});
