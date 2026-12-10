import { beforeEach, describe, expect, it, vi } from "vitest";
import { watchAspireDashboard } from "./aspireDashboard";

const notify = vi.fn();
const open = vi.fn();
vi.mock("./contributions", () => ({ notifications: () => ({ notify }) }));
vi.mock("@/platform/openUrl", () => ({ openExternalUrl: (url: string) => open(url) }));

const URL = "https://localhost:17052/login?t=f9cd36cda4d272ccb9c82b24658123dd";

/** The URL the notification's action opens after `chunks`, or null without a notification. */
function offered(...chunks: string[]): string | null {
  const watch = watchAspireDashboard("aspire:run1", "AppHost");
  for (const chunk of chunks) watch(chunk);
  expect(notify.mock.calls.length).toBeLessThanOrEqual(1);
  notify.mock.calls[0]?.[0].actions[0].run();
  return open.mock.calls[0]?.[0] ?? null;
}

beforeEach(() => vi.clearAllMocks());

describe("watchAspireDashboard", () => {
  it.each([
    [
      "the AppHost's log line",
      `info: Aspire.Hosting.DistributedApplication[0]\n      Login to the dashboard at ${URL}\n`,
    ],
    ["the Aspire CLI's table", `\n   Dashboard:  ${URL}   \n`],
    ["a Windows line ending", `Login to the dashboard at ${URL}\r\n`],
    ["a coloured line", `Login to the dashboard at \x1b[36m${URL}\x1b[0m\n`],
    // 60 columns: the CLI wraps the text, and each half links to the whole URL.
    [
      "a wrapped terminal hyperlink",
      `\x1b[1;38;5;2mDashboard\x1b[0m:  \x1b]8;id=12;${URL}\x1b\\https://localhost:17052/login?t=f9cd36cda4\x1b]8;;\x1b\\   \r\n` +
        `               \x1b]8;id=12;${URL}\x1b\\d272ccb9c82b24658123dd\x1b]8;;\x1b\\\r\n`,
    ],
    ["a hyperlink ended by BEL", `\x1b]8;;${URL}\x07Dashboard\x1b]8;;\x07\n`],
  ])("reads %s", (_, output) => {
    expect(offered(output)).toBe(URL);
  });

  it("waits for the rest of a URL split between chunks", () => {
    expect(offered(`Dashboard:  ${URL.slice(0, -10)}`)).toBeNull();
    expect(offered(`Dashboard:  ${URL.slice(0, 20)}`, URL.slice(20, -10), `${URL.slice(-10)}\n`)).toBe(URL);
  });

  it("finds the URL after a flood of output", () => {
    expect(offered("x".repeat(100_000), `\nLogin to the dashboard at ${URL}\n`)).toBe(URL);
  });

  it("offers once, however often the URL is printed", () => {
    expect(offered(`Login to the dashboard at ${URL}\n`, `      - Login URL:  ${URL}\n`)).toBe(URL);
    expect(notify).toHaveBeenCalledOnce();
  });

  it.each([
    ["a listening address", "Now listening on: https://localhost:17052\n"],
    ["a dashboard without login", "      - Dashboard:  http://localhost:15247\n"],
    ["a login page without a token", "See http://localhost:3000/login for details\n"],
  ])("ignores %s", (_, output) => {
    expect(offered(output)).toBeNull();
  });
});
