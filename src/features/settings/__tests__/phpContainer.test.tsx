import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { DEFAULT_RUN_TARGET } from "@/platform/remoteSettings";

const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
const mocks = vi.hoisted(() => ({ container: vi.fn(), xdebug: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      sdkDetect: () =>
        ok([
          { path: "/usr/bin/php", name: "PHP 8.1.33", version: "8.1.33", source: "system", home: null, extra: null },
        ]),
      sdkLocateTools: () => ok({ tools: [{ name: "php", path: "/usr/bin/php" }], compileDir: "/tmp" }),
      sdkPhpXdebug: mocks.xdebug,
      sdkContainerPhp: mocks.container,
    },
  };
});

import { PageContext } from "../components/context";
import { PhpPage } from "../languages/LanguagePages";
import { DEFAULT_SETTINGS } from "../model/schema";
import { openSettings, stage } from "../model/staging";

const PHP_CONTEXT = { pageId: "languages.php", scope: "global" } as const;
const TARGETS = [
  { ...DEFAULT_RUN_TARGET, kind: "compose" as const, id: "app", name: "App", service: "app" },
  { ...DEFAULT_RUN_TARGET, kind: "ssh" as const, id: "box", name: "Box" },
];

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function page(runTarget: string, defaultTarget = "") {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.languages.php.runTarget = runTarget;
  settings.run.defaultTarget = defaultTarget;
  settings.runTargets = structuredClone(TARGETS);
  useProject.setState({ settings, project: null });
  openSettings("languages.php");
  mocks.xdebug.mockImplementation((php: string) => ok({ php, phpVersion: "8.1.33", xdebug: null }));
  render(
    <PageContext.Provider value={PHP_CONTEXT}>
      <PhpPage />
    </PageContext.Provider>,
  );
}

/** The value of the CLI Interpreter row labelled `label`. */
const row = (label: string) => screen.queryByText(label, { selector: "label *" })?.closest("div")?.textContent;

describe("PHP settings: a container run target's PHP", () => {
  it("shows the version and Xdebug of the PHP in the Docker or Compose target PHP runs in", async () => {
    mocks.container.mockImplementation((target: string) =>
      ok({ target, name: "App", phpVersion: "8.3.14", xdebug: "3.4.7" }),
    );
    page("app");
    await waitFor(() => expect(row("Version")).toContain("8.3.14, run target App"));
    expect(row("Xdebug")).toContain("3.4.7");
    expect(mocks.container).toHaveBeenCalledWith("app", false);

    mocks.container.mockImplementation((target: string) =>
      ok({ target, name: "App", phpVersion: "8.4.1", xdebug: null }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Read the run target's PHP again" }));
    await waitFor(() => expect(row("Version")).toContain("8.4.1, run target App"));
    expect(mocks.container).toHaveBeenLastCalledWith("app", true);
    expect(row("Xdebug")).toContain("Not installed");
  });

  it("follows the default run target, and says why the container's PHP could not be read", async () => {
    mocks.container.mockImplementation(() =>
      Promise.resolve({
        status: "error",
        error: { kind: "unavailable", message: "docker is not running", data: null },
      }),
    );
    page("", "app");
    await waitFor(() => expect(row("Version")).toContain("docker is not running"));
    expect(row("Xdebug")).toBeUndefined();
  });

  it("keeps this machine's PHP for the local machine, an SSH target and no target", async () => {
    page("local", "app");
    await waitFor(() => expect(row("Version")).toContain("8.1.33"));
    act(() => stage("languages.php", "global", "languages.php.runTarget", "box"));
    expect(row("Version")).toContain("8.1.33");
    expect(mocks.container).not.toHaveBeenCalled();
  });
});
