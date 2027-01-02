import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { getAction } from "@/platform/actions";
import { onFileOperation, type FileOperation } from "@/platform/fileOps";
import { localeSuffix } from "@/platform/localeSuffix";
import { useProject } from "@/platform/project";
import { menuGroupItems } from "@/workbench/contributions";
import { activate } from "../index";
import { ResourceBundleDialogHost } from "../files/ResourceBundleDialog";
import { bundleLocales, parseLocales, planBundle } from "../files/resourceBundle";

const files = vi.hoisted(() => new Set<string>());
const calls = vi.hoisted(() => ({ create: vi.fn(), openFile: vi.fn(), notify: vi.fn() }));

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  call: (result: unknown) => result,
  commands: {
    fsReadDir: async (dir: string) => {
      const inside = [...files].filter((path) => path.startsWith(`${dir}/`));
      if (!inside.length && dir !== "/p/res") throw Object.assign(new Error(dir), { kind: "notFound" });
      return inside.map((path) => ({ kind: "file", name: path.slice(dir.length + 1), path }));
    },
    findFiles: async () => [...files].map((path) => ({ path })),
    fsCreateFile: (path: string) => calls.create(path, ""),
    fsCreateFileBytes: (path: string, data: string) => calls.create(path, atob(data)),
  },
}));

vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openFile: async (path: string) => void calls.openFile(path) }),
  notifications: () => ({ notify: calls.notify }),
}));

describe("locales", () => {
  it.each([
    ["en", "en"],
    ["EN", "en"],
    ["pt-br", "pt_BR"],
    ["es_419", "es_419"],
    ["zh_hans", "zh_Hans"],
    ["zh-HANS-cn", "zh_Hans_CN"],
    ["en_US_POSIX", "en_US_POSIX"],
    ["fil", "fil"],
    ["de__POSIX", "de__POSIX"],
  ])("spells %s as %s", (input, suffix) => expect(localeSuffix(input)).toBe(suffix));

  it.each(["", "e", "english", "en_", "_en", "en__US", "en_USA", "en US", "en/US", "../en", "de.properties"])(
    "rejects %j",
    (input) => expect(localeSuffix(input)).toBeNull(),
  );

  it("splits a list, dropping repeats and empty entries", () => {
    expect(parseLocales(" de, pt-BR,,de pt_br\tEnglish ,")).toEqual({ locales: ["de", "pt_BR"], invalid: ["English"] });
    expect(parseLocales(" , ")).toEqual({ locales: [], invalid: [] });
  });

  it("reads the locales of files that belong to a bundle", () => {
    const paths = [
      "/p/messages.properties",
      "/p/messages_de.properties",
      "/p/messages_zh.properties",
      "/p/messages_zh_Hans_CN.properties",
      "/p/my_app.properties",
      "/p/my_app_fr.properties",
      // No `my.properties`, no `other.properties` beside them, not a locale, not a properties file.
      "/p/other_it.properties",
      "/q/messages_ja.properties",
      "/p/messages_backup.properties",
      "/p/messages_ko.txt",
      // Java's language codes have no `dev`.
      "/p/messages_dev.properties",
    ];
    expect(bundleLocales(paths)).toEqual(["de", "fr", "zh", "zh_Hans_CN"]);
  });
});

describe("planBundle", () => {
  it("names the default file first", () => {
    expect(planBundle("/p/res", "messages", ["de", "pt_BR"], false)).toEqual({
      directory: "/p/res",
      paths: ["/p/res/messages.properties", "/p/res/messages_de.properties", "/p/res/messages_pt_BR.properties"],
    });
  });

  it("takes a typed extension and sub-directories", () => {
    expect(planBundle("/p/res/", "i18n/app.messages.properties", ["de"], false)).toEqual({
      directory: "/p/res/i18n",
      paths: ["/p/res/i18n/app.messages.properties", "/p/res/i18n/app.messages_de.properties"],
    });
    expect(planBundle("/p/res", "messages.xml", [], true)?.paths).toEqual(["/p/res/messages.xml"]);
  });

  it.each(["", "  ", "/", "../messages", "a:b", "what?"])("rejects the name %j", (name) =>
    expect(planBundle("/p/res", name, [], false)).toBeNull(),
  );
});

describe("New › Resource Bundle", () => {
  let deactivate: () => void;
  let operations: FileOperation[];
  let unlisten: () => void;

  beforeEach(() => {
    files.clear();
    calls.create.mockReset().mockImplementation(async (path: string) => void files.add(path));
    calls.notify.mockReset();
    calls.openFile.mockReset();
    operations = [];
    unlisten = onFileOperation((operation) => operations.push(operation));
    deactivate = activate();
  });

  afterEach(() => {
    unlisten();
    deactivate();
    useProject.setState({ project: null });
  });

  const open = async () => {
    render(<ResourceBundleDialogHost />);
    await act(
      async () => void getAction("templates.newResourceBundle")!.run({ ctx: {}, arg: { directory: "/p/res" } }),
    );
    return screen.getByRole("dialog", { name: "Create Resource Bundle" });
  };
  const type = (label: string, value: string) =>
    fireEvent.change(screen.getByRole("textbox", { name: label }), { target: { value } });
  const name = (value: string) => type("Base name", value);
  const locales = (value: string) => type("Locales, separated by commas", value);
  const submit = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
  const created = () => calls.create.mock.calls.map(([path]) => path as string);

  it("is in the New menu of JVM projects and of projects of an unknown type", () => {
    const labels = (projectTypes?: string[]) =>
      menuGroupItems("new", { paths: ["/p/res"], projectTypes } as Parameters<typeof menuGroupItems>[1]).map((item) =>
        "label" in item ? item.label : undefined,
      );
    expect(labels(["maven"])).toContain("Resource Bundle");
    expect(labels(["node", "gradle"])).toContain("Resource Bundle");
    expect(labels()).toContain("Resource Bundle");
    expect(labels(["cargo"])).not.toContain("Resource Bundle");
  });

  it("creates the default file and one per locale, then opens the default one", async () => {
    await open();
    name("messages");
    locales("de, pt-br");
    const preview = within(screen.getByRole("list", { name: "Files to create" }));
    expect(preview.getAllByRole("listitem")).toHaveLength(3);
    await submit();
    const paths = ["messages", "messages_de", "messages_pt_BR"].map((stem) => `/p/res/${stem}.properties`);
    expect(created()).toEqual(paths);
    expect(operations).toEqual([{ kind: "created", paths }]);
    expect(calls.openFile).toHaveBeenCalledWith(paths[0]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("writes the properties skeleton to XML files", async () => {
    await open();
    name("messages");
    fireEvent.click(screen.getByRole("checkbox", { name: "Use XML-based properties files" }));
    await submit();
    expect(created()).toEqual(["/p/res/messages.xml"]);
    const text = calls.create.mock.calls[0]![1] as string;
    const doc = new DOMParser().parseFromString(text, "application/xml");
    expect(doc.documentElement.tagName).toBe("properties");
    expect(doc.doctype?.systemId).toBe("http://java.sun.com/dtd/properties.dtd");
  });

  it("adds locales to an existing bundle and leaves its files alone", async () => {
    files.add("/p/res/messages.properties").add("/p/res/messages_de.properties");
    await open();
    name("messages");
    locales("de, fr");
    expect(await screen.findAllByText(/already exists/)).toHaveLength(2);
    await submit();
    expect(created()).toEqual(["/p/res/messages_fr.properties"]);
    expect(calls.openFile).toHaveBeenCalledWith("/p/res/messages_fr.properties");
  });

  it("creates nothing when every file exists", async () => {
    files.add("/p/res/messages.properties");
    await open();
    name("messages");
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("All files of this resource bundle already exist");
    expect(calls.create).not.toHaveBeenCalled();
  });

  it("creates the bundle in a sub-directory that does not exist yet", async () => {
    await open();
    name("i18n/messages");
    await submit();
    expect(created()).toEqual(["/p/res/i18n/messages.properties"]);
  });

  it("explains a missing name, an invalid name and an invalid locale", async () => {
    await open();
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a name");
    name("a:b");
    expect(screen.queryByRole("alert")).toBeNull();
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("Invalid name");
    name("messages");
    locales("de, english");
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("Not a locale: english");
    expect(calls.create).not.toHaveBeenCalled();
  });

  it("keeps the dialog open after a failure, and a second attempt creates the rest", async () => {
    await open();
    name("messages");
    locales("de");
    calls.create.mockImplementationOnce(async (path: string) => void files.add(path));
    calls.create.mockRejectedValueOnce(new Error("No space left on device"));
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("No space left on device");
    expect(operations).toEqual([{ kind: "created", paths: ["/p/res/messages.properties"] }]);
    expect(calls.openFile).not.toHaveBeenCalled();
    calls.create.mockClear();
    await submit();
    expect(created()).toEqual(["/p/res/messages_de.properties"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("reports a failure after the dialog was closed in a notification", async () => {
    let fail = (_: Error) => {};
    calls.create.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
    await open();
    name("messages");
    await submit();
    expect(screen.getByRole("textbox", { name: "Base name" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => fail(new Error("Permission denied")));
    expect(calls.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", body: "Permission denied" }));
  });

  it("offers the locales the project already uses", async () => {
    files.add("/p/other/texts.properties").add("/p/other/texts_de.properties").add("/p/other/texts_pt_BR.properties");
    await open();
    const chip = await screen.findByRole("button", { name: "pt_BR" });
    const input = screen.getByRole("textbox", { name: "Locales, separated by commas" });
    locales("fr");
    fireEvent.click(chip);
    expect(input).toHaveValue("fr, pt_BR");
    expect(chip).toHaveAttribute("aria-pressed", "true");
    locales("pt-br, fr");
    fireEvent.click(chip);
    expect(input).toHaveValue("fr");
  });
});
