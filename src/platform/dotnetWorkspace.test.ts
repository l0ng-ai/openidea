import { describe, expect, it, vi } from "vitest";

const files: Record<string, { name: string; kind: "dir" | "file" }[]> = {
  "/repo": [
    { name: "aspnuxt.slnx", kind: "file" },
    { name: "client", kind: "dir" },
    { name: "server", kind: "dir" },
  ],
  "/repo/client": [{ name: "client.esproj", kind: "file" }],
  "/repo/server": [{ name: "server.csproj", kind: "file" }],
};

vi.mock("./ipc", () => ({
  commands: {
    fsReadDir: (dir: string) => ({ readDir: dir }),
    fsReadText: (path: string) => ({ readText: path }),
  },
  call: async (request: { readDir?: string; readText?: string }) => {
    if (request.readDir !== undefined)
      return (files[request.readDir] ?? []).map((e) => ({
        ...e,
        path: `${request.readDir}/${e.name}`,
        excluded: false,
      }));
    if (request.readText === "/repo/aspnuxt.slnx")
      return '<Solution><Project Path="client/client.esproj" /><Project Path="server/server.csproj" /></Solution>';
    throw new Error("unexpected call");
  },
  // Evaluating a project starts `dotnet msbuild`: failing here records which projects were evaluated.
  ideEventsReady: () => Promise.reject(new Error("evaluated")),
  onIdeEvent: () => () => {},
}));

const { dotnetWorkspace } = await import("./dotnet");

describe("the .NET workspace scan", () => {
  it("keeps a solution's .esproj in the solution but evaluates only .NET language projects (#9255)", async () => {
    const model = await dotnetWorkspace("/repo");
    expect(model.solutions).toEqual([
      { path: "/repo/aspnuxt.slnx", projects: ["/repo/client/client.esproj", "/repo/server/server.csproj"] },
    ]);
    expect((model.errors ?? []).map((e) => e.split(":")[0])).toEqual(["/repo/server/server.csproj"]);
  });
});
