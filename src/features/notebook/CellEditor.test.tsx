import { afterEach, describe, expect, it, vi } from "vitest";
import type * as TauriCore from "@tauri-apps/api/core";
import type * as Ipc from "@/platform/ipc";
import { act, render } from "@testing-library/react";
import { indentUnit } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import type { IdeEvent, NotebookSnapshot, Settings } from "@/bindings";
import { useProject } from "@/platform/project";
import { focusedCellEditor } from "@/editor/api";
import { getContext, useContextKeys } from "@/platform/context";
import { CellEditor } from "./CellEditor";
import { NotebookSession, notebookBackend } from "./session";
import { lineCommentStyle, commentLine } from "@/editor/core/cm/comments";

type KernelEvent = Extract<IdeEvent, { type: "notebookKernel" }>;
const kernelListeners = vi.hoisted(() => new Set<(event: KernelEvent) => void>());
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof Ipc>();
  return {
    ...actual,
    onIdeEvent: (_type: string, listener: (event: KernelEvent) => void) => {
      kernelListeners.add(listener);
      return () => kernelListeners.delete(listener);
    },
  };
});
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof TauriCore>()),
  Channel: class {
    onmessage = (_event: unknown) => {};
  },
}));
afterEach(() => {
  kernelListeners.clear();
  useContextKeys.setState({}, true);
});

function snapshot(): NotebookSnapshot {
  return {
    id: "document-a",
    path: "/p/a.ipynb",
    version: 1,
    dirty: false,
    nbformat: 4,
    nbformatMinor: 5,
    metadata: {},
    canUndo: false,
    canRedo: false,
    cells: [
      {
        id: "cell-a",
        cellType: "code",
        source: "typed text",
        metadata: {},
        attachments: {},
        executionCount: null,
        outputs: [],
      },
    ],
  };
}

function makeSession(): NotebookSession {
  const document = snapshot();
  const backend: typeof notebookBackend = {
    ...notebookBackend,
    open: async () => structuredClone(document),
    get: async () => structuredClone(document),
    environments: async () => [[], null],
    cellDocs: async () => [],
    close: async () => null,
  };
  return new NotebookSession("/p/a.ipynb", backend, true);
}

function withPythonCommentSpace(settings: Settings | null, addSpace: boolean): Settings {
  const current = settings ?? ({} as Settings);

  return {
    ...current,
    editor: {
      ...current.editor,
      codeStyle: {
        ...current.editor?.codeStyle,
        languages: {
          ...current.editor?.codeStyle?.languages,
          python: {
            ...current.editor?.codeStyle?.languages?.python,
            lineCommentAddSpace: addSpace,
          },
        },
      },
    },
  } as Settings;
}

describe("cell editor focus", () => {
  it("tracks the focused cell so history can restore its caret", async () => {
    const session = makeSession();
    await session.load();
    const { container, unmount } = render(
      <CellEditor session={session} id="cell-a" source="typed text" type="code" frozen={false} />,
    );
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor")!)!;
    expect(view).toBeTruthy();
    expect(session.focusedCell).toBeNull();
    view.contentDOM.focus();
    expect(view.hasFocus).toBe(true);
    await vi.waitFor(() => expect(session.focusedCell).toBe("cell-a"));
    view.contentDOM.blur();
    await vi.waitFor(() => expect(session.focusedCell).toBeNull());
    view.contentDOM.focus();
    await vi.waitFor(() => expect(session.focusedCell).toBe("cell-a"));
    unmount();
    expect(session.focusedCell).toBeNull();
    await session.close();
  });

  it("shows a revealed location without taking focus when the reveal says not to", async () => {
    const session = makeSession();
    await session.load();
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    try {
      const { container, unmount } = render(
        <CellEditor
          session={session}
          id="cell-a"
          source="typed text"
          type="code"
          frozen={false}
          reveal={{ cell: "cell-a", selection: { line: 0, col: 2 }, focus: false, seq: 1 }}
        />,
      );
      const view = EditorView.findFromDOM(container.querySelector(".cm-editor")!)!;
      expect(document.activeElement).toBe(outside);
      expect(view.hasFocus).toBe(false);
      expect(view.state.selection.main.head).toBe(2);
      unmount();
    } finally {
      outside.remove();
      await session.close();
    }
  });
});

describe("cell editor context keys", () => {
  it("publishes the editor keys and the focused view while the cell editor has focus", async () => {
    useContextKeys.setState({}, true);
    const session = makeSession();
    await session.load();
    const { container, unmount } = render(
      <CellEditor session={session} id="cell-a" source="typed text" type="code" frozen={false} />,
    );
    const view = EditorView.findFromDOM(container.querySelector(".cm-editor")!)!;
    expect(focusedCellEditor()).toBeNull();
    expect(getContext().textEditorActive).toBeFalsy();
    view.contentDOM.focus();
    await vi.waitFor(() => {
      expect(focusedCellEditor()).toBe(view);
      expect(getContext().textEditorActive).toBe(true);
      expect(getContext().editorTextFocus).toBe(true);
    });
    view.contentDOM.blur();
    await vi.waitFor(() => {
      expect(focusedCellEditor()).toBeNull();
      expect(getContext().textEditorActive).toBe(false);
      expect(getContext().editorTextFocus).toBe(false);
    });
    view.contentDOM.focus();
    await vi.waitFor(() => expect(focusedCellEditor()).toBe(view));
    unmount();
    expect(focusedCellEditor()).toBeNull();
    await session.close();
  });
});

describe("cell editor pairing", () => {
  function type(view: EditorView, text: string) {
    for (const ch of text) {
      const { from, to } = view.state.selection.main;
      const insert = () => view.state.update(view.state.replaceSelection(ch), { userEvent: "input.type" });
      if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, insert)))
        view.dispatch(insert());
    }
  }

  it("pairs brackets and quotes in a code cell and follows Smart Keys", async () => {
    const session = makeSession();
    await session.load();
    const renderCell = () => render(<CellEditor session={session} id="cell-a" source="" type="code" frozen={false} />);
    const first = renderCell();
    const view = EditorView.findFromDOM(first.container.querySelector(".cm-editor")!)!;
    type(view, "(");
    expect(view.state.doc.toString()).toBe("()");
    type(view, '"');
    expect(view.state.doc.toString()).toBe('("")');
    first.unmount();

    useProject.setState({ settings: { editor: { smartKeys: { pairBrackets: false } } } as never });
    const second = renderCell();
    const unpaired = EditorView.findFromDOM(second.container.querySelector(".cm-editor")!)!;
    type(unpaired, "(");
    expect(unpaired.state.doc.toString()).toBe("(");
    second.unmount();
    useProject.setState({ settings: null } as never);
    await session.close();
  });
});

describe("cell editor theme", () => {
  const cssRules = () => [...document.styleSheets].reduce((n, sheet) => n + sheet.cssRules.length, 0);

  // Every cell mounting a freshly built theme would add CSS rules and restyle the whole notebook.
  it("adds no CSS rules for each further cell", async () => {
    const session = makeSession();
    await session.load();
    const cell = () => <CellEditor session={session} id="cell-a" source="typed text" type="code" frozen={false} />;
    const first = render(cell());
    const after = cssRules();
    const others = [render(cell()), render(cell())];
    expect(cssRules()).toBe(after);
    [first, ...others].forEach((r) => r.unmount());
    await session.close();
  });
});

describe("cell editor indentation", () => {
  it("follows the editor tab size and updates it in place", async () => {
    const session = makeSession();
    await session.load();
    const before = useProject.getState().settings;
    useProject.setState({ settings: { ...before, editor: { ...before?.editor, tabSize: 8 } } as Settings });
    try {
      const { container, unmount } = render(
        <CellEditor session={session} id="cell-a" source="typed text" type="code" frozen={false} />,
      );
      const view = EditorView.findFromDOM(container.querySelector(".cm-editor")!)!;
      expect(view.state.tabSize).toBe(8);
      expect(view.state.facet(indentUnit)).toBe(" ".repeat(8));
      act(() =>
        useProject.setState({ settings: { ...before, editor: { ...before?.editor, tabSize: 2 } } as Settings }),
      );
      expect(EditorView.findFromDOM(container.querySelector(".cm-editor")!)).toBe(view);
      expect(view.state.tabSize).toBe(2);
      unmount();
    } finally {
      useProject.setState({ settings: before });
    }
  });
});

describe("cell editor comments", () => {
  it("follows the Python line comment style and updates it in place", async () => {
    const session = makeSession();
    await session.load();

    const before = useProject.getState().settings;

    // Initially disable adding a space.
    useProject.setState({
      settings: withPythonCommentSpace(before, false),
    });

    try {
      const { container, unmount } = render(
        <CellEditor session={session} id="cell-a" source="typed text" type="code" frozen={false} />,
      );

      const view = EditorView.findFromDOM(container.querySelector(".cm-editor")!)!;

      // Wait until Python language support is loaded.
      await vi.waitFor(() => {
        expect(view.state.languageDataAt<{ line?: string }>("commentTokens", 0)[0]?.line).toBe("#");
      });

      expect(view.state.facet(lineCommentStyle)).toEqual({
        atFirstColumn: false,
        addSpace: false,
      });

      // #typed text
      act(() => {
        expect(commentLine(view)).toBe(true);
      });

      expect(view.state.doc.toString()).toBe("#typed text");

      // Enable adding a space without recreating the editor.
      act(() => {
        useProject.setState({
          settings: withPythonCommentSpace(before, true),
        });
      });

      expect(EditorView.findFromDOM(container.querySelector(".cm-editor")!)).toBe(view);

      expect(view.state.facet(lineCommentStyle)).toEqual({
        atFirstColumn: false,
        addSpace: true,
      });

      // Uncomment.
      act(() => {
        commentLine(view);
      });

      expect(view.state.doc.toString()).toBe("typed text");

      // Comment again: # typed text
      act(() => {
        commentLine(view);
      });

      expect(view.state.doc.toString()).toBe("# typed text");

      unmount();
    } finally {
      useProject.setState({ settings: before });
      await session.close();
    }
  });
});
