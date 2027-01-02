import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { EditorView } from "@codemirror/view";
import { JavaCreateClassDialog } from "./JavaCreateClassDialog";
import {
  chooseJavaCreateClass,
  useJavaCreateClassDialog,
  type JavaCreateClassRequest,
  type JavaCreateClassResult,
} from "./javaCreateClassStore";

const view = { focus: vi.fn() } as unknown as EditorView;
const packages = ["com.acme", "com.acme.util", "org.demo"];

type RequestInput = Omit<JavaCreateClassRequest, "seq" | "view" | "resolve">;

function open(overrides: Partial<RequestInput> = {}) {
  render(<JavaCreateClassDialog />);
  let chosen!: Promise<JavaCreateClassResult | null>;
  act(() => {
    void (chosen = chooseJavaCreateClass(view, {
      name: "Widget",
      kind: "class",
      currentPackage: "com.acme",
      roots: [{ path: "/p/src/main/java", label: "src/main/java" }],
      defaultRoot: "/p/src/main/java",
      loadPackages: async () => packages,
      ...overrides,
    }));
  });
  return { chosen };
}

const combo = () => screen.getByRole<HTMLInputElement>("combobox", { name: "Destination package" });
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

afterEach(() => act(() => useJavaCreateClassDialog.setState({ request: null })));

describe("JavaCreateClassDialog", () => {
  it("prefills the current package and hides the target directory for a single root", async () => {
    const { chosen } = open();
    expect(combo().value).toBe("com.acme");
    expect(screen.queryByLabelText("Target directory")).toBeNull();
    await act(async () => fireEvent.click(button("OK")));
    await expect(chosen).resolves.toEqual({ packageName: "com.acme", root: "/p/src/main/java" });
  });

  it("shows the target directory selector only when several source roots exist", async () => {
    const roots = [
      { path: "/p/src/main/java", label: "src/main/java" },
      { path: "/p/src/test/java", label: "src/test/java" },
    ];
    const { chosen } = open({ roots, defaultRoot: roots[0]!.path });
    const select = button("Target directory");
    fireEvent.click(select);
    const list = await screen.findByRole("listbox");
    fireEvent.click(within(list).getByRole("option", { name: "src/test/java" }));
    await act(async () => fireEvent.click(button("OK")));
    await expect(chosen).resolves.toEqual({ packageName: "com.acme", root: "/p/src/test/java" });
  });

  it("suggests the project's packages while typing a destination package", async () => {
    const { chosen } = open();
    await waitFor(() => expect(combo()).toHaveFocus());
    fireEvent.change(combo(), { target: { value: "com.ac" } });
    fireEvent.click(button("Show list"));
    const list = await screen.findByRole("listbox");
    expect(within(list).getByRole("option", { name: "com.acme" })).toBeInTheDocument();
    expect(within(list).getByRole("option", { name: "com.acme.util" })).toBeInTheDocument();
    expect(within(list).queryByRole("option", { name: "org.demo" })).toBeNull();
    fireEvent.click(within(list).getByRole("option", { name: "com.acme.util" }));
    expect(combo().value).toBe("com.acme.util");
    await act(async () => fireEvent.click(button("OK")));
    await expect(chosen).resolves.toEqual({ packageName: "com.acme.util", root: "/p/src/main/java" });
  });

  it("rejects an invalid package name and disables OK", () => {
    open();
    fireEvent.change(combo(), { target: { value: "1bad" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Package name is not valid");
    expect(button("OK")).toBeDisabled();
  });

  it("resolves null on Cancel and creates nothing", async () => {
    const { chosen } = open();
    await act(async () => fireEvent.click(button("Cancel")));
    await expect(chosen).resolves.toBeNull();
    expect(useJavaCreateClassDialog.getState().request).toBeNull();
  });
});
