import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { commands } from "@/platform/ipc";
import { setContext } from "@/platform/context";
import { PublishDialogHost } from "./PublishDialog";
import { closePublish, openPublish, usePublish } from "./publish";
import { resetDotnet, useDotnet } from "./store";

const PROJECT = "/repo/App/App.csproj";
const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });

function project(frameworks: string[]) {
  useDotnet.setState({
    model: { projects: [{ path: PROJECT, frameworks, configurations: ["Debug", "Release"] } as never], solutions: [] },
  });
}
function profiles(files: Record<string, string>) {
  vi.spyOn(commands, "fsReadDir").mockImplementation(() =>
    ok(Object.keys(files).map((name) => ({ name, path: `/repo/App/Properties/PublishProfiles/${name}` }) as never)),
  );
  vi.spyOn(commands, "fsReadText").mockImplementation((path) => ok(files[path.split("/").at(-1)!]!));
}
async function publish(files: Record<string, string>, frameworks = ["net10.0"]) {
  project(frameworks);
  profiles(files);
  const runs: unknown[] = [];
  const off = registerAction({ id: "build.dotnetPublish", title: "x", run: ({ arg }) => void runs.push(arg) });
  render(<PublishDialogHost />);
  await act(() => openPublish(PROJECT));
  return { runs, off };
}
const press = () => act(async () => void fireEvent.click(screen.getByRole("button", { name: "Publish" })));

afterEach(() => {
  closePublish();
  resetDotnet();
  setContext("build.running", false);
  vi.restoreAllMocks();
});

describe("Publish dialog", () => {
  it("publishes to a folder when the project has no profile", async () => {
    const { runs, off } = await publish({});
    expect(screen.getByRole("button", { name: "Target runtime" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Output folder" }), { target: { value: "dist" } });
    await press();
    expect(runs).toEqual([{ file: PROJECT, options: ["--configuration", "Release", "--output", "dist"] }]);
    expect(usePublish.getState().request).toBeNull();
    off();
  });

  it("preselects the first folder profile and hides what the profile defines", async () => {
    const { runs, off } = await publish(
      {
        "b.pubxml": "<Project />",
        "a.pubxml":
          "<Project><PropertyGroup><LastUsedBuildConfiguration>Debug</LastUsedBuildConfiguration><PublishDir>out</PublishDir></PropertyGroup></Project>",
        "azure.pubxml":
          "<Project><PropertyGroup><WebPublishMethod>MSDeploy</WebPublishMethod></PropertyGroup></Project>",
        "a.pubxml.user": "<Project />",
      },
      ["net10.0", "net8.0"],
    );
    expect(screen.queryByRole("textbox", { name: "Output folder" })).toBeNull();
    expect(screen.getByText("Publishes to out")).toBeInTheDocument();
    expect(screen.getByText("Server and container publish profiles are not listed.")).toBeInTheDocument();
    expect(usePublish.getState().request!.profiles.map((p) => p.name)).toEqual(["a", "b"]);
    await press();
    expect(runs).toEqual([
      { file: PROJECT, options: ["-p:PublishProfile=a", "--configuration", "Debug", "--framework", "net10.0"] },
    ]);
    off();
  });

  it("does not start while a build is running", async () => {
    setContext("build.running", true);
    const { runs, off } = await publish({});
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();
    expect(runs).toEqual([]);
    off();
  });
});
