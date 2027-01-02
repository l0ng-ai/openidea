import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSearchHit, AgentTaskSearchResult } from "@/bindings";
import { commands } from "@/platform/ipc";
import { FindBar } from "./FindBar";

function renderFindBar({
  streamText = "Cache utility overview and cache utility sizing curve",
  initialQuery = "",
  subagentTitles = new Map([["sub-explore", "Explore"]]),
  onJumpHit = vi.fn(),
  onClose = vi.fn(),
}: {
  streamText?: string;
  initialQuery?: string;
  subagentTitles?: ReadonlyMap<string, string>;
  onJumpHit?: (hit: AgentSearchHit, query: string) => void;
  onClose?: () => void;
} = {}) {
  const streamRef = createRef<HTMLDivElement>();
  const rendered = render(
    <div>
      <FindBar
        streamRef={streamRef}
        focus={1}
        initialQuery={initialQuery}
        taskId="task-1"
        subagentTitles={subagentTitles}
        onJumpHit={onJumpHit}
        onClose={onClose}
      />
      <div ref={streamRef}>{streamText}</div>
    </div>,
  );
  return { ...rendered, onJumpHit, onClose };
}

describe("FindBar FTS5 session search", () => {
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(commands, "cancelRequest").mockResolvedValue({ status: "ok", data: null } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shows ranked toggle alongside exact count and jumps via keyboard including subagent badges", async () => {
    const hits: AgentSearchHit[] = [
      {
        subagentId: null,
        entryIndex: 4,
        kind: "agent",
        snippet: "Cache utility sizing curve in cache.rs",
        highlights: [{ start: 0, end: 13 }],
      },
      {
        subagentId: "sub-explore",
        entryIndex: 1,
        kind: "agent",
        snippet: "Found cache utility helper in worker/evict.rs",
        highlights: [{ start: 6, end: 19 }],
      },
    ];
    const response: AgentTaskSearchResult = { matchCount: 2, hits, indexing: false };
    vi.spyOn(commands, "agentSearchTask").mockResolvedValue({ status: "ok", data: response });

    const { onJumpHit, onClose } = renderFindBar();
    const input = screen.getByLabelText("Find in Conversation");
    fireEvent.change(input, { target: { value: "cache utility" } });
    await wait(200);

    // Exact matches exist on screen, so the panel stays collapsed until toggled.
    expect(screen.getByText("1/2")).toBeInTheDocument();
    const toggle = screen.getByTestId("find-ranked-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("2");
    expect(screen.queryByTestId("find-ranked-panel")).not.toBeInTheDocument();

    // ArrowDown opens the ranked list; ArrowDown again selects the subagent hit; Enter jumps and closes panel.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByTestId("find-ranked-panel")).toBeInTheDocument();
    expect(screen.getByText("Explore")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onJumpHit).toHaveBeenCalledWith(hits[1], "cache utility");
    expect(screen.queryByTestId("find-ranked-panel")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("auto-opens ranked panel when exact search misses, and Escape closes panel before FindBar", async () => {
    const hits: AgentSearchHit[] = [
      {
        subagentId: "sub-explore",
        entryIndex: 3,
        kind: "agent",
        snippet: "cache sizing hit the 30s timeout",
        highlights: [
          { start: 0, end: 5 },
          { start: 6, end: 12 },
          { start: 25, end: 32 },
        ],
      },
    ];
    vi.spyOn(commands, "agentSearchTask").mockResolvedValue({
      status: "ok",
      data: { matchCount: 1, hits, indexing: false },
    });

    const { onClose } = renderFindBar({ streamText: "Unrelated visible turn text" });
    const input = screen.getByLabelText("Find in Conversation");
    fireEvent.change(input, { target: { value: "cache sizing timeout" } });
    await wait(200);

    expect(screen.getByText("0 on screen")).toBeInTheDocument();
    expect(screen.getByTestId("find-ranked-panel")).toBeInTheDocument();
    expect(screen.getByText("No exact matches on screen")).toBeInTheDocument();

    // First Escape collapses only the dropdown; second Escape closes FindBar.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("find-ranked-panel")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps ranked panel collapsed when opened with a pre-seeded initialQuery", async () => {
    const hits: AgentSearchHit[] = [
      {
        subagentId: null,
        entryIndex: 0,
        kind: "user",
        snippet: "cache sizing timeout",
        highlights: [{ start: 0, end: 5 }],
      },
    ];
    vi.spyOn(commands, "agentSearchTask").mockResolvedValue({
      status: "ok",
      data: { matchCount: 1, hits, indexing: false },
    });

    renderFindBar({ streamText: "No literal substring here", initialQuery: "cache sizing timeout" });
    await wait(200);

    expect(screen.getByTestId("find-ranked-toggle")).toHaveTextContent("1");
    expect(screen.queryByTestId("find-ranked-panel")).not.toBeInTheDocument();
  });
});
