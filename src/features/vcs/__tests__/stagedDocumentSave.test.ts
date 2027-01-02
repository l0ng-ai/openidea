import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    isTauri: () => false,
    call: async (p: Promise<{ status: "ok"; data: unknown }>) => (await p).data,
    commands: {
      ...real.commands,
      vcsStagedText: () => ok({ text: "staged\n", version: "stage-1" }),
      vcsSaveStagedText: () => ok("stage-2"),
    },
  };
});

import { useProject } from "@/platform/project";
import { stagedDocument, saveStagedDocuments } from "../stagedDocument";
import { useVcs } from "../store";

beforeEach(() => {
  localStorage.clear();
  useProject.setState({ project: { name: "p", root: "/p", trusted: true, isGit: true, settings: {} } as never });
  useVcs.setState({ available: false, root: "/p", repo: "/p", roots: ["/p"], status: [] });
});

it("reports the path of a staged document its save wrote, and nothing for a clean one", async () => {
  const doc = stagedDocument("/p/a.ts", "owner-1")!;
  await doc.reload();
  doc.edit({ from: 0, to: 0, insert: "edited " });
  const written = new Set<string>();
  await saveStagedDocuments(written);
  expect(written).toEqual(new Set(["/p/a.ts"]));

  // A save nobody asks a report of writes too.
  doc.edit({ from: 0, to: 0, insert: "again " });
  await saveStagedDocuments();
  expect(doc.dirty).toBe(false);

  // Saving again writes nothing and reports nothing.
  written.clear();
  await saveStagedDocuments(written);
  expect(written.size).toBe(0);
});
