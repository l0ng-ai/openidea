import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";
import { lazyExtension } from "./lazyExtension";

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((view) => view.destroy());
  vi.restoreAllMocks();
});

const open = (extension: Extension) => {
  const view = new EditorView({ state: EditorState.create({ extensions: extension }) });
  views.push(view);
  return view;
};
const marked = (view: EditorView) => view.contentDOM.getAttribute("data-loaded") === "true";
const create = () => EditorView.contentAttributes.of({ "data-loaded": "true" });

it("loads once: open editors get the extension then, later ones at once", async () => {
  const load = vi.fn(() => Promise.resolve(create));
  const extension = lazyExtension(load);
  expect(load).not.toHaveBeenCalled();
  const first = open(extension());
  const second = open(extension());
  expect(marked(first)).toBe(false);
  await vi.waitFor(() => expect(marked(first) && marked(second)).toBe(true));
  expect(marked(open(extension()))).toBe(true);
  expect(load).toHaveBeenCalledOnce();
});

it("leaves an editor alone that closed while the code loaded", async () => {
  let done!: (value: () => Extension) => void;
  const view = open(lazyExtension(() => new Promise((resolve) => (done = resolve)))());
  const dispatch = vi.spyOn(view, "dispatch");
  view.destroy();
  done(create);
  await new Promise((resolve) => setTimeout(resolve));
  expect(dispatch).not.toHaveBeenCalled();
});

it("tries again with the next editor after a failure", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const load = vi.fn<() => Promise<() => Extension>>().mockRejectedValueOnce(new Error("offline"));
  load.mockResolvedValue(create);
  const extension = lazyExtension(load);
  open(extension());
  await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
  const view = open(extension());
  await vi.waitFor(() => expect(marked(view)).toBe(true));
});
