import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { _resetI18nForTests, setLocale, tx } from "@/platform/i18n";
import { ElapsedWidget, executionMarks, trackExecution } from "./executionMarks";

const views: EditorView[] = [];

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  views.splice(0).forEach((view) => view.destroy());
  document.body.replaceChildren();
  vi.clearAllTimers();
  vi.useRealTimers();
  _resetI18nForTests();
});

describe("ElapsedWidget elapsed timer", () => {
  it("clears the interval when destroy runs on a later equal widget instance", () => {
    const startedAt = Date.now();
    const first = new ElapsedWidget(startedAt);
    const dom = first.toDOM();
    expect(vi.getTimerCount()).toBe(1);

    const second = new ElapsedWidget(startedAt);
    expect(second.eq(first)).toBe(true);
    second.destroy(dom);

    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no interval after document edits during execution and then end", () => {
    const view = new EditorView({
      doc: "SELECT 1;",
      parent: document.body,
      extensions: executionMarks,
    });
    views.push(view);

    const startedAt = Date.now();
    const tracker = trackExecution(view);
    tracker.start([{ from: 0, to: 9 }]);
    tracker.update({ index: 0, startedAt }, []);
    const duringExec = vi.getTimerCount();

    view.dispatch({ changes: { from: 0, to: 9, insert: "SELECT 2;" } });
    tracker.end();

    expect(vi.getTimerCount()).toBe(duringExec - 1);
  });
});

describe("error banner", () => {
  it("labels the dismiss control from the text catalog", async () => {
    await setLocale("zh");
    const view = new EditorView({
      doc: "SELECT 1;",
      parent: document.body,
      extensions: executionMarks,
    });
    views.push(view);

    const tracker = trackExecution(view, (error) => error);
    tracker.start([{ from: 0, to: 9 }]);
    tracker.update(null, [{ index: 0, error: "syntax error", ms: null }]);

    const close = view.dom.querySelector<HTMLButtonElement>(
      ".cm-openidea-db-banner:not(.cm-openidea-db-banner-warning) .cm-openidea-db-banner-close",
    );
    expect(close).not.toBeNull();
    expect(close!.getAttribute("aria-label")).toBe(tx("Close"));
    expect(close!.getAttribute("aria-label")).toBe("关闭");
  });
});
