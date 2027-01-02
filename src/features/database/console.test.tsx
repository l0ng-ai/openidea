import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { consoleExtension, executeInView } from "./console";
import { unsafeStatement } from "./sql/unsafe";
import { executeConsole, useDatabase, type ConfirmUnsafe } from "./store";
import { ALL_ROWS } from "./resultView";

// No backend here: the console bar's data source read would fail and log an error.
vi.mock("./store", async (original) => ({
  ...(await original<typeof import("./store")>()),
  executeConsole: vi.fn(),
  loadSources: vi.fn(async () => {}),
}));

const DOC = "select 1;\nDELETE FROM t_digital_tachometer_file WHERE 1=1;";
const FROM = DOC.indexOf("DELETE");
const TO = DOC.length - 1;

/** Runs the console's statement through `executeInView`, recording the unsafe-query answer. */
function run(view: EditorView, path: string, ready?: Promise<void>) {
  let answer: boolean | undefined;
  vi.mocked(executeConsole).mockImplementationOnce(
    async (_p, _t, _f, _to, _start, _progress, confirm?: ConfirmUnsafe) => {
      await ready;
      const text = DOC.slice(FROM, TO);
      answer = await confirm!({ from: FROM, to: TO, text }, unsafeStatement(text, "postgres")!);
      return [];
    },
  );
  const done = executeInView(view, path);
  return { done, answer: () => answer };
}

const flush = () => act(async () => {});
const banner = (view: EditorView) => view.dom.querySelector(".cm-openidea-db-banner-warning");
const button = (view: EditorView, label: string) =>
  [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-openidea-db-banner button")].find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  )!;

describe("unsafe query warning", () => {
  const views: EditorView[] = [];
  afterEach(() => views.splice(0).forEach((v) => v.destroy()));

  function open(path: string) {
    const ctx = { language: "sql", path, virtual: false, readOnly: false } as unknown as EditorDocContext;
    const view = new EditorView({
      state: EditorState.create({ doc: DOC, extensions: consoleExtension(ctx) }),
      parent: document.body,
    });
    views.push(view);
    return view;
  }

  it("asks before running and marks the always-true condition", async () => {
    const view = open("/p/console.sql");
    const first = run(view, "/p/console.sql");
    await flush();
    expect(banner(view)?.textContent).toContain(
      "Unsafe query: 'Delete' statement clears all data in the table because 'where' condition is always true",
    );
    expect(view.dom.querySelector(".cm-openidea-db-warning")?.textContent).toBe("1=1");
    expect(view.dom.querySelector(".cm-openidea-db-run-warning")).not.toBeNull();
    expect(first.answer()).toBeUndefined();

    button(view, "Close").click();
    await first.done;
    expect(first.answer()).toBe(false);
    expect(banner(view)).toBeNull();
    expect(view.dom.querySelector(".cm-openidea-db-warning")).toBeNull();

    const second = run(view, "/p/console.sql");
    await flush();
    button(view, "Execute").click();
    await second.done;
    expect(second.answer()).toBe(true);
    expect(banner(view)).toBeNull();
  });

  it("cancels the run when the console is edited while it asks", async () => {
    const view = open("/p/edited.sql");
    const pending = run(view, "/p/edited.sql");
    await flush();
    expect(banner(view)).not.toBeNull();
    // Narrowing the condition must not run the statement read before the edit.
    view.dispatch({ changes: { from: TO, insert: " AND id = 5" } });
    await pending.done;
    expect(pending.answer()).toBe(false);
    expect(banner(view)).toBeNull();
    expect(view.dom.querySelector(".cm-openidea-db-warning")).toBeNull();
  });

  it.each(["before", "during"])("keeps confirmation when save adds a final newline %s the warning", async (when) => {
    const path = `/p/save-${when}.sql`;
    const view = open(path);
    let proceed!: () => void;
    const gate = new Promise<void>((resolve) => (proceed = resolve));
    const pending = run(view, path, gate);
    if (when === "during") {
      proceed();
      await flush();
      expect(banner(view)).not.toBeNull();
    }
    view.dispatch({ changes: { from: DOC.length, insert: "\n" }, userEvent: "input.save" });
    proceed();
    await flush();
    expect(banner(view)).not.toBeNull();
    button(view, "Execute").click();
    await pending.done;
    expect(pending.answer()).toBe(true);
  });

  it("cancels the run when the console closes while it asks", async () => {
    const view = open("/p/closed.sql");
    const pending = run(view, "/p/closed.sql");
    await flush();
    expect(banner(view)).not.toBeNull();
    views.splice(views.indexOf(view), 1);
    view.destroy();
    await pending.done;
    expect(pending.answer()).toBe(false);
  });

  it("stops asking in that console after Execute and Suppress", async () => {
    const view = open("/p/other.sql");
    const first = run(view, "/p/other.sql");
    await flush();
    button(view, "Execute and Suppress").click();
    await first.done;
    expect(first.answer()).toBe(true);

    const second = run(view, "/p/other.sql");
    await second.done;
    expect(second.answer()).toBe(true);
    expect(banner(view)).toBeNull();
  });
});

describe("console row limit", () => {
  it("offers All in the row limit selector", async () => {
    useDatabase.setState({ maxRows: 500, sources: [], loaded: true });
    const ctx = {
      language: "sql",
      path: "/p/limit.sql",
      virtual: false,
      readOnly: false,
    } as unknown as EditorDocContext;
    const view = new EditorView({
      state: EditorState.create({ doc: "select 1", extensions: consoleExtension(ctx) }),
      parent: document.body,
    });
    try {
      await act(async () => {});
      const trigger = view.dom.querySelector<HTMLButtonElement>('[aria-label="Row limit"]');
      expect(trigger).not.toBeNull();
      await act(async () => trigger!.click());
      const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (o) => o.textContent === "All",
      );
      expect(option).toBeDefined();
      await act(async () => option!.click());
      expect(useDatabase.getState().maxRows).toBe(ALL_ROWS);
    } finally {
      view.destroy();
      useDatabase.setState({ maxRows: 500 });
    }
  });
});
