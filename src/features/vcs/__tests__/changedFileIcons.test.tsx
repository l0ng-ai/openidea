import { beforeEach, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { ChangedFile, Commit } from "@/bindings";

const backend = vi.hoisted(() => ({ presentations: vi.fn(), files: [] as ChangedFile[] }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  onIdeEvent: () => () => {},
  commands: {
    jvmFilePresentations: backend.presentations,
    vcsCommitFiles: async () => ({ status: "ok", data: backend.files }),
  },
}));
vi.mock("@/ui/icons", async (original) => ({
  ...(await original<typeof import("@/ui/icons")>()),
  Icon: ({ name }: { name: string }) => <i data-icon={name} />,
}));
import { PushChanges } from "../PushChanges";

const commit = {
  id: "2222222",
  shortId: "2222222",
  parents: ["1111111"],
  summary: "Add orders",
  message: "Add orders",
  author: "Sam Rivera",
  email: "sam@example.com",
  timeMs: 0,
} as unknown as Commit;
const commits = [commit];
const iconOf = (name: string) =>
  screen.getByText(name).closest('[role="treeitem"]')?.querySelector('[data-icon]:not([data-icon^="chevron"])');

beforeEach(() => {
  backend.presentations.mockImplementation(async (paths: string[]) => ({
    status: "ok",
    data: paths.map((path) => ({
      path,
      presentation: { kind: "interface", springBoot: false, runnable: false, deprecated: false },
    })),
  }));
});

it("shows the declaration icon of a Java file to push, and the type icon of a deleted one", async () => {
  backend.files = [
    { path: "src/Orders.java", oldPath: null, kind: "modified" },
    { path: "src/Legacy.java", oldPath: null, kind: "deleted" },
  ] as ChangedFile[];
  render(<PushChanges repo="/w/acme" commits={commits} onSelectFile={() => {}} />);
  await screen.findByText("Orders.java");
  await waitFor(() => expect(iconOf("Orders.java")).toHaveAttribute("data-icon", "interface"));
  expect(iconOf("Legacy.java")).toHaveAttribute("data-icon", "file-java");
  expect(backend.presentations.mock.calls.flatMap(([paths]) => paths)).toEqual(["/w/acme/src/Orders.java"]);
});
