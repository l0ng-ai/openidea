import { describe, expect, it } from "vitest";
import { validateSettings } from "../model/schema";
import { WEB_SERVER_PAGE } from "../pages/webServer";

describe("Web server settings", () => {
  it("defaults to user/user sign-in on 127.0.0.1:8787", () => {
    expect(validateSettings({}).webServer).toEqual({
      username: "user",
      password: "user",
      token: "",
      port: 8787,
      host: "127.0.0.1",
    });
  });
  it("keeps a custom port and host, clamping the port", () => {
    const custom = validateSettings({
      webServer: { port: 9000, host: "0.0.0.0" },
    }).webServer;
    expect(custom).toEqual({
      username: "user",
      password: "user",
      token: "",
      port: 9000,
      host: "0.0.0.0",
    });
    expect(validateSettings({ webServer: { port: 99999 } }).webServer.port).toBe(65535);
  });
  it("lists the start/stop status keywords for search", () => {
    for (const keyword of ["start", "stop", "status", "running"]) {
      expect(WEB_SERVER_PAGE.keywords).toContain(keyword);
    }
  });
  it("offers only the global scope", () => {
    expect(WEB_SERVER_PAGE.projectScope).not.toBe(true);
  });
});
