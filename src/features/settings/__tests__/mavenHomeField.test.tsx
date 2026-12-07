import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import type { Sdk } from "@/platform/ipc";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const err = {
  status: "error" as const,
  error: { kind: "notFound", message: "missing", data: null },
};
const maven: Sdk = {
  path: "/opt/maven-3.9",
  name: "Maven 3.9.9",
  version: "3.9.9",
  source: "system",
  home: "/opt/maven-3.9",
  extra: null,
};
/** Paths `fsEntryKind` finds. */
let entries: Record<string, "file" | "dir"> = {};
const choosePath = vi.fn<() => Promise<string | null>>();

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      sdkDetect: async () => ok([maven]),
      fsEntryKind: async (path: string) => (entries[path] ? ok(entries[path]) : err),
    },
  };
});
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/home/me" }));
vi.mock("@/platform/choosePath", () => ({ choosePath: () => choosePath() }));

const { SdkField } = await import("../languages/components");
const { mavenHomeProblem } = await import("../languages/mavenHome");

const validate = (path: string) => mavenHomeProblem(path, "/proj");

function Field({ initial = "", onChange }: { initial?: string; onChange?: (v: string) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <SdkField
      kind="maven"
      value={value}
      onChange={(v) => {
        setValue(v);
        onChange?.(v);
      }}
      emptyLabel="Auto"
      directory
      browseTitle="Select Maven Home Directory"
      aria-label="Maven home path"
      validate={validate}
    />
  );
}

const input = () => screen.getByRole("combobox", { name: "Maven home path" }) as HTMLInputElement;

beforeEach(() => {
  entries = {
    "/opt/maven-3.9": "dir",
    "/opt/maven-3.9/bin/mvn": "file",
    "/bogus": "dir",
  };
  choosePath.mockReset();
});

describe("Maven home path", () => {
  it("saves a typed path on Enter, without a problem when bin/mvn exists", async () => {
    const onChange = vi.fn();
    render(<Field onChange={onChange} />);
    fireEvent.change(input(), { target: { value: "  /opt/maven-3.9 " } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("/opt/maven-3.9");
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("saves a typed path on blur", () => {
    const onChange = vi.fn();
    render(<Field onChange={onChange} />);
    fireEvent.change(input(), { target: { value: "/opt/maven-3.9" } });
    fireEvent.blur(input());
    expect(onChange).toHaveBeenCalledWith("/opt/maven-3.9");
  });

  it("saves a pasted path at once", () => {
    const onChange = vi.fn();
    render(<Field onChange={onChange} />);
    fireEvent.paste(input());
    fireEvent.change(input(), { target: { value: "/opt/maven-3.9" } });
    expect(onChange).toHaveBeenCalledWith("/opt/maven-3.9");
  });

  it("keeps ~ as typed and checks it in the home directory", async () => {
    entries["/home/me/tools/maven/bin/mvn"] = "file";
    const onChange = vi.fn();
    render(<Field onChange={onChange} />);
    fireEvent.change(input(), { target: { value: "~/tools/maven" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("~/tools/maven");
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("flags a folder without bin/mvn and a missing path, keeping the text", async () => {
    render(<Field />);
    fireEvent.change(input(), { target: { value: "/bogus" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent("Maven home directory is invalid");
    expect(input().value).toBe("/bogus");
    expect(input()).toHaveAttribute("aria-invalid", "true");
    fireEvent.change(input(), { target: { value: "/nowhere" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The directory does not exist"));
    expect(input().value).toBe("/nowhere");
  });

  it("clearing the field means Auto and drops the problem", async () => {
    const onChange = vi.fn();
    render(<Field initial="/bogus" onChange={onChange} />);
    await screen.findByRole("alert");
    fireEvent.change(input(), { target: { value: "  " } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("");
    expect(input().value).toBe("");
    expect(input().placeholder).toBe("Auto");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("Escape restores the saved path without saving", () => {
    const onChange = vi.fn();
    render(<Field initial="/opt/maven-3.9" onChange={onChange} />);
    fireEvent.change(input(), { target: { value: "/typo" } });
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(input().value).toBe("/opt/maven-3.9");
    fireEvent.blur(input());
    expect(onChange).not.toHaveBeenCalled();
  });

  it("ignores Enter while an input method composes", () => {
    const onChange = vi.fn();
    render(<Field onChange={onChange} />);
    fireEvent.change(input(), { target: { value: "/opt/中" } });
    fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("ArrowDown lists Auto and the detected homes; picking one saves it", async () => {
    const onChange = vi.fn();
    render(<Field onChange={onChange} />);
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    const list = await screen.findByRole("listbox", {
      name: "Maven home path",
    });
    expect(list).toHaveTextContent("Auto");
    await waitFor(() => expect(list).toHaveTextContent("Maven 3.9.9"));
    fireEvent.click(screen.getByRole("option", { name: /Maven 3\.9\.9/ }));
    expect(onChange).toHaveBeenCalledWith("/opt/maven-3.9");
    expect(input().value).toBe("/opt/maven-3.9");
  });

  it("the arrow button opens the list, and Auto clears the path", async () => {
    const onChange = vi.fn();
    render(<Field initial="/opt/maven-3.9" onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Show list" }));
    fireEvent.click(await screen.findByRole("option", { name: /Auto/ }));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("browsing saves the chosen folder", async () => {
    choosePath.mockResolvedValue("/opt/maven-3.9");
    const onChange = vi.fn();
    render(<Field onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("/opt/maven-3.9"));
    expect(input().value).toBe("/opt/maven-3.9");
  });
});

describe("mavenHomeProblem", () => {
  it("accepts what the backend runs: the home, its bin folder or mvn itself", async () => {
    expect(await mavenHomeProblem("/opt/maven-3.9")).toBeNull();
    expect(await mavenHomeProblem("/opt/maven-3.9/bin")).toBeNull();
    expect(await mavenHomeProblem("/opt/maven-3.9/bin/mvn")).toBeNull();
  });

  it("resolves a relative path against the project", async () => {
    entries["/proj/tools/maven/bin/mvn"] = "file";
    expect(await mavenHomeProblem("tools/maven", "/proj")).toBeNull();
    expect(await mavenHomeProblem("tools/maven", null)).toBe("The directory does not exist");
  });

  it("has no problem for Auto", async () => {
    expect(await mavenHomeProblem("")).toBeNull();
  });
});
