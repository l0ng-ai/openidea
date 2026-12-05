import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const authors = Array.from({ length: 40 }, (_, i) => `Author ${String(i).padStart(2, "0")} <a${i}@example.com>`);

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = <T,>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsBranches: () => ok([]),
      vcsTags: () => ok([]),
      vcsLog: () => ok({ commits: [], hasMore: false }),
      vcsConfigGet: () => ok(null),
      vcsLogUsers: () => ok(authors),
    },
  };
});

import { ContextMenuHost } from "@/ui";
import { FilterBar } from "../log/FilterBar";
import { fetchLogUsers } from "../log/logUsers";
import { emptyFilters, useGitLog } from "../logStore";
import { useVcs } from "../store";

describe("Git Log User filter menu (#7254)", () => {
  beforeEach(async () => {
    localStorage.clear();
    useVcs.setState({ root: "/p", repo: "/p", roots: ["/p"] });
    useGitLog.setState({ filters: emptyFilters() });
    await fetchLogUsers("/p");
  });

  const openUserMenu = () => {
    render(
      <>
        <FilterBar />
        <ContextMenuHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^User/ }));
    const menu = screen.getByRole("menu");
    return within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent?.trim());
  };

  it("puts Select… and me first, then the recent filters, then the authors", () => {
    localStorage.setItem(
      "openidea.vcs.logRecent.v1:/p:authors",
      JSON.stringify([["Author 03 <a3@example.com>", "Author 07 <a7@example.com>"]]),
    );
    const items = openUserMenu();
    expect(items.slice(0, 4)).toEqual([
      "Select…",
      "me",
      "Author 03 <a3@example.com>, Author 07 <a7@example.com>",
      "Author 00 <a0@example.com>",
    ]);
    expect(screen.getByText("Recent")).toBeInTheDocument();
  });

  it("has no Recent header without recent filters", () => {
    const items = openUserMenu();
    expect(items.slice(0, 3)).toEqual(["Select…", "me", "Author 00 <a0@example.com>"]);
    expect(screen.queryByText("Recent")).toBeNull();
  });

  it("sets the filter to a single author on click", () => {
    openUserMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Author 05 <a5@example.com>" }));
    expect(useGitLog.getState().filters.authors).toEqual(["Author 05 <a5@example.com>"]);
  });
});
