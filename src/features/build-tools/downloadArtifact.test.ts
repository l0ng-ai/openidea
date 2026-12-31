import { beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  mavenDownloadArtifact: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("@/platform/ipc", () => ({
  call: async (p: Promise<{ status: string; data?: unknown; error?: unknown }>) => {
    const r = await p;
    if (r.status !== "ok") throw r.error;
    return r.data;
  },
  commands: { mavenDownloadArtifact: ipc.mavenDownloadArtifact },
  isCancelled: (e: unknown) => typeof e === "object" && e !== null && (e as { kind?: string }).kind === "cancelled",
  nextRequestId: () => 42,
}));

vi.mock("@/workbench/contributions", () => ({
  notifications: () => ({ notify: ipc.notify }),
}));

import { downloadArtifactArg, downloadMavenArtifact } from "./downloadArtifact";

const arg = {
  pom: "app/pom.xml",
  groupId: "org.example",
  artifactId: "demo",
  version: "1.2.3",
  classifier: "javadoc" as const,
};

beforeEach(() => {
  ipc.mavenDownloadArtifact.mockReset();
  ipc.notify.mockReset();
});

describe("downloadArtifactArg", () => {
  it("accepts only complete sources/javadoc arguments", () => {
    expect(downloadArtifactArg(arg)).toEqual(arg);
    expect(downloadArtifactArg({ ...arg, classifier: "sources" })).toBeTruthy();
    expect(downloadArtifactArg({ ...arg, classifier: "classes" })).toBeNull();
    expect(downloadArtifactArg({ ...arg, version: undefined })).toBeNull();
    expect(downloadArtifactArg(null)).toBeNull();
  });
});

describe("downloadMavenArtifact", () => {
  it("notifies when the attachment was downloaded", async () => {
    ipc.mavenDownloadArtifact.mockResolvedValue({
      status: "ok",
      data: "/m2/org/example/demo/1.2.3/demo-1.2.3-javadoc.jar",
    });
    await downloadMavenArtifact(arg);
    expect(ipc.mavenDownloadArtifact).toHaveBeenCalledWith(
      "app/pom.xml",
      "org.example",
      "demo",
      "1.2.3",
      "javadoc",
      42,
    );
    expect(ipc.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", title: "Javadoc attachment downloaded", group: "maven" }),
    );
  });

  it("reports missing attachments and errors without swallowing cancellation", async () => {
    ipc.mavenDownloadArtifact.mockResolvedValue({ status: "ok", data: null });
    await downloadMavenArtifact({ ...arg, classifier: "sources" });
    expect(ipc.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "info", title: "Sources not found" }));

    ipc.notify.mockClear();
    ipc.mavenDownloadArtifact.mockResolvedValue({ status: "error", error: { kind: "cancelled" } });
    await downloadMavenArtifact(arg);
    expect(ipc.notify).not.toHaveBeenCalled();

    ipc.mavenDownloadArtifact.mockResolvedValue({ status: "error", error: new Error("offline") });
    await downloadMavenArtifact(arg);
    expect(ipc.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot download Javadoc" }),
    );
  });
});
