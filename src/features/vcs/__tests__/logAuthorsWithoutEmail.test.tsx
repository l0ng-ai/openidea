import type { Commit } from "@/bindings";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsLogUsers: () => Promise.resolve({ status: "ok", data: [] }),
      vcsLog: () => Promise.resolve({ status: "ok", data: [] }),
      vcsConfigGet: () => Promise.resolve({ status: "ok", data: null }),
    },
  };
});

import { ContextMenuHost } from "@/ui";
import { FilterBar } from "../log/FilterBar";
import { emptyFilters, useGitLog } from "../logStore";
import { useVcs } from "../store";

const commit = (id: string, author: string, email: string) => ({ id, author, email }) as unknown as Commit;

afterEach(() => {
  useGitLog.setState({ filters: emptyFilters(), commits: [] });
  useVcs.setState({ root: null, repo: null, roots: [], kinds: {} });
});

// Issue #7433: a Subversion author has no email, and the User filter listed "ly <>", which
// matched no revision.
describe("the Log's User filter", () => {
  it("lists an author without an email by name alone", async () => {
    useVcs.setState({ root: "/p", repo: "/p", roots: ["/p"], kinds: { "/p": "subversion" } });
    useGitLog.setState({ filters: emptyFilters(), commits: [commit("2", "ly", ""), commit("1", "ann", "")] });
    render(
      <>
        <FilterBar />
        <ContextMenuHost />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "User" }));
    expect(await screen.findByRole("menuitem", { name: "ly" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "ann" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /<>/ })).toBeNull();
  });
});
