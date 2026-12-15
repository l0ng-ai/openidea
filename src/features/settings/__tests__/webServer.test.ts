import { describe, expect, it } from "vitest";
import { validateSettings } from "../model/schema";
import { WEB_SERVER_PAGE } from "../pages/webServer";

describe("Web server settings", () => {
  it("has no built-in password and no fixed listener", () => {
    expect(validateSettings({}).webServer).toEqual({ username: "", password: "", token: "", port: null, host: null });
  });
  it("keeps the values as written and drops an out-of-range port", () => {
    const custom = validateSettings({
      webServer: { username: "alice", password: " p ", token: "t", port: 9000, host: "0.0.0.0" },
    }).webServer;
    expect(custom).toEqual({ username: "alice", password: " p ", token: "t", port: 9000, host: "0.0.0.0" });
    expect(validateSettings({ webServer: { port: 99999 } }).webServer.port).toBeNull();
  });
  it("offers only the global scope", () => {
    expect(WEB_SERVER_PAGE.projectScope).not.toBe(true);
  });
});
