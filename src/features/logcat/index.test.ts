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
  it("watches the run's device, filtered to the project's app", () => {
    useLogcat.setState({ serial: "emulator-5554", query: "level:error" });
    showAppLog({ serial: "R5GL72BXTLY" });
    expect(useLogcat.getState()).toMatchObject({ serial: "R5GL72BXTLY", query: "package:mine level:error" });
    expect(show).toHaveBeenCalledWith("logcat", true);
  });

  it("keeps a query that already filters to the app, and the device without a serial", () => {
    useLogcat.setState({ serial: "emulator-5554", query: "tag:App package:mine" });
    showAppLog({});
    expect(useLogcat.getState()).toMatchObject({ serial: "emulator-5554", query: "tag:App package:mine" });
    useLogcat.setState({ query: "package:minecraft" });
    showAppLog(null);
    expect(useLogcat.getState().query).toBe("package:mine package:minecraft");
  });
});
