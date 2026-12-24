import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _emitEditorEvent, useEditorRegistry } from "@/editor/api";
import { executeAction, registerAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import type { JsonSchemaMapping, ProjectInfo, Settings } from "@/bindings";

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
  schemas: vi.fn(),
  set: vi.fn(),
  choosePath: vi.fn(),
  promptInput: vi.fn(),
  settled: undefined as (() => void) | undefined,
  component: null as React.ComponentType | null,
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  call: (p: unknown) => p,
  isTauri: () => true,
  onIdeEvent: () => () => {},
  commands: {
    lspDocumentSchemas: mocks.schemas,
    settingsSet: mocks.set,
  },
}));
vi.mock("@/editor/lsp/availability", () => ({
  onServerSettled: (fn: () => void) => {
    mocks.settled = fn;
    return () => {};
  },
}));
vi.mock("@/platform/choosePath", () => ({ choosePath: mocks.choosePath }));
vi.mock("@/workbench/inputDialogs", () => ({ promptInput: mocks.promptInput }));
vi.mock("@/workbench/contributions", () => ({
  notifications: () => ({ notify: mocks.notify }),
  registerStatusItem: (item: { component: React.ComponentType }) => {
    mocks.component = item.component;
    return () => {};
  },
}));
import { activateJsonSchemaStatus } from "../languages/JsonSchemaStatus";

const APP_URL = "file:///project/schemas/app.json";
const PACKAGE_URL = "https://json.schemastore.org/package.json";
const app: JsonSchemaMapping = { name: "App config", schema: "schemas/app.json", files: ["config/*.json"] };

const focus = (language: string, path: string, text = "{}", doc = 1) =>
  act(() => {
    const view = new EditorView({ doc: text });
    const active = { view, ctx: { doc, path, language } };
    useEditorRegistry.setState({ active: active as never });
  });
const configure = (jsonSchemas: JsonSchemaMapping[]) =>
  useProject.setState({ settings: { jsonSchemas } as unknown as Settings });
const written = () => JSON.parse(mocks.set.mock.lastCall![2] as string) as JsonSchemaMapping[];

let dispose: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.schemas.mockResolvedValue([]);
  mocks.set.mockImplementation((_scope: string, _key: string, value: string) =>
    Promise.resolve({ jsonSchemas: JSON.parse(value) }),
  );
  useProject.setState({ project: { root: "/project" } as ProjectInfo, settings: null });
  setContext("projectOpen", true);
  useEditorRegistry.setState({ active: null });
  dispose = activateJsonSchemaStatus();
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  dispose();
  useEditorRegistry.setState({ active: null });
});

const mount = () => {
  const Component = mocks.component!;
  return render(<Component />);
};
const button = (label: string) => screen.findByRole("button", { name: `JSON Schema: ${label}` });
const popup = () => act(() => executeAction("jsonSchema.popup"));
const choice = (label: string) => screen.getByRole("menuitemcheckbox", { name: label });

describe("JSON schema status", () => {
  it("stays hidden for other files and without a server", async () => {
    mount();
    await focus("typescript", "/project/a.ts");
    expect(mocks.schemas).not.toHaveBeenCalled();
    mocks.schemas.mockRejectedValue({ kind: "unavailable", message: "no running language server" });
    await focus("json", "/project/a.json");
    await waitFor(() => expect(mocks.schemas).toHaveBeenCalledWith(1));
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names the schema in effect: a mapping, a built-in one or none", async () => {
    configure([app]);
    mocks.schemas.mockResolvedValue([APP_URL]);
    mount();
    await focus("json", "/project/config/a.json");
    expect((await button("App config")).dataset.tooltip).toBe(APP_URL);
    mocks.schemas.mockResolvedValue([PACKAGE_URL]);
    await focus("json", "/project/package.json", "{}", 2);
    await button("package");
    mocks.schemas.mockResolvedValue([]);
    await focus("yaml", "/project/a.yaml", "a: 1", 3);
    expect((await button("No JSON schema")).dataset.tooltip).toBe("No JSON schema applies to this file");
  });

  it("assigns the file to a mapping and gives it back with Automatic", async () => {
    configure([app]);
    mocks.schemas.mockResolvedValue([PACKAGE_URL]);
    mount();
    await focus("json", "/project/package.json");
    await button("package");
    await popup();
    expect(choice("Automatic").getAttribute("aria-checked")).toBe("true");
    expect(choice("App config").getAttribute("aria-checked")).toBe("false");
    mocks.schemas.mockResolvedValue([APP_URL]);
    fireEvent.click(choice("App config"));
    await button("App config");
    expect(mocks.set).toHaveBeenCalledWith("project", "jsonSchemas", expect.any(String));
    expect(written()).toEqual([{ ...app, files: ["config/*.json", "package.json"] }]);
    await popup();
    expect(choice("App config").getAttribute("aria-checked")).toBe("true");
    expect(choice("Automatic").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(choice("Automatic"));
    await waitFor(() => expect(written()).toEqual([app]));
  });

  it("maps the file to a chosen schema file or URL", async () => {
    mount();
    await focus("yaml", "/project/deploy/a.yaml", "a: 1");
    await button("No JSON schema");
    mocks.choosePath.mockResolvedValue("/project/schemas/deploy.schema.json");
    await popup();
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Select Schema File…" })));
    const deploy = { name: "deploy", schema: "schemas/deploy.schema.json", files: ["deploy/a.yaml"] };
    expect(written()).toEqual([deploy]);
    mocks.promptInput.mockResolvedValue("https://example.com/k8s.json");
    await popup();
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Enter Schema URL…" })));
    expect(written()).toEqual([
      { ...deploy, files: [] },
      { name: "k8s", schema: "https://example.com/k8s.json", files: ["deploy/a.yaml"] },
    ]);
    const { validate } = mocks.promptInput.mock.lastCall![0];
    expect(validate("https://example.com/k8s.json")).toBeNull();
    for (const bad of ["", "schemas/a.json", "ftp://example.com/a", "https://"]) expect(validate(bad)).toBeTruthy();
  });

  it("writes nothing when the choice is cancelled or another project was opened meanwhile", async () => {
    mount();
    await focus("json", "/project/a.json");
    await button("No JSON schema");
    mocks.promptInput.mockResolvedValue(null);
    await popup();
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Enter Schema URL…" })));
    let answer!: (path: string) => void;
    mocks.choosePath.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await popup();
    fireEvent.click(screen.getByRole("menuitem", { name: "Select Schema File…" }));
    await act(async () => {
      useProject.setState({ project: { root: "/elsewhere" } as ProjectInfo });
      answer("/project/s.json");
    });
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it.each([
    ["/project/a.json", '{ "$schema": "x" }', "Set by $schema in the file"],
    ["/tmp/a.json", "{}", "The file is outside the project"],
    ["/project/api/a.json", "{}", "Set in the settings of the linked project api"],
  ])("offers no choice where a mapping would not apply: %s %s", async (path, text, reason) => {
    configure([app]);
    useProject.setState({
      project: { root: "/project", workspace: { projects: ["/project", "/project/api"] } } as ProjectInfo,
    });
    mount();
    await focus("json", path, text);
    await button("No JSON schema");
    await popup();
    expect(screen.getByText(reason)).toBeTruthy();
    const rows = screen.getAllByRole("menuitemcheckbox");
    expect(rows.map((row) => row.getAttribute("aria-disabled"))).toEqual(rows.map(() => "true"));
    rows.forEach((row) => fireEvent.click(row));
    expect(mocks.set).not.toHaveBeenCalled();
  });

  const type = (text: string) => {
    useEditorRegistry.getState().active!.view.dispatch({ changes: { from: 0, insert: text } });
    _emitEditorEvent({ type: "docChanged", doc: 1, path: "", baseVersion: 1, version: 2, changes: [] });
  };

  it("asks until a schema is found, then once the file's own $schema changes or the server settles", async () => {
    vi.useFakeTimers();
    mount();
    await focus("yaml", "/project/a.yaml", "a: 1");
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(mocks.schemas).toHaveBeenCalledTimes(2);
    mocks.schemas.mockResolvedValue([PACKAGE_URL]);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.schemas).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "JSON Schema: package" })).toBeTruthy();
    type("b: 2\n");
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.schemas).toHaveBeenCalledTimes(3);
    type("# yaml-language-server: $schema=x.json\n");
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.schemas).toHaveBeenCalledTimes(4);
    mocks.settled!();
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(mocks.schemas).toHaveBeenCalledTimes(5);
  });

  it("asks past the old answer after the mappings change", async () => {
    vi.useFakeTimers();
    mocks.schemas.mockResolvedValue([PACKAGE_URL]);
    mount();
    await focus("json", "/project/package.json");
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.schemas).toHaveBeenCalledTimes(2);
    act(() => configure([app]));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.schemas).toHaveBeenCalledTimes(6);
  });

  it("shows up when the first answer takes too long, so another schema can be picked", async () => {
    mocks.schemas.mockRejectedValue({ kind: "timedOut", message: "timed out" });
    mount();
    await focus("yaml", "/project/a.yaml", "a: 1");
    await button("No JSON schema");
  });

  it("does not offer a mapping whose own glob leaves the file out", async () => {
    configure([{ ...app, files: ["config/*.json", "!config/x*.json"] }]);
    mount();
    await focus("json", "/project/config/x1.json");
    await button("No JSON schema");
    await popup();
    expect(choice("App config").getAttribute("aria-disabled")).toBe("true");
    expect(choice("Automatic").getAttribute("aria-disabled")).not.toBe("true");
  });

  it("keeps asking a server that is still loading while the file is edited", async () => {
    vi.useFakeTimers();
    mount();
    await focus("yaml", "/project/a.yaml", "a: 1");
    await act(() => vi.advanceTimersByTimeAsync(400));
    type("$schema: x\n");
    await act(() => vi.advanceTimersByTimeAsync(600));
    mocks.schemas.mockResolvedValue([PACKAGE_URL]);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByRole("button", { name: "JSON Schema: package" })).toBeTruthy();
  });

  it("keeps the last answer when a request fails, until no server checks the file", async () => {
    vi.useFakeTimers();
    mocks.schemas.mockResolvedValue([PACKAGE_URL]);
    mount();
    await focus("json", "/project/a.json");
    await act(() => vi.advanceTimersByTimeAsync(0));
    mocks.schemas.mockRejectedValue({ kind: "timedOut", message: "timed out" });
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(screen.getByRole("button", { name: "JSON Schema: package" })).toBeTruthy();
    mocks.schemas.mockRejectedValue({ kind: "unavailable", message: "stopped" });
    mocks.settled!();
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names a built-in schema without an address", async () => {
    mocks.schemas.mockResolvedValue(["vscode://schemas/custom/10"]);
    mount();
    await focus("jsonc", "/project/Game.asmdef");
    expect((await button("Built-in schema")).dataset.tooltip).toBe("Built-in schema");
  });

  it("opens the mappings page once the widget is hidden from the status bar", async () => {
    const run = vi.fn();
    const off = registerAction({ id: "file.settings", title: "Settings…", run });
    const { unmount } = mount();
    await focus("json", "/project/a.json");
    await button("No JSON schema");
    unmount();
    await popup();
    expect(run).toHaveBeenCalledTimes(1);
    off();
  });

  it("reports a failed write", async () => {
    configure([app]);
    mocks.set.mockRejectedValueOnce(new Error("write failed"));
    mount();
    await focus("json", "/project/a.json");
    await button("No JSON schema");
    await popup();
    fireEvent.click(choice("App config"));
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error" })));
  });

  it("opens the mappings page from the menu and while the widget is hidden", async () => {
    const run = vi.fn();
    const off = registerAction({ id: "file.settings", title: "Settings…", run });
    mount();
    await popup();
    await focus("json", "/project/a.json");
    await button("No JSON schema");
    await popup();
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit Schema Mappings…" }));
    expect(run.mock.calls.map(([ctx]) => ctx.arg)).toEqual(["languages.jsonSchemas", "languages.jsonSchemas"]);
    off();
  });
});
