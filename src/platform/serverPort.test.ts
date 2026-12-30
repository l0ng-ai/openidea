// ------------------- AI GENERATED CODE START [TAG-AICODE] -------------------
import { describe, expect, it } from "vitest";
import { springBootStartupEvent, startedServer } from "./serverPort";

describe("BES startup output", () => {
  // Only the web server announces the application port and servlet context together.
  const message = "Server listening on port(s): 8081 (http) with context path";
  const line = `INFO c.b.e.springboot.embedded.BesWebServer - ${message}`;

  it("reports the root context and marks the application ready", () => {
    expect(startedServer(`${line} ''`)).toEqual({ port: 8081, path: "" });
    expect(springBootStartupEvent(`${line} ''`)).toBe("ready");
  });

  it("preserves a non-root servlet context", () => {
    expect(startedServer(`${line} '/demo'`)).toEqual({ port: 8081, path: "/demo" });
  });

  it("ignores unrelated listeners and invalid ports", () => {
    expect(startedServer(`OtherServer - ${message} ''`)).toBeNull();
    expect(startedServer("BesWebServer - Started HTTP listener bound to 0.0.0.0:8081")).toBeNull();
    expect(startedServer(line.replace("8081", "65536"))).toBeNull();
  });
});
// ------------------- AI GENERATED CODE END [TAG-AICODE] -------------------
