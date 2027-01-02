import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({
  answers: {} as Record<string, boolean>,
  // Reads answer at once, or when the test lets them.
  read: undefined as Promise<void> | undefined,
  set: vi.fn(async (): Promise<unknown> => ({ status: "ok", data: null })),
  changed: () => {},
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    settingsGetGlobal: async () => {
      const containerLogins = backend.answers;
      await backend.read;
      return { vcs: { git: { containerLogins } } };
    },
    gitLoginSet: backend.set,
  },
  onIdeEvent: (_: string, changed: () => void) => {
    backend.changed = changed;
    return () => {};
  },
}));
import { PageContext } from "../components/context";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";
import { VCS_PAGES } from "../pages/vcs";

const PAGE = { pageId: "vcs.git", scope: "project" } as const;
const LABEL = "Dev containers that asked for Git logins";
const option = (label: string) =>
  VCS_PAGES.flatMap((p) => p.sections ?? [])
    .flatMap((g) => g.options)
    .flatMap((o) => (o.kind === "custom" && o.label === label ? [o.component] : []))[0]!;
const Switch = option("Let dev containers use my Git logins, name and email");
const Answers = option(LABEL);
const staged = () =>
  Object.values(useSettingsDialog.getState().staged).map(({ scope, key, value }) => ({ scope, key, value }));

async function show(answers: Record<string, boolean>) {
  backend.answers = answers;
  await act(async () => {
    render(
      <PageContext.Provider value={PAGE}>
        <Switch />
        <Answers />
      </PageContext.Provider>,
    );
  });
}

beforeEach(() => {
  backend.set.mockClear();
  const base = validateSettings({});
  useSettingsDialog.setState({ base, globalBase: base, staged: {} });
});
afterEach(cleanup);

it("changes one answer and leaves the others as they are by now", async () => {
  await show({ "/work/a": true, "/work/b.v2": true });
  // Answered elsewhere while the dialog is open.
  backend.answers = { "/work/a": false, "/work/b.v2": true, "/work/c": true };
  await act(async () => backend.changed());
  expect(screen.getByLabelText("/work/a").textContent).toContain("Don't Allow");
  fireEvent.click(screen.getAllByRole("button", { name: "Forget" })[1]!);
  expect(backend.set).toHaveBeenCalledExactlyOnceWith("/work/b.v2", null);
  fireEvent.click(screen.getByLabelText("/work/a"));
  fireEvent.click(await screen.findByRole("option", { name: "Allow" }));
  expect(backend.set).toHaveBeenLastCalledWith("/work/a", true);
  expect(staged()).toEqual([]);
});

it("shows the latest answers when an earlier read ends later", async () => {
  await show({ "/work/a": true, "/work/b": true });
  let end = () => {};
  backend.read = new Promise((resolve) => (end = resolve));
  await act(async () => backend.changed());
  backend.read = undefined;
  backend.answers = { "/work/a": true };
  await act(async () => backend.changed());
  expect(screen.queryByLabelText("/work/b")).toBeNull();
  await act(async () => end());
  expect(screen.queryByLabelText("/work/b")).toBeNull();
});

it("says when an answer could not be saved", async () => {
  await show({ "/work/a": true });
  backend.set.mockResolvedValueOnce({ status: "error", error: { kind: "Io", message: "settings.toml is read-only" } });
  fireEvent.click(screen.getByRole("button", { name: "Forget" }));
  expect((await screen.findByRole("alert")).textContent).toContain("settings.toml is read-only");
  fireEvent.click(screen.getByRole("button", { name: "Forget" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("turns the logins off for this computer, and lists nothing before a container asked", async () => {
  await show({});
  fireEvent.click(screen.getByRole("checkbox"));
  expect(staged()).toEqual([{ scope: "global", key: "vcs.git.shareWithContainers", value: false }]);
  expect(screen.queryByText(LABEL)).toBeNull();
});
