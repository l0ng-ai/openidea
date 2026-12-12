import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const setProperty = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      svnPropertiesDiff: () =>
        Promise.resolve({
          status: "ok",
          data: [
            { name: "color", value: "red", baseValue: "red" },
            { name: "review", value: "yes", baseValue: "yes" },
          ],
        }),
      svnSetPropertyOptions: setProperty,
    },
  };
});

import { VcsDialogHost } from "../dialogs";
import { useVcs } from "../store";
import { showSvnProperties } from "../svn";

afterEach(() => {
  useVcs.setState({ roots: [], kinds: {} });
  setProperty.mockReset();
});

describe("Subversion Properties", () => {
  it("deletes the old name and sets the new one without rewriting unchanged properties", async () => {
    setProperty.mockResolvedValue({ status: "ok", data: null });
    useVcs.setState({ root: "/p", roots: ["/p"], kinds: { "/p": "subversion" } });
    render(<VcsDialogHost />);
    act(() => showSvnProperties("/p/notes.txt"));
    fireEvent.change(await screen.findByDisplayValue("color"), { target: { value: "shade" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() =>
      expect(setProperty.mock.calls).toEqual([
        ["/p/notes.txt", "color", null, false],
        ["/p/notes.txt", "shade", "red", false],
      ]),
    );
  });

  it("lists the properties and saves a change once, however often Save is pressed (Review #2)", async () => {
    let finish: (value: unknown) => void = () => {};
    setProperty.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    useVcs.setState({ root: "/p", roots: ["/p"], kinds: { "/p": "subversion" } });
    render(<VcsDialogHost />);
    act(() => showSvnProperties("/p/notes.txt"));
    const value = await screen.findByDisplayValue("red");
    expect(screen.getByDisplayValue("color")).toBeInTheDocument();
    fireEvent.change(value, { target: { value: "blue" } });
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    fireEvent.click(save);
    await vi.waitFor(() => expect(setProperty).toHaveBeenCalled());
    expect(save).toBeDisabled();
    await act(async () => finish({ status: "ok", data: null }));
    expect(setProperty).toHaveBeenCalledExactlyOnceWith("/p/notes.txt", "color", "blue", false);
  });
});
