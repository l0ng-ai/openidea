import { afterEach, describe, expect, it, vi } from "vitest";
import { provideToolWindowService } from "@/workbench/contributions";
import { showAppLog } from "./index";
import { useLogcat } from "./store";

const show = vi.fn();
provideToolWindowService({ show } as never);

afterEach(() => {
  useLogcat.setState({ serial: null, query: "" });
  show.mockClear();
});

describe("Logcat for the app a run started", () => {
  it("watches the run's device and keeps the query", () => {
    useLogcat.setState({ serial: "emulator-5554", query: "level:error" });
    showAppLog({ serial: "R5GL72BXTLY" });
    expect(useLogcat.getState()).toMatchObject({ serial: "R5GL72BXTLY", query: "level:error" });
    expect(show).toHaveBeenCalledWith("logcat", true);
  });

  it("keeps the device without a serial", () => {
    useLogcat.setState({ serial: "emulator-5554", query: "" });
    showAppLog({});
    showAppLog(null);
    expect(useLogcat.getState()).toMatchObject({ serial: "emulator-5554", query: "" });
    expect(show).toHaveBeenCalledTimes(2);
  });
});
