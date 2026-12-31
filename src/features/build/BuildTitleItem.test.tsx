import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { onActionExecuted, registerActions } from "@/platform/actions";
import { clearContext, setContext } from "@/platform/context";
import { BuildTitleItem } from "./BuildTitleItem";

const CONTEXT_KEYS = ["build.maven", "run.buildTarget", "run.cmakeBuild"] as const;

afterEach(() => {
  cleanup();
  CONTEXT_KEYS.forEach(clearContext);
});

it.each([
  { key: "build.maven", value: true, reported: ["build.buildProject", undefined, "toolbar"] },
  { key: "run.buildTarget", value: "app", reported: ["build.buildModule", { target: "app" }, "toolbar"] },
  { key: "run.cmakeBuild", value: "Debug", reported: ["build.buildProject", { cmake: "Debug" }, "toolbar"] },
])("reports Build as a toolbar click ($key)", ({ key, value, reported }) => {
  const listener = vi.fn();
  const disposers = [
    registerActions([
      { id: "build.buildProject", title: "Build Project", run: () => {} },
      { id: "build.buildModule", title: "Build Module", run: () => {} },
    ]),
    onActionExecuted(listener),
  ];
  setContext(key, value);
  try {
    render(<BuildTitleItem />);
    fireEvent.click(screen.getByRole("button", { name: "Build Project" }));
    expect(listener.mock.calls).toEqual([reported]);
  } finally {
    disposers.forEach((dispose) => dispose());
  }
});
