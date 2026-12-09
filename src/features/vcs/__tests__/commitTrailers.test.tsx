import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { commands } from "@/platform/ipc";
import { CommitMessageField, type CommitRunner } from "../CommitView";
import { applyTrailerAuthor, matchTrailerAuthors, trailerAuthorQuery } from "../commitTrailers";
import { useCommit } from "../commitStore";
import { resetLogUsers } from "../log/logUsers";
import { useVcs } from "../store";

const runnerOf = (): CommitRunner => ({
  emptyError: false,
  clearEmptyError: vi.fn(),
  canCommit: true,
  run: vi.fn(async () => {}),
});

const contentOf = () => {
  const el = document.querySelector<HTMLElement>('[aria-label="Commit message"]');
  if (!el) throw new Error("message field not rendered");
  return el;
};

const viewOf = (): EditorView => {
  const view = EditorView.findFromDOM(contentOf());
  if (!view) throw new Error("message field is not an editor");
  return view;
};

function typeDoc(view: EditorView, text: string, caret = text.length) {
  act(() => {
    view.focus();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: { anchor: caret },
      userEvent: "input.type",
    });
  });
}

describe("commitTrailers helpers", () => {
  it.each(["Co-authored-by:", "Signed-off-by:", "Reviewed-by:", "Acked-by:", "Tested-by:", "co-authored-by:"])(
    "detects trailer prefix %s at the start of a line",
    (prefix) => {
      const text = `Fix bug\n\n${prefix} ali`;
      const q = trailerAuthorQuery(text, text.length);
      expect(q).toEqual({
        replaceFrom: "Fix bug\n\n".length + prefix.length,
        replaceTo: text.length,
        query: "ali",
      });
    },
  );

  it("ignores non-trailer lines and carets before the colon", () => {
    expect(trailerAuthorQuery("Fix bug\n\nNormal line", 19)).toBeNull();
    expect(trailerAuthorQuery("Mention Co-authored-by: ali", 27)).toBeNull();
    expect(trailerAuthorQuery("Co-authored-by: ali", 5)).toBeNull();
    expect(trailerAuthorQuery("Co-authored-by", 14)).toBeNull();
  });

  it("inserts Name <email> with a single space after the colon and keeps following lines", () => {
    const text = "Subject\n\nCo-authored-by:ali\nSigned-off-by: Bob <bob@example.com>";
    const caret = "Subject\n\nCo-authored-by:ali".length;
    const q = trailerAuthorQuery(text, caret)!;
    const result = applyTrailerAuthor(text, q, "Alice Smith <alice@example.com>");
    expect(result.text).toBe(
      "Subject\n\nCo-authored-by: Alice Smith <alice@example.com>\nSigned-off-by: Bob <bob@example.com>",
    );
    expect(result.caret).toBe("Subject\n\nCo-authored-by: Alice Smith <alice@example.com>".length);
  });

  it("deduplicates, narrows, and ranks matching authors", () => {
    const authors = [
      "Charlie <charlie@example.com>",
      "Alice Smith <alice@example.com>",
      "Alice Smith <alice@example.com>",
      "Bob Jones <bob@alice-org.com>",
    ];
    expect(matchTrailerAuthors(authors, "").map((m) => m.author)).toEqual([
      "Alice Smith <alice@example.com>",
      "Bob Jones <bob@alice-org.com>",
      "Charlie <charlie@example.com>",
    ]);
    expect(matchTrailerAuthors(authors, "alice").map((m) => m.author)).toEqual([
      "Alice Smith <alice@example.com>",
      "Bob Jones <bob@alice-org.com>",
    ]);
  });
});

describe("Commit trailer author completion (#8327)", () => {
  const AUTHORS = [
    "Alice Smith <alice@example.com>",
    "Bob Jones <bob@example.com>",
    "Charlie Brown <charlie@example.com>",
  ];

  beforeEach(() => {
    localStorage.clear();
    resetLogUsers();
    useVcs.setState({
      available: true,
      root: "/p",
      repo: "/p",
      roots: ["/p"],
      kinds: { "/p": "git" },
      status: [],
    });
    useCommit.setState({ message: "", amend: false, amendPreview: null, author: "" });
    vi.spyOn(commands, "vcsLogUsers").mockResolvedValue({ status: "ok", data: AUTHORS });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetLogUsers();
  });

  it("shows repository authors after Co-authored-by:, narrows on typing, and inserts Name <email>", async () => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();

    typeDoc(view, "Fix crash\n\nCo-authored-by: ");
    const listbox = await screen.findByRole("listbox", { name: "Commit authors" });
    expect(listbox).toBeTruthy();
    expect(screen.getByRole("option", { name: AUTHORS[0] })).toBeTruthy();
    expect(screen.getByRole("option", { name: AUTHORS[1] })).toBeTruthy();

    // Narrow list by typing.
    typeDoc(view, "Fix crash\n\nCo-authored-by: bob");
    await vi.waitFor(() => {
      expect(screen.queryByRole("option", { name: AUTHORS[0] })).toBeNull();
      expect(screen.getByRole("option", { name: AUTHORS[1] })).toBeTruthy();
    });

    // Accept via Enter.
    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    expect(useCommit.getState().message).toBe("Fix crash\n\nCo-authored-by: Bob Jones <bob@example.com>");
    expect(view.state.doc.toString()).toBe("Fix crash\n\nCo-authored-by: Bob Jones <bob@example.com>");
    expect(screen.queryByRole("listbox", { name: "Commit authors" })).toBeNull();
  });

  it("navigates with arrow keys, accepts with Tab, and dismisses with Escape without blurring", async () => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();

    typeDoc(view, "Signed-off-by: ");
    const list = await screen.findByRole("listbox", { name: "Commit authors" });
    expect(view.contentDOM).toHaveAttribute("aria-controls", list.id);
    expect(view.contentDOM).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: AUTHORS[0] }).id,
    );

    fireEvent.keyDown(view.contentDOM, { key: "ArrowDown" });
    expect(document.activeElement).toBe(view.contentDOM);
    expect(view.contentDOM).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { name: AUTHORS[1] }).id,
    );
    fireEvent.keyDown(view.contentDOM, { key: "Tab" });
    expect(view.contentDOM).not.toHaveAttribute("aria-controls");
    expect(view.contentDOM).not.toHaveAttribute("aria-activedescendant");
    expect(useCommit.getState().message).toBe("Signed-off-by: Bob Jones <bob@example.com>");

    typeDoc(view, "Reviewed-by: ");
    await screen.findByRole("listbox", { name: "Commit authors" });
    fireEvent.keyDown(view.contentDOM, { key: "Escape" });
    expect(view.contentDOM).not.toHaveAttribute("aria-controls");
    expect(view.contentDOM).not.toHaveAttribute("aria-activedescendant");
    expect(screen.queryByRole("listbox", { name: "Commit authors" })).toBeNull();
    expect(document.activeElement).toBe(view.contentDOM);
  });

  it("closes the list once the value matches an author exactly, so Enter starts a new line", async () => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();

    typeDoc(view, "Fix crash\n\nCo-authored-by: Bob Jones");
    await screen.findByRole("option", { name: AUTHORS[1] });

    typeDoc(view, "Fix crash\n\nCo-authored-by: Bob Jones <bob@example.com>");
    await vi.waitFor(() => expect(screen.queryByRole("listbox", { name: "Commit authors" })).toBeNull());
    expect(view.contentDOM).not.toHaveAttribute("aria-controls");

    fireEvent.keyDown(view.contentDOM, { key: "Enter" });
    expect(view.state.doc.toString()).toBe("Fix crash\n\nCo-authored-by: Bob Jones <bob@example.com>\n");
  });

  it("keeps the list open while a longer author still matches the typed one", async () => {
    const longer = "Bob Jones <bob@example.com> (work)";
    vi.mocked(commands.vcsLogUsers).mockResolvedValue({ status: "ok", data: [...AUTHORS, longer] });
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();

    typeDoc(view, "Fix crash\n\nCo-authored-by: Bob Jones <bob@example.com");
    await screen.findByRole("option", { name: longer });
    typeDoc(view, "Fix crash\n\nCo-authored-by: Bob Jones <bob@example.com>");
    await vi.waitFor(() => expect(screen.getByRole("option", { name: AUTHORS[1] })).toBeTruthy());
    expect(screen.getByRole("option", { name: longer })).toBeTruthy();
  });

  it("dismisses stale suggestions when the commit message is replaced externally", async () => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();
    typeDoc(view, "Co-authored-by: ");
    await screen.findByRole("listbox", { name: "Commit authors" });

    act(() => useCommit.setState({ message: "Fix" }));
    expect(view.state.doc.toString()).toBe("Fix");
    expect(screen.queryByRole("listbox", { name: "Commit authors" })).toBeNull();
  });

  it("does not show completions on regular lines of the commit message", async () => {
    render(<CommitMessageField runner={runnerOf()} />);
    const view = viewOf();

    typeDoc(view, "Normal subject\n\nSome body text mentioning alice");
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("listbox", { name: "Commit authors" })).toBeNull();
    expect(commands.vcsLogUsers).not.toHaveBeenCalled();
  });
});
