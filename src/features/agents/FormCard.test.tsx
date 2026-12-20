import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { FormCard, UrlElicitationCard } from "./FormCard";

vi.mock("./store", () => ({
  respond: vi.fn(async () => ({ status: "ok", data: null })),
}));

vi.mock("@/platform/openUrl", async (original) => ({
  ...(await original<typeof import("@/platform/openUrl")>()),
  openExternalUrl: vi.fn(async () => {}),
}));

const respond = vi.mocked(await import("./store")).respond;
const openExternalUrl = vi.mocked(await import("@/platform/openUrl")).openExternalUrl;

beforeEach(() => {
  respond.mockClear();
  openExternalUrl.mockClear();
});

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

it("starts with the schema defaults", async () => {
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

it("starts a choice without a default unselected", () => {
  render(<FormCard task={task} entry={entry} form={form([choice])} />);
  expect(screen.getByRole("radio", { name: /Staging/ })).not.toBeChecked();
  expect(screen.getByRole("radio", { name: /Production/ })).not.toBeChecked();
});

it("shows target host and URL and opens external link on accept", async () => {
  const urlEntry = {
    id: 7,
    title: "Sign in to continue",
    type: "permission",
  } as Parameters<typeof UrlElicitationCard>[0]["entry"];
  const elicitation = {
    elicitationId: "e-1",
    url: "https://auth.example.com/oauth?state=123",
  };
  render(<UrlElicitationCard task={task} entry={urlEntry} elicitation={elicitation} />);
  expect(screen.getByText("Sign in to continue")).toBeInTheDocument();
  expect(screen.getByText("auth.example.com")).toBeInTheDocument();
  expect(screen.getByText("https://auth.example.com/oauth?state=123")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Open Link" }));
  await waitFor(() => {
    expect(openExternalUrl).toHaveBeenCalledWith("https://auth.example.com/oauth?state=123");
    expect(respond).toHaveBeenCalledWith("t1", 7, "accept");
  });
});

it("declines or cancels URL elicitation without opening the link", async () => {
  const urlEntry = {
    id: 8,
    title: "Connect account",
    type: "permission",
  } as Parameters<typeof UrlElicitationCard>[0]["entry"];
  const elicitation = { elicitationId: "e-2", url: "https://auth.example.com/connect" };
  render(<UrlElicitationCard task={task} entry={urlEntry} elicitation={elicitation} />);

  fireEvent.click(screen.getByRole("button", { name: "Decline" }));
  await waitFor(() => expect(respond).toHaveBeenCalledWith("t1", 8, "decline"));
  expect(openExternalUrl).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(respond).toHaveBeenCalledWith("t1", 8, null));
  expect(openExternalUrl).not.toHaveBeenCalled();
});

it("disables Open Link for non-openable URLs", () => {
  const urlEntry = {
    id: 9,
    title: "Blocked link",
    type: "permission",
  } as Parameters<typeof UrlElicitationCard>[0]["entry"];
  render(
    <UrlElicitationCard
      task={task}
      entry={urlEntry}
      elicitation={{ elicitationId: "e-3", url: "file:///etc/passwd" }}
    />,
  );
  expect(screen.getByRole("button", { name: "Open Link" })).toBeDisabled();
});
