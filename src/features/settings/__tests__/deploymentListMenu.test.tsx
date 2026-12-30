import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { DEFAULT_DEPLOYMENT_SERVER } from "@/platform/remoteSettings";
import { useContextMenuStore } from "@/ui";
import { PageContext } from "../components/context";
import { DEFAULT_SETTINGS, validateSettings } from "../model/schema";
import { applySettings, openSettings, stage, stagedValue, useSettingsDialog } from "../model/staging";
import { DEPLOYMENT_PAGES } from "../pages/deployment";
import { preloadBuiltinPage } from "../pages/lazyPage";

const server = (id: string, name: string) => ({ ...DEFAULT_DEPLOYMENT_SERVER, id, name });
let scope: "project" | "global" = "project";
const CONTEXTS = {
  project: { pageId: "build.deployment", scope: "project" },
  global: { pageId: "build.deployment", scope: "global" },
} as const;

beforeAll(() => preloadBuiltinPage("build.deployment"));

beforeEach(() => {
  scope = "project";
  const base = structuredClone(DEFAULT_SETTINGS) as typeof DEFAULT_SETTINGS & { deployment: Record<string, unknown> };
  base.deployment = { ...base.deployment, servers: [server("a", "Alpha"), server("b", "Beta")], defaultServer: "a" };
  useSettingsDialog.setState({ base, globalBase: structuredClone(base), staged: {}, query: "" });
});
afterEach(() => {
  act(() => useContextMenuStore.setState({ menu: null }));
  cleanup();
});

function renderList() {
  const page = DEPLOYMENT_PAGES.find((p) => p.id === "build.deployment")!;
  const option = page
    .sections!.flatMap((s) => s.options)
    .find((o) => o.kind === "custom" && o.label === "Deployment servers");
  const Editor = (option as unknown as { component: ComponentType }).component;
  render(
    <PageContext.Provider value={CONTEXTS[scope]}>
      <Editor />
    </PageContext.Provider>,
  );
}

const menuItem = (label: string) => {
  const item = useContextMenuStore.getState().menu!.items.find((i) => "label" in i && i.label === label) as {
    run?: () => void;
    disabled?: boolean;
  };
  return item;
};
const staged = (key: string) => stagedValue(useSettingsDialog.getState(), scope, key);

it("offers Add, Duplicate, Use as Default and Remove on a server row", () => {
  renderList();
  fireEvent.contextMenu(screen.getByRole("option", { name: /Beta/ }));
  expect(screen.getByRole("option", { name: /Beta/ })).toHaveAttribute("aria-selected", "true");
  expect(menuItem("Add")).toBeDefined();
  act(() => menuItem("Use as Default").run!());
  expect(staged("deployment.defaultServer")).toBe("b");
  fireEvent.contextMenu(screen.getByRole("option", { name: /Beta/ }));
  expect(menuItem("Use as Default")).toBeUndefined();
  expect(menuItem("Stop Using as Default")).toBeDefined();
  act(() => menuItem("Duplicate").run!());
  expect((staged("deployment.servers") as { name: string }[]).map((s) => s.name)).toEqual([
    "Alpha",
    "Beta",
    "Beta (copy)",
  ]);
  fireEvent.contextMenu(screen.getByRole("option", { name: /Alpha/ }));
  act(() => menuItem("Remove").run!());
  expect((staged("deployment.servers") as { name: string }[]).map((s) => s.name)).toEqual(["Beta", "Beta (copy)"]);
});

it("only adds from the empty part of the list", () => {
  renderList();
  fireEvent.contextMenu(screen.getByRole("listbox", { name: "Deployment servers" }));
  const labels = useContextMenuStore.getState().menu!.items.map((i) => ("label" in i ? i.label : i.kind));
  expect(labels).toEqual(["Add"]);
});

const group = (id: string, name: string, servers: string[]) => ({ id, name, servers });
const withGroups = (groups: ReturnType<typeof group>[]) =>
  act(() =>
    useSettingsDialog.setState((s) => ({
      base: { ...s.base, deployment: { ...s.base.deployment, groups } } as typeof s.base,
    })),
  );
const addSubmenu = () => (menuItem("Add") as unknown as { submenu: { label: string; run: () => void }[] }).submenu;
const members = () =>
  (staged("deployment.groups") as { id: string; servers: string[] }[]).map((g) => [g.id, g.servers]);

it("shows no groups message when none exist", () => {
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  expect(screen.getByText("No server groups. Use Add › Server Group to create one.")).toBeInTheDocument();
});

it("lists a checkbox per group with the server's membership, and edits it from the server side", () => {
  withGroups([group("g1", "Web", ["a"]), group("g2", "Db", []), group("g3", "Both", ["a", "b"])]);
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  const box = (name: string) => screen.getByRole("checkbox", { name });
  expect([box("Web"), box("Db"), box("Both")].map((c) => (c as HTMLInputElement).checked)).toEqual([true, false, true]);
  fireEvent.click(box("Db"));
  fireEvent.click(box("Web"));
  expect(members()).toEqual([
    ["g1", []],
    ["g2", ["a"]],
    ["g3", ["a", "b"]],
  ]);
  // The group's own list shows the same members and the row badge the count.
  fireEvent.mouseDown(screen.getByRole("option", { name: /Db/ }));
  expect(screen.getByRole("checkbox", { name: "Alpha" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Beta" })).not.toBeChecked();
});

it("Beta is in several groups only where listed", () => {
  withGroups([group("g1", "Web", ["a"]), group("g3", "Both", ["a", "b"])]);
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Beta/ }));
  expect(screen.getByRole("checkbox", { name: "Web" })).not.toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Both" })).toBeChecked();
});

it("Add › Server on a group's menu puts the new server in that group; elsewhere it does not", () => {
  withGroups([group("g1", "Web", ["a"])]);
  renderList();
  fireEvent.contextMenu(screen.getByRole("option", { name: /Web/ }));
  const addGroupItems = addSubmenu();
  act(() => addGroupItems.find((i) => i.label === "Server")!.run());
  const servers = staged("deployment.servers") as { id: string; name: string }[];
  expect(servers).toHaveLength(3);
  expect(members()).toEqual([["g1", ["a", servers[2]!.id]]]);

  fireEvent.contextMenu(screen.getByRole("option", { name: /Alpha/ }));
  const plain = addSubmenu();
  act(() => plain.find((i) => i.label === "Server")!.run());
  expect(members()).toEqual([["g1", ["a", servers[2]!.id]]]);
});

it("removing a member server drops it from groups; renaming a group keeps membership", () => {
  withGroups([group("g1", "Web", ["a", "b"])]);
  renderList();
  fireEvent.contextMenu(screen.getByRole("option", { name: /Alpha/ }));
  act(() => menuItem("Remove").run!());
  expect(members()).toEqual([["g1", ["b"]]]);
  fireEvent.mouseDown(screen.getByRole("option", { name: /Beta/ }));
  expect(screen.getByRole("checkbox", { name: "Web" })).toBeChecked();
});

it("renaming a group keeps its members and the server's checkbox shows the new name", () => {
  withGroups([group("g1", "Web", ["a"])]);
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Web/ }));
  fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "Frontend" } });
  expect(members()).toEqual([["g1", ["a"]]]);
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  expect(screen.getByRole("checkbox", { name: "Frontend" })).toBeChecked();
});

it("ticks a group from the keyboard", async () => {
  withGroups([group("g1", "Web", [])]);
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  const box = screen.getByRole("checkbox", { name: "Web" });
  box.focus();
  expect(box).toHaveFocus();
  await userEvent.keyboard(" ");
  expect(members()).toEqual([["g1", ["a"]]]);
});

it("edits membership in the Global scope too, and staged edits are discarded by Cancel", () => {
  scope = "global";
  act(() =>
    useSettingsDialog.setState((s) => ({
      globalBase: {
        ...s.globalBase,
        deployment: {
          ...s.globalBase.deployment,
          groups: [group("g1", "Web", [])],
        },
      } as typeof s.globalBase,
    })),
  );
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Web" }));
  expect(members()).toEqual([["g1", ["a"]]]);
  act(() => useSettingsDialog.setState({ staged: {} }));
  expect(members()).toEqual([["g1", []]]);
});

const setBase = (deployment: Record<string, unknown>) =>
  act(() =>
    useSettingsDialog.setState((s) => {
      const base = { ...s.base, deployment: { ...s.base.deployment, ...deployment } } as typeof s.base;
      return { base, globalBase: base };
    }),
  );
const badges = () => screen.queryAllByText("default");
const add = () => {
  fireEvent.contextMenu(screen.getByRole("listbox", { name: "Deployment servers" }));
  const items = addSubmenu();
  act(() => items.find((i) => i.label === "Server")!.run());
};
const remove = (name: RegExp) => {
  fireEvent.contextMenu(screen.getByRole("option", { name }));
  act(() => menuItem("Remove").run!());
};

it.each(["project", "global"] as const)(
  "stops using the default from the context menu, and adding or removing servers picks no new one (%s)",
  (in_) => {
    scope = in_;
    renderList();
    expect(badges()).toHaveLength(1);
    fireEvent.contextMenu(screen.getByRole("option", { name: /Alpha/ }));
    act(() => menuItem("Stop Using as Default").run!());
    // Written as an empty value: in a project it hides the global default instead of falling back to it.
    expect(useSettingsDialog.getState().staged[`${in_}|deployment.defaultServer`]?.value).toBe("");
    expect(badges()).toHaveLength(0);
    add();
    remove(/Alpha/);
    expect(staged("deployment.defaultServer")).toBe("");
    expect(badges()).toHaveLength(0);
  },
);

it("toggles the default from the toolbar with the keyboard, keeping focus on the button", async () => {
  renderList();
  screen.getByRole("button", { name: "Stop Using as Default" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(staged("deployment.defaultServer")).toBe("");
  expect(screen.getByRole("button", { name: "Use as Default" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(staged("deployment.defaultServer")).toBe("a");
});

it("stops using a default group", () => {
  setBase({ groups: [group("g1", "Web", ["a"])], defaultServer: "g1" });
  renderList();
  fireEvent.contextMenu(screen.getByRole("option", { name: /Web/ }));
  act(() => menuItem("Stop Using as Default").run!());
  expect(staged("deployment.defaultServer")).toBe("");
  expect(badges()).toHaveLength(0);
});

it("leaves no default when the default server or group is removed", () => {
  renderList();
  remove(/Alpha/);
  expect(staged("deployment.defaultServer")).toBe("");
  cleanup();
  act(() => useSettingsDialog.setState({ staged: {} }));
  setBase({ groups: [group("g1", "Web", ["a"])], defaultServer: "g1" });
  renderList();
  remove(/Web/);
  expect(staged("deployment.defaultServer")).toBe("");
});

it("shows no default badge when the stored default is empty or no longer exists", () => {
  setBase({ defaultServer: "" });
  renderList();
  expect(badges()).toHaveLength(0);
  setBase({ defaultServer: "gone" });
  expect(badges()).toHaveLength(0);
});

it("makes the first server added to an empty list the default, and not the second", () => {
  setBase({ servers: [], defaultServer: "" });
  renderList();
  add();
  const [first] = staged("deployment.servers") as { id: string }[];
  expect(staged("deployment.defaultServer")).toBe(first!.id);
  add();
  expect(staged("deployment.defaultServer")).toBe(first!.id);
});

it("moves a server with its mappings without copying the other scope's list", () => {
  const live = { ...server("prod", "Production"), sshConfig: "deploy", excludedPaths: ["cache"] };
  const preview = server("preview", "Preview");
  useSettingsDialog.setState(({ globalBase }) => ({
    globalBase: { ...globalBase, deployment: { ...globalBase.deployment, servers: [live, preview] } },
  }));
  renderList();
  const projectOnly = () => screen.getByRole("checkbox", { name: "Visible only for this project" });
  const globals = () => stagedValue(useSettingsDialog.getState(), "global", "deployment.servers");
  fireEvent.mouseDown(screen.getByRole("option", { name: /Production/ }));
  expect(projectOnly()).not.toBeChecked();
  fireEvent.click(projectOnly());
  expect(projectOnly()).toBeChecked();
  expect(globals()).toEqual([preview]);
  expect(staged("deployment.servers")).toEqual([server("a", "Alpha"), server("b", "Beta"), live]);
  fireEvent.click(projectOnly());
  expect(globals()).toEqual([live, preview]);
  expect(staged("deployment.servers")).toEqual([server("a", "Alpha"), server("b", "Beta")]);
});

it("reveals the original on renaming a project override and edits it in its own file", () => {
  const global = server("other", "Alpha");
  useSettingsDialog.setState(({ globalBase }) => ({
    globalBase: { ...globalBase, deployment: { ...globalBase.deployment, servers: [global] } },
  }));
  renderList();
  expect(screen.getAllByRole("option", { name: /Alpha/ })).toHaveLength(1);
  fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "Development" } });
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha/ }));
  fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "Production" } });
  expect(stagedValue(useSettingsDialog.getState(), "global", "deployment.servers")).toEqual([
    { ...global, name: "Production" },
  ]);
  expect(staged("deployment.servers")).toEqual([server("a", "Development"), server("b", "Beta")]);
});

it("leaves both files alone on a move conflict, then moves a renamed server without its source references", () => {
  const existing = server("other", "Alpha");
  withGroups([group("g", "Web", ["a", "b"])]);
  useSettingsDialog.setState(({ globalBase }) => ({
    globalBase: {
      ...globalBase,
      deployment: { ...globalBase.deployment, servers: [existing], defaultServer: "other" },
    },
  }));
  renderList();
  const move = screen.getByRole("checkbox", { name: "Visible only for this project" });
  fireEvent.click(move);
  expect(useSettingsDialog.getState().staged).toEqual({});
  expect(useSettingsDialog.getState().error).toContain("Global settings already have");
  fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "QA" } });
  fireEvent.click(move);
  expect(staged("deployment.defaultServer")).toBe("a");
  expect(staged("deployment.defaultScope")).toBe("global");
  expect(screen.getByText("Moving this server removes it from its current server groups.")).toBeVisible();
  expect(members()).toEqual([["g", ["b"]]]);
  expect(stagedValue(useSettingsDialog.getState(), "global", "deployment.defaultServer")).toBe("other");
  expect(stagedValue(useSettingsDialog.getState(), "global", "deployment.servers")).toEqual([
    existing,
    server("a", "QA"),
  ]);
  fireEvent.click(move);
  expect(staged("deployment.defaultServer")).toBe("a");
  expect(members()).toEqual([["g", ["a", "b"]]]);
  expect(staged("deployment.servers")).toEqual([server("a", "QA"), server("b", "Beta")]);
});

it("can remove a project copy made by the old editor without rewriting its identical global original", () => {
  renderList();
  const move = screen.getByRole("checkbox", { name: "Visible only for this project" });
  fireEvent.click(move);
  expect(move).not.toBeChecked();
  expect(staged("deployment.defaultServer")).toBe("a");
  expect(staged("deployment.defaultScope")).toBe("global");
  expect(staged("deployment.servers")).toEqual([server("b", "Beta")]);
  expect(useSettingsDialog.getState().staged["global|deployment.servers"]).toBeUndefined();
});

it.each(["add", "move Preview", "move Production"])(
  "keeps an inherited default on the first project edit: %s",
  (action) => {
    useSettingsDialog.setState(({ base, globalBase }) => ({
      base: { ...base, deployment: { ...base.deployment, servers: [], defaultServer: "a" } },
      globalBase: {
        ...globalBase,
        deployment: { ...globalBase.deployment, servers: [server("a", "Production"), server("b", "Preview")] },
      },
    }));
    renderList();
    if (action === "add") add();
    else {
      fireEvent.mouseDown(
        screen.getByRole("option", { name: action === "move Production" ? /Production/ : /Preview/ }),
      );
      fireEvent.click(screen.getByRole("checkbox", { name: "Visible only for this project" }));
    }
    expect(staged("deployment.defaultServer")).toBe("a");
    expect(staged("deployment.defaultScope")).toBe(action === "move Production" ? "project" : "global");
    expect(screen.getByRole("option", { name: /Production/ })).toHaveTextContent("default");
  },
);

it("keeps the global name field mounted when a partial edit matches a project name", () => {
  useSettingsDialog.setState(({ globalBase }) => ({
    globalBase: { ...globalBase, deployment: { ...globalBase.deployment, servers: [server("dev", "Alpha-old")] } },
  }));
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Alpha-old/ }));
  const field = screen.getByRole("textbox", { name: /Name/ });
  fireEvent.change(field, { target: { value: "Alpha" } });
  expect(field).toBeInTheDocument();
  fireEvent.change(field, { target: { value: "Alpha-new" } });
  expect(stagedValue(useSettingsDialog.getState(), "global", "deployment.servers")).toEqual([
    server("dev", "Alpha-new"),
  ]);
  expect(staged("deployment.servers")).toEqual([server("a", "Alpha"), server("b", "Beta")]);
});

it("keeps groups within their file and removes global references when deleting from This project", () => {
  withGroups([group("p", "Project group", ["a", "prod"])]);
  useSettingsDialog.setState(({ base, globalBase }) => ({
    base: { ...base, deployment: { ...base.deployment, defaultServer: "prod", defaultScope: "global" } },
    globalBase: {
      ...globalBase,
      deployment: {
        ...globalBase.deployment,
        servers: [server("prod", "Production")],
        groups: [group("g", "Global group", ["prod"])],
      },
    },
  }));
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Production/ }));
  expect(screen.queryByRole("checkbox", { name: "Project group" })).not.toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: "Global group" })).toBeChecked();
  fireEvent.contextMenu(screen.getByRole("option", { name: /Global group/ }));
  act(() => menuItem("Use as Default").run!());
  expect(staged("deployment.defaultServer")).toBe("g");
  expect(staged("deployment.defaultScope")).toBe("global");
  fireEvent.contextMenu(screen.getByRole("option", { name: /Production/ }));
  act(() => menuItem("Use as Default").run!());
  remove(/Production/);
  expect(staged("deployment.defaultServer")).toBe("");
  expect(members()).toEqual([["p", ["a"]]]);
  expect(stagedValue(useSettingsDialog.getState(), "global", "deployment.groups")).toEqual([
    group("g", "Global group", []),
  ]);
});

it("does not activate stale members in a default group when moving a global server in", () => {
  withGroups([group("g", "Project group", ["a", "prod"])]);
  useSettingsDialog.setState(({ base, globalBase }) => ({
    base: { ...base, deployment: { ...base.deployment, defaultServer: "g" } },
    globalBase: { ...globalBase, deployment: { ...globalBase.deployment, servers: [server("prod", "Production")] } },
  }));
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Production/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Visible only for this project" }));
  expect(staged("deployment.defaultServer")).toBe("g");
  expect(members()).toEqual([["g", ["a"]]]);
});

it("offers a separate copy when a renamed project server still shares the global id", () => {
  renderList();
  fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), { target: { value: "QA" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "Visible only for this project" }));
  expect(useSettingsDialog.getState().error).toContain("Use Copy");
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Visible only for this project" }));
  expect(stagedValue(useSettingsDialog.getState(), "global", "deployment.servers")).toMatchObject([
    { name: "Alpha" },
    { name: "Beta" },
    { name: "QA (copy)" },
  ]);
});

it("shows the inherited members of an old project group and warns when they stop or resume", () => {
  useSettingsDialog.setState(({ base }) => ({
    base: {
      ...base,
      deployment: { ...base.deployment, servers: [], groups: [group("g", "Both", ["a", "b"])], defaultServer: "g" },
    },
  }));
  renderList();
  fireEvent.mouseDown(screen.getByRole("option", { name: /Both/ }));
  expect(screen.getByRole("checkbox", { name: "Alpha" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Beta" })).toBeChecked();
  add();
  expect(screen.getByText(/no longer uploads to global servers/)).toBeVisible();
  act(() =>
    useSettingsDialog.setState(({ base }) => ({
      base: {
        ...base,
        deployment: { ...base.deployment, servers: staged("deployment.servers") as typeof base.deployment.servers },
      },
      staged: {},
    })),
  );
  remove(/Server 3/);
  expect(screen.getByText(/will upload to its global servers again/)).toBeVisible();
});

it.each([
  ["hide", ""],
  ["reveal", ""],
  ["select", "dev"],
  ["clear", ""],
  ["move", "prod"],
])("saves exactly the default shown at Apply after %s", async (edit, expected) => {
  const live = server("prod", "Production");
  const local = server("dev", edit === "reveal" ? "Production" : "Dev");
  const deployment = {
    servers: [local, live],
    defaultServer: edit === "reveal" ? "" : "prod",
    defaultScope: "global",
    project: { serverCount: 1, groups: [], defaultServer: "prod" },
  };
  const settings = { deployment } as Settings;
  useProject.setState({ settings });
  openSettings("build.deployment", {
    globalBase: validateSettings({ deployment: { servers: [live], defaultServer: "prod" } }),
  });
  renderList();
  if (edit === "hide" || edit === "reveal") {
    fireEvent.change(screen.getByRole("textbox", { name: /Name/ }), {
      target: { value: edit === "hide" ? "Production" : "QA" },
    });
    expect(screen.queryByText(/Automatic upload will stop/)).not.toBeInTheDocument();
  } else if (edit === "move") {
    fireEvent.click(screen.getByRole("checkbox", { name: "Visible only for this project" }));
    expect(screen.getByText(/share that file through Git/)).toBeVisible();
  } else {
    fireEvent.contextMenu(screen.getByRole("option", { name: edit === "clear" ? /Production/ : /Dev/ }));
    act(() => menuItem(edit === "clear" ? "Stop Using as Default" : "Use as Default").run!());
  }
  const shown = screen.queryByText("default")?.closest('[role="option"]')?.textContent;
  expect(!shown ? "" : shown.includes("Dev") ? "dev" : "prod").toBe(expected);
  let saved = deployment.project.defaultServer;
  await act(async () => {
    expect(
      await applySettings({
        backend: true,
        set: async (scope, key, json) => {
          if (scope === "project" && key === "deployment.defaultServer") saved = JSON.parse(json);
          return settings;
        },
        setSecret: async () => {},
        reload: async () => {},
      }),
    ).toBe(true);
  });
  expect(saved).toBe(expected);
  act(() => useProject.setState({ settings: null }));
});

it.each(["Alpha", "Both"])("keeps following the global default when replacing %s", async (name) => {
  const deployment = {
    servers: [server("a", "Alpha"), server("b", "Beta")],
    groups: [group("g", "Both", ["a", "b"])],
    defaultServer: name === "Alpha" ? "a" : "g",
  };
  const settings = { deployment: { ...deployment, project: { serverCount: 0, groups: [] } } } as Settings;
  useProject.setState({ settings });
  openSettings("build.deployment", { globalBase: validateSettings({ deployment }) });
  stage("editor.general", "project", "editor.tabSize", 6);
  scope = "global";
  renderList();
  remove(new RegExp(name));
  fireEvent.contextMenu(screen.getByRole("option", { name: /Beta/ }));
  act(() => menuItem("Use as Default").run!());
  cleanup();
  scope = "project";
  renderList();
  expect(screen.getByRole("option", { name: /Beta/ })).toHaveTextContent("default");
  const writes: string[] = [];
  await act(async () => {
    expect(
      await applySettings({
        backend: true,
        set: async (scope, key, json) => {
          writes.push(scope + "." + key + "=" + json);
          return settings;
        },
        setSecret: async () => {},
        reload: async () => {},
      }),
    ).toBe(true);
  });
  expect(writes).toContain('global.deployment.defaultServer="b"');
  expect(writes.filter((w) => w.startsWith("project."))).toEqual(["project.editor.tabSize=6"]);
});

it("counts only visible global group members in this project", () => {
  useSettingsDialog.setState(({ globalBase }) => ({
    globalBase: {
      ...globalBase,
      deployment: {
        ...globalBase.deployment,
        servers: [server("other", "Alpha"), server("c", "Gamma")],
        groups: [group("g", "Both", ["other", "c"])],
      },
    },
  }));
  renderList();
  const both = screen.getByRole("option", { name: /Both/ });
  expect(both).toHaveTextContent("Both1");
  fireEvent.mouseDown(both);
  expect(screen.getByRole("checkbox", { name: "Alpha" })).toBeDisabled();
  expect(screen.getByRole("checkbox", { name: "Gamma" })).toBeEnabled();
});
