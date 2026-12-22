import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { commands, RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { ConfigForm } from "./ConfigForm";
import { goBuildType } from "./goTypes";
import { blankTemplate, newConfigOfType } from "./types";

const preview = vi.hoisted(() => vi.fn<typeof commands.runGoAirPreview>());
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return { ...actual, commands: { ...actual.commands, runGoAirPreview: preview } };
});

const change = vi.fn<(config: RunConfig) => void>();
const go = newConfigOfType(goBuildType, []);

function form(config: RunConfig, template = false) {
  return (
    <ConfigForm
      config={config}
      all={[config]}
      type={goBuildType}
      errors={{}}
      onChange={change}
      modifyRequest={0}
      template={template}
    />
  );
}

async function selectMode(label: string) {
  fireEvent.click(screen.getByRole("button", { name: "Air mode" }));
  fireEvent.click(await screen.findByRole("option", { name: label }));
  return change.mock.lastCall![0];
}

beforeEach(() => {
  useProject.setState({ project: { root: "/app", name: "app", trusted: true, isGit: false, settings: {} } });
  preview.mockResolvedValue({ status: "ok", data: { status: "active", configFile: "/app/.air.toml" } });
});
afterEach(() => {
  cleanup();
  useProject.setState({ project: null, settings: null });
  vi.resetAllMocks();
});

it("edits an Air override without converting a detected go run into go build", async () => {
  const detected = { ...go, detected: true, args: ["run", "./cmd/worker"], params: { module: "svc" }, cwd: "svc" };
  const view = render(form(detected));
  expect(screen.getByRole("button", { name: "Air mode" })).toHaveTextContent("Inherit project settings");
  expect(await screen.findByText(".air.toml")).toBeVisible();
  expect(screen.getByRole("status")).toHaveAttribute("title", "/app/.air.toml");
  const enabled = await selectMode("Always on");
  expect(enabled).toEqual({ ...detected, params: { module: "svc", airMode: "always" } });
  view.rerender(form(enabled));
  fireEvent.change(screen.getByLabelText("Air configuration file"), { target: { value: "worker.toml" } });
  const custom = change.mock.lastCall![0];
  expect(custom.params).toEqual({ ...enabled.params, airConfig: "worker.toml" });
  view.rerender(form(custom));
  fireEvent.change(screen.getByLabelText("Target"), { target: { value: "./cmd/queue" } });
  expect(change.mock.lastCall![0].params).toMatchObject({ airMode: "always", airConfig: "worker.toml" });
  expect(await selectMode("Inherit project settings")).toEqual(detected);
});

it("preserves the raw command, flags, and program arguments and keeps edits independent of Air", async () => {
  const raw = { ...go, params: {}, args: ["run", "-race", "./cmd/worker", "--port", "8090"] };
  const view = render(form(raw));
  const disabled = await selectMode("Always off");
  expect(disabled).toEqual({ ...raw, params: { airMode: "off" } });
  view.rerender(form(disabled));
  expect(screen.getByRole("status")).toHaveTextContent("Air is off.");
  fireEvent.change(screen.getByLabelText("Arguments"), { target: { value: "run -race ./cmd/worker --port 8091" } });
  expect(change.mock.lastCall![0].params).toEqual({ airMode: "off" });
});

it("shows only the latest preview and explains an entry point mismatch", async () => {
  let finish!: () => void;
  preview.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: "ok", data: { status: "active", configFile: "/app/stale.toml" } });
      }),
  );
  const view = render(form({ ...go, cwd: "$PROJECT_DIR$/server" }));
  await waitFor(() => expect(preview).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/app/server" })));
  preview.mockResolvedValueOnce({ status: "ok", data: { status: "mismatch", configFile: "/app/svc/.air.toml" } });
  view.rerender(form({ ...go, id: "worker" }));
  expect(await screen.findByText("svc/.air.toml")).toBeVisible();
  await act(async () => finish());
  expect(screen.getByRole("status")).toHaveTextContent("Go will run the selected target directly.");
  expect(screen.queryByText("stale.toml")).toBeNull();
});

it("only offers Air for local applications and copies overrides from the Go Build template", async () => {
  const view = render(form(blankTemplate(goBuildType), true));
  const template = await selectMode("Always off");
  expect(newConfigOfType(goBuildType, [], template).params?.airMode).toBe("off");
  expect(screen.queryByRole("status")).toBeNull();
  for (const config of [
    { ...go, isTest: true },
    { ...go, target: "ssh" },
    { ...go, stdinFile: "input.txt" },
    { ...go, params: { ...go.params, runAfterBuild: "false" } },
    { ...go, id: "workspace:key:plugin:other:app" },
  ]) {
    view.rerender(form(config));
    expect(screen.queryByLabelText("Air mode")).toBeNull();
  }
  expect(preview).not.toHaveBeenCalled();
});
