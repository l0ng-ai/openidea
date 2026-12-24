import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateProjectStructure, type RootFolder } from "@/platform/languageSettings";
import { useBuildPresentation } from "@/platform/projectPresentation";
import { useProjectRoots } from "@/platform/projectRoots";
import { useProject } from "@/platform/project";
import { registerProjectViewRoot } from "@/workbench/contributions";

const confirmChecked = vi.fn(async (_options: { message: unknown }): Promise<{ checked: boolean } | null> => null);
vi.mock("@/workbench/messages", () => ({
  confirm: async () => true,
  confirmChecked,
  ask: async () => ({ button: "cancel", checked: false }),
}));

const { MemoryFs, setProjectFsForTests } = await import("./fs");
const { visibleInfo } = await import("./model");
const { ancestorsInTree } = await import("./projectViewProjection");
const {
  applyFsChange,
  currentModel,
  DEFAULT_VIEW_OPTIONS,
  expandAll,
  expandSelected,
  initProjectTree,
  loadDir,
  loadVisibleDirs,
  revealPath,
  setExpanded,
  setSelection,
  setViewMode,
  setViewOption,
  useProjectTree,
} = await import("./store");
const { deleteSelection, transfer } = await import("./operations");

const ROOT = "/p";
const JAVA = "/p/src/main/java";
let fs: InstanceType<typeof MemoryFs>;

const detected = (
  path: string,
  kind: RootFolder["kind"] = "source",
  detectedFrom: string | null = "pom.xml",
): RootFolder => ({
  path,
  kind,
  detectedFrom,
});

/** Reads what the Project view would for the expanded rows, until nothing is left to read. */
async function settle() {
  await vi.waitFor(() => {
    const { pending } = visibleInfo(currentModel(), useProjectTree.getState().expanded);
    loadVisibleDirs(pending);
    expect(pending).toEqual([]);
  });
}

async function open(files: Record<string, string | null>, links: Record<string, string> = {}) {
  fs = new MemoryFs(files, ROOT, links);
  setProjectFsForTests(fs, ROOT);
  initProjectTree(ROOT, "proj");
  setViewOption("flattenPackages", true);
  setExpanded(new Set([ROOT, "/p/src", "/p/src/main", JAVA]));
  await settle();
}

/** The rows below the folder `path`, which can be the end of a compacted `src/main/java` row. */
const rows = (path = JAVA) => {
  const model = currentModel();
  return model.children.get(model.keyOfPath.get(path)!)?.map((n) => n.label);
};

beforeEach(() => {
  localStorage.clear();
  confirmChecked.mockClear();
  useProject.setState({ project: { root: ROOT, name: "proj" } as never, settings: null });
  useProjectRoots.setState({
    root: ROOT,
    detected: [detected("src/main/java"), detected("src/main/resources", "resources")],
    attached: [],
  });
});

afterEach(() => {
  setViewMode("project");
  useProjectTree.setState({ options: DEFAULT_VIEW_OPTIONS });
  setProjectFsForTests(null);
  initProjectTree(null);
  useProject.setState({ project: null, settings: null });
  useProjectRoots.setState({ root: null, detected: [], attached: [], linkedModules: [] });
  useBuildPresentation.setState({ modules: new Map() });
});

const SHOP = {
  [`${JAVA}/com/acme/App.java`]: "x",
  [`${JAVA}/com/acme/orders/Order.java`]: "x",
  [`${JAVA}/com/acme/orders/api/OrderApi.java`]: "x",
  [`${JAVA}/com/acme/internal/db/Store.java`]: "x",
  [`${JAVA}/module-info.java`]: "x",
  "/p/src/main/resources/db/migration/V1.sql": "x",
};

describe("Flatten Packages", () => {
  it("lists every package of a source root with its qualified name", async () => {
    await open(SHOP);
    expect(rows()).toEqual([
      "com.acme",
      "com.acme.internal.db",
      "com.acme.orders",
      "com.acme.orders.api",
      "module-info.java",
    ]);
    expect(rows(`${JAVA}/com/acme`)).toEqual(["App.java"]);
    expect(rows(`${JAVA}/com/acme/orders`)).toEqual(["Order.java"]);
  });

  it("lists the packages without files too when empty middle packages are shown", async () => {
    await open(SHOP);
    setViewOption("compact", false);
    expect(rows()).toEqual([
      "com",
      "com.acme",
      "com.acme.internal",
      "com.acme.internal.db",
      "com.acme.orders",
      "com.acme.orders.api",
      "module-info.java",
    ]);
    expect(rows(`${JAVA}/com`)).toEqual([]);
  });

  it("shows the folders again when it is off, and in the Project Files pane", async () => {
    await open(SHOP);
    setViewMode("projectFiles");
    expect(rows()).toEqual(["com.acme", "module-info.java"]);
    setViewMode("project");
    setViewOption("flattenPackages", false);
    expect(rows()).toEqual(["com.acme", "module-info.java"]);
  });

  it("leaves folders outside the Java and Kotlin source roots alone", async () => {
    useProjectRoots.setState({ detected: [detected("src/main/java"), detected("web", "source", "package.json")] });
    await open({ ...SHOP, "/p/web/app/pages/index.ts": "x", "/p/web/app/main.ts": "x" });
    setExpanded(new Set([...useProjectTree.getState().expanded, "/p/web", "/p/src/main/resources"]));
    await settle();
    expect(rows("/p/web/app")).toEqual(["pages", "main.ts"]);
    expect(rows("/p/src/main")).toEqual(["java", "resources/db/migration"]);
  });

  it("keeps an empty package, and folders that cannot be packages", async () => {
    await open({
      [`${JAVA}/com/acme/empty`]: null,
      [`${JAVA}/com/acme/doc-files/a.png`]: "x",
      [`${JAVA}/META-INF/services/x.Y`]: "x",
    });
    // A folder that is no package keeps the package around it visible.
    expect(rows()).toEqual(["com.acme", "com.acme.empty", "META-INF"]);
    expect(rows(`${JAVA}/com/acme`)).toEqual(["doc-files"]);
  });

  it("does not follow links to folders", async () => {
    await open({ [`${JAVA}/com/acme/App.java`]: "x" }, { [`${JAVA}/com/acme/loop`]: JAVA });
    expect(rows()).toEqual(["com.acme"]);
    expect(rows(`${JAVA}/com/acme`)).toEqual(["loop", "App.java"]);
  });

  it("does not list a nested root as a package of the root around it", async () => {
    useProjectRoots.setState({
      detected: [detected("src"), detected("src/main/java"), detected("src/res", "resources")],
    });
    useBuildPresentation.setState({ modules: new Map([["", "maven"]]) });
    await open({ [`${JAVA}/com/acme/App.java`]: "x", "/p/src/res/a.txt": "x", "/p/src/tool/Gen.java": "x" });
    expect(rows("/p/src")).toEqual(["main", "res", "tool"]);
    expect(rows("/p/src/main")).toEqual(["java"]);
    expect(rows()).toEqual(["com.acme"]);
  });

  it("orders packages with the files by name or type", async () => {
    await open({ [`${JAVA}/b/x/One.java`]: "x", [`${JAVA}/a/Two.java`]: "x", [`${JAVA}/b.txt`]: "x" });
    expect(rows()).toEqual(["a", "b.x", "b.txt"]);
    setViewOption("foldersFirst", false);
    expect(rows()).toEqual(["a", "b.txt", "b.x"]);
    setViewOption("sortBy", "type");
    expect(rows()).toEqual(["a", "b.x", "b.txt"]);
  });

  it("flattens the packages of an attached project", async () => {
    const structure = validateProjectStructure({ sourceRoots: ["code"] });
    useProjectRoots.setState({ attached: [{ root: "/lib", structure, detected: [] }] });
    useBuildPresentation.setState({ modules: new Map([["/lib", "gradle"]]) });
    fs = new MemoryFs({ ...SHOP, "/lib/code/org/lib/Lib.java": "x", "/lib/code/org/lib/util/U.java": "x" }, "/");
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "proj", [ROOT, "/lib"]);
    setViewOption("flattenPackages", true);
    setExpanded(new Set(["/lib", "/lib/code"]));
    await settle();
    expect(rows("/lib/code")).toEqual(["org.lib", "org.lib.util"]);
  });

  it("offers to expand a source root whose packages are not read yet", async () => {
    await open(SHOP);
    initProjectTree(ROOT, "proj");
    setExpanded(new Set([ROOT, "/p/src", "/p/src/main"]));
    await settle();
    loadVisibleDirs([JAVA]);
    await vi.waitFor(() => expect(useProjectTree.getState().listings.has(JAVA)).toBe(true));
    // `module-info.java` is there; without it the root must not look empty.
    fs.nodes.delete(`${JAVA}/module-info.java`);
    await applyFsChange({ created: [], modified: [], removed: [`${JAVA}/module-info.java`] });
    expect(rows()?.length).not.toBe(0);
  });

  it("follows packages created and removed on disk", async () => {
    await open(SHOP);
    fs.nodes.set(`${JAVA}/com/acme/billing`, { kind: "dir" });
    fs.nodes.set(`${JAVA}/com/acme/billing/Bill.java`, { kind: "file", size: 1 });
    await applyFsChange({ created: [`${JAVA}/com/acme/billing`], modified: [], removed: [] });
    await settle();
    expect(rows()).toContain("com.acme.billing");

    for (const path of fs.nodes.keys()) if (path.startsWith(`${JAVA}/com/acme/orders`)) fs.nodes.delete(path);
    await applyFsChange({ created: [], modified: [], removed: [`${JAVA}/com/acme/orders`] });
    await settle();
    expect(rows()).toEqual(["com.acme", "com.acme.billing", "com.acme.internal.db", "module-info.java"]);
  });

  it("reads a few packages at a time", async () => {
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`${JAVA}/p${i}/A.java`, "x"]));
    const read = MemoryFs.prototype.readDir;
    let running = 0;
    let most = 0;
    vi.spyOn(MemoryFs.prototype, "readDir").mockImplementation(async function (this: typeof fs, path: string) {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      return read.call(this, path);
    });
    await open(files);
    vi.restoreAllMocks();
    expect(rows()).toHaveLength(40);
    expect(most).toBeLessThanOrEqual(8);
  });

  it("stops asking for a package deleted before it was read", async () => {
    const gone = `${JAVA}/com/acme/orders`;
    const read = MemoryFs.prototype.readDir;
    const asked: string[] = [];
    vi.spyOn(MemoryFs.prototype, "readDir").mockImplementation(async function (this: typeof fs, path: string) {
      asked.push(path);
      return read.call(this, path === gone ? "/nowhere" : path);
    });
    await open(SHOP);
    expect(asked.filter((path) => path === gone)).toHaveLength(1);
    expect(rows()).toEqual(["com.acme", "com.acme.internal.db", "module-info.java"]);

    // Back on disk, reported by its parent only (Undo of the delete).
    vi.mocked(MemoryFs.prototype.readDir).mockRestore();
    await loadDir(`${JAVA}/com/acme`, true);
    await settle();
    expect(rows()).toContain("com.acme.orders");
    expect(rows()).toContain("com.acme.orders.api");
    vi.restoreAllMocks();
  });

  it("opens only the package row of a revealed file", async () => {
    await open(SHOP);
    setExpanded(new Set([ROOT]));
    const file = `${JAVA}/com/acme/orders/api/OrderApi.java`;
    revealPath(file);
    await vi.waitFor(() => expect(useProjectTree.getState().revealRequest?.projectionPending).toBeUndefined());
    // The view opens what hides the row, now that the folders are read.
    expect(ancestorsInTree(currentModel())(currentModel().keyOfPath.get(file)!)).toContain(
      `${JAVA}/com/acme/orders/api`,
    );
    const { expanded } = useProjectTree.getState();
    expect(expanded).toContain(JAVA);
    expect(expanded).not.toContain(`${JAVA}/com/acme`);
    expect(expanded).not.toContain(`${JAVA}/com/acme/orders`);
  });

  const visibleFiles = () => {
    const { visible } = visibleInfo(currentModel(), useProjectTree.getState().expanded);
    return Object.keys(SHOP).filter((path) => path.startsWith(JAVA) && visible.has(path));
  };

  it("expands every package below the selected source root, also with a package selected in it", async () => {
    await open(SHOP);
    setSelection(new Set([`${JAVA}/com/acme`, JAVA]), JAVA);
    await expandSelected();
    expect(visibleFiles()).toHaveLength(5);
  });

  it("expands a selected package without its subpackages", async () => {
    await open(SHOP);
    const key = `${JAVA}/com/acme`;
    setSelection(new Set([key]), key);
    await expandSelected();
    expect(visibleFiles()).toEqual([`${JAVA}/com/acme/App.java`, `${JAVA}/module-info.java`]);

    setExpanded(new Set([ROOT, "/p/src", "/p/src/main", JAVA]));
    await expandAll(key);
    expect(visibleFiles()).toEqual([`${JAVA}/com/acme/App.java`, `${JAVA}/module-info.java`]);
  });

  it("flattens a generated source root inside an excluded folder", async () => {
    const generated = "/p/target/generated-sources/protobuf/java";
    useProjectRoots.setState({ detected: [detected(generated.slice(3))] });
    fs = new MemoryFs({ [`${generated}/com/acme/A.java`]: "x", [`${generated}/com/acme/b/B.java`]: "x" }, ROOT);
    fs.ignored.add("/p/target");
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "proj");
    setViewOption("flattenPackages", true);
    setExpanded(
      new Set([ROOT, "/p/target", "/p/target/generated-sources", "/p/target/generated-sources/protobuf", generated]),
    );
    await settle();
    expect(rows(generated)).toEqual(["com.acme", "com.acme.b"]);
  });

  it.each([
    ["Maven", "/w/common/pom.xml", ["/w/common"]],
    ["Gradle", "/w/common/Gradle", []],
  ])("flattens a %s module outside the project folder", async (_tool, owner, linkedModules) => {
    const java = "/w/common/src/main/java";
    useProjectRoots.setState({ detected: [detected(java.slice(1), "source", owner)], linkedModules });
    fs = new MemoryFs({ [`${java}/org/c/C.java`]: "x", [`${java}/org/c/d/D.java`]: "x", "/p/pom.xml": "x" }, "/");
    setProjectFsForTests(fs, ROOT);
    initProjectTree(ROOT, "proj");
    const unregister = registerProjectViewRoot({
      id: "modules",
      label: "Modules",
      icon: "module",
      beforeProject: true,
      children: [{ label: "common", icon: "module", path: java }],
    });
    setViewOption("flattenPackages", true);
    setExpanded(new Set(currentModel().byKey.keys()));
    await settle();
    expect(rows(java)).toEqual(["org.c", "org.c.d"]);

    // Marked as a test root by hand, it no longer says which build file it came from.
    useBuildPresentation.setState({ modules: new Map([["/w/common", "gradle"]]) });
    useProjectRoots.setState({ detected: [detected(java.slice(1), "test", null)] });
    expect(rows(java)).toEqual(["org.c", "org.c.d"]);
    unregister();
  });

  it("says that deleting a package deletes its subpackages", async () => {
    await open(SHOP);
    const text = () => JSON.stringify(confirmChecked.mock.lastCall![0].message);
    const model = currentModel();
    await deleteSelection([model.byKey.get(`${JAVA}/com/acme/orders`)!]);
    expect(text()).toContain("Subpackages are deleted too.");
    await deleteSelection([model.byKey.get(`${JAVA}/com/acme/orders/api`)!]);
    expect(text()).not.toContain("Subpackages are deleted too.");
  });

  it("moves a file into a flattened package", async () => {
    await open(SHOP);
    const target = currentModel()
      .children.get(JAVA)!
      .find((n) => n.label === "com.acme.orders.api")!;
    await transfer([`${JAVA}/com/acme/App.java`], target.path, "move");
    expect(fs.nodes.has(`${JAVA}/com/acme/orders/api/App.java`)).toBe(true);
  });
});
