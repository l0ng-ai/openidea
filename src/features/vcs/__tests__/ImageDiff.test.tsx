import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { _emitEditorEvent } from "@/editor/api";
import { useProject } from "@/platform/project";
import { commands } from "@/platform/ipc";
import { stagedDocument, stagedDocumentLifecycle } from "../stagedDocument";
import { ImageDiff } from "../ImageDiff";
import type { DiffData } from "../diffInput";
import { loadImageFrames, type ImageFrame } from "../imageDiffFrames";
import { useVcs } from "../store";

vi.mock("../imageDiffFrames", () => ({ loadImageFrames: vi.fn() }));

const data: DiffData = { path: "/x.svg", left: { type: "rev", rev: "HEAD" }, right: { type: "worktree" } };
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  localStorage.removeItem("openidea.vcs.diffOptions");
});

it("discards a late read after a diff switch and refreshes on a matching save or repository change", async () => {
  let finish!: (frames: ImageFrame[]) => void;
  const loader = vi.mocked(loadImageFrames);
  loader.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  loader.mockResolvedValue([{ kind: "absent" }, { kind: "error", error: "current failure" }]);
  const { rerender } = render(<ImageDiff data={data} />);
  const updated = { ...data, path: "/y.svg" };
  rerender(<ImageDiff data={updated} />);
  expect(await screen.findByText("No image on this side")).toBeVisible();
  expect(screen.getByText(/current failure/)).toBeVisible();
  await act(async () => finish([{ kind: "error", error: "old failure" }, { kind: "absent" }]));
  expect(screen.queryByText(/old failure/)).toBeNull();
  expect(loader.mock.calls[0]![2]()).toBe(true);

  act(() => _emitEditorEvent({ type: "docSaved", doc: 7, path: "/x.svg" }));
  expect(loader).toHaveBeenCalledTimes(2);
  act(() => _emitEditorEvent({ type: "docSaved", doc: 8, path: "/y.svg" }));
  await waitFor(() => expect(loader).toHaveBeenCalledTimes(3));
  act(() => useVcs.setState((s) => ({ version: s.version + 1 })));
  await waitFor(() => expect(loader).toHaveBeenCalledTimes(4));
});

it("keeps immutable historical images loaded when the repository refreshes", async () => {
  const loader = vi.mocked(loadImageFrames).mockResolvedValue([{ kind: "absent" }, { kind: "absent" }]);
  render(
    <ImageDiff
      data={{
        ...data,
        left: { type: "rev", rev: "a".repeat(40) },
        right: { type: "rev", rev: "b".repeat(64) },
      }}
    />,
  );
  expect(await screen.findAllByText("No image on this side")).toHaveLength(2);
  act(() => useVcs.setState((s) => ({ version: s.version + 1 })));
  expect(loader).toHaveBeenCalledTimes(1);
});

it("hands the editor host's focus to the image viewer for file navigation", async () => {
  vi.mocked(loadImageFrames).mockResolvedValue([{ kind: "absent" }, { kind: "absent" }]);
  const { container } = render(
    <div data-editor-focus tabIndex={-1}>
      <ImageDiff data={data} forwardFocus />
    </div>,
  );
  const host = container.firstElementChild as HTMLElement;
  host.focus();
  expect(host.firstElementChild).toHaveFocus();
  await screen.findAllByText("No image on this side");
});

it("refreshes when the working SVG has unsaved edits", async () => {
  const loader = vi.mocked(loadImageFrames).mockResolvedValue([{ kind: "absent" }, { kind: "absent" }]);
  render(<ImageDiff data={data} />);
  await screen.findAllByText("No image on this side");
  act(() => _emitEditorEvent({ type: "docChanged", doc: 1, path: data.path, baseVersion: 1, version: 2, changes: [] }));
  await waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
});

it("refreshes for successive edits in an SVG staging editor opened after the image diff", async () => {
  const loader = vi.mocked(loadImageFrames).mockResolvedValue([{ kind: "absent" }, { kind: "absent" }]);
  const project = useProject.getState().project;
  useProject.setState({ project: { root: "/r" } as never });
  const path = "/r/staged.svg";
  render(<ImageDiff data={{ path, left: data.left, right: { type: "rev", rev: ":0" } }} />);
  await screen.findAllByText("No image on this side");
  const snapshot = vi
    .spyOn(commands, "vcsStagedText")
    .mockResolvedValue({ status: "ok", data: { text: "clean", version: "v1" } });
  const doc = stagedDocument(path, "image-test")!;
  try {
    await act(async () => {
      await doc.reload();
      doc.edit({ from: 0, to: 5, insert: "draft" });
    });
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
    act(() => doc.edit({ from: 5, insert: " again" }));
    await waitFor(() => expect(loader).toHaveBeenCalledTimes(3));
  } finally {
    cleanup();
    doc.discard();
    snapshot.mockRestore();
    await stagedDocumentLifecycle().close({ key: "image-test", kind: "diff" });
    useProject.setState({ project });
  }
});

it("remembers the comparison mode for the next image diff", async () => {
  const size = { width: 1, height: 1 };
  const ready: ImageFrame = { kind: "ready", image: new Image(), intrinsic: size, size };
  vi.mocked(loadImageFrames).mockResolvedValue([ready, ready]);
  const modeButton = (name: string) => screen.getByRole("radio", { name });
  const first = render(<ImageDiff data={data} />);
  await waitFor(() => expect(modeButton("Difference")).toBeEnabled());
  expect(modeButton("Side by side")).toHaveAttribute("aria-checked", "true");
  fireEvent.click(modeButton("Difference"));
  expect(await screen.findByRole("region", { name: "Changed pixels" })).toBeInTheDocument();
  first.unmount();

  const second = render(<ImageDiff data={data} />);
  expect(modeButton("Difference")).toHaveAttribute("aria-checked", "true");
  expect(await screen.findByRole("region", { name: "Changed pixels" })).toBeInTheDocument();
  fireEvent.click(modeButton("Side by side"));
  expect(screen.queryByRole("region", { name: "Changed pixels" })).not.toBeInTheDocument();
  second.unmount();

  render(<ImageDiff data={data} />);
  expect(modeButton("Side by side")).toHaveAttribute("aria-checked", "true");
});

it("opens a saved Highlight changed pixels in Difference", async () => {
  const size = { width: 1, height: 1 };
  const ready: ImageFrame = { kind: "ready", image: new Image(), intrinsic: size, size };
  vi.mocked(loadImageFrames).mockResolvedValue([ready, ready]);
  localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ imageHighlight: true }));
  render(<ImageDiff data={data} />);
  expect(screen.getByRole("radio", { name: "Difference" })).toHaveAttribute("aria-checked", "true");
  expect(await screen.findByRole("region", { name: "Changed pixels" })).toBeInTheDocument();
});

it("stacks both revisions in Swipe with a keyboard-operable divider that resets per diff", async () => {
  const size = { width: 4, height: 3 };
  const ready = (src: string): ImageFrame => {
    const image = new Image();
    image.src = src;
    return { kind: "ready", image, intrinsic: size, size };
  };
  vi.mocked(loadImageFrames).mockResolvedValue([ready("data:before"), ready("data:after")]);
  const first = render(<ImageDiff data={data} />);
  await waitFor(() => expect(screen.getByRole("radio", { name: "Swipe" })).toBeEnabled());
  fireEvent.click(screen.getByRole("radio", { name: "Swipe" }));
  const divider = screen.getByRole("slider", { name: "Swipe divider" });
  expect(divider).toHaveAttribute("aria-valuenow", "50");
  expect(divider).toHaveAttribute("aria-valuetext", "50%");
  const pane = screen.getByRole("region", { name: "HEAD ↔ Your version" });
  expect(pane).toContainElement(screen.getByRole("img", { name: "HEAD" }));
  expect(pane).toContainElement(screen.getByRole("img", { name: "Your version" }));
  fireEvent.keyDown(divider, { key: "ArrowLeft" });
  expect(divider).toHaveAttribute("aria-valuenow", "49");
  fireEvent.keyDown(divider, { key: "ArrowRight", shiftKey: true });
  expect(divider).toHaveAttribute("aria-valuenow", "59");
  fireEvent.keyDown(divider, { key: "End" });
  expect(divider).toHaveAttribute("aria-valuenow", "100");
  first.unmount();

  render(<ImageDiff data={data} />);
  expect(screen.getByRole("radio", { name: "Swipe" })).toHaveAttribute("aria-checked", "true");
  expect(await screen.findByRole("slider", { name: "Swipe divider" })).toHaveAttribute("aria-valuenow", "50");
});

it("shows Swipe for the chosen pair of a three-way diff", async () => {
  const size = { width: 1, height: 1 };
  const ready: ImageFrame = { kind: "ready", image: new Image(), intrinsic: size, size };
  vi.mocked(loadImageFrames).mockResolvedValue([ready, ready, ready]);
  localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ imageMode: "swipe" }));
  const threeWay: DiffData = { ...data, middle: { type: "rev", rev: ":0" } };
  render(<ImageDiff data={threeWay} />);
  expect(await screen.findByRole("slider", { name: "Swipe divider" })).toBeInTheDocument();
  expect(screen.getAllByRole("region")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Compare revisions" })).toBeInTheDocument();
});

it("fades the after revision over the before one in Onion skin", async () => {
  const size = { width: 1, height: 1 };
  const ready: ImageFrame = { kind: "ready", image: new Image(), intrinsic: size, size };
  vi.mocked(loadImageFrames).mockResolvedValue([ready, ready]);
  render(<ImageDiff data={data} />);
  await waitFor(() => expect(screen.getByRole("radio", { name: "Onion skin" })).toBeEnabled());
  fireEvent.click(screen.getByRole("radio", { name: "Onion skin" }));
  const opacity = screen.getByRole("slider", { name: "After opacity" });
  expect(opacity).toHaveValue("50");
  const layer = screen.getByRole("img", { name: "Your version" }).parentElement!.parentElement!;
  expect(layer.style.getPropertyValue("--onion")).toBe("0.5");
  fireEvent.change(opacity, { target: { value: "80" } });
  expect(layer.style.getPropertyValue("--onion")).toBe("0.8");
  expect(screen.queryByRole("slider", { name: "Swipe divider" })).toBeNull();
});

it.each(["Swipe", "Onion skin"])("names the revision without an image in %s", async (modeName) => {
  const size = { width: 1, height: 1 };
  const ready: ImageFrame = { kind: "ready", image: new Image(), intrinsic: size, size };
  vi.mocked(loadImageFrames).mockResolvedValue([{ kind: "absent" }, ready]);
  render(<ImageDiff data={data} />);
  await waitFor(() => expect(screen.getByRole("radio", { name: modeName })).toBeEnabled());
  fireEvent.click(screen.getByRole("radio", { name: modeName }));
  const pane = screen.getByRole("region", { name: "HEAD ↔ Your version" });
  expect(pane).toHaveTextContent("HEAD: No image on this side");
  expect(pane).toContainElement(screen.getByRole("img", { name: "Your version" }));
  expect(screen.queryByRole("img", { name: "HEAD" })).toBeNull();
});

it("adds no note when both revisions have an image", async () => {
  const size = { width: 1, height: 1 };
  const ready: ImageFrame = { kind: "ready", image: new Image(), intrinsic: size, size };
  vi.mocked(loadImageFrames).mockResolvedValue([ready, ready]);
  localStorage.setItem("openidea.vcs.diffOptions", JSON.stringify({ imageMode: "swipe" }));
  render(<ImageDiff data={data} />);
  expect(await screen.findByRole("slider", { name: "Swipe divider" })).toBeInTheDocument();
  expect(screen.queryByText(/No image on this side/)).toBeNull();
});
