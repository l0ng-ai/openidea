import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ runImportSources: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...original, commands: { ...original.commands, ...ipc } };
});

import { useProject } from "@/platform/project";
import { provideNotificationService, type NotificationService } from "@/workbench/contributions";
import { offerJetbrainsImport, watchJetbrainsImportOffer } from "./importOffer";

const ok = <T>(data: T) => ({ status: "ok", data });
let notes: Array<Parameters<NotificationService["notify"]>[0]>;

describe("JetBrains import offer", () => {
  beforeEach(() => {
    localStorage.clear();
    notes = [];
    provideNotificationService({ notify: (n) => void notes.push(n) });
    useProject.setState({ project: { root: "/idea-project", trusted: true } as never });
    ipc.runImportSources.mockReset();
  });
  afterEach(() => {
    useProject.setState({ project: null });
  });

  it("offers the import for a project with JetBrains configurations", async () => {
    ipc.runImportSources.mockImplementation(async () => ok(["jetbrains"]));
    await offerJetbrainsImport("/idea-project");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: "JetBrains run configurations found", sticky: true });
    expect(notes[0]!.actions?.map((a) => a.label)).toEqual(["Import…"]);
  });

  it("offers the import once per project", async () => {
    ipc.runImportSources.mockImplementation(async () => ok(["jetbrains"]));
    await offerJetbrainsImport("/idea-project");
    await offerJetbrainsImport("/idea-project");
    expect(notes).toHaveLength(1);
  });

  it("says nothing when the project has no JetBrains configurations", async () => {
    ipc.runImportSources.mockImplementation(async () => ok(["vscode"]));
    await offerJetbrainsImport("/idea-project");
    expect(notes).toHaveLength(0);
  });

  it("waits for the project to be trusted", async () => {
    ipc.runImportSources.mockImplementation(async () => ok(["jetbrains"]));
    useProject.setState({ project: { root: "/idea-project", trusted: false } as never });
    const stop = watchJetbrainsImportOffer();
    await Promise.resolve();
    expect(notes).toHaveLength(0);
    useProject.setState({ project: { root: "/idea-project", trusted: true } as never });
    await vi.waitFor(() => expect(notes).toHaveLength(1));
    stop();
  });
});
