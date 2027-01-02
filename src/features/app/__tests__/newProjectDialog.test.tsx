import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRemote } from "@/platform/remote";
import type { Field, GeneratorInfo } from "@/bindings";
import { NewProjectDialog, NewProjectOverlay } from "../NewProject";
import { showNewProject } from "../newProjectState";

const mocks = vi.hoisted(() => ({
  freeName: vi.fn(),
  taken: vi.fn(),
  create: vi.fn(),
  open: vi.fn(),
  remote: vi.fn(),
  pick: vi.fn(),
  detect: vi.fn(),
  tauri: false,
  xcodeIcon: vi.fn(),
  requirements: vi.fn(),
  options: vi.fn(),
  resolve: vi.fn(),
  catalog: vi.fn(),
  route: vi.fn(),
  global: vi.fn(),
}));
const empty: GeneratorInfo = {
  id: "empty",
  name: "Empty Project",
  group: "New Project",
  icon: "folder",
  order: 0,
  description: "An empty folder to add files to.",
  platforms: [],
  section: "",
  namePattern: null,
  git: true,
  fields: [],
  directory: null,
  dynamic: false,
};
const dotnet: GeneratorInfo = {
  ...empty,
  id: "dotnet",
  name: ".NET",
  group: ".NET",
  fields: [
    {
      id: "sdk",
      label: "SDK version:",
      kind: { type: "sdk", sdk: "dotnet", version: true, min: "8.0" },
      default: "",
      visible: {},
      hint: "",
      remember: false,
    },
  ],
};
const choiceField = (id: string, label: string, values: [string, string][], def: string, extra: Partial<Field> = {}) =>
  ({
    id,
    label,
    kind: { type: "choice", options: values.map(([value, label]) => ({ value, label })), segmented: false },
    default: def,
    visible: {},
    hint: "",
    remember: false,
    ...extra,
  }) as Field;
// .NET with its fixed template list, which the installed templates replace.
const dotnetNew: GeneratorInfo = {
  ...dotnet,
  id: "dotnet-new",
  name: ".NET Templates",
  dynamic: true,
  fields: [choiceField("template", "Template:", [["console", "Console App"]], "console"), ...dotnet.fields],
};
const text = (id: string, label: string, def: string, extra: Partial<Field> = {}, readonly = false): Field => ({
  id,
  label,
  kind: { type: "text", pattern: null, placeholder: "", readonly },
  default: def,
  visible: {},
  hint: "",
  remember: false,
  ...extra,
});
const appleApp: GeneratorInfo = {
  ...empty,
  id: "apple-app",
  name: "App",
  group: "Swift",
  icon: "project-apple-app",
  description: "A SwiftUI app in an Xcode project.",
  platforms: ["multiplatform", "ios", "macos"],
  section: "Application",
  namePattern: "^[\\p{L}\\p{N}_][\\p{L}\\p{N}_ -]*$",
  fields: [
    text("org", "Organization Identifier:", "com.example", { remember: true }),
    text("bundle", "Bundle Identifier:", "{{org}}.{{name|bundle}}", {}, true),
  ],
};
const appleFramework: GeneratorInfo = {
  ...appleApp,
  id: "apple-framework",
  name: "Framework",
  icon: "project-apple-framework",
  description: "A Swift framework in an Xcode project.",
  platforms: ["ios", "macos"],
  section: "Framework & Library",
};
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = () => {};
  },
}));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => mocks.tauri,
    commands: {
      ...actual.commands,
      scaffoldCatalog: mocks.catalog,
      scaffoldOptions: mocks.options,
      sdkDetect: mocks.detect,
      scaffoldRequirements: mocks.requirements,
      scaffoldFreeName: mocks.freeName,
      scaffoldTargetTaken: mocks.taken,
      scaffoldCreate: mocks.create,
      xcodeAppIcon: mocks.xcodeIcon,
      wslResolve: mocks.resolve,
    },
  };
});
vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  routeNewProject: mocks.route,
  localGlobalSettings: mocks.global,
}));
vi.mock("@/workbench/projectWindow", async (original) => ({
  ...(await original<typeof import("@/workbench/projectWindow")>()),
  openRemoteProject: mocks.remote,
}));
vi.mock("@/platform/choosePath", async (original) => ({
  ...(await original<typeof import("@/platform/choosePath")>()),
  choosePath: mocks.pick,
}));
vi.mock("../windows", async (original) => ({
  ...(await original<typeof import("../windows")>()),
  openProjectWithPolicy: mocks.open,
}));

const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
beforeEach(() => {
  mocks.requirements.mockImplementation(() => ok([]));
  mocks.catalog.mockResolvedValue([empty, dotnet, dotnetNew, appleApp, appleFramework]);
});
const nameInput = () => screen.getByLabelText("Name:");
const createButton = () => screen.getByRole("button", { name: "Create" });

describe("File › New Project… name and location", () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.global.mockResolvedValue({});
    localStorage.setItem("openidea.newProject.location", "/work/projects");
    mocks.freeName.mockImplementation(() => ok("untitled2"));
    mocks.taken.mockImplementation((_dir: string, name: string) => ok(name === "existing"));
    mocks.create.mockImplementation(() => ok("/work/projects/untitled2"));
    mocks.open.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  const host = { id: "dev", name: "Studio", host: "studio.test", user: "demo" };
  const chooseHost = async (name: RegExp) => {
    fireEvent.click(await screen.findByRole("button", { name: "Create in:" }));
    fireEvent.click(screen.getByRole("option", { name }));
  };

  it("checks the SSH host, creates there and hands its location to the parent", async () => {
    mocks.global.mockResolvedValue({ ssh: { configs: [host] } });
    mocks.freeName.mockImplementation((_dir: string, name: string) => ok(name === "taken" ? "taken1" : name));
    mocks.create.mockImplementation(() => ok("/home/demo/projects/site"));
    const created = vi.fn();
    render(<NewProjectDialog standalone onClose={() => {}} onCreated={created} />);
    await chooseHost(/Studio/);
    expect(mocks.route).toHaveBeenLastCalledWith({ kind: "ssh", config: "dev" });
    expect(screen.getByLabelText("Location:")).toHaveValue("~");
    fireEvent.change(screen.getByLabelText("Location:"), { target: { value: "~/projects" } });
    fireEvent.change(nameInput(), { target: { value: "taken" } });
    expect(await screen.findByText("A file or folder with this name already exists")).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
    fireEvent.change(nameInput(), { target: { value: "site" } });
    expect(createButton()).toBeDisabled();
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(created).toHaveBeenCalledWith("ssh://dev/home/demo/projects/site"));
    expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ location: "~/projects", name: "site" });
    expect(localStorage.getItem("openidea.newProject.location")).toBe("/work/projects");
  });

  it("rechecks the SSH destination after losing the reply without replaying Create", async () => {
    mocks.global.mockResolvedValue({ ssh: { configs: [host] } });
    mocks.freeName.mockImplementation((_dir: string, name: string) => ok(name));
    mocks.create.mockRejectedValueOnce({ kind: "unavailable", message: "Connection lost" });
    const created = vi.fn();
    render(<NewProjectDialog standalone onClose={() => {}} onCreated={created} />);
    await chooseHost(/Studio/);
    fireEvent.change(nameInput(), { target: { value: "site" } });
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());
    expect(await screen.findByText(/Check ~\/site on the SSH host before trying again/)).toBeInTheDocument();
    mocks.freeName.mockImplementation(() => ok("site1"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(createButton()).toBeDisabled();
    expect(await screen.findByText("A file or folder with this name already exists")).toBeInTheDocument();
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(created).not.toHaveBeenCalled();
  });

  it("keeps a failed SSH connection off the local machine and restores its location on return", async () => {
    mocks.global.mockResolvedValue({ ssh: { configs: [host] } });
    render(<NewProjectDialog standalone onClose={() => {}} onCreated={vi.fn()} />);
    await screen.findByRole("option", { name: "Empty Project" });
    mocks.catalog.mockRejectedValueOnce({ kind: "unavailable", message: "Studio is offline" });
    await chooseHost(/Studio/);
    expect(await screen.findByText("Studio is offline")).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
    expect(mocks.create).not.toHaveBeenCalled();
    await chooseHost(/This computer/);
    expect(screen.getByLabelText("Location:")).toHaveValue("/work/projects");
    await waitFor(() => expect(createButton()).toBeEnabled());
    expect(mocks.route).toHaveBeenLastCalledWith(null);
  });

  it("ignores an SSH catalog that arrives after returning to this computer", async () => {
    mocks.global.mockResolvedValue({ ssh: { configs: [host] } });
    render(<NewProjectDialog standalone onClose={() => {}} onCreated={vi.fn()} />);
    await screen.findByRole("option", { name: "Empty Project" });
    let finish!: (list: GeneratorInfo[]) => void;
    mocks.catalog.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    await chooseHost(/Studio/);
    expect(createButton()).toBeDisabled();
    await chooseHost(/This computer/);
    await act(async () => finish([{ ...empty, name: "Late generator" }]));
    expect(await screen.findByRole("option", { name: "Empty Project" })).toBeInTheDocument();
    expect(screen.queryByText("Late generator")).not.toBeInTheDocument();
  });

  it("creates a project on a WSL share in its distribution, with the SDKs found there", async () => {
    localStorage.setItem("openidea.newProject.location", "C:/Work");
    mocks.resolve.mockResolvedValue({ target: { kind: "wsl", distro: "Debian" }, path: "/home/test" });
    mocks.detect.mockImplementation(() => ok([]));
    mocks.create.mockImplementation(() => ok("/home/test/untitled2"));
    const created = vi.fn(async () => {});
    render(<NewProjectDialog standalone onClose={() => {}} onCreated={created} />);
    fireEvent.click(await screen.findByRole("option", { name: ".NET" }));
    await waitFor(() => expect(mocks.detect).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("Location:"), {
      target: { value: "\\\\wsl.localhost\\Debian\\home\\test" },
    });
    expect(createButton()).toBeDisabled();

    expect(await screen.findByText("Project will be created in: /home/test/untitled2")).toBeInTheDocument();
    await waitFor(() => expect(mocks.detect).toHaveBeenCalledTimes(2));
    expect(mocks.route).toHaveBeenLastCalledWith({ kind: "wsl", distro: "Debian" });
    expect(mocks.route.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.detect.mock.invocationCallOrder[1] ?? 0);
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(created).toHaveBeenCalledWith("//wsl.localhost/Debian/home/test/untitled2"));
    expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ location: "/home/test", name: "untitled2" });
  });

  it("says why the distribution cannot be reached and creates nothing", async () => {
    mocks.resolve.mockResolvedValue({ target: { kind: "wsl", distro: "Debian" }, path: "/home/test" });
    render(<NewProjectDialog standalone onClose={() => {}} onCreated={async () => {}} />);
    await screen.findByRole("option", { name: ".NET" });
    mocks.catalog.mockRejectedValue({ kind: "unavailable", message: "Debian is not installed", data: null });
    fireEvent.change(screen.getByLabelText("Location:"), { target: { value: "//wsl.localhost/Debian/home/test" } });
    expect(await screen.findByText("Debian is not installed")).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
  });

  it("keeps a location on another network share on this machine", async () => {
    localStorage.setItem("openidea.newProject.location", "//server/work");
    mocks.resolve.mockResolvedValue(null);
    render(<NewProjectDialog standalone onClose={() => {}} onCreated={async () => {}} />);
    expect(await screen.findByText("Project will be created in: //server/work/untitled2")).toBeInTheDocument();
    expect(mocks.route).not.toHaveBeenCalledWith(expect.anything());
  });

  it("creates and opens an empty project on the connected WSL host without changing the local location", async () => {
    const target = { kind: "wsl" as const, distro: "Debian" };
    const root = "/home/test/work/current";
    const previous = useRemote.getState().session;
    useRemote.setState({ session: { target, root, os: "linux", host: "Debian", commands: ["scaffold_create"] } });
    localStorage.setItem("openidea.newProject.location", "C:/Work");
    mocks.tauri = true;
    mocks.xcodeIcon.mockResolvedValue("data:image/png;base64,AAAA");
    mocks.pick.mockResolvedValue("/tmp/work");
    mocks.create.mockImplementation(() => ok("/tmp/work/untitled2"));
    try {
      render(<NewProjectDialog onClose={() => {}} />);
      expect(await screen.findByLabelText("Location:")).toHaveValue("/home/test/work");
      fireEvent.change(screen.getByLabelText("Location:"), { target: { value: "C:/Work" } });
      expect(createButton()).toBeDisabled();
      fireEvent.click(await screen.findByRole("button", { name: "Browse…" }));
      await waitFor(() => expect(screen.getByLabelText("Location:")).toHaveValue("/tmp/work"));
      await waitFor(() => expect(nameInput()).toHaveValue("untitled2"));
      fireEvent.click(createButton());
      await waitFor(() => expect(mocks.remote).toHaveBeenCalledWith(target, "/tmp/work/untitled2"));
      expect(mocks.create).toHaveBeenCalledWith(
        expect.objectContaining({ generator: "empty", location: "/tmp/work" }),
        expect.anything(),
        expect.anything(),
      );
      expect(mocks.open).not.toHaveBeenCalled();
      expect(localStorage.getItem("openidea.newProject.location")).toBe("C:/Work");
    } finally {
      mocks.tauri = false;
      useRemote.setState({ session: previous });
    }
  });

  it("creates a module inside the current project without opening another project or initializing Git", async () => {
    mocks.create.mockImplementation(() => ok("/work/project/api"));
    const created = vi.fn(async () => {});
    render(
      <NewProjectDialog moduleRoot="/work/project" location="/work/project" onClose={() => {}} onCreated={created} />,
    );
    expect(screen.getByRole("dialog", { name: "New Module" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Create Git repository")).not.toBeInTheDocument();
    fireEvent.change(nameInput(), { target: { value: "api" } });
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(created).toHaveBeenCalledWith("/work/project/api", {}));
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ location: "/work/project", name: "api", git: false }),
      expect.any(Number),
      expect.any(Object),
    );
    expect(mocks.open).not.toHaveBeenCalled();
    expect(localStorage.getItem("openidea.newProject.location")).toBe("/work/projects");
  });

  it("blocks creating a module outside the current project", async () => {
    render(<NewProjectDialog moduleRoot="/work/project" location="/work/project" onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText("Location:"), { target: { value: "/work/project/../other" } });
    expect(await screen.findByText("Create the module inside the opened project")).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("drops the previous generator's missing-tool warning as soon as another generator is chosen", async () => {
    let pending = false;
    mocks.requirements.mockImplementation((id: string) => {
      if (id !== "dotnet") return pending ? new Promise(() => {}) : ok([]);
      return ok([{ program: "dotnet", min: null, found: null, satisfied: false, hint: "" }]);
    });
    render(<NewProjectOverlay />);
    act(() => showNewProject());
    fireEvent.click(await screen.findByRole("option", { name: ".NET" }));
    expect(await screen.findByText(/dotnet is not installed/)).toBeInTheDocument();
    pending = true;
    fireEvent.click(screen.getByRole("option", { name: "Empty Project" }));
    expect(screen.queryByText(/dotnet is not installed/)).toBeNull();
  });

  it("starts where the last project was created, named after the first free untitled folder", async () => {
    render(<NewProjectOverlay />);
    act(() => showNewProject());
    expect(screen.getByLabelText("Location:")).toHaveValue("/work/projects");
    await waitFor(() => expect(nameInput()).toHaveValue("untitled2"));
    expect(mocks.freeName).toHaveBeenCalledWith("/work/projects", "untitled");
  });

  it("marks a name whose folder already exists with files and disables Create", async () => {
    render(<NewProjectOverlay />);
    act(() => showNewProject());
    await waitFor(() => expect(nameInput()).toHaveValue("untitled2"));
    fireEvent.change(nameInput(), { target: { value: "existing" } });
    expect(await screen.findByText("A folder with this name already exists and is not empty")).toBeInTheDocument();
    expect(nameInput()).toHaveAttribute("aria-invalid", "true");
    expect(createButton()).toBeDisabled();

    fireEvent.change(nameInput(), { target: { value: "fresh" } });
    await waitFor(() => expect(createButton()).toBeEnabled());
    expect(screen.queryByText("A folder with this name already exists and is not empty")).toBeNull();
  });

  it("remembers the location of the project it created", async () => {
    render(<NewProjectOverlay />);
    act(() => showNewProject());
    await waitFor(() => expect(nameInput()).toHaveValue("untitled2"));
    fireEvent.change(screen.getByLabelText("Location:"), { target: { value: "/elsewhere" } });
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.open).toHaveBeenCalledWith("/work/projects/untitled2"));
    expect(localStorage.getItem("openidea.newProject.location")).toBe("/elsewhere");
  });

  it("in its own window, hands the created project to its project window instead of opening it", async () => {
    const created = vi.fn(() => Promise.resolve());
    render(<NewProjectDialog standalone onClose={() => {}} onCreated={created} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(nameInput()).toHaveValue("untitled2"));
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(created).toHaveBeenCalledWith("/work/projects/untitled2"));
    expect(mocks.open).not.toHaveBeenCalled();
    expect(localStorage.getItem("openidea.newProject.location")).toBe("/work/projects");
  });
});

describe("File › New Project… SDK fields", () => {
  beforeEach(() => {
    localStorage.setItem("openidea.newProject.location", "/work/projects");
    mocks.freeName.mockImplementation(() => ok("untitled"));
    mocks.taken.mockImplementation(() => ok(false));
    mocks.create.mockImplementation(() => ok("/work/projects/untitled"));
    mocks.open.mockResolvedValue(undefined);
    mocks.detect.mockImplementation(() =>
      ok([
        {
          path: "/dotnet/sdk/10.0.401",
          name: ".NET 10.0",
          version: "10.0.401",
          source: "dotnet",
          home: null,
          extra: null,
        },
        {
          path: "/dotnet/sdk/8.0.404",
          name: ".NET 8.0",
          version: "8.0.404",
          source: "dotnet",
          home: null,
          extra: null,
        },
        {
          path: "/dotnet/sdk/7.0.410",
          name: ".NET 7.0",
          version: "7.0.410",
          source: "dotnet",
          home: null,
          extra: null,
        },
      ]),
    );
  });
  afterEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("offers the installed .NET SDKs from its minimum and submits the chosen version", async () => {
    render(<NewProjectOverlay />);
    act(() => showNewProject());
    fireEvent.click(await screen.findByRole("option", { name: ".NET" }));
    await waitFor(() => expect(mocks.detect).toHaveBeenCalledWith("dotnet"));
    fireEvent.click(screen.getByRole("button", { name: "SDK version:" }));
    const sdk8 = await screen.findByRole("option", { name: /\.NET 8\.0/ });
    expect(screen.queryByRole("option", { name: /\.NET 7\.0/ })).toBeNull();
    fireEvent.click(sdk8);
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.create).toHaveBeenCalled());
    expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ generator: "dotnet", values: { sdk: "8.0.404" } });
  });
});

describe("File › New Project… installed .NET templates", () => {
  const checkbox = (id: string, label: string, template: string): Field => ({
    id,
    label,
    kind: { type: "checkbox" },
    default: "false",
    visible: { template: [template] },
    hint: "",
    remember: false,
  });
  beforeEach(() => {
    localStorage.setItem("openidea.newProject.location", "/work/projects");
    mocks.freeName.mockImplementation(() => ok("untitled"));
    mocks.taken.mockImplementation(() => ok(false));
    mocks.create.mockImplementation(() => ok("/work/projects/untitled"));
    mocks.open.mockResolvedValue(undefined);
    mocks.detect.mockImplementation(() => ok([]));
    mocks.options.mockImplementation(() =>
      ok([
        choiceField(
          "template",
          "Template:",
          [
            ["console", "Console App"],
            ["worker", "Worker Service"],
          ],
          "console",
        ),
        checkbox("opt:console:no-restore", "No restore", "console"),
        checkbox("opt:worker:aot", "Aot", "worker"),
      ]),
    );
  });
  afterEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("replaces the fixed template list, shows the chosen template's options and submits only those", async () => {
    render(<NewProjectOverlay />);
    act(() => showNewProject());
    fireEvent.click(await screen.findByRole("option", { name: ".NET Templates" }));
    // The fixed list stays until the installed templates arrive; Create waits for them.
    await waitFor(() =>
      expect(mocks.options).toHaveBeenCalledWith("dotnet-new", { server: "", sdk: "" }, expect.anything()),
    );
    await waitFor(() => expect(screen.getByLabelText("No restore")).toBeInTheDocument());
    expect(screen.queryByLabelText("Aot")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Template:" }));
    fireEvent.click(await screen.findByRole("option", { name: "Worker Service" }));
    expect(screen.queryByLabelText("No restore")).toBeNull();
    fireEvent.click(screen.getByLabelText("Aot"));
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.create).toHaveBeenCalled());
    expect(mocks.create.mock.calls[0]?.[0].values).toEqual({ template: "worker", "opt:worker:aot": "true", sdk: "" });
  });

  it("keeps the fixed fields when there is nothing to add", async () => {
    mocks.options.mockImplementation(() => ok([]));
    render(<NewProjectOverlay />);
    act(() => showNewProject());
    fireEvent.click(await screen.findByRole("option", { name: ".NET Templates" }));
    await waitFor(() => expect(mocks.options).toHaveBeenCalled());
    await waitFor(() => expect(createButton()).toBeEnabled());
    expect(screen.getByRole("button", { name: "Template:" })).toHaveTextContent("Console App");
  });
});

describe("File › New Project… Xcode Project", () => {
  beforeEach(() => {
    localStorage.setItem("openidea.newProject.location", "/work/projects");
    mocks.freeName.mockImplementation(() => ok("untitled"));
    mocks.taken.mockImplementation(() => ok(false));
    mocks.create.mockImplementation(() => ok("/work/projects/My App"));
    mocks.open.mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  const openChooser = async () => {
    render(<NewProjectOverlay />);
    act(() => showNewProject());
    fireEvent.click(await screen.findByRole("option", { name: "Xcode Project" }));
  };

  it("lists the Xcode templates as one entry that opens a chooser of platform tabs and sections", async () => {
    await openChooser();
    expect(screen.queryByRole("option", { name: "App" })).toBeInTheDocument();
    // The templates themselves are not entries of the generator list.
    expect(screen.getAllByRole("option", { name: "Xcode Project" })).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "iOS" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("listbox", { name: "Application" })).toBeInTheDocument();
    expect(screen.getByRole("listbox", { name: "Framework & Library" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Multiplatform" }));
    expect(screen.queryByRole("option", { name: "Framework" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "macOS" }));
    fireEvent.change(screen.getByLabelText("Filter templates"), { target: { value: "frame" } });
    expect(screen.queryByRole("option", { name: "App" })).toBeNull();
    expect(screen.getByRole("option", { name: "Framework" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Filter templates"), { target: { value: "zzz" } });
    expect(screen.getByText("No templates match the filter")).toBeInTheDocument();
  });

  it("shows the installed Xcode's icon on the entry, else the Xcode glyph", async () => {
    render(<NewProjectOverlay />);
    act(() => showNewProject());
    const entry = await screen.findByRole("option", { name: "Xcode Project" });
    // Outside the desktop app (and when Xcode is missing) the bundled glyph is drawn.
    expect(entry.querySelector("img")).toBeNull();
    expect(entry.querySelector("svg, [data-icon]")).not.toBeNull();
    expect(mocks.xcodeIcon).not.toHaveBeenCalled();
  });

  it("asks the desktop app for the installed Xcode's icon", async () => {
    mocks.tauri = true;
    mocks.xcodeIcon.mockResolvedValue("data:image/png;base64,AAAA");
    try {
      render(<NewProjectDialog onClose={() => {}} />);
      const entry = await screen.findByRole("option", { name: "Xcode Project" });
      await waitFor(() => expect(entry.querySelector("img")).toHaveAttribute("src", "data:image/png;base64,AAAA"));
    } finally {
      mocks.tauri = false;
    }
  });

  it("finds the Xcode Project entry by platform, framework and template words", async () => {
    render(<NewProjectOverlay />);
    act(() => showNewProject());
    const search = await screen.findByLabelText("Search generators");
    for (const q of ["iOS", "macOS", "App", "SwiftUI", "Xcode", "framework"]) {
      fireEvent.change(search, { target: { value: q } });
      expect(screen.getAllByRole("option", { name: "Xcode Project" }), q).toHaveLength(1);
    }
    fireEvent.change(search, { target: { value: "django" } });
    expect(screen.queryByRole("option", { name: "Xcode Project" })).toBeNull();
  });

  it("goes on to the options, previews the bundle identifier and submits the platform", async () => {
    await openChooser();
    fireEvent.click(screen.getByRole("tab", { name: "Multiplatform" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const productName = await screen.findByLabelText("Product Name:");
    fireEvent.change(productName, { target: { value: "My App" } });
    fireEvent.change(screen.getByLabelText("Organization Identifier:"), { target: { value: "com.acme" } });
    const bundle = screen.getByLabelText("Bundle Identifier:");
    expect(bundle).toHaveValue("com.acme.My-App");
    expect(bundle).toHaveAttribute("readonly");

    fireEvent.change(productName, { target: { value: "My+App" } });
    expect(await screen.findByText(/Use letters, digits, spaces/)).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
    fireEvent.change(productName, { target: { value: "My App" } });
    await waitFor(() => expect(createButton()).toBeEnabled());
    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.create).toHaveBeenCalled());
    expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({
      generator: "apple-app",
      name: "My App",
      values: { platform: "multiplatform", org: "com.acme", bundle: "com.acme.My-App" },
    });
    expect(JSON.parse(localStorage.getItem("openidea.newProject.remembered") ?? "{}")).toEqual({ org: "com.acme" });
  });

  it("offers the organization identifier used last, and Back returns to the templates", async () => {
    localStorage.setItem("openidea.newProject.remembered", JSON.stringify({ org: "org.last" }));
    await openChooser();
    fireEvent.doubleClick(screen.getByRole("option", { name: "Framework" }));
    expect(await screen.findByLabelText("Organization Identifier:")).toHaveValue("org.last");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("option", { name: "Framework" })).toHaveAttribute("aria-selected", "true");
  });
});

describe("the wizard with one generator (a solution's Add New Project…)", () => {
  const solutionField: Field = {
    ...text("solution", "Create solution", "true"),
    kind: { type: "checkbox" },
  };
  const preset = { title: "Add New Project", generator: "dotnet-new", values: { solution: "existing", sdk: "" } };
  beforeEach(() => {
    localStorage.clear();
    mocks.freeName.mockImplementation(() => ok("untitled"));
    mocks.taken.mockImplementation(() => ok(false));
    mocks.options.mockImplementation(() =>
      ok([choiceField("template", "Template:", [["classlib", "Class Library"]], "classlib"), solutionField]),
    );
    mocks.create.mockImplementation(() => ok("/work/shop/Lib"));
  });
  afterEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("shows only that generator's open fields and sends the fixed ones", async () => {
    const onCreated = vi.fn(async () => {});
    render(<NewProjectDialog preset={preset} location="/work/shop" onClose={() => {}} onCreated={onCreated} />);
    expect(screen.getByRole("dialog", { name: "Add New Project" })).toBeTruthy();
    await screen.findByText("Class Library");
    expect(screen.queryByRole("listbox", { name: "Generators" })).toBeNull();
    for (const label of ["Create solution", "Create Git repository"])
      expect(screen.queryByRole("checkbox", { name: label })).toBeNull();
    expect(screen.queryByText("SDK version:")).toBeNull();

    fireEvent.change(nameInput(), { target: { value: "Lib" } });
    await waitFor(() => expect(createButton().hasAttribute("disabled")).toBe(false));
    fireEvent.click(createButton());
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("/work/shop/Lib"));
    expect(mocks.create.mock.calls[0]![0]).toEqual({
      generator: "dotnet-new",
      location: "/work/shop",
      name: "Lib",
      git: false,
      values: { template: "classlib", solution: "existing", sdk: "" },
    });
    // The next New Project does not start in the solution's folder.
    expect(localStorage.getItem("openidea.newProject.location")).toBeNull();
  });
});
