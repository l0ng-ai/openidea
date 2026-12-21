import { beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "./ipc";
import { WEB_DESCRIPTOR_VERSIONS, validateProjectStructure } from "./languageSettings";
import { createWebDescriptors, newFacet, webDescriptor, webResourceRoots } from "./projectFacets";

vi.mock("./ipc", async (original) => ({
  ...(await original<typeof import("./ipc")>()),
  commands: { fsReadText: vi.fn(), fsCreateDir: vi.fn(), fsCreateFileBytes: vi.fn() },
}));

beforeEach(() => {
  vi.mocked(commands.fsReadText).mockReset();
  vi.mocked(commands.fsCreateDir).mockReset().mockResolvedValue({ status: "ok", data: null });
  vi.mocked(commands.fsCreateFileBytes).mockReset().mockResolvedValue({ status: "ok", data: null });
});

describe("framework facets", () => {
  it("resolves root, child, custom and legacy Web resource directories", () => {
    expect(
      webResourceRoots("/p", [
        newFacet("web"),
        newFacet("web", "backend"),
        { ...newFacet("web", "api"), webRoot: "./public/" },
        { ...newFacet("web", "legacy"), webRoot: "" },
        { ...newFacet("web"), webRoot: "/outside/WebRoot" },
        newFacet("spring"),
      ]),
    ).toEqual(["/p/web", "/p/backend/web", "/p/api/public", "/p/legacy/src/main/webapp", "/outside/WebRoot"]);
    expect(webResourceRoots("C:/p", [{ ...newFacet("web", "app"), webRoot: "C:\\p\\public\\" }])).toEqual([
      "C:/p/public",
    ]);
  });
  it.each([
    ["/p", "app", "./public//../web/", "/p/app/web"],
    ["/p", "app", "../../public", "/public"],
    ["C:/p", "app", "..\\web\\", "C:/p/web"],
    ["C:/", ".", "web", "C:/web"],
    ["/", ".", "web", "/web"],
    ["/", "app", "web", "/app/web"],
    ["/p", "C:\\other\\app", "web", "C:/other/app/web"],
    ["//server/share/project", "app", "../../../web/", "//server/share/web"],
    ["/p", ".", "\\\\server\\share\\public\\", "//server/share/public"],
  ])("normalizes Web roots without crossing filesystem roots: %s %s %s", (root, module, webRoot, expected) => {
    expect(webResourceRoots(root, [{ ...newFacet("web", module), webRoot }])).toEqual([expected]);
  });
  it("preserves all seven framework kinds and leaves old Web settings without a new version", () => {
    const facets = ["groovy", "hibernate", "jpa", "javaee", "kotlin", "spring", "web"].map((kind) => ({
      kind,
      module: "app",
    }));
    const valid = validateProjectStructure({ facets }).facets;
    expect(valid.map((f) => f.kind)).toEqual(facets.map((f) => f.kind));
    expect(valid[6]?.descriptorVersion).toBeUndefined();
  });

  it.each(WEB_DESCRIPTOR_VERSIONS)("generates well-formed Servlet %s XML with its schema", (version) => {
    const document = new DOMParser().parseFromString(webDescriptor(version), "application/xml");
    expect(document.querySelector("parsererror")).toBeNull();
    const web = document.documentElement;
    expect(web.getAttribute("version")).toBe(version);
    const namespace =
      version === "2.4"
        ? "http://java.sun.com/xml/ns/j2ee"
        : ["2.5", "3.0"].includes(version)
          ? "http://java.sun.com/xml/ns/javaee"
          : ["3.1", "4.0"].includes(version)
            ? "http://xmlns.jcp.org/xml/ns/javaee"
            : "https://jakarta.ee/xml/ns/jakartaee";
    expect(web.namespaceURI).toBe(namespace);
    expect(web.getAttributeNS("http://www.w3.org/2001/XMLSchema-instance", "schemaLocation")).toBe(
      `${namespace} ${namespace}/web-app_${version.replace(".", "_")}.xsd`,
    );
  });

  it.each([
    [".", "/p"],
    ["backend", "/p/backend"],
  ])("creates the chosen descriptor in the %s module's web directory on Apply", async (module, root) => {
    vi.mocked(commands.fsReadText).mockResolvedValue({
      status: "error",
      error: { kind: "notFound", message: "missing" },
    });
    const facet = { ...newFacet("web", module), descriptorVersion: "4.0" };
    expect(facet.webRoot).toBe("web");
    await createWebDescriptors("/p", [facet]);
    expect(commands.fsCreateDir).toHaveBeenCalledWith(`${root}/web/WEB-INF`);
    const [path, bytes] = vi.mocked(commands.fsCreateFileBytes).mock.calls[0]!;
    expect(path).toBe(`${root}/web/WEB-INF/web.xml`);
    expect(atob(bytes)).toContain('version="4.0"');
  });

  it("keeps an existing Maven Web path when applying saved settings", async () => {
    const facets = validateProjectStructure({
      facets: [
        {
          ...newFacet("web", "backend"),
          webRoot: "src/main/webapp",
          descriptor: "src/main/webapp/WEB-INF/web.xml",
        },
      ],
    }).facets;
    vi.mocked(commands.fsReadText).mockResolvedValue({
      status: "error",
      error: { kind: "notFound", message: "missing" },
    });
    await createWebDescriptors("/p", facets);
    expect(facets[0]?.webRoot).toBe("src/main/webapp");
    expect(commands.fsCreateFileBytes).toHaveBeenCalledWith(
      "/p/backend/src/main/webapp/WEB-INF/web.xml",
      expect.any(String),
    );
  });

  it("preserves an existing descriptor and does not treat permission errors as missing files", async () => {
    vi.mocked(commands.fsReadText).mockResolvedValueOnce({ status: "ok", data: "<web-app/>" });
    await createWebDescriptors("/p", [newFacet("web")]);
    expect(commands.fsCreateFileBytes).not.toHaveBeenCalled();
    vi.mocked(commands.fsReadText).mockResolvedValueOnce({
      status: "error",
      error: { kind: "permissionDenied", message: "denied" },
    });
    await expect(createWebDescriptors("/p", [newFacet("web")])).rejects.toThrow("denied");
    expect(commands.fsCreateDir).not.toHaveBeenCalled();
  });

  it("does not generate files for old settings or a descriptor outside the project", async () => {
    await createWebDescriptors("/p", [{ ...newFacet("web"), descriptorVersion: undefined }]);
    expect(commands.fsReadText).not.toHaveBeenCalled();
    await expect(
      createWebDescriptors("/p", [{ ...newFacet("web"), descriptor: "../../../other/web.xml" }]),
    ).rejects.toThrow(/inside the opened project/);
    expect(commands.fsCreateFileBytes).not.toHaveBeenCalled();
  });
});
