import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageText, messageLinks, sourceSet } from "./MessageText";

const nav = vi.hoisted(() => ({
  nameCandidates: vi.fn(async (): Promise<string[]> => []),
  openTarget: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
  openPopup: vi.fn(),
}));
vi.mock("@/features/run/navigate", () => ({
  nameCandidates: nav.nameCandidates,
  openTarget: nav.openTarget,
  openUrl: nav.openUrl,
}));
vi.mock("@/editor/lsp/navigation", () => ({
  locationItems: async (locs: { path: string }[]) => locs.map((l, i) => ({ id: `${i}`, label: l.path })),
}));
vi.mock("@/editor/lsp/popupStore", () => ({ openPopup: nav.openPopup }));

/** The linked text and the file it resolves by. */
const frames = (message: string) =>
  messageLinks(message).map((link) =>
    link.kind === "url"
      ? { text: message.slice(link.start, link.end), url: link.url }
      : {
          text: message.slice(link.start, link.end),
          path: link.target.path,
          line: link.target.line,
          className: link.target.className,
        },
  );

describe("Logcat stack frame links", () => {
  it("links a Kotlin and a Java frame to the file under its package", () => {
    expect(frames("\tat com.example.app.MainActivity.onCreate(MainActivity.kt:42)")).toEqual([
      {
        text: "MainActivity.kt:42",
        path: "com/example/app/MainActivity.kt",
        line: 42,
        className: "com.example.app.MainActivity",
      },
    ]);
    expect(frames("at com.example.app.data.Repo.load(Repo.java:7)")[0]).toMatchObject({
      path: "com/example/app/data/Repo.java",
      line: 7,
    });
  });

  it("links inner classes, lambdas and Kotlin file-level functions to their source file", () => {
    expect(frames("at com.example.app.Outer$Inner.run(Outer.kt:12)")[0]).toMatchObject({
      path: "com/example/app/Outer.kt",
      className: "com.example.app.Outer$Inner",
    });
    expect(frames("at com.example.app.Repo$load$1.invokeSuspend(Repo.kt:30)")[0]).toMatchObject({
      path: "com/example/app/Repo.kt",
      line: 30,
    });
    expect(frames("at com.example.app.Repo.lambda$load$0(Repo.java:31)")[0]).toMatchObject({
      path: "com/example/app/Repo.java",
    });
    expect(frames("at com.example.app.UtilsKt.format(Utils.kt:5)")[0]).toMatchObject({
      path: "com/example/app/Utils.kt",
      className: "com.example.app.UtilsKt",
    });
  });

  it("leaves frames without a line as plain text", () => {
    expect(frames("at com.example.app.Gen.run(Unknown Source:2)")).toEqual([]);
    expect(frames("at com.example.app.Gen.run(Unknown Source)")).toEqual([]);
    expect(frames("at java.lang.Thread.sleep(Native Method)")).toEqual([]);
    expect(frames("... 12 more")).toEqual([]);
    expect(frames("Caused by: java.lang.IllegalStateException: boom")).toEqual([]);
  });

  it("links a framework frame too: its class decides when it is opened", () => {
    expect(frames("at android.app.Activity.performCreate(Activity.java:8595)")[0]).toMatchObject({
      className: "android.app.Activity",
    });
  });

  it("links URLs, not device paths", () => {
    expect(frames("see https://developer.android.com/guide.")).toEqual([
      { text: "https://developer.android.com/guide", url: "https://developer.android.com/guide" },
    ]);
    expect(frames("Failed to open /data/app/~~x/base.apk:12")).toEqual([]);
    expect(frames("dlopen failed: libfoo.so:3 not found")).toEqual([]);
  });
});

describe("opening a frame", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });
  const frame = "at com.example.app.Config.load(Config.kt:9)";

  it("opens the one project file (or the library source) directly", async () => {
    nav.nameCandidates.mockResolvedValueOnce(["/p/app/src/main/java/com/example/app/Config.kt"]);
    render(<MessageText message={frame} />);
    fireEvent.click(screen.getByRole("link", { name: "Config.kt:9" }));
    await waitFor(() => expect(nav.openTarget).toHaveBeenCalledTimes(1));
    expect(nav.openPopup).not.toHaveBeenCalled();
  });

  it("offers a chooser when two source sets have the class", async () => {
    const paths = ["/p/app/src/free/java/com/example/app/Config.kt", "/p/app/src/paid/java/com/example/app/Config.kt"];
    nav.nameCandidates.mockResolvedValueOnce(paths);
    render(<MessageText message={frame} />);
    fireEvent.click(screen.getByRole("link", { name: "Config.kt:9" }));
    await waitFor(() => expect(nav.openPopup).toHaveBeenCalledTimes(1));
    expect(nav.openPopup.mock.calls[0]![0]).toMatchObject({
      kind: "list",
      title: "Choose Target File",
      items: paths.map((label) => ({ label })),
    });
    expect(nav.openTarget).not.toHaveBeenCalled();
  });

  it("opens a frame from the keyboard", async () => {
    nav.nameCandidates.mockResolvedValueOnce(["/p/app/src/main/java/com/example/app/Config.kt"]);
    render(<MessageText message={frame} />);
    const link = screen.getByRole("link", { name: "Config.kt:9" });
    expect(link.tabIndex).toBe(0);
    link.focus();
    fireEvent.keyDown(link, { key: "Enter" });
    await waitFor(() => expect(nav.openTarget).toHaveBeenCalledTimes(1));
  });

  it("renders a message without frames as plain text", () => {
    render(<MessageText message="Displayed com.example.app/.Main: +312ms" />);
    expect(screen.queryByRole("link")).toBeNull();
  });
});

it("names a candidate by its source set", () => {
  expect(sourceSet("/p/app/src/free/kotlin/com/example/app/Config.kt", "/p")).toBe("app/src/free");
  expect(sourceSet("/p/core/src/main/java/com/example/core/Notes.java", "/p")).toBe("core/src/main");
  expect(sourceSet("/p/scripts/Tool.kt", "/p")).toBe("scripts");
});
