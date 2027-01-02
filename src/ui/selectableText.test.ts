import { afterEach, describe, expect, it, vi } from "vitest";
import { registerUrlHandler } from "@/platform/openUrl";
import { usePlatform } from "@/platform/platformInfo";
import { copyMenuFor, copySelectionOnKeyDown, copyText, selectableText, textFieldMenuFor } from "./selectableText";

function mount(html: string) {
  document.body.innerHTML = html;
  return document.body;
}

function select(node: Node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("selectableText", () => {
  it("is a real class name", () => {
    expect(selectableText).toBeTruthy();
  });
});

describe("copyMenuFor", () => {
  it("offers Copy of the selection in a selectable pane (issue #36: Markdown preview)", () => {
    mount(`<div class="${selectableText}" role="document"><p id="p">Hello <b id="b">world</b></p></div>`);
    select(document.getElementById("p")!);
    const items = copyMenuFor(document.getElementById("b"));
    expect(items).toHaveLength(1);
    expect(items![0]).toMatchObject({ label: "Copy", disabled: false });
  });

  it.each([
    ["link", "none"],
    ["nested", "link"],
    ["text", "elsewhere"],
  ])("offers Copy Link Address on a %s target with %s selected", async (target, selection) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const url = "https://example.com/pull/42?tab=files#diff";
    mount(
      `<div class="${selectableText}"><a id="link" href="${url}"><strong id="nested">Review changes</strong></a><p id="elsewhere">Other text</p></div>`,
    );
    if (selection !== "none") select(document.getElementById(selection)!);
    const node = target === "text" ? document.getElementById("nested")!.firstChild : document.getElementById(target);
    const items = copyMenuFor(node)!;
    expect(items.map((i) => ("label" in i ? i.label : null))).toEqual(["Copy", "Copy Link Address", "Open in Browser"]);
    const link = items[1]!;
    if ("run" in link) link.run?.();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith(url);
  });

  it("opens Open in Browser directly in the browser, bypassing registered plugin URL handlers", async () => {
    const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
    const handler = vi.fn(async () => true);
    const off = registerUrlHandler({ id: "slack", hosts: ["acme.slack.com"], open: handler });
    try {
      const url = "https://acme.slack.com/archives/C01/p1";
      mount(`<div class="${selectableText}"><a id="link" href="${url}">Thread</a></div>`);
      const items = copyMenuFor(document.getElementById("link"))!;
      const openInBrowser = items.find((i) => "label" in i && i.label === "Open in Browser")!;
      if ("run" in openInBrowser) openInBrowser.run?.();
      await Promise.resolve();
      expect(handler).not.toHaveBeenCalled();
      expect(windowOpen).toHaveBeenCalledWith(url, "_blank", "noopener");
    } finally {
      off();
    }
  });

  it("keeps Copy on a link copying the selected text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mount(`<div class="${selectableText}"><a id="link" href="https://example.com">Review changes</a></div>`);
    select(document.getElementById("link")!);
    const copy = copyMenuFor(document.getElementById("link"))![0]!;
    if ("run" in copy) copy.run?.();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith("Review changes");
  });

  it("offers no Copy Link Address on an anchor without a destination or with an in-page one", () => {
    mount(`<div class="${selectableText}"><a id="anchor">Section</a><a id="local" href="#top">Top</a></div>`);
    for (const id of ["anchor", "local"]) expect(copyMenuFor(document.getElementById(id))).toHaveLength(1);
  });

  it("offers a disabled Copy in a selectable pane with nothing selected", () => {
    mount(`<div class="${selectableText}"><p id="p">Hello</p></div>`);
    expect(copyMenuFor(document.getElementById("p"))![0]).toMatchObject({ label: "Copy", disabled: true });
  });

  it("resolves text-node targets", () => {
    mount(`<div class="${selectableText}"><p id="p">Hello</p></div>`);
    expect(copyMenuFor(document.getElementById("p")!.firstChild)).not.toBeNull();
  });

  it("offers Copy on a selection in any pane that opted in with its own CSS", () => {
    mount(`<pre id="console">line 1</pre>`);
    select(document.getElementById("console")!);
    expect(copyMenuFor(document.getElementById("console"))![0]).toMatchObject({ disabled: false });
  });

  it("stays out of chrome without a selection", () => {
    mount(`<button id="b">Run</button><div id="row">tree row</div>`);
    expect(copyMenuFor(document.getElementById("b"))).toBeNull();
    expect(copyMenuFor(document.getElementById("row"))).toBeNull();
  });

  it("ignores a selection elsewhere when right-clicking chrome", () => {
    mount(`<div class="${selectableText}"><p id="p">Hello</p></div><div id="row">tree row</div>`);
    select(document.getElementById("p")!);
    expect(copyMenuFor(document.getElementById("row"))).toBeNull();
  });

  it.each(["<input id='t'>", "<textarea id='t'></textarea>", "<div id='t' contenteditable='true'>x</div>"])(
    "leaves editable targets alone: %s",
    (html) => {
      mount(`<div class="${selectableText}">${html}</div>`);
      expect(copyMenuFor(document.getElementById("t"))).toBeNull();
    },
  );

  it("copies the text captured when the menu opened", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mount(`<div class="${selectableText}"><p id="p">Hello</p></div>`);
    select(document.getElementById("p")!);
    const items = copyMenuFor(document.getElementById("p"))!;
    window.getSelection()!.removeAllRanges();
    (items[0] as { run: () => void }).run();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith("Hello");
  });

  it("falls back to execCommand for a live selection when the clipboard API is missing", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    mount(`<div class="${selectableText}"><p id="p">hello</p></div>`);
    select(document.getElementById("p")!);
    const exec = vi.fn().mockReturnValue(true);
    document.execCommand = exec;
    try {
      await copyText("x");
      expect(exec).toHaveBeenCalledWith("copy");
    } finally {
      Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("does not call execCommand without a live selection", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const exec = vi.fn().mockReturnValue(true);
    document.execCommand = exec;
    try {
      await expect(copyText("x")).rejects.toThrow("Clipboard is unavailable");
      expect(exec).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(document, "execCommand");
    }
  });
});

describe("copyMenuFor in a detached tool window", () => {
  it("offers Copy of the selection in the target's own document", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const doc = frame.contentDocument!;
    const pane = doc.body.appendChild(doc.createElement("pre"));
    pane.textContent = "detached output";
    doc.getSelection()!.selectAllChildren(pane);
    expect(copyMenuFor(pane.firstChild)![0]).toMatchObject({ label: "Copy", disabled: false });
  });
});

describe("copySelectionOnKeyDown", () => {
  it("falls back to copying in the pane's own document when the clipboard API refuses", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    const main = mount(`<p id="main">main output</p>`).querySelector("#main")!;
    window.getSelection()!.selectAllChildren(main);
    const frame = document.body.appendChild(document.createElement("iframe"));
    const doc = frame.contentDocument!;
    const pane = doc.body.appendChild(doc.createElement("pre"));
    pane.textContent = "child output";
    doc.getSelection()!.selectAllChildren(pane);
    const mainCopy = vi.fn().mockReturnValue(true);
    const childCopy = vi.fn().mockReturnValue(true);
    document.execCommand = mainCopy;
    doc.execCommand = childCopy;
    copySelectionOnKeyDown({
      key: "c",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      nativeEvent: { isComposing: false } as KeyboardEvent,
      target: pane,
      currentTarget: pane,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    await vi.waitFor(() => expect(childCopy).toHaveBeenCalledWith("copy"));
    expect(mainCopy).not.toHaveBeenCalled();
  });

  it("copies the selection of the pane's own document, as in a detached tool window", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    // A detached tool window shows its panel in a document of its own, with a selection of its own.
    const frame = document.body.appendChild(document.createElement("iframe"));
    const doc = frame.contentDocument!;
    const pane = doc.body.appendChild(doc.createElement("pre"));
    pane.textContent = "detached output";
    doc.getSelection()!.selectAllChildren(pane);
    const copied = copySelectionOnKeyDown({
      key: "c",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      nativeEvent: { isComposing: false } as KeyboardEvent,
      target: pane,
      currentTarget: pane,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    expect(copied).toBe(true);
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith("detached output");
  });
});

describe("textFieldMenuFor shortcuts", () => {
  const initialOs = usePlatform.getState().os;
  afterEach(() => usePlatform.setState({ os: initialOs }));
  const shortcuts = () => {
    const input = document.createElement("input");
    document.body.append(input);
    const items = textFieldMenuFor(input) ?? [];
    input.remove();
    return items.flatMap((item) => ("shortcut" in item && item.shortcut ? [item.shortcut] : []));
  };

  it("labels Cut, Copy, Paste and Select All with Ctrl outside macOS", () => {
    usePlatform.setState({ os: "windows" });
    expect(shortcuts()).toEqual(["Ctrl+X", "Ctrl+C", "Ctrl+V", "Ctrl+A"]);
  });

  it("labels them with ⌘ on macOS", () => {
    usePlatform.setState({ os: "macos" });
    expect(shortcuts()).toEqual(["⌘X", "⌘C", "⌘V", "⌘A"]);
  });
});

describe("textFieldMenuFor on a link in editable text", () => {
  const labels = (html: string, target: string) =>
    (textFieldMenuFor(mount(html).querySelector(target)) ?? []).flatMap((i) => ("label" in i ? [i.label] : []));
  const text = (href: string) => `<div contenteditable="true"><a href="${href}"><code>x</code></a></div>`;
  const edit = ["Cut", "Copy", "Paste"];

  it("offers the link's items next to the edit items", () => {
    expect(labels(text("https://example.org/"), "code")).toEqual([
      ...edit,
      "Copy Link Address",
      "Open in Browser",
      "Select All",
    ]);
    expect(labels(text("docs/setup.md"), "code")).toEqual([...edit, "Copy Link Address", "Select All"]);
    expect(labels(text("#top"), "code")).toEqual([...edit, "Select All"]);
  });

  it("leaves a text field inside a link to its own text", () => {
    expect(labels(`<a href="https://example.org/"><input></a>`, "input")).toEqual([...edit, "Select All"]);
  });
});
