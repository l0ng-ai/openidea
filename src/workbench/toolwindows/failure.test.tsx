import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerToolWindow } from "../contributions";
import { resetToolWindowLayout, showToolWindow } from "./store";
import { ToolWindowLayout } from "./ToolWindows";

let failing = true;
let disposers: Array<() => void> = [];
function Broken() {
  if (failing) throw new Error("bad data");
  return <p>commits</p>;
}

beforeEach(() => {
  failing = true;
  resetToolWindowLayout();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const base = { icon: "file", requiresProject: false } as const;
  disposers = [
    registerToolWindow({ ...base, id: "git", title: "Git", anchor: "bottom", component: Broken }),
    registerToolWindow({ ...base, id: "project", title: "Project", anchor: "left", component: () => <p>files</p> }),
  ];
});

afterEach(() => {
  disposers.forEach((d) => d());
  vi.restoreAllMocks();
});

it("keeps the rest of the window when a tool window fails to render, and can show it again", () => {
  showToolWindow("project");
  showToolWindow("git");
  render(<ToolWindowLayout editor={<p>editor</p>} />);
  expect(screen.getByText("editor")).toBeTruthy();
  expect(screen.getByText("files")).toBeTruthy();
  expect(screen.getByText("This tool window could not be displayed")).toBeTruthy();
  expect(screen.getByText("bad data")).toBeTruthy();
  expect(document.querySelector('[data-toolwindow="git"] header')).toBeTruthy();

  failing = false;
  fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
  expect(screen.getByText("commits")).toBeTruthy();
});
