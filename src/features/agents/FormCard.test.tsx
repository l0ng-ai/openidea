import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useProject } from "@/platform/project";
import { FormCard } from "./FormCard";

vi.mock("./store", () => ({
  respond: vi.fn(async () => ({ status: "ok", data: null })),
}));

const respond = vi.mocked(await import("./store")).respond;

const task = { id: "t1" } as Parameters<typeof FormCard>[0]["task"];
const entry = { id: 1, title: "Deploy", type: "permission" } as Parameters<typeof FormCard>[0]["entry"];

const choice = {
  name: "env",
  kind: "choice",
  title: "Environment",
  required: true,
  options: [
    { value: "staging", label: "Staging" },
    { value: "prod", label: "Production" },
  ],
};

const form = (fields: unknown[]) => ({ fields }) as Parameters<typeof FormCard>[0]["form"];

beforeEach(() => {
  respond.mockClear();
});

afterEach(() => {
  useProject.setState({ settings: null });
});

it("prefills schema defaults by default", async () => {
  render(
    <FormCard
      task={task}
      entry={entry}
      form={form([
        { ...choice, default: ["prod"] },
        { name: "note", kind: "text", title: "Note", default: ["hello"] },
      ])}
    />,
  );
  expect(screen.getByRole("radio", { name: /Production/ })).toBeChecked();
  await waitFor(() => {
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  });
  expect(respond).toHaveBeenCalledWith("t1", 1, JSON.stringify({ env: ["prod"], note: ["hello"] }));
});

it("starts empty when prefill is off", async () => {
  useProject.setState({
    settings: { agents: { elicitationPrefillDefaults: false } } as never,
  });
  render(<FormCard task={task} entry={entry} form={form([{ ...choice, default: ["prod"] }])} />);
  expect(screen.getByRole("radio", { name: /Staging/ })).not.toBeChecked();
  expect(screen.getByRole("radio", { name: /Production/ })).not.toBeChecked();
});

it("preselects the first option of a choice without a default", async () => {
  render(<FormCard task={task} entry={entry} form={form([choice])} />);
  await waitFor(() => {
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  });
  expect(respond).toHaveBeenCalledWith("t1", 1, JSON.stringify({ env: ["staging"] }));
});

it("preselects the last option when the setting says last", async () => {
  useProject.setState({
    settings: { agents: { elicitationDefaultOption: "last" } } as never,
  });
  render(<FormCard task={task} entry={entry} form={form([choice])} />);
  await waitFor(() => {
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  });
  expect(respond).toHaveBeenCalledWith("t1", 1, JSON.stringify({ env: ["prod"] }));
});

it("leaves a choice without a default unselected when the setting says none", () => {
  useProject.setState({
    settings: { agents: { elicitationDefaultOption: "none" } } as never,
  });
  render(<FormCard task={task} entry={entry} form={form([choice])} />);
  expect(screen.getByRole("radio", { name: /Staging/ })).not.toBeChecked();
  expect(screen.getByRole("radio", { name: /Production/ })).not.toBeChecked();
});
