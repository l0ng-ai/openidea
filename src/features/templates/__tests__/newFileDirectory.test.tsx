import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useProject } from "@/platform/project";
import type { ProjectInfo } from "@/platform/ipc";
import { NewFileDialogHost } from "../files/NewFileDialog";
import { openNewFileDialog, useNewFile } from "../files/newFileState";
import { createFromTemplate } from "../files/create";

const { pickFolder } = vi.hoisted(() => ({ pickFolder: vi.fn() }));

vi.mock("@/platform/dialog", () => ({ open: pickFolder }));
vi.mock("../files/create", async (original) => ({
  ...(await original<typeof import("../files/create")>()),
  packageFor: vi.fn(async () => "com.acme"),
  createFromTemplate: vi.fn(async (_t, _k, _d, _n, done) => {
    done?.();
    return "/p/file";
  }),
}));

afterEach(() => {
  vi.clearAllMocks();
  useNewFile.setState({ request: null });
  useProject.setState({ project: null });
});

function openJavaClass(directory = "/p/src/main/java/com/acme") {
  render(<NewFileDialogHost />);
  act(() => openNewFileDialog({ directory, templateId: "java" }));
}

describe("New Java Class directory picker", () => {
  it("opens the folder chooser from the current target directory and applies the choice", async () => {
    pickFolder.mockResolvedValue("/p/src/main/java/com/other");
    openJavaClass();
    const directory = screen.getByLabelText("Directory");
    expect(directory).toHaveValue("/p/src/main/java/com/acme");

    fireEvent.click(screen.getByRole("button", { name: "Browse for target directory" }));
    expect(pickFolder).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      defaultPath: "/p/src/main/java/com/acme",
    });
    await waitFor(() => expect(directory).toHaveValue("/p/src/main/java/com/other"));
  });

  it("keeps the typed directory when the picker is cancelled", async () => {
    pickFolder.mockResolvedValue(null);
    openJavaClass();
    const directory = screen.getByLabelText("Directory");
    fireEvent.change(directory, { target: { value: "/p/custom" } });
    fireEvent.click(screen.getByRole("button", { name: "Browse for target directory" }));
    await waitFor(() => expect(pickFolder).toHaveBeenCalledTimes(1));
    expect(directory).toHaveValue("/p/custom");
  });

  it("creates the class in the chosen folder", async () => {
    pickFolder.mockResolvedValue("C:\\work\\src\\main\\java");
    openJavaClass("/p/src/main/java/com/acme");
    fireEvent.click(screen.getByRole("button", { name: "Browse for target directory" }));
    await waitFor(() => expect(screen.getByLabelText("Directory")).toHaveValue("C:/work/src/main/java"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Order" } });
    fireEvent.keyDown(screen.getByLabelText("Name"), { key: "Enter" });
    await waitFor(() => expect(createFromTemplate).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createFromTemplate).mock.calls[0]![2]).toBe("C:/work/src/main/java");
    expect(vi.mocked(createFromTemplate).mock.calls[0]![3]).toBe("Order");
  });

  it("resolves manually typed relative folders under the project root and rejects invalid ones", async () => {
    useProject.setState({ project: { root: "/proj", name: "proj" } as unknown as ProjectInfo });
    openJavaClass("/proj/src/main/java");
    const directory = screen.getByLabelText("Directory");
    fireEvent.change(directory, { target: { value: "src/test/java" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "OrderTest" } });
    fireEvent.keyDown(screen.getByLabelText("Name"), { key: "Enter" });
    await waitFor(() => expect(createFromTemplate).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createFromTemplate).mock.calls[0]![2]).toBe("/proj/src/test/java");

    act(() => openNewFileDialog({ directory: "/proj/src", templateId: "java" }));
    fireEvent.change(screen.getByLabelText("Directory"), { target: { value: "/proj/build.zip" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Order" } });
    fireEvent.keyDown(screen.getByLabelText("Name"), { key: "Enter" });
    expect(await screen.findByText("Invalid directory")).toBeInTheDocument();
    expect(createFromTemplate).toHaveBeenCalledTimes(1);
  });
});
