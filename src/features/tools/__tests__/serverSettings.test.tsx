import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setLocale } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { MemoryToolsBackend, sampleTools, setToolsBackend } from "../backend";
import { serverChoiceToggles, serverChoiceValue } from "../serverChoice";
import { LanguageServersPage } from "../LanguageServersPage";
import { resetLanguageChoices, ToolSettings } from "../ServerSettings";
import { useTools } from "../store";
import { formatArgs, nameFromCommand, parseArgs, parseEnv, parseJsonObject, parseList } from "../serverConfig";
import { resetTestForm, stagedFor, TestSettingsForm, useTestForm } from "./settingsForm";

describe("server settings text fields", () => {
  it("splits arguments like a shell and formats them back", () => {
    expect(parseArgs(`--stdio  --log "a b" 'c"d' e\\ f`)).toEqual(["--stdio", "--log", "a b", 'c"d', "e f"]);
    expect(parseArgs("   ")).toBeNull();
    expect(parseArgs('""')).toEqual([""]);
    expect(() => parseArgs('"open')).toThrow(/Unclosed/);
    const args = ["--x", "a b", 'q"t', ""];
    expect(parseArgs(formatArgs(args))).toEqual(args);
  });

  it("parses environment variables separated by semicolons", () => {
    expect(parseEnv("A=1; B_2 = x=y;\n C=")).toEqual({
      A: "1",
      B_2: "x=y",
      C: "",
    });
    expect(parseEnv(" ; ")).toBeNull();
    expect(() => parseEnv("A=1; nope")).toThrow("Expected NAME=value: nope");
  });

  it("accepts JSON objects without nulls", () => {
    expect(parseJsonObject('{ "a": { "b": [1] } }')).toEqual({ a: { b: [1] } });
    expect(parseJsonObject(" ")).toBeNull();
    expect(() => parseJsonObject("[1]")).toThrow("Expected a JSON object");
    expect(() => parseJsonObject('{ "a": { "b": null } }')).toThrow("at a.b");
    expect(() => parseJsonObject("{")).toThrow();
  });

  it("splits lists and names servers after their executable", () => {
    expect(parseList("python, typescript  python")).toEqual(["python", "typescript"]);
    expect(parseList(",")).toBeNull();
    expect(nameFromCommand("/opt/bin/ruff")).toBe("ruff");
    expect(nameFromCommand("C:\\tools\\my server.exe")).toBe("my-server");
  });
});

it("maps server choices to existing enabled toggles and preserves partial selections", () => {
  expect(serverChoiceValue(["a", "b"], {})).toBe("auto");
  expect(serverChoiceValue(["a", "b"], { a: { enabled: false }, b: { enabled: false } })).toBe("none");
  expect(serverChoiceValue(["a", "b"], { a: { enabled: false } })).toBe("b");
  expect(serverChoiceToggles(["a", "b"], "b")).toEqual([
    { name: "a", enabled: false },
    { name: "b", enabled: true },
  ]);
  expect(serverChoiceValue(["a", "b", "c"], { c: { enabled: false } })).toBeNull();
  expect(serverChoiceToggles(["a", "b"], "none").every((entry) => !entry.enabled)).toBe(true);
});

describe("Language Servers page settings", () => {
  let backend: MemoryToolsBackend;
  const listItem = (name: string) => document.querySelector<HTMLElement>(`[data-tool="${name}"]`);
  const open = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    const row = () =>
      screen.queryByRole("list", { name: "Languages" })?.querySelector<HTMLElement>(`[data-language="${name}"]`);
    await waitFor(() => expect(row()).toBeTruthy());
    await user.click(row()!);
    return within(screen.getByLabelText(`${name} tools`));
  };
  const details = (name: string) => screen.getByLabelText(`${name} details`);
  const renderPage = () =>
    render(
      <TestSettingsForm>
        <LanguageServersPage />
      </TestSettingsForm>,
    );

  beforeEach(() => {
    provideNotificationService({ notify: () => {} });
    backend = new MemoryToolsBackend(
      sampleTools().map((t) =>
        t.name === "rust-analyzer"
          ? {
              ...t,
              defaultArgs: ["--stdio"],
              defaultInitializationOptions: '{"checkOnSave":true}',
            }
          : t,
      ),
      1,
    );
    setToolsBackend(backend);
    resetLanguageChoices();
    resetTestForm();
    useTools.setState({
      tools: [],
      loaded: false,
      loading: false,
      error: null,
      jobs: {},
      logs: {},
    });
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => setToolsBackend(null));

  it("translates the manual ArkTS executable hint when the locale changes", async () => {
    const hint =
      "In Settings › Languages & Frameworks › Language Servers, select arkts and set Executable › Path to your server.";
    const tool = {
      ...backend.tools.find((t) => t.name === "gopls")!,
      name: "arkts",
      command: "arkts-lsp",
      status: "missing" as const,
      path: null,
      installHint: hint,
      canInstall: false,
    };
    render(
      <TestSettingsForm>
        <ToolSettings tool={tool} />
      </TestSettingsForm>,
    );
    expect(screen.getByRole("textbox", { name: "Path" })).toBeInTheDocument();
    expect(screen.getByText(hint)).toBeInTheDocument();
    try {
      await act(() => setLocale("zh"));
      expect(
        screen.getByText("在设置 › 语言和框架 › 语言服务器中选择 arkts，然后在可执行文件 › 路径中填写服务器的路径。"),
      ).toBeInTheDocument();
    } finally {
      await act(() => setLocale("en"));
    }
  });

  const pythonPicker = async (user: ReturnType<typeof userEvent.setup>) => {
    const python = await open(user, "Python");
    await user.click(listItem("pyright")!);
    // No on/off box: the group's radios say which one runs.
    expect(within(details("Pyright")).queryByRole("checkbox", { name: /^Use / })).toBeNull();
    return within(python.getByRole("radiogroup", { name: "Language server for Python" }));
  };

  it("lists each group of interchangeable servers as one radio group", async () => {
    const user = userEvent.setup();
    renderPage();
    const group = await pythonPicker(user);
    expect(group.getByRole("radio", { name: "Automatic" })).toBeChecked();
    // The language is in the label already, so names drop a "(Python)" suffix.
    expect(group.getByText("First available: basedpyright → Pyright → ty → Pyrefly")).toBeInTheDocument();
    const go = await open(user, "Go");
    expect(go.getByRole("checkbox", { name: "Use gopls" })).toBeInTheDocument();
    expect(go.queryByRole("radiogroup")).toBeNull();
  });

  it("shows a shared alternative in the group of each language it serves", async () => {
    const base = backend.tools.find((t) => t.name === "gopls")!;
    const server = (name: string, languages: string[], alternatives: string[]) => ({
      ...base,
      name,
      displayName: name,
      command: name,
      languages,
      alternatives,
    });
    backend.tools.push(
      server("jdtls", ["Java"], ["jdtls", "kmp-lsp"]),
      server("kotlin-lsp", ["Kotlin"], ["kotlin-lsp", "kmp-lsp"]),
      server("kmp-lsp", ["Java", "Kotlin"], ["jdtls", "kmp-lsp"]),
    );
    const user = userEvent.setup();
    renderPage();
    const java = await open(user, "Java");
    expect(java.getAllByRole("radiogroup").map((g) => g.getAttribute("aria-label"))).toEqual([
      "Language server for Java",
    ]);
    const kotlin = await open(user, "Kotlin");
    expect(kotlin.getAllByRole("radiogroup").map((g) => g.getAttribute("aria-label"))).toEqual([
      "Language server for Kotlin",
    ]);
    expect(kotlin.getByRole("radio", { name: "Use only kmp-lsp" })).toBeInTheDocument();
  });

  it("selects exactly one Python analyzer and restores automatic fallback without writing defaults", async () => {
    const user = userEvent.setup();
    renderPage();
    const group = await pythonPicker(user);
    await user.click(group.getByRole("radio", { name: /^Use only ty/ }));
    expect(stagedFor("languageServers.basedpyright.enabled")).toBe(false);
    expect(stagedFor("languageServers.pyright.enabled")).toBe(false);
    expect(stagedFor("languageServers.ty.enabled")).toBeNull();
    expect(group.getByRole("radio", { name: /^Use only ty/ })).toBeChecked();
    expect(group.getByRole("radio", { name: "Automatic" })).not.toBeChecked();
    expect(group.getByText("No server in this group will run")).toBeInTheDocument();
    // Selecting a candidate via radio also selects its details panel so install hints are visible.
    expect(group.getByRole("button", { name: /No server in this group will run/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
    await user.click(group.getByRole("radio", { name: "Automatic" }));
    for (const name of ["basedpyright", "pyright", "ty", "pyrefly"]) {
      expect(stagedFor(`languageServers.${name}.enabled`)).toBeNull();
      expect(useTestForm.getState().values).not.toHaveProperty(`languageServers.${name}.enabled`);
    }
  });

  it("describes a missing choice to keyboard users and reveals the localized install hint", async () => {
    const user = userEvent.setup();
    const hint = "Install PHPantom in Settings › Languages & Frameworks › Language Servers";
    const base = {
      ...backend.tools.find((t) => t.name === "gopls")!,
      languages: ["PHP"],
      alternatives: ["intelephense", "phpantom"],
    };
    backend.tools.push(
      { ...base, name: "intelephense", displayName: "Intelephense", status: "onPath" },
      { ...base, name: "phpantom", displayName: "PHPantom", installHint: hint, canInstall: false },
    );
    renderPage();
    const php = await open(user, "PHP");
    const group = within(php.getByRole("radiogroup", { name: "Language server for PHP" }));
    const radio = group.getByRole("radio", { name: "Use only PHPantom" });
    radio.focus();
    await user.keyboard(" ");
    expect(radio).toHaveFocus();
    expect(radio).toHaveAccessibleDescription("No server in this group will run");
    expect(within(details("PHPantom")).getByText(hint)).toBeInTheDocument();
    try {
      await act(() => setLocale("zh"));
      expect(radio).toHaveAccessibleDescription("本组不会启动任何语言服务器");
      expect(group.getByText("本组不会启动任何语言服务器")).toHaveAttribute(
        "title",
        "在设置 › 语言和框架 › 语言服务器中安装 PHPantom",
      );
    } finally {
      await act(() => setLocale("en"));
    }
    await user.click(group.getByRole("radio", { name: "Automatic" }));
    expect(group.queryByText("No server in this group will run")).toBeNull();
  });

  it("spells out the chosen Python analyzer in project settings", async () => {
    const user = userEvent.setup();
    render(
      <TestSettingsForm scope="project">
        <LanguageServersPage />
      </TestSettingsForm>,
    );
    const group = await pythonPicker(user);
    await user.click(group.getByRole("radio", { name: /^Use only Pyright/ }));
    expect(stagedFor("languageServers.basedpyright.enabled")).toBe(false);
    expect(stagedFor("languageServers.pyright.enabled")).toBe(true);
    expect(stagedFor("languageServers.ty.enabled")).toBe(false);
    expect(stagedFor("languageServers.pyrefly.enabled")).toBe(false);
    expect(group.getByRole("radio", { name: /^Use only Pyright/ })).toBeChecked();
    await user.click(group.getByRole("radio", { name: "Automatic" }));
    for (const name of ["basedpyright", "pyright", "ty", "pyrefly"]) {
      expect(stagedFor(`languageServers.${name}.enabled`)).toBe(true);
    }
  });

  it("stages startup options, showing the defaults they replace", async () => {
    const user = userEvent.setup();
    renderPage();
    await open(user, "Rust");
    const pane = screen.getByLabelText("rust-analyzer details");
    // Folded while nothing is set there.
    expect(within(pane).queryByRole("textbox", { name: "Arguments" })).toBeNull();
    await user.click(within(pane).getByRole("button", { name: "Startup" }));
    const args = within(pane).getByRole("textbox", { name: "Arguments" });
    expect(args).toHaveAttribute("placeholder", "--stdio");
    expect(within(pane).getByRole("textbox", { name: "Initialization options" })).toHaveAttribute(
      "placeholder",
      JSON.stringify({ checkOnSave: true }, null, 2),
    );

    await user.type(args, '--log "a b"');
    expect(stagedFor("languageServers.rust-analyzer.args")).toEqual(["--log", "a b"]);
    await user.type(within(pane).getByRole("textbox", { name: "Environment variables" }), "RA_LOG=info");
    expect(stagedFor("languageServers.rust-analyzer.env")).toEqual({
      RA_LOG: "info",
    });

    // Invalid JSON is marked and not staged; valid JSON is.
    const init = within(pane).getByRole("textbox", {
      name: "Initialization options",
    });
    await user.click(init);
    await user.paste('{ "check": null }');
    expect(within(pane).getByRole("alert")).toHaveTextContent("null is not supported");
    expect(stagedFor("languageServers.rust-analyzer.initializationOptions")).toBeUndefined();
    await user.clear(init);
    await user.paste('{ "check": { "command": "clippy" } }');
    expect(stagedFor("languageServers.rust-analyzer.initializationOptions")).toEqual({ check: { command: "clippy" } });

    // Turned off from its box in the list.
    const use = () => screen.getByRole("checkbox", { name: "Use rust-analyzer" });
    await user.click(use());
    expect(stagedFor("languageServers.rust-analyzer.enabled")).toBe(false);
    expect(use()).not.toBeChecked();

    await user.click(within(pane).getByRole("button", { name: "Restore Defaults" }));
    expect(stagedFor("languageServers.rust-analyzer")).toBeNull();
    expect(use()).toBeChecked();
    expect(args).toHaveValue("");
  });

  it("adds a server of one's own from its command line, then removes it", async () => {
    const user = userEvent.setup();
    renderPage();
    await open(user, "Rust");
    await user.click(screen.getByRole("button", { name: "Add Language Server…" }));
    const dialog = screen.getByRole("dialog", { name: "New Language Server" });
    const ok = within(dialog).getByRole("button", { name: "OK" });
    await user.type(within(dialog).getByRole("textbox", { name: "Command" }), "/opt/bin/ruff server");
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveValue("ruff");
    expect(ok).toBeDisabled();
    expect(dialog).toHaveTextContent("Choose the languages it serves.");

    const picker = within(dialog).getByRole("button", { name: "Languages" });
    expect(picker).toHaveTextContent("Choose languages…");
    await user.click(picker);
    await user.click(await screen.findByRole("checkbox", { name: "Python" }));
    await user.keyboard("{Escape}");
    expect(picker).toHaveTextContent("Python");
    await user.click(ok);

    expect(stagedFor("languageServers.ruff")).toEqual({
      command: "/opt/bin/ruff",
      args: ["server"],
      languages: ["python"],
    });
    // Listed and selected before Apply, as a new server.
    await waitFor(() => expect(listItem("ruff")).toHaveAttribute("aria-current", "true"));
    expect(listItem("ruff")).toHaveTextContent("New");
    const pane = details("ruff");
    expect(within(pane).getByRole("textbox", { name: "Command" })).toHaveValue("/opt/bin/ruff");
    expect(within(pane).getByRole("textbox", { name: "Arguments" })).toHaveValue("server");
    expect(pane).toHaveTextContent("Checked when the settings are applied.");

    // Edits go into the staged entry.
    await user.type(within(pane).getByRole("textbox", { name: "Root markers" }), "pyproject.toml");
    expect(useTestForm.getState().values).toMatchObject({
      languageServers: { ruff: { rootMarkers: ["pyproject.toml"] } },
    });

    await user.click(screen.getByRole("button", { name: "Remove Language Server" }));
    expect(stagedFor("languageServers.ruff")).toBeNull();
    expect(listItem("ruff")).toBeNull();
  });

  it("keeps the remove button for servers of one's own", async () => {
    const user = userEvent.setup();
    resetTestForm({
      languageServers: { ruff: { command: "ruff", languages: ["python"] } },
    });
    renderPage();
    await open(user, "Python");
    expect(screen.getByRole("button", { name: "Remove Language Server" })).toBeDisabled();
    await user.click(listItem("ruff")!);
    expect(screen.getByRole("button", { name: "Remove Language Server" })).toBeEnabled();
  });
});
