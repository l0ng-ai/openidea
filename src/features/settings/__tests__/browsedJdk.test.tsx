import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Sdk } from "@/platform/ipc";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const custom: Sdk = {
  path: "/opt/sdkm/java/8.0.514-zulu",
  name: "Azul Zulu 8",
  version: "1.8.0_514",
  source: "system",
  home: "/opt/sdkm/java/8.0.514-zulu",
  extra: null,
};
vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      sdkDetect: async () => ok([]),
      sdkJdkAt: async (path: string) => ok(path === custom.path ? custom : null),
    },
  };
});
const picked = vi.hoisted(() => ({ path: "" }));
vi.mock("@/platform/choosePath", () => ({ choosePath: async () => picked.path }));

const { SdkField } = await import("../languages/components");
const { useSetting } = await import("../components/context");

function Added() {
  const [added] = useSetting<string[] | undefined>("languages.java.addedJdks", "global");
  return <output aria-label="added">{(added ?? []).join(",")}</output>;
}

describe("browsing for a JDK", () => {
  it("keeps a folder that is not a JDK out of the list", async () => {
    const onChange = vi.fn();
    render(
      <>
        <SdkField kind="jdk" value="" onChange={onChange} directory browseTitle="Select" aria-label="Project SDK" />
        <Added />
      </>,
    );
    picked.path = "/tmp/not-a-jdk";
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("/tmp/not-a-jdk"));
    expect(screen.getByLabelText("added")).toBeEmptyDOMElement();
  });

  it("adds a JDK picked from disk to the global JDK list (#9505)", async () => {
    const onChange = vi.fn();
    render(
      <>
        <SdkField kind="jdk" value="" onChange={onChange} directory browseTitle="Select" aria-label="Project SDK" />
        <Added />
      </>,
    );
    picked.path = custom.path;
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(custom.path));
    expect(screen.getByLabelText("added")).toHaveTextContent(custom.path);
  });
});
