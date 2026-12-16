import type { AgentEntry, AgentTask } from "@/bindings";
import * as AgentSettings from "@/platform/agentSettings";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState, type PropsWithChildren } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as MarkdownMod from "../Markdown";
import { useAgents } from "../store";
import * as ChangesTabMod from "./ChangesTab";
import { fragmentLine, parsePreview } from "./EditPreview";
import { OpenFolds } from "./Folds";
import { Stream } from "./Stream";
import { EditCards, ToolEntry } from "./toolEntries";

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "t1",
    title: "Test task",
    provider: "claude",
    cwd: "/repo",
    status: "idle",
    isolation: "local",
    branch: "main",
    base: "main",
    error: null,
    createdMs: 1,
    updatedMs: 1,
    config: [],
    queue: [],
    ...overrides,
  } as AgentTask;
}

beforeEach(() => {
  useAgents.setState({ changes: new Map(), providers: [] });
  vi.restoreAllMocks();
});

describe("Edit card quick review", () => {
  const editEntry: Extract<AgentEntry, { type: "tool" }> = {
    type: "tool",
    id: "call-1",
    kind: "edit",
    title: "Edit App.tsx",
    status: "completed",
    locations: ["/repo/src/App.tsx"],
    diffs: [{ path: "/repo/src/App.tsx", added: 2, removed: 1 }],
    output: "@@ -10,3 +12,4 @@\n context\n-old\n+new\n+added",
    startedMs: 1000,
    endedMs: 1200,
  };

  it("honours expanded tool output for edits with a preview", () => {
    vi.spyOn(AgentSettings, "useAgentSettings").mockReturnValue({
      ...AgentSettings.DEFAULT_AGENT_SETTINGS,
      expandToolOutput: true,
    });
    const preview = { numbered: true, truncated: false, patch: "@@ -0,0 +1 @@\n+hello\n" };
    const entry = { ...editEntry, diffs: [{ ...editEntry.diffs[0]!, preview }], output: "Edit complete" };
    render(<ToolEntry task={makeTask()} entry={entry} />);
    expect(screen.getByText("Edit complete")).toBeTruthy();
  });

  it("keeps live output visible without opening a preview by itself", () => {
    const preview = { numbered: true, truncated: false, patch: "@@ -0,0 +1 @@\n+hello\n" };
    const entry = { ...editEntry, status: "running" as const, diffs: [{ ...editEntry.diffs[0]!, preview }] };
    const task = makeTask();
    const { rerender } = render(<ToolEntry task={task} entry={{ ...entry, output: null }} />);
    expect(screen.queryByText("hello")).toBeNull();
    rerender(<ToolEntry task={task} entry={{ ...entry, output: "Editing" }} />);
    expect(screen.getByText("Editing")).toBeTruthy();
  });

  it("remembers the reader's choice when a preview updates or its row remounts", () => {
    function RememberFolds({ children }: PropsWithChildren) {
      const [folds] = useState(() => new Map<string, boolean>());
      return <OpenFolds.Provider value={folds}>{children}</OpenFolds.Provider>;
    }
    const task = makeTask();
    const card = (text: string) => (
      <EditCards
        key={text}
        task={task}
        entryIndex={2}
        diffs={[
          {
            path: "song.txt",
            added: 1,
            removed: 0,
            preview: { numbered: true, truncated: false, patch: `@@ -0,0 +1 @@\n+${text}\n` },
          },
        ]}
      />
    );
    const { rerender } = render(card("first"), { wrapper: RememberFolds });
    const toggle = () => fireEvent.click(screen.getByText("song.txt").closest("summary")!);
    expect(screen.queryByText("first")).toBeNull();
    toggle();
    rerender(card("second"));
    expect(screen.getByText("second")).toBeTruthy();
    toggle();
    rerender(card("third"));
    expect(screen.queryByText("third")).toBeNull();
  });

  it("shows per-file previews without tool output and opens the exact new-side line", () => {
    const open = vi.spyOn(MarkdownMod, "openPathLink").mockImplementation(() => {});
    const diff = vi.spyOn(ChangesTabMod, "openChangeDiff").mockResolvedValue();
    const entry = {
      ...editEntry,
      output: null,
      diffs: [
        {
          path: "src/a.txt",
          added: 2,
          removed: 1,
          preview: {
            numbered: true,
            truncated: false,
            patch: "@@ -10,2 +12,2 @@\n keep\n-old\n+new\n@@ -49,0 +50 @@\n+later\n",
          },
        },
        {
          path: "src/b.txt",
          added: 1,
          removed: 0,
          preview: { numbered: true, truncated: false, patch: "@@ -0,0 +1 @@\n+first\n" },
        },
      ],
    };
    const task = makeTask();
    render(<ToolEntry task={task} entry={entry} />);
    expect(screen.queryByText("new")).toBeNull();
    fireEvent.click(screen.getByText("a.txt").closest("summary")!);
    fireEvent.click(screen.getByText("b.txt").closest("summary")!);
    fireEvent.click(screen.getByText("new"));
    fireEvent.click(screen.getByText("old"));
    fireEvent.click(screen.getByText("later"));
    fireEvent.click(screen.getByText("first"));
    expect(open.mock.calls).toEqual([
      [{ path: "/repo/src/a.txt", line: 12 }],
      [{ path: "/repo/src/a.txt", line: 12 }],
      [{ path: "/repo/src/a.txt", line: 49 }],
      [{ path: "/repo/src/b.txt", line: 0 }],
    ]);
    fireEvent.click(screen.getByText("+1"));
    expect(diff).toHaveBeenCalledWith(task, "/repo/src/b.txt");
  });

  it("limits the initial excerpt and keeps unnumbered fragments unnumbered", () => {
    const patch = "@@ -0,0 +1,10 @@\n" + Array.from({ length: 10 }, (_, i) => "+change" + i).join("\n");
    const entry = {
      ...editEntry,
      output: null,
      diffs: [{ path: "a.txt", added: 10, removed: 0, preview: { numbered: false, truncated: false, patch } }],
    };
    render(<ToolEntry task={makeTask()} entry={entry} />);
    fireEvent.click(screen.getByText("a.txt").closest("summary")!);
    expect(screen.queryByText("change9")).toBeNull();
    expect(screen.queryByTitle(/Open at line/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(screen.getByText("change9")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.queryByText("change9")).toBeNull();
  });

  it("resolves a fragment by its surrounding lines only when unique", () => {
    const { rows } = parsePreview("@@ -1,2 +1,2 @@\n context\n-before\n+after\n");
    expect(fragmentLine("after\ncontext\nafter", rows, rows[2]!)).toBe(2);
    expect(fragmentLine("context\nafter\ncontext\nafter", rows, rows[2]!)).toBeUndefined();
    expect(fragmentLine("unrelated", rows, rows[2]!)).toBeUndefined();
  });

  it("shows hover Rollback when the file has live changes and jumps on hunk header click", () => {
    const rollbackSpy = vi.spyOn(ChangesTabMod, "rollbackTaskFile").mockResolvedValue(true);
    const openSpy = vi.spyOn(MarkdownMod, "openPathLink").mockImplementation(() => {});
    useAgents.setState({
      changes: new Map([
        [
          "t1",
          [
            {
              path: "/repo/src/App.tsx",
              relPath: "src/App.tsx",
              repo: "/repo",
              kind: "modified",
              added: 2,
              removed: 1,
              oldPath: null,
            },
          ],
        ],
      ]),
    });

    const task = makeTask({ isolation: "worktree" });
    const acceptSpy = vi.spyOn(ChangesTabMod, "acceptTaskFile").mockResolvedValue(true);
    render(<ToolEntry task={task} entry={editEntry} />);

    fireEvent.click(screen.getByRole("button", { name: "Rollback Changes" }));
    expect(rollbackSpy).toHaveBeenCalledWith(task, "src/App.tsx");

    fireEvent.click(screen.getByRole("button", { name: "Accept Changes" }));
    expect(acceptSpy).toHaveBeenCalledWith(task, "src/App.tsx");

    // Expand inline diff and click the hunk header.
    fireEvent.click(screen.getByText("App.tsx").closest("summary")!);
    const hunkBtn = screen.getByRole("button", { name: /@@ -10,3 \+12,4 @@/ });
    fireEvent.click(hunkBtn);
    expect(openSpy).toHaveBeenCalledWith({ path: "/repo/src/App.tsx", line: 11 });
  });
});

describe("Stream TurnRail", () => {
  const userEntry = (text: string, overrides: Partial<Extract<AgentEntry, { type: "user" }>> = {}): AgentEntry => ({
    type: "user",
    text,
    attachments: [],
    images: [],
    sentMs: 1000,
    steered: false,
    ...overrides,
  });
  const agentEntry = (text: string): AgentEntry => ({
    type: "agent",
    text,
  });

  it("hides the turn rail when fewer than 3 user turns exist", () => {
    const task = makeTask();
    render(
      <Stream
        task={task}
        revision={0}
        entries={[userEntry("First"), agentEntry("One"), userEntry("Second"), agentEntry("Two")]}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );
    expect(screen.queryByRole("navigation", { name: "Conversation turns" })).not.toBeInTheDocument();
  });

  it("renders the turn rail for 3+ turns and opens the scrollable outline popover on hover", async () => {
    const task = makeTask();
    render(
      <Stream
        task={task}
        revision={0}
        entries={[
          userEntry("First question"),
          agentEntry("One"),
          userEntry("Second question"),
          agentEntry("Two"),
          userEntry("Third question"),
          agentEntry("Three"),
        ]}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Conversation turns" });
    const ticks = within(nav).getAllByRole("button");
    expect(ticks).toHaveLength(3);
    expect(ticks[0]).toHaveAttribute("aria-label", "#1 First question");
    expect(ticks[2]).toHaveAttribute("aria-current", "location");
    // Outline popover mounts only after hover intent so turn text is not duplicated in the DOM at rest.
    expect(screen.queryByRole("dialog", { name: "Conversation turns" })).not.toBeInTheDocument();
    fireEvent.mouseEnter(nav);
    const dialog = await screen.findByRole("dialog", { name: "Conversation turns" });
    expect(within(dialog).getByRole("option", { name: "#1 First question" })).toBeVisible();
    const activeOption = within(dialog).getByRole("option", { name: "#3 Third question" });
    expect(activeOption).toHaveAttribute("aria-current", "location");
    expect(activeOption).toHaveAttribute("aria-selected", "false");
    fireEvent.mouseLeave(nav);
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(screen.queryByRole("dialog", { name: "Conversation turns" })).not.toBeInTheDocument();
  });

  it("caps background history preloading on huge sessions while sampling ticks proportionally and exposing all 200 turns in the scrollable filterable outline", async () => {
    const hugeEntries: AgentEntry[] = Array.from({ length: 200 }, (_, turn): AgentEntry[] => [
      userEntry(`Turn ${turn}`),
      ...Array.from({ length: 4 }, (_, k): AgentEntry => ({
        type: "tool",
        id: `huge-${turn}-${k}`,
        kind: "read",
        title: `Read src/f${k}.ts`,
        status: "completed",
        locations: [],
        output: null,
        diffs: [],
      })),
      agentEntry(`Answer ${turn}`),
    ]).flat();
    const task = makeTask({ id: "huge-cap-test" });
    render(
      <Stream
        task={task}
        revision={0}
        entries={hugeEntries}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );
    // Resting rail samples 28 proportional ticks from #1 to #200 without "+N" paging buttons.
    const nav = screen.getByRole("navigation", { name: "Conversation turns" });
    const ticks = () => within(nav).getAllByRole("button", { name: /^#\d+ / });
    expect(ticks()).toHaveLength(28);
    expect(ticks()[0]).toHaveAttribute("aria-label", "#1 Turn 0");
    expect(ticks()[27]).toHaveAttribute("aria-label", "#200 Turn 199");
    expect(ticks()[27]).toHaveAttribute("aria-current", "location");
    expect(screen.getByText("Answer 199")).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByText("Turn 0")).toBeNull();

    // Hovering opens the scrollable outline auto-centered at the active turn (#200).
    fireEvent.mouseEnter(nav);
    const dialog = await screen.findByRole("dialog", { name: "Conversation turns" });
    expect(within(dialog).getByRole("option", { name: "#200 Turn 199" })).toHaveAttribute("aria-current", "location");

    // Scrolling to the top of the virtualized outline reveals Turn #1 without closing the popover.
    const list = within(dialog).getByRole("listbox", { name: "Turns" });
    list.scrollTop = 0;
    fireEvent.scroll(list);
    expect(within(dialog).getByRole("option", { name: "#1 Turn 0" })).toBeInTheDocument();

    // Typing in the filter pins the outline (mouse leave won't dismiss it) and narrows to matching turns.
    const filter = within(dialog).getByRole("textbox", { name: "Filter turns" });
    fireEvent.change(filter, { target: { value: "Turn 0" } });
    fireEvent.mouseLeave(nav);
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(screen.getByRole("dialog", { name: "Conversation turns" })).toBeInTheDocument();

    // Clicking Turn #1 in the outline loads earlier history on demand and closes the popover.
    fireEvent.click(within(dialog).getByRole("option", { name: "#1 Turn 0" }));
    expect(screen.queryByRole("dialog", { name: "Conversation turns" })).not.toBeInTheDocument();
    expect(await screen.findByText("Turn 0")).toBeInTheDocument();
  });

  it("opens the outline via turnsRequest and supports keyboard Arrow/Enter/Escape navigation even for fewer than 3 turns", async () => {
    const task = makeTask({ id: "keyboard-outline-test" });
    const entries: AgentEntry[] = [
      userEntry("Initial request"),
      agentEntry("One"),
      userEntry("Steered adjustment", { steered: true }),
      agentEntry("Two"),
    ];
    const { rerender } = render(
      <Stream
        task={task}
        revision={0}
        entries={entries}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        turnsRequest={0}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );
    expect(screen.queryByRole("navigation", { name: "Conversation turns" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Conversation turns" })).not.toBeInTheDocument();

    // Invoking Go to Turn… bumps turnsRequest and opens a pinned outline focused on the filter.
    rerender(
      <Stream
        task={task}
        revision={0}
        entries={entries}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        turnsRequest={1}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Conversation turns" });
    const filter = within(dialog).getByRole("textbox", { name: "Filter turns" });
    expect(filter).toHaveFocus();
    expect(within(dialog).getByRole("option", { name: "#1.1 Steered adjustment" })).toHaveAttribute("data-steered", "");

    // ArrowUp moves highlight from #1.1 to #1 and Enter jumps and closes.
    fireEvent.keyDown(filter, { key: "ArrowUp" });
    expect(within(dialog).getByRole("option", { name: "#1 Initial request" })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(screen.queryByRole("dialog", { name: "Conversation turns" })).not.toBeInTheDocument();

    // Opening again and pressing Escape dismisses the outline.
    rerender(
      <Stream
        task={task}
        revision={0}
        entries={entries}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        turnsRequest={2}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );
    await screen.findByRole("dialog", { name: "Conversation turns" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Conversation turns" })).not.toBeInTheDocument();
  });

  it("includes steered user messages as sub-turns without shifting subsequent turn numbers", () => {
    const task = makeTask({ id: "steered-rail-test" });
    const { container } = render(
      <Stream
        task={task}
        revision={0}
        entries={[
          userEntry("First question"),
          agentEntry("One"),
          userEntry("Second question"),
          agentEntry("Working on second"),
          userEntry("Steered follow-up one", { steered: true }),
          agentEntry("Adjusted"),
          userEntry("Steered follow-up two", { steered: true }),
          agentEntry("Adjusted again"),
          userEntry("Third question"),
          agentEntry("Three"),
        ]}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Conversation turns" });
    const ticks = within(nav).getAllByRole("button");
    expect(ticks.map((t) => t.getAttribute("aria-label"))).toEqual([
      "#1 First question",
      "#2 Second question",
      "#2.1 Steered follow-up one",
      "#2.2 Steered follow-up two",
      "#3 Third question",
    ]);
    expect(ticks[2]).toHaveAttribute("data-steered", "");
    expect(ticks[3]).toHaveAttribute("data-steered", "");
    expect(ticks[4]).not.toHaveAttribute("data-steered");
    expect(ticks[4]).toHaveAttribute("aria-current", "location");

    // Steered rows carry data-turn-row so clicking them jumps directly to the row.
    expect(container.querySelector('[data-turn-row="4"]')).toBeInTheDocument();
    expect(container.querySelector('[data-turn-row="6"]')).toBeInTheDocument();
    fireEvent.click(ticks[2]!);
    expect(ticks[2]).toHaveAttribute("aria-current", "location");
  });

  it("excludes synthetic recovery and swarm notice entries and cleans structured question replies", () => {
    const task = makeTask({ id: "synthetic-rail-test" });
    const structuredReply = `<send_user_message_question_reply>${JSON.stringify([
      { questionItemId: "q1", question: "Pick target?", answer: "Production" },
    ])}</send_user_message_question_reply>`;
    const { container } = render(
      <Stream
        task={task}
        revision={0}
        entries={[
          userEntry("First prompt"),
          agentEntry("One"),
          userEntry("Continue after close", { recovery: "windowClose" }),
          userEntry("[Swarm] Worker finished"),
          userEntry(structuredReply),
          agentEntry("Two"),
          userEntry("Steered latest prompt", { steered: true }),
          agentEntry("Three"),
        ]}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Conversation turns" });
    const ticks = within(nav).getAllByRole("button");
    expect(ticks.map((t) => t.getAttribute("aria-label"))).toEqual([
      "#1 First prompt",
      "#2 Pick target? Production",
      "#2.1 Steered latest prompt",
    ]);
    expect(ticks[2]).toHaveAttribute("aria-current", "location");
    expect(container.querySelector('[data-turn-row="2"]')).toBeNull();
    expect(container.querySelector('[data-turn-row="3"]')).toBeNull();
  });

  it("advances the active turn tick immediately when a new steered message arrives at the end", () => {
    const task = makeTask({ id: "active-advance-test" });
    const baseEntries: AgentEntry[] = [
      userEntry("First prompt"),
      agentEntry("One"),
      userEntry("Second prompt"),
      agentEntry("Two"),
      userEntry("Third prompt"),
      agentEntry("Three"),
    ];
    const { rerender } = render(
      <Stream
        task={task}
        revision={0}
        entries={baseEntries}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Conversation turns" });
    // Clicking tick #1 pins activeTurnRow to row 0.
    fireEvent.click(within(nav).getByRole("button", { name: "#1 First prompt" }));
    expect(within(nav).getByRole("button", { name: "#1 First prompt" })).toHaveAttribute("aria-current", "location");

    // Sending a steered message appends a new user turn and snaps the active tick to it.
    rerender(
      <Stream
        task={task}
        revision={1}
        entries={[...baseEntries, userEntry("Steered smoke test", { steered: true }), agentEntry("Running")]}
        loadError={null}
        subagent={null}
        fontZoom={0}
        drafts={{ current: new Map() }}
        finding={false}
        findFocus={0}
        onCloseFind={() => {}}
        onOpenSubagent={() => {}}
      />,
    );
    expect(within(nav).getByRole("button", { name: "#3.1 Steered smoke test" })).toHaveAttribute(
      "aria-current",
      "location",
    );
  });
});
