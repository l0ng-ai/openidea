import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { commands } from "@/platform/ipc";
import { AndroidPairDialog, isAddress, openAndroidPairDialog } from "./AndroidPairDialog";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      androidPairWifi: vi.fn(async (_p: string, code: string) =>
        code === "000000"
          ? {
              status: "error",
              error: { kind: "unavailable", message: "Failed: Wrong password or connection was dropped." },
            }
          : { status: "ok", data: ["Successfully paired"] },
      ),
    },
  };
});

afterEach(cleanup);

describe("Pair Devices Using Wi-Fi", () => {
  it("accepts host:port only", () => {
    expect(isAddress("192.168.1.5:37123")).toBe(true);
    expect(isAddress("[fe80::1]:5555")).toBe(true);
    for (const bad of ["192.168.1.5", "-s:1", ":5555", "a b:1", "host:port"]) expect(isAddress(bad), bad).toBe(false);
  });

  it("keeps the dialog open with adb's answer on a wrong code, then pairs from the keyboard", async () => {
    const done = vi.fn();
    render(<AndroidPairDialog />);
    act(() => openAndroidPairDialog(done));
    const pairing = screen.getByLabelText("Pairing address");
    expect(pairing).toHaveFocus();
    const pair = screen.getByRole("button", { name: "Pair" });
    expect(pair).toBeDisabled();
    fireEvent.change(pairing, { target: { value: "192.168.1.5:37123" } });
    const code = screen.getByLabelText("Pairing code");
    fireEvent.change(code, { target: { value: "000000" } });
    fireEvent.keyDown(code, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent("Wrong password");
    expect(done).not.toHaveBeenCalled();

    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.change(screen.getByLabelText("Connect to address"), { target: { value: "192.168.1.5:40000" } });
    fireEvent.keyDown(code, { key: "Enter" });
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(commands.androidPairWifi).toHaveBeenLastCalledWith("192.168.1.5:37123", "123456", "192.168.1.5:40000");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("leaves a dialog opened after Cancel alone when the earlier pairing ends", async () => {
    let answer: (v: never) => void = () => {};
    vi.mocked(commands.androidPairWifi).mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const done = vi.fn();
    render(<AndroidPairDialog />);
    act(() => openAndroidPairDialog());
    fireEvent.change(screen.getByLabelText("Connect to address"), { target: { value: "192.168.1.5:40000" } });
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    act(() => openAndroidPairDialog(done));
    fireEvent.change(screen.getByLabelText("Pairing address"), { target: { value: "10.0.0.2:4000" } });
    await act(async () => answer({ status: "ok", data: [] } as never));
    expect(screen.getByLabelText("Pairing address")).toHaveValue("10.0.0.2:4000");
    expect(done).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  });

  it("connects an already paired device without a code", async () => {
    render(<AndroidPairDialog />);
    act(() => openAndroidPairDialog());
    fireEvent.change(screen.getByLabelText("Connect to address"), { target: { value: "192.168.1.5:40000" } });
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));
    await waitFor(() => expect(commands.androidPairWifi).toHaveBeenLastCalledWith("", "", "192.168.1.5:40000"));
  });
});
