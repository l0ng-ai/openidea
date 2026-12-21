import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { VcsDialogHost } from "../dialogs";
import { expandLogAuthors, fetchLogUsers, groupLogUsers } from "../log/logUsers";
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

  it("opens Select… as a popup under the filter instead of a dialog", async () => {
    render(
      <>
        <FilterBar />
        <ContextMenuHost />
        <VcsDialogHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^User/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Select…" }));
    const group = await screen.findByRole("group", { name: "Filter by User" });
    expect(group.closest("[data-popup]")).not.toBeNull();
    const row = within(group).getByText("Author 05 <a5@example.com>").closest("div")!;
    expect(row.parentElement?.className).toMatch(/choiceRows/);
    expect(row.parentElement?.parentElement?.className).toMatch(/choiceList/);
    fireEvent.click(screen.getByRole("checkbox", { name: "Author 05 <a5@example.com>" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    await waitFor(() => expect(useGitLog.getState().filters.authors).toEqual(["Author 05 <a5@example.com>"]));
  });
});

// Newest first, as `vcs_log_users` returns them.
const identities = [
  "Alex Martin <alex.martin@example.com>",
  "alex.martin <alex.martin@example.com>",
  "Alex MARTIN <alex@old.example>",
  "AlexMartin <amartin@older.example>",
  "Alex <alex.martin@example.com>",
  "Alex <alex@elsewhere.example>",
  "Chris Lee <chris@example.com>",
  "Chris Lee <chris@example.com>",
  " <nobody@example.com>",
  "svn-user",
];

describe("groupLogUsers", () => {
  it("shows each person once, as the identity they used last", () => {
    expect(groupLogUsers(identities)).toEqual([
      { label: " <nobody@example.com>".trim(), members: ["<nobody@example.com>"] },
      { label: "Alex <alex@elsewhere.example>", members: ["Alex <alex@elsewhere.example>"] },
      {
        label: "Alex Martin <alex.martin@example.com>",
        members: [
          "Alex Martin <alex.martin@example.com>",
          "alex.martin <alex.martin@example.com>",
          "Alex MARTIN <alex@old.example>",
          "AlexMartin <amartin@older.example>",
          "Alex <alex.martin@example.com>",
        ],
      },
      { label: "Chris Lee <chris@example.com>", members: ["Chris Lee <chris@example.com>"] },
      { label: "svn-user", members: ["svn-user"] },
    ]);
  });

  it("labels a person joined through an older identity with their newest one", () => {
    const groups = groupLogUsers(["Ann Lee <ann@new.example>", "Ann <ann@old.example>", "Ann LEE <ann@old.example>"]);
    expect(groups.map((g) => g.label)).toEqual(["Ann Lee <ann@new.example>"]);
  });
});

describe("expandLogAuthors", () => {
  it("stands for every identity of the person picked", () => {
    expect(expandLogAuthors(["Alex Martin <alex.martin@example.com>"], identities)).toEqual([
      "Alex Martin <alex.martin@example.com>",
      "alex.martin <alex.martin@example.com>",
      "Alex MARTIN <alex@old.example>",
      "AlexMartin <amartin@older.example>",
      "Alex <alex.martin@example.com>",
    ]);
  });

  it("expands me's email and keeps unknown values", () => {
    expect(expandLogAuthors(["ALEX@OLD.EXAMPLE", "someone"], identities)).toEqual([
      "ALEX@OLD.EXAMPLE",
      "Alex Martin <alex.martin@example.com>",
      "alex.martin <alex.martin@example.com>",
      "Alex MARTIN <alex@old.example>",
      "AlexMartin <amartin@older.example>",
      "Alex <alex.martin@example.com>",
      "someone",
    ]);
  });
});
