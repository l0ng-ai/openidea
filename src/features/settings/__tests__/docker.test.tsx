import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { _resetI18nForTests, setLocale, txTemplate } from "@/platform/i18n";
import { registerActions } from "@/platform/actions";
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { applySettings, openSettings, resetPage, useSettingsDialog } from "../model/staging";
import { builtinSpec, pageLabels, preloadBuiltinPage } from "../pages/registry";
import { OptionsPage } from "../pages/OptionsPage";

const backend = vi.hoisted(() => ({ detect: vi.fn(), test: vi.fn(), save: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      dockerDetect: backend.detect,
      dockerTest: backend.test,
      settingsSet: backend.save,
    },
  };
});

const pageId = "build.docker";
const context = { pageId, scope: "global" } as const;
const saved = useSettingsDialog.getState();
beforeAll(() => preloadBuiltinPage(pageId));
afterEach(() => {
  cleanup();
  useSettingsDialog.setState(saved, true);
  vi.resetAllMocks();
  _resetI18nForTests();
});

function mount(docker: object, detection: object = { path: "/usr/bin/podman", overridden: false }) {
  backend.detect.mockResolvedValue({ status: "ok", data: detection });
  openSettings(pageId, { globalBase: validateSettings({ docker }) });
  render(
    <PageContext.Provider value={context}>
      <OptionsPage spec={builtinSpec(pageId)!} />
    </PageContext.Provider>,
  );
  return screen.findByPlaceholderText(/\/usr\/bin\/podman/);
}

it("indexes the engine, executable and Test in Settings", () => {
  expect(pageLabels(pageId)).toEqual(expect.arrayContaining(["Container engine", "Executable", "Podman", "Test"]));
});

it("tests the draft, and hands the restart to the project window on Apply", async () => {
  const offer = vi.fn();
  const dispose = registerActions([{ id: "docker.offerRestart", title: "Restart", run: offer }]);
  const path = await mount({ engine: "podman" });
  expect(screen.getByText("Changes apply after OpenIDEA restarts.")).toBeInTheDocument();
  const choice = { engine: "podman", executable: "/other/podman" };
  backend.test.mockResolvedValue({ status: "ok", data: "Podman 5.7.0" });
  backend.save.mockResolvedValue({ status: "ok", data: { docker: choice } });
  fireEvent.change(path, { target: { value: choice.executable } });
  fireEvent.click(screen.getByText("Test"));
  expect(await screen.findByRole("status")).toHaveTextContent("Podman 5.7.0");
  expect(backend.test).toHaveBeenCalledWith(choice);
  expect(backend.save).not.toHaveBeenCalled();
  expect(await applySettings()).toBe(true);
  expect(backend.save).toHaveBeenCalledWith("global", "docker", JSON.stringify(choice));
  expect(offer).toHaveBeenCalledOnce();
  dispose();
});

it("shows Test's answer only next to the path it is about", async () => {
  await mount({ engine: "podman", executable: "/usr/bin/podman" });
  const field = screen.getByLabelText("Executable");
  let answer = (_: object) => {};
  backend.test.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  fireEvent.change(field, { target: { value: "/typo" } });
  fireEvent.click(screen.getByText("Test"));
  expect(screen.getByText("Test")).toBeDisabled();
  act(() => resetPage(pageId));
  expect(field).toHaveValue("/usr/bin/podman");
  expect(screen.getByText("Test")).toBeEnabled();
  await act(async () => answer({ status: "error", error: { kind: "notFound", message: "/typo was not found." } }));
  expect(screen.queryByRole("status")).toBeNull();
});

it("takes no path for Auto or while OPENIDEA_DOCKER is set", async () => {
  expect(await mount({ engine: "auto", executable: "/left/over" })).toBeDisabled();
  expect(screen.getByLabelText("Executable")).toHaveValue("");
  cleanup();
  void mount({ engine: "podman" }, { path: "/env/docker", overridden: true });
  expect(await screen.findByText(/OPENIDEA_DOCKER/)).toBeInTheDocument();
  expect(screen.getByLabelText("Executable")).toBeDisabled();
  expect(screen.getByLabelText("Executable")).toHaveValue("/env/docker");
});

it("translates our own reasons and leaves the engine's words as they are", async () => {
  await setLocale("zh");
  await mount({ engine: "podman", executable: "/opt/podman" });
  const answers = [
    [
      "invalidInput",
      "/opt/podman is neither Docker nor Podman. Check Settings › Docker",
      /既不是 Docker 也不是 Podman/,
    ],
    ["unavailable", "cannot run /x: No such file in repository", "cannot run /x: No such file in repository"],
  ] as const;
  for (const [kind, message, expected] of answers) {
    backend.test.mockResolvedValueOnce({ status: "error", error: { kind, message } });
    fireEvent.click(screen.getByText("测试"));
    // oxlint-disable-next-line no-await-in-loop -- one answer after the other
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(expected));
  }
});

it.each([
  "was not found",
  "is not a full path or a command on PATH",
  "did not respond in time",
  "failed without a message",
  "could not be started: Permission denied (os error 13)",
])("has Chinese for: the engine %s", async (why) => {
  await setLocale("zh");
  expect(txTemplate(`/opt/podman ${why}. Check Settings › Docker`)).toMatch(/\/opt\/podman.*请检查设置 › Docker/);
});
