import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { useProject } from "@/platform/project";

const clipboard = vi.hoisted(() => ({ writeClipboardText: vi.fn(async (_text: string) => {}) }));
const notify = vi.hoisted(() => vi.fn());
const openExternalUrl = vi.hoisted(() => vi.fn(async () => {}));
const sanitizedSvgUrl = vi.hoisted(() => vi.fn((_source: string) => "data:image/svg+xml,clean"));
vi.mock("@/platform/clipboard", async (original) => ({
  ...(await original<typeof import("@/platform/clipboard")>()),
  writeClipboardText: clipboard.writeClipboardText,
}));
vi.mock("@/workbench/contributions", async (original) => {
  const actual = await original<typeof import("@/workbench/contributions")>();
  return { ...actual, notifications: () => ({ notify }) };
});
vi.mock("@/platform/openUrl", () => ({ openExternalUrl }));
vi.mock("./security", async (original) => {
  const actual = await original<typeof import("./security")>();
  return {
    ...actual,
    imageMimeUrl: (bundle: Record<string, unknown>) =>
      typeof bundle["image/svg+xml"] === "string" && bundle["image/svg+xml"]
        ? sanitizedSvgUrl(bundle["image/svg+xml"])
        : actual.imageMimeUrl(bundle),
  };
});

const { CellOutputs, MarkdownCell } = await import("./OutputView");
const PNG = "iVBORw0KGgo=";

describe("notebook Markdown preview", () => {
  afterEach(() => {
    useProject.setState({ settings: null });
  });

  it("leaves native interactions such as <details> alone and only claims links", () => {
    const { container } = render(
      <MarkdownCell source={"<details><summary>More</summary>body</details>"} attachments={{}} path="/p/a.ipynb" />,
    );
    const summary = container.querySelector("summary")!;
    const click = createEvent.click(summary);
    fireEvent(summary, click);
    expect(click.defaultPrevented).toBe(false);
  });

  it("opens web links with the system handler", () => {
    openExternalUrl.mockClear();
    const { container } = render(
      <MarkdownCell source="[docs](https://example.com/docs)" attachments={{}} path="/p/a.ipynb" />,
    );
    const link = container.querySelector("a[data-notebook-href]")!;
    const click = createEvent.click(link);
    fireEvent(link, click);
    expect(click.defaultPrevented).toBe(true);
    expect(openExternalUrl).toHaveBeenCalledWith("https://example.com/docs", { allowHandlers: true });
  });

  it("keeps the rendered preview across snapshots with equal attachments", () => {
    const attachments = { "a.png": { "image/png": PNG } };
    const source = "text ![a](attachment:a.png)";
    const { container, rerender } = render(
      <MarkdownCell source={source} attachments={attachments} path="/p/a.ipynb" />,
    );
    const paragraph = container.querySelector("p")!;
    rerender(<MarkdownCell source={source} attachments={structuredClone(attachments)} path="/p/a.ipynb" />);
    expect(container.querySelector("p")).toBe(paragraph);
    rerender(<MarkdownCell source={source} attachments={{ "a.png": { "image/png": "AAAA" } }} path="/p/a.ipynb" />);
    expect(container.querySelector("p")).not.toBe(paragraph);
    expect(container.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,AAAA");
  });

  it.each([
    ["Markdown destination", "![a](attachment&#58;a.png)"],
    ["reference definition", "![a][r]\n\n[r]: attachment&#58;a.png"],
    ["raw HTML", '<img src="attachment&#x3A;a.png" alt="a">'],
  ])("resolves an entity-encoded attachment in a %s", (_kind, source) => {
    const { container } = render(
      <MarkdownCell source={source} attachments={{ "a.png": { "image/png": PNG } }} path="/p/a.ipynb" />,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${PNG}`);
  });

  it.each(["__proto__", "constructor"])("resolves an attachment named %s from parsed notebook JSON", (name) => {
    const attachments = JSON.parse(`{${JSON.stringify(name)}:{"image/png":"${PNG}"}}`);
    const { container } = render(
      <MarkdownCell source={`![a](attachment:${name})`} attachments={attachments} path="/p/a.ipynb" />,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${PNG}`);
  });

  it("does not resolve inherited members as attachments", () => {
    const { container } = render(
      <MarkdownCell source="![a](attachment:constructor)" attachments={{}} path="/p/a.ipynb" />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent?.trim()).toBe("a");
  });

  it("does not rebuild when only an unreferenced attachment changes", () => {
    const source = "![a](attachment:a.png)";
    const { container, rerender } = render(
      <MarkdownCell source={source} attachments={{ "a.png": { "image/png": PNG } }} path="/p/a.ipynb" />,
    );
    const image = container.querySelector("img")!;
    rerender(
      <MarkdownCell
        source={source}
        attachments={{ "a.png": { "image/png": PNG }, "b.png": { "image/png": "AAAA" } }}
        path="/p/a.ipynb"
      />,
    );
    expect(container.querySelector("img")).toBe(image);
  });

  it("ignores attachment identity when the source references none", () => {
    const { container, rerender } = render(<MarkdownCell source="plain" attachments={{}} path="/p/a.ipynb" />);
    const paragraph = container.querySelector("p")!;
    rerender(<MarkdownCell source="plain" attachments={{}} path="/p/a.ipynb" />);
    expect(container.querySelector("p")).toBe(paragraph);
  });

  it("renders LaTeX math in Markdown cells while blocking unsafe styles", () => {
    const { container } = render(
      <MarkdownCell
        source={'Inline $x^2$ and <div style="position:fixed">hi</div>\n\n$$\n\\sum_{i=1}^n i\n$$'}
        attachments={{}}
        path="/p/a.ipynb"
      />,
    );
    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(container.querySelector(".katex-display")).not.toBeNull();
    expect(container.querySelector("div[style]")).toBeNull();
  });

  it("updates rendered paragraphs immediately when the Markdown soft line breaks setting changes", () => {
    const { container } = render(
      <MarkdownCell
        source={"first line\nsecond line\nthird line\n\nhard one  \nhard two\n\nnext paragraph"}
        attachments={{}}
        path="/p/a.ipynb"
      />,
    );
    const paragraphs = () => container.querySelectorAll("p");
    expect(paragraphs()).toHaveLength(3);
    expect(paragraphs()[0]?.querySelectorAll("br")).toHaveLength(0);
    expect(paragraphs()[1]?.querySelectorAll("br")).toHaveLength(1);

    act(() => {
      useProject.setState({
        settings: { languages: { markdown: { softLineBreaks: "break" } } } as never,
      });
    });
    expect(paragraphs()).toHaveLength(3);
    expect(paragraphs()[0]?.querySelectorAll("br")).toHaveLength(2);
    expect(paragraphs()[1]?.querySelectorAll("br")).toHaveLength(1);

    act(() => {
      useProject.setState({
        settings: { languages: { markdown: { softLineBreaks: "standard" } } } as never,
      });
    });
    expect(paragraphs()).toHaveLength(3);
    expect(paragraphs()[0]?.querySelectorAll("br")).toHaveLength(0);
    expect(paragraphs()[1]?.querySelectorAll("br")).toHaveLength(1);
  });
});

describe("notebook image outputs", () => {
  it("does not re-sanitize an unchanged SVG when a fresh snapshot arrives", () => {
    sanitizedSvgUrl.mockClear();
    const output = () => [{ output_type: "display_data", data: { "image/svg+xml": "<svg></svg>" }, metadata: {} }];
    const { rerender } = render(<CellOutputs outputs={output()} />);
    rerender(<CellOutputs outputs={output()} />);
    expect(sanitizedSvgUrl).toHaveBeenCalledTimes(1);
    rerender(<CellOutputs outputs={[{ output_type: "display_data", data: { "image/svg+xml": "<svg><g/></svg>" } }]} />);
    expect(sanitizedSvgUrl).toHaveBeenCalledTimes(2);
  });
});

describe("notebook copy cell outputs", () => {
  afterEach(() => {
    cleanup();
    clipboard.writeClipboardText.mockReset().mockResolvedValue(undefined);
    notify.mockReset();
    vi.useRealTimers();
  });

  it("copies stream, display_data, execute_result, and error outputs separately", async () => {
    render(
      <CellOutputs
        outputs={[
          { output_type: "stream", name: "stdout", text: "hello stdout\n" },
          { output_type: "display_data", data: { "text/plain": "display text" } },
          { output_type: "execute_result", data: { "text/plain": "result 42", "text/html": "<b>42</b>" } },
          { output_type: "stream", name: "stderr", text: "stderr warning\n" },
          {
            output_type: "error",
            ename: "ValueError",
            evalue: "bad",
            traceback: ["\x1b[31mTraceback...\x1b[0m", "ValueError: bad"],
          },
        ]}
      />,
    );

    const normalButtons = screen.getAllByRole("button", { name: "Copy Output" });
    const errorButtons = screen.getAllByRole("button", { name: "Copy Error Output" });
    expect(normalButtons).toHaveLength(3);
    expect(errorButtons).toHaveLength(2);

    await act(async () => fireEvent.click(normalButtons[0]!));
    await act(async () => fireEvent.click(normalButtons[1]!));
    await act(async () => fireEvent.click(normalButtons[2]!));
    await act(async () => fireEvent.click(errorButtons[0]!));
    await act(async () => fireEvent.click(errorButtons[1]!));

    expect(clipboard.writeClipboardText.mock.calls.map(([t]) => t)).toEqual([
      "hello stdout\n",
      "display text",
      "result 42",
      "stderr warning\n",
      "Traceback...\nValueError: bad",
    ]);
  });

  it("copies the full error traceback even when the preview is truncated at 200,000 characters", async () => {
    const longTrace = `${"x".repeat(200_050)}\nValueError: tail`;
    render(<CellOutputs outputs={[{ output_type: "error", traceback: [longTrace] }]} />);

    expect(screen.getByText("Output preview truncated; full output is retained in the notebook.")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy Error Output" })));
    expect(clipboard.writeClipboardText).toHaveBeenCalledExactlyOnceWith(longTrace);
  });

  it("shows Copied feedback temporarily and resets when output changes", async () => {
    vi.useFakeTimers();
    const { rerender } = render(<CellOutputs outputs={[{ output_type: "stream", name: "stdout", text: "first" }]} />);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy Output" })));
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByRole("button", { name: "Copy Output" })).toBeInTheDocument();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy Output" })));
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

    rerender(<CellOutputs outputs={[{ output_type: "stream", name: "stdout", text: "second" }]} />);
    expect(screen.getByRole("button", { name: "Copy Output" })).toBeInTheDocument();
  });

  it("notifies on clipboard failure without claiming Copied and allows retry", async () => {
    clipboard.writeClipboardText.mockRejectedValueOnce(new Error("denied"));
    render(<CellOutputs outputs={[{ output_type: "stream", name: "stdout", text: "ok" }]} />);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy Output" })));
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", title: "Cannot copy the output" }));
    expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy Output" })));
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("does not render copy buttons for image-only or unsupported outputs", () => {
    render(
      <CellOutputs
        outputs={[
          { output_type: "display_data", data: { "image/png": PNG } },
          { output_type: "unknown_kind", data: {} },
        ]}
      />,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
