import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { setLocale } from "@/platform/i18n";
import { provideEditorService } from "@/workbench/contributions";

const { snapshotCompletion, javaDebugAdapter } = vi.hoisted(() => ({
  snapshotCompletion: vi.fn(),
  javaDebugAdapter: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, lspSnapshotCompletion: snapshotCompletion, javaDebugAdapter } };
});
vi.mock("@/editor/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/api")>()),
  attachDocument: async (file: string) => ({
    text: () => `${file}\nfor x in xs:\n    print(x)\n`,
    release: () => {},
  }),
}));
import { InputDialogsHost } from "@/workbench/inputDialogs";
import { ContextMenuHost } from "@/ui";
import {
  addBreakpoint,
  breakpointsOf,
  loadBreakpoints,
  setAllBreakpoints,
  updateBreakpoint,
  useBreakpoints,
} from "../breakpoints/store";
import {
  addMethodBreakpoint,
  loadSpecialBreakpoints,
  removeAllSpecial,
  useSpecialBreakpoints,
} from "../breakpoints/special";
import { loadExceptionBreakpoints, mergeKnown, useExceptionBreakpoints } from "../breakpoints/exceptions";
import {
  addExceptionClass,
  loadExceptionClasses,
  removeAllExceptionClasses,
  useExceptionClasses,
} from "../breakpoints/exceptionClasses";
import { DebuggerOverlays } from "../ui/Overlays";
import { openBreakpointPopover, useOverlays } from "../ui/popoverStore";

const openFile = vi.fn(async () => undefined);
provideEditorService({ openFile } as never);

const path = "/p/main.py";

describe("the Breakpoints dialog", () => {
  beforeEach(() => {
    openFile.mockClear();
    useBreakpoints.setState({ byFile: {}, lost: {}, status: {}, muted: false });
    const first = addBreakpoint(path, 2, { condition: "value == 2" });
    addBreakpoint(path, 6);
    useOverlays.setState({ breakpoints: { id: first.id } } as never);
  });
  afterEach(() => {
    cleanup();
    act(() => useOverlays.setState({ breakpoints: null } as never));
  });

  const dialog = () => screen.getByRole("dialog", { name: "Breakpoints" });
  const row = (location: string) =>
    within(within(dialog()).getByRole("listbox", { name: "All breakpoints" })).getByRole("option", {
      name: (name) => name.includes(`Enable breakpoint at ${location}`),
    });
  const condition = () => within(dialog()).getByLabelText("Condition") as HTMLInputElement;
  /** A row's mouse click as the list sees it: mousedown selects, click (with its count) activates. */
  const clickRow = (name: string, detail: number) => {
    fireEvent.mouseDown(row(name), { button: 0 });
    fireEvent.click(row(name), { detail });
  };
  const breakpointAt = (line: number) => useBreakpoints.getState().byFile[path]!.find((b) => b.line === line)!;

  it("selects a breakpoint on click and goes to its source on double-click", () => {
    render(<DebuggerOverlays />);
    clickRow("main.py:7", 1);
    expect(openFile).not.toHaveBeenCalled();
    expect(row("main.py:7").getAttribute("aria-selected")).toBe("true");
    expect(condition().value).toBe("");
    clickRow("main.py:3", 2);
    expect(openFile).toHaveBeenCalledWith(path, { selection: { line: 2, col: 0 } });
  });

  it("disables a breakpoint until another one is hit", () => {
    const cart = "/p/cart.py";
    addBreakpoint(cart, 1, { description: "checkout" });
    addBreakpoint(cart, 4, { suspend: false, logHit: true });
    // Waits for the shown one: choosing it would leave both off for good.
    addBreakpoint(cart, 8, { dependsOn: breakpointAt(2).id });
    render(<DebuggerOverlays />);
    const choice = () => within(dialog()).getByRole("button", { name: /^Disable until hitting/ });
    expect(within(dialog()).queryByRole("radiogroup", { name: "After hit:" })).toBeNull();
    expect(row("cart.py:9")).toHaveTextContent("waits");
    expect(row("main.py:3")).not.toHaveTextContent("waits");

    fireEvent.click(choice());
    const options = screen.getAllByRole("option").filter((o) => !dialog().contains(o));
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("None"),
      expect.stringContaining("main.py:7"),
      expect.stringMatching(/cart\.py:2.*checkout/),
    ]);
    fireEvent.click(options[2]!);
    expect(choice()).toHaveTextContent("cart.py:2");
    expect(row("main.py:3")).toHaveTextContent("waits");
    const afterHit = within(dialog()).getByRole("radiogroup", { name: "After hit:" });
    expect(within(afterHit).getByRole("radio", { name: "Disable again" })).toBeChecked();
    fireEvent.click(within(afterHit).getByRole("radio", { name: "Leave enabled" }));
    const master = breakpointsOf(cart)[0]!;
    expect(breakpointAt(2)).toMatchObject({ dependsOn: master.id, leaveEnabled: true });
    act(() => updateBreakpoint(path, breakpointAt(2).id, { leaveEnabled: undefined, suspend: false }));
    expect(within(afterHit).getByRole("radio", { name: "Leave enabled" })).toBeChecked();
    expect(within(afterHit).getByRole("radio", { name: "Disable again" })).toBeDisabled();

    expect(dialog()).not.toHaveTextContent("doesn't report hits");
    act(() => setAllBreakpoints(cart, [{ ...master, suspend: false }]));
    expect(dialog()).toHaveTextContent("doesn't report hits");
    act(() => setAllBreakpoints(cart, []));
    expect(choice()).toHaveTextContent("None");
    expect(row("main.py:3")).not.toHaveTextContent("waits");
  });

  it("greys out a breakpoint whose line is gone and opens its file without moving the caret", () => {
    act(() =>
      useBreakpoints.setState((s) => ({
        byFile: { [path]: [s.byFile[path]![0]!] },
        lost: { [path]: [{ ...s.byFile[path]![1]!, lost: true }] },
      })),
    );
    render(<DebuggerOverlays />);
    expect(row("main.py:7")).toHaveTextContent("unavailable");
    expect(row("main.py:3")).not.toHaveTextContent("unavailable");
    clickRow("main.py:7", 2);
    expect(openFile).toHaveBeenCalledWith(path, {});
  });

  it("keeps the properties popover and what is typed there when the breakpoint's line goes away", () => {
    const [first, second] = breakpointsOf(path);
    useOverlays.setState({ breakpoints: null });
    openBreakpointPopover(path, second!.id, { x: 0, y: 0 });
    render(<DebuggerOverlays />);
    fireEvent.change(screen.getByLabelText("Condition"), { target: { value: "n == 77" } });
    act(() => setAllBreakpoints(path, [first!, { ...second!, lost: true }]));
    expect(screen.getByLabelText("Condition")).toHaveValue("n == 77");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(useBreakpoints.getState().lost[path]).toMatchObject([{ id: second!.id, condition: "n == 77" }]);
  });

  it("drops the completion asked for on a line that is gone when it arrives", async () => {
    vi.useFakeTimers();
    let answer = (_: unknown) => {};
    snapshotCompletion.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    try {
      render(<DebuggerOverlays />);
      fireEvent.change(condition(), { target: { value: "x", selectionStart: 1, selectionEnd: 1 } });
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(snapshotCompletion).toHaveBeenCalled();
      const [first, second] = breakpointsOf(path);
      act(() => setAllBreakpoints(path, [{ ...first!, lost: true }, second!]));
      const item = { labelDetail: null, labelDescription: null, detail: null, kind: "variable", isSnippet: false };
      answer({ status: "ok", data: [{ ...item, label: "xs", insertText: "xs", sortText: "1" }] });
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(screen.queryByText("xs")).toBeNull();
    } finally {
      vi.useRealTimers();
      snapshotCompletion.mockReset();
    }
  });

  it("completes the condition from the language server at the breakpoint's line, without a debug session", async () => {
    vi.useFakeTimers();
    snapshotCompletion.mockResolvedValue({
      status: "ok",
      data: [
        {
          label: "xs",
          labelDetail: null,
          labelDescription: null,
          detail: "list",
          kind: "variable",
          sortText: "1",
          insertText: "xs",
          isSnippet: false,
        },
        {
          label: "x",
          labelDetail: null,
          labelDescription: null,
          detail: "int",
          kind: "variable",
          sortText: "0",
          insertText: "x",
          isSnippet: false,
        },
      ],
    });
    try {
      render(<DebuggerOverlays />);
      fireEvent.change(condition(), { target: { value: "x", selectionStart: 1, selectionEnd: 1 } });
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(snapshotCompletion).toHaveBeenCalledWith(
        path,
        `${path}\nfor x in xs:\n    x\n    print(x)\n`,
        { line: 2, col: 5 },
        expect.anything(),
      );
      const popup = screen.getByRole("listbox", { name: "Completions" });
      expect(
        within(popup)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["xint", "xslist"]);
      fireEvent.keyDown(condition(), { key: "ArrowDown" });
      fireEvent.keyDown(condition(), { key: "Enter" });
      expect(condition().value).toBe("xs");
      expect(screen.queryByRole("listbox", { name: "Completions" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves the condition being typed when the dialog closes or another breakpoint is shown", () => {
    render(<DebuggerOverlays />);
    fireEvent.change(condition(), { target: { value: "value == 1" } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Done" }));
    expect(breakpointAt(2).condition).toBe("value == 1");

    act(() => useOverlays.setState({ breakpoints: { id: breakpointAt(2).id } } as never));
    fireEvent.change(condition(), { target: { value: "value == 3" } });
    clickRow("main.py:7", 1);
    expect(breakpointAt(2).condition).toBe("value == 3");
  });

  describe("Edit Description", () => {
    const list = () => within(dialog()).getByRole("listbox", { name: "All breakpoints" });
    const field = () => screen.getByRole("textbox", { name: "Description:" }) as HTMLInputElement;
    const submit = async (text: string) => {
      fireEvent.change(field(), { target: { value: text } });
      await act(async () => {
        fireEvent.submit(field().closest("form")!);
      });
    };
    const open = () =>
      render(
        <>
          <DebuggerOverlays />
          <InputDialogsHost />
          <ContextMenuHost />
        </>,
      );

    it("describes the selected breakpoint on F2, keeps it across restarts and removes it when emptied", async () => {
      loadBreakpoints("/described");
      const bp = addBreakpoint(path, 2, { condition: "value == 2" });
      try {
        act(() => useOverlays.setState({ breakpoints: { id: bp.id } } as never));
        open();
        expect(row("main.py:3").textContent).toContain("p/main.py");
        fireEvent.keyDown(list(), { key: "F2" });
        await submit("  the second order ");
        expect(row("main.py:3").textContent).toContain("the second order");
        expect(row("main.py:3").textContent).not.toContain("p/main.py");
        // Once in the row and once, unshortened, with the breakpoint's options.
        expect(within(dialog()).getAllByText("the second order")).toHaveLength(2);
        act(() => loadBreakpoints("/described"));
        expect(breakpointAt(2)).toMatchObject({ description: "the second order", condition: "value == 2" });

        fireEvent.keyDown(list(), { key: "F2" });
        expect(field().value).toBe("the second order");
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        });
        expect(breakpointAt(2).description).toBe("the second order");
        fireEvent.keyDown(list(), { key: "F2" });
        await submit("");
        expect(breakpointAt(2).description).toBeUndefined();
        expect(row("main.py:3").textContent).toContain("p/main.py");
      } finally {
        localStorage.removeItem("openidea.debugger.breakpoints:/described");
        loadBreakpoints(null);
      }
    });

    it("selects the right-clicked breakpoint, saving the fields of the one shown before", async () => {
      open();
      fireEvent.change(condition(), { target: { value: "value == 4" } });
      fireEvent.contextMenu(row("main.py:7"));
      expect(breakpointAt(2).condition).toBe("value == 4");
      expect(row("main.py:7").getAttribute("aria-selected")).toBe("true");
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: /Edit Description/ }));
      });
      await submit("on the last line");
      expect(breakpointAt(6).description).toBe("on the last line");
      expect(breakpointAt(2).description).toBeUndefined();
    });

    it("describes method and exception class breakpoints, but not Any exception", async () => {
      loadSpecialBreakpoints("/described");
      loadExceptionClasses("/described");
      addMethodBreakpoint("a.A#run", { path: "/p/A.java", line: 4 });
      addExceptionClass("a.Boom");
      try {
        open();
        const describeRow = async (name: RegExp, text: string) => {
          fireEvent.mouseDown(within(list()).getByRole("option", { name }), { button: 0 });
          fireEvent.keyDown(list(), { key: "F2" });
          await submit(text);
        };
        await describeRow(/a\.A#run/, "entry point");
        await describeRow(/a\.Boom/, "only from the importer");
        act(() => {
          loadSpecialBreakpoints("/described");
          loadExceptionClasses("/described");
        });
        expect(useSpecialBreakpoints.getState().methods[0]!.description).toBe("entry point");
        expect(useExceptionClasses.getState().list[0]!.description).toBe("only from the importer");
        expect(within(list()).getByRole("option", { name: /a\.A#run/ }).textContent).toContain("entry point");

        fireEvent.mouseDown(within(list()).getByRole("option", { name: /Any exception/ }), { button: 0 });
        fireEvent.keyDown(list(), { key: "F2" });
        fireEvent.contextMenu(within(list()).getByRole("option", { name: /Any exception/ }));
        expect(screen.queryByRole("textbox", { name: "Description:" })).toBeNull();
        expect(screen.queryByRole("menuitem", { name: /Edit Description/ })).toBeNull();
      } finally {
        removeAllSpecial();
        removeAllExceptionClasses();
      }
    });
  });

  describe("Move to Group", () => {
    const list = () => within(dialog()).getByRole("listbox", { name: "All breakpoints" });
    const option = (name: RegExp) => within(list()).getByRole("option", { name });
    const groupBox = (name: string) =>
      within(list()).getByRole<HTMLInputElement>("checkbox", { name: `Enable group ${name}` });
    const texts = () =>
      [...list().querySelectorAll('[role="option"], [role="presentation"]')].map((el) => el.textContent);
    const pick = async (target: HTMLElement, item: string) => {
      fireEvent.contextMenu(target);
      fireEvent.click(screen.getByRole("menuitem", { name: /Move to Group/ }));
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: item }));
      });
    };
    const newGroup = async (target: HTMLElement, name: string) => {
      await pick(target, "New Group…");
      const field = screen.getByRole("textbox", { name: "Group name:" });
      fireEvent.change(field, { target: { value: name } });
      await act(async () => {
        fireEvent.submit(field.closest("form")!);
      });
    };

    beforeEach(() => {
      act(() => {
        loadBreakpoints("/grouped");
        loadSpecialBreakpoints("/grouped");
        loadExceptionClasses("/grouped");
      });
      const first = addBreakpoint(path, 2, { condition: "value == 2" });
      addBreakpoint(path, 6);
      addMethodBreakpoint("a.A#run");
      addExceptionClass("a.Boom");
      act(() => useOverlays.setState({ breakpoints: { id: first.id } } as never));
      render(
        <>
          <DebuggerOverlays />
          <InputDialogsHost />
          <ContextMenuHost />
        </>,
      );
    });
    afterEach(() => {
      cleanup();
      for (const kind of ["breakpoints", "specialBreakpoints", "exceptionClasses"])
        localStorage.removeItem(`openidea.debugger.${kind}:/grouped`);
      loadBreakpoints(null);
      loadSpecialBreakpoints(null);
      loadExceptionClasses(null);
    });

    it("collects breakpoints of every kind in a group that survives a restart", async () => {
      await newGroup(row("main.py:3"), " checkout ");
      expect(row("main.py:3").getAttribute("aria-selected")).toBe("true");
      await pick(option(/a\.A#run/), "checkout");
      await pick(option(/a\.Boom/), "checkout");
      const grouped = ["checkout", "main.py:3p/main.pyif", "a.A#run", "a.Boom", "Line Breakpoints"];
      expect(texts().slice(0, 5)).toEqual(grouped);
      // No section is left without rows.
      expect(texts()).not.toContain("Method Breakpoints");
      act(() => {
        loadBreakpoints("/grouped");
        loadSpecialBreakpoints("/grouped");
        loadExceptionClasses("/grouped");
      });
      expect(texts().slice(0, 5)).toEqual(grouped);
    });

    it("turns the whole group on and off, and leaves the others alone", async () => {
      await newGroup(row("main.py:3"), "checkout");
      await pick(option(/a\.A#run/), "checkout");
      const enabled = () => [
        breakpointAt(2).enabled,
        useSpecialBreakpoints.getState().methods[0]!.enabled,
        breakpointAt(6).enabled,
      ];
      expect(groupBox("checkout")).toBeChecked();
      fireEvent.click(groupBox("checkout"));
      expect(enabled()).toEqual([false, false, true]);
      expect(groupBox("checkout")).not.toBeChecked();
      fireEvent.click(within(row("main.py:3")).getByRole("checkbox"));
      fireEvent.click(within(option(/a\.A#run/)).getByRole("checkbox"));
      fireEvent.click(within(row("main.py:3")).getByRole("checkbox"));
      expect(groupBox("checkout")).toBePartiallyChecked();
      const { methods } = useSpecialBreakpoints.getState();
      fireEvent.click(groupBox("checkout"));
      expect(enabled()).toEqual([true, true, true]);
      // The method breakpoint was on: it isn't sent to the debugger again.
      expect(useSpecialBreakpoints.getState().methods).toBe(methods);
    });

    it("moves a breakpoint to another group and out of it; an empty group is gone", async () => {
      await newGroup(row("main.py:3"), "No Group");
      await newGroup(row("main.py:7"), "billing");
      expect(texts().slice(0, 4)).toEqual(["billing", "main.py:7p/main.py", "No Group", "main.py:3p/main.pyif"]);
      await pick(row("main.py:3"), "billing");
      expect(breakpointAt(2).group).toBe("billing");
      expect(texts()).not.toContain("No Group");
      await pick(row("main.py:3"), "No Group");
      expect(breakpointAt(2).group).toBeUndefined();
      expect(breakpointAt(2).condition).toBe("value == 2");
    });

    it("moves all of a group from its own row", async () => {
      await newGroup(row("main.py:3"), "checkout");
      await pick(row("main.py:7"), "checkout");
      await newGroup(option(/checkout/), "orders");
      expect([breakpointAt(2).group, breakpointAt(6).group]).toEqual(["orders", "orders"]);
      expect(option(/orders/).getAttribute("aria-selected")).toBe("true");
      expect(within(dialog()).queryByLabelText("Condition")).toBeNull();
      await pick(option(/orders/), "No Group");
      expect([breakpointAt(2).group, breakpointAt(6).group]).toEqual([undefined, undefined]);
      expect(row("main.py:3").getAttribute("aria-selected")).toBe("true");
    });

    it("changes nothing when the name is cancelled", async () => {
      await pick(row("main.py:3"), "New Group…");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      });
      expect(breakpointAt(2).group).toBeUndefined();
    });
  });

  it("offers Suspend: All / Thread where java-analyzer debugs the file, like IDEA", async () => {
    javaDebugAdapter.mockResolvedValue({ status: "ok", data: "java-analyzer" });
    const java = "/p/Main.java";
    const bp = addBreakpoint(java, 3);
    act(() => useOverlays.setState({ breakpoints: { id: bp.id } } as never));
    render(<DebuggerOverlays />);
    const policy = await within(dialog()).findByRole("radiogroup", { name: "Suspend policy" });
    const radio = (name: string) => within(policy).getByRole("radio", { name }) as HTMLInputElement;
    expect([radio("All").checked, radio("Thread").checked]).toEqual([true, false]);
    fireEvent.click(radio("Thread"));
    const stored = () => useBreakpoints.getState().byFile[java]![0]!;
    expect(stored().suspendPolicy).toBe("thread");
    fireEvent.click(within(dialog()).getByRole("checkbox", { name: "Suspend" }));
    expect(radio("Thread").disabled).toBe(true);
    fireEvent.click(within(dialog()).getByRole("checkbox", { name: "Suspend" }));
    fireEvent.click(radio("All"));
    expect(stored().suspendPolicy).toBeUndefined();
  });

  it("leaves the choice out where the debugger cannot honour it per breakpoint", async () => {
    javaDebugAdapter.mockResolvedValue({ status: "ok", data: "java-debug" });
    const bp = addBreakpoint("/p/Other.java", 3);
    act(() => useOverlays.setState({ breakpoints: { id: bp.id } } as never));
    render(<DebuggerOverlays />);
    await act(async () => {});
    expect(javaDebugAdapter).toHaveBeenCalledWith("/p/Other.java");
    expect(within(dialog()).queryByRole("radiogroup", { name: "Suspend policy" })).toBeNull();
    clickRow("main.py:3", 1);
    await act(async () => {});
    expect(within(dialog()).queryByRole("radiogroup", { name: "Suspend policy" })).toBeNull();
  });

  it("offers PHP exception filters before the first session and remembers choices per project", async () => {
    const initial = useExceptionBreakpoints.getState();
    loadExceptionBreakpoints("/inventory");
    render(<DebuggerOverlays />);
    const group = within(screen.getByRole("group", { name: "php-debug exception filters" }));
    const en = ["Notices", "Warnings", "Errors", "Deprecations", "Exceptions", "Everything"];
    const zh = ["提示", "警告", "错误", "弃用提示", "异常", "全部"];
    const expectFilters = (names: string[], everything: boolean) => {
      const boxes = group.getAllByRole<HTMLInputElement>("checkbox");
      expect(boxes.map((box) => box.labels?.[0]?.textContent)).toEqual(names);
      expect(boxes.map((box) => box.checked)).toEqual([false, false, false, false, false, everything]);
    };
    expectFilters(en, false);
    fireEvent.click(group.getByRole("checkbox", { name: "Everything" }));
    expect(useExceptionBreakpoints.getState().choices).toEqual({ "php-debug:*": true });
    act(() => loadExceptionBreakpoints("/orders"));
    expectFilters(en, false);
    act(() => loadExceptionBreakpoints("/inventory"));
    try {
      await act(async () => {
        await setLocale("zh");
      });
      expectFilters(zh, true);
      const filters = ["Notice", "Warning", "Error", "Deprecated", "Exception", "*"].map((filter, i) => ({
        filter,
        label: en[i]!,
        default: false,
        supportsCondition: false,
        description: null,
      }));
      act(() => useExceptionBreakpoints.setState({ known: mergeKnown({}, [{ adapter: "php-debug", filters }]) }));
      expectFilters(zh, true);
      await act(async () => {
        await setLocale("en");
      });
      expectFilters(en, true);
    } finally {
      await act(async () => {
        useExceptionBreakpoints.setState(initial);
        await setLocale("en");
      });
      localStorage.removeItem("openidea.debugger.exceptions:/inventory");
    }
  });

  it("shows every adapter's exception filters in the UI language, and a label it doesn't know as written", async () => {
    const initial = useExceptionBreakpoints.getState();
    const filter = (id: string, label: string) => ({
      filter: id,
      label,
      default: false,
      supportsCondition: false,
      description: null,
    });
    const java = [filter("caught", "Caught Exceptions"), filter("uncaught", "Uncaught Exceptions")];
    const known = mergeKnown(initial.known, [
      { adapter: "java-analyzer", filters: java },
      { adapter: "rdbg", filters: [filter("any", "rescue any exception")] },
    ]);
    useExceptionBreakpoints.setState({ root: "/p", choices: {}, conditions: {}, known });
    render(<DebuggerOverlays />);
    const list = (name: string) => screen.getByRole("group", { name: `${name} exception filters` });
    const labels = (adapter: string) =>
      within(list(adapter))
        .getAllByRole("checkbox")
        .map((box) => box.closest("label")!.textContent);
    const english = Object.fromEntries(Object.entries(known).map(([adapter, f]) => [adapter, f.map((x) => x.label)]));
    const shown = Object.keys(known).filter((adapter) => adapter !== "java-debug");
    const expectEnglish = () => shown.forEach((adapter) => expect(labels(adapter)).toEqual(english[adapter]));
    expectEnglish();
    try {
      await act(async () => {
        await setLocale("zh-TW");
      });
      expect(labels("java-analyzer")).toEqual(["已捕獲的例外", "未捕獲的例外"]);
      expect(labels("rdbg")).toEqual(["rescue any exception"]);
      expect(screen.getByLabelText("例外型別: 所有例外")).toBeTruthy();
      for (const adapter of shown.filter((a) => a !== "rdbg"))
        labels(adapter).forEach((label, i) => expect(label, adapter).not.toBe(english[adapter]![i]));
      fireEvent.click(within(list("java-analyzer")).getAllByRole("checkbox")[0]!);
      expect(useExceptionBreakpoints.getState().choices).toEqual({ "java-analyzer:caught": true });
      expect(useExceptionBreakpoints.getState().known).toBe(known);
      await act(async () => {
        await setLocale("en");
      });
      expectEnglish();
    } finally {
      await act(async () => {
        useExceptionBreakpoints.setState(initial);
        await setLocale("en");
      });
      localStorage.removeItem("openidea.debugger.exceptions:/p");
    }
  });

  it("limits a .NET exception filter to the types typed under it, saved when the dialog closes", () => {
    useExceptionBreakpoints.setState({ root: "/p", choices: {}, conditions: {} });
    render(<DebuggerOverlays />);
    const group = within(dialog()).getByRole("group", { name: "netcoredbg exception filters" });
    const types = () => within(dialog()).getByLabelText("Exception types: All Exceptions") as HTMLInputElement;
    expect(types().disabled).toBe(true);
    fireEvent.click(within(group).getByRole("checkbox", { name: "All Exceptions" }));
    expect(types().disabled).toBe(false);
    fireEvent.change(types(), { target: { value: " System.ArgumentException " } });
    fireEvent.click(within(dialog()).getByRole("button", { name: "Done" }));
    expect(useExceptionBreakpoints.getState().conditions).toEqual({ "netcoredbg:all": "System.ArgumentException" });

    act(() => useOverlays.setState({ breakpoints: { id: null } } as never));
    expect(types().value).toBe("System.ArgumentException");
    fireEvent.change(types(), { target: { value: "" } });
    fireEvent.blur(types());
    expect(useExceptionBreakpoints.getState().conditions).toEqual({});
    // Other adapters' conditions are expressions, which this field does not take.
    expect(within(dialog()).queryByLabelText(/Exception types: (Caught|Uncaught)/)).toBeNull();
  });

  describe("Java exception breakpoints", () => {
    beforeEach(() => {
      loadExceptionClasses("/p");
      removeAllExceptionClasses();
      useExceptionBreakpoints.setState({ root: "/p", choices: {} });
    });

    const list = () => within(dialog()).getByRole("listbox", { name: "All breakpoints" });

    it("shows java-debug's filters as Any exception, under the choices they had", () => {
      render(<DebuggerOverlays />);
      expect(within(list()).getByText("Java Exception Breakpoints")).toBeTruthy();
      expect(within(dialog()).queryByRole("group", { name: "java-debug exception filters" })).toBeNull();
      fireEvent.click(within(list()).getByRole("checkbox", { name: "Enable Any exception" }));
      expect(useExceptionBreakpoints.getState().choices).toEqual({
        "java-debug:caught": true,
        "java-debug:uncaught": true,
      });
      fireEvent.mouseDown(within(list()).getByRole("option", { name: /Any exception/ }), { button: 0 });
      const suspend = within(dialog()).getByRole("group", { name: "Suspend on" });
      fireEvent.click(within(suspend).getByRole("checkbox", { name: "Caught exception" }));
      expect(useExceptionBreakpoints.getState().choices["java-debug:caught"]).toBe(false);
    });

    it("adds one for a class, with its class filters, and IDEA's other fields disabled", () => {
      render(<DebuggerOverlays />);
      fireEvent.click(within(dialog()).getByRole("button", { name: "Add Java Exception Breakpoint" }));
      fireEvent.change(within(dialog()).getByLabelText("Exception class name"), {
        target: { value: " com.acme.Boom " },
      });
      const patterns = within(dialog()).getByLabelText("Class filter patterns") as HTMLInputElement;
      expect(patterns.disabled).toBe(true);
      fireEvent.click(within(dialog()).getByRole("checkbox", { name: "Class filters" }));
      fireEvent.change(patterns, { target: { value: "com.acme.* -*Test" } });
      for (const field of ["Condition", "Catch class filters"]) {
        expect((within(dialog()).getByRole("checkbox", { name: field }) as HTMLInputElement).disabled).toBe(true);
      }
      for (const input of ["Condition expression", "Catch class filter patterns"]) {
        expect((within(dialog()).getByLabelText(input) as HTMLInputElement).disabled).toBe(true);
      }
      fireEvent.click(within(dialog()).getByRole("button", { name: "Done" }));
      expect(useExceptionClasses.getState().list).toEqual([
        expect.objectContaining({
          className: "com.acme.Boom",
          caught: true,
          uncaught: true,
          classFilters: "com.acme.* -*Test",
          classFiltersEnabled: true,
        }),
      ]);
    });
  });
});
