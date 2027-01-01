import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setCommandsRunElsewhere } from "@/platform/choosePath";
import { usePlatform } from "@/platform/platformInfo";
import { disableRemote, enableRemote, forgetRemote, rememberRemote, useRemote } from "@/platform/remote";
import {
  canChangeProjectIcon,
  hasCustomProjectIcon,
  projectIconCandidates,
  setProjectIcon,
  useProjectIcon,
} from "./projectIcon";

/** The disk: each file's base64 content. */
const files = new Map<string, string>();
/** The remote host's disk. */
const hostFiles = new Map<string, string>();
const detect = vi.fn<(root: string) => Promise<string | null>>();
let hostLost = false;
/** What a hostile host puts in place of the image header. */
let hostReply: string | null = null;
let full = false;
/** Whether the host's server is from before `fs_replace_file_bytes`. */
let oldServer = false;

function backend(cmd: string, args: Record<string, string>, disk = files): unknown {
  const read = (path: string) => {
    const data = disk.get(path);
    if (data === undefined) throw { kind: "notFound", message: "missing", data: null };
    return data;
  };
  const save = (path: string, data: string) => {
    if (!path) throw { kind: "notFound", message: "No such file", data: null };
    if (full) throw { kind: "io", message: "No space left", data: null };
    disk.set(path, data);
    return null;
  };
  switch (cmd) {
    case "fs_read_image":
      return `${hostReply ?? "data:image/svg+xml;base64,"}${read(args.path!)}`;
    case "project_detect_icon":
      return detect(args.root!);
    case "fs_read_range":
      return { offset: 0, data: read(args.path!), total: atob(read(args.path!)).length };
    case "fs_copy":
      return save(args.to!, read(args.from!));
    case "fs_replace_file_bytes":
      return save(args.path!, args.data!);
    case "fs_entry_kind":
      if (![...disk.keys()].some((path) => path.startsWith(`${args.path!}\\`)))
        throw { kind: "notFound", message: "No such folder", data: null };
      return "dir";
    case "fs_delete":
      disk.delete(args.path!);
      break;
    case "remote_invoke":
      if (hostLost) throw { kind: "unavailable", message: "Connection lost", data: null };
      if (oldServer && args.cmd === "fs_replace_file_bytes")
        throw { kind: "unavailable", message: "command fs_replace_file_bytes is not available remotely", data: null };
      return Promise.resolve(backend(args.cmd!, JSON.parse(args.args!), hostFiles)).then((value) =>
        JSON.stringify(value),
      );
  }
  return null;
}

beforeEach(() => {
  detect.mockReset().mockResolvedValue(null);
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: () => 0,
    invoke: async (cmd: string, args: Record<string, string>) => backend(cmd, args),
  });
});

afterEach(() => {
  disableRemote();
  files.clear();
  hostFiles.clear();
  hostLost = false;
  hostReply = null;
  localStorage.clear();
  full = false;
  oldServer = false;
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.theme;
});

describe("project icon", () => {
  it("looks in .openidea, then IntelliJ's .idea; the dark variant first in a dark theme", () => {
    expect(projectIconCandidates("/work/app", false)).toEqual([
      "/work/app/.openidea/icon.svg",
      "/work/app/.openidea/icon.png",
      "/work/app/.idea/icon.svg",
      "/work/app/.idea/icon.png",
    ]);
    expect(projectIconCandidates("C:\\work\\app\\", true).slice(0, 2)).toEqual([
      "C:\\work\\app\\.openidea\\icon_dark.svg",
      "C:\\work\\app\\.openidea\\icon.svg",
    ]);
  });

  it("shows an IntelliJ project's icon, and one set by Change Project Icon… over it until reset", async () => {
    files.set("/work/idea/.idea/icon.svg", "aWRlYQ==");
    const { result } = renderHook(() => useProjectIcon("/work/idea"));
    await waitFor(() => expect(result.current).toBe("data:image/svg+xml;base64,aWRlYQ=="));
    // IntelliJ's own icon is not ours to reset.
    expect(hasCustomProjectIcon("/work/idea")).toBe(false);

    files.set("/pics/logo.SVG", "bG9nbw==");
    files.set("/work/idea/.openidea/icon_dark.png", "b2xk");
    await act(() => setProjectIcon("/work/idea", "/pics/logo.SVG"));
    await waitFor(() => expect(result.current).toBe("data:image/svg+xml;base64,bG9nbw=="));
    expect([...files.keys()]).toEqual(["/work/idea/.idea/icon.svg", "/pics/logo.SVG", "/work/idea/.openidea/icon.svg"]);
    expect(hasCustomProjectIcon("/work/idea")).toBe(true);

    await act(() => setProjectIcon("/work/idea", null));
    await waitFor(() => expect(result.current).toBe("data:image/svg+xml;base64,aWRlYQ=="));
    await expect(setProjectIcon("/work/idea", "/pics/logo.gif")).rejects.toThrow("SVG or PNG");
  });

  it("uses a detected image only without a custom icon, and restores it after reset", async () => {
    const root = "/work/detected";
    const icon = "data:image/x-icon;base64,AAABAAEA";
    detect.mockResolvedValue(icon);
    files.set("/pics/logo.svg", "bG9nbw==");
    const { result } = renderHook(() => useProjectIcon(root));
    await waitFor(() => expect(result.current).toBe(icon));
    expect(hasCustomProjectIcon(root)).toBe(false);
    await act(() => setProjectIcon(root, "/pics/logo.svg"));
    await waitFor(() => expect(result.current).toBe("data:image/svg+xml;base64,bG9nbw=="));
    expect(detect).toHaveBeenCalledExactlyOnceWith(root);
    await act(() => setProjectIcon(root, null));
    await waitFor(() => expect(result.current).toBe(icon));
  });

  it("does not let a late detection overwrite a newly chosen icon", async () => {
    const root = "/work/changing";
    let resolve!: (url: string) => void;
    detect.mockReturnValueOnce(new Promise((done) => (resolve = done)));
    const { result } = renderHook(() => useProjectIcon(root));
    await waitFor(() => expect(detect).toHaveBeenCalledWith(root));
    files.set("/pics/mark.svg", "bWFyaw==");
    await act(() => setProjectIcon(root, "/pics/mark.svg"));
    await act(async () => resolve("data:image/png;base64,b2xk"));
    expect(result.current).toBe("data:image/svg+xml;base64,bWFyaw==");
    expect(hasCustomProjectIcon(root)).toBe(true);
  });

  it("keeps the icon when the new one can't be read or written", async () => {
    files.set("/work/app/.openidea/icon.png", "b2xk");
    await expect(setProjectIcon("/work/app", "/pics/gone.svg")).rejects.toThrow();
    expect(files.get("/work/app/.openidea/icon.png")).toBe("b2xk");
    files.set("/pics/logo.svg", "bG9nbw==");
    full = true;
    await expect(setProjectIcon("/work/app", "/pics/logo.svg")).rejects.toThrow();
    expect(files.get("/work/app/.openidea/icon.png")).toBe("b2xk");
  });

  it("keeps the icon when it is picked again", async () => {
    files.set("/work/app/.openidea/icon.svg", "b2xk");
    await setProjectIcon("/work/app", "/work/app/.openidea/icon.svg");
    expect([...files]).toEqual([["/work/app/.openidea/icon.svg", "b2xk"]]);
  });

  it("has none for a remote project or one without an icon", async () => {
    const { result } = renderHook(() => useProjectIcon("ssh://host/work/app"));
    const plain = renderHook(() => useProjectIcon("/work/plain"));
    await waitFor(() => expect(plain.result.current).toBeNull());
    expect(result.current).toBeNull();
  });

  describe("of a WSL project that is not open", () => {
    const location = "wsl://Ubuntu/home/me/app";
    const share = "\\\\wsl.localhost\\Ubuntu\\home\\me\\app";
    const previous = usePlatform.getState().os;
    beforeEach(() => {
      usePlatform.setState({ os: "windows" });
      files.set("C:\\pics\\logo.svg", "bG9nbw==");
    });
    afterEach(() => {
      usePlatform.setState({ os: previous });
      setCommandsRunElsewhere(false);
    });

    it("is copied to the distribution's share on Windows, and shown at once", async () => {
      files.set(`${share}\\main.rs`, "");
      files.set(`${share}\\.openidea\\icon.png`, "b2xk");
      const { result } = renderHook(() => useProjectIcon(location));
      expect(canChangeProjectIcon(location)).toBe(true);
      await act(() => setProjectIcon(location, "C:\\pics\\logo.svg"));
      expect(result.current).toBe("data:image/svg+xml;base64,bG9nbw==");
      expect([...files.keys()].filter((path) => path.includes(".openidea"))).toEqual([`${share}\\.openidea\\icon.svg`]);
    });

    it("is not read from the share by a list, which would start the distribution", async () => {
      files.set(`${share}\\.openidea\\icon.svg`, "bG9nbw==");
      const plain = renderHook(() => useProjectIcon("/work/plain"));
      const { result } = renderHook(() => useProjectIcon(location));
      await waitFor(() => expect(plain.result.current).toBeNull());
      expect(result.current).toBeNull();
    });

    it("does not bring back a project folder that is gone", async () => {
      await expect(setProjectIcon(location, "C:\\pics\\logo.svg")).rejects.toThrow("No such folder");
      expect([...files.keys()]).toEqual(["C:\\pics\\logo.svg"]);
    });

    it("can't be changed off Windows, from a phone, or for other remote projects", () => {
      expect(canChangeProjectIcon("ssh://host/work/app")).toBe(false);
      setCommandsRunElsewhere(true);
      expect(canChangeProjectIcon(location)).toBe(false);
      setCommandsRunElsewhere(false);
      usePlatform.setState({ os: "linux" });
      expect(canChangeProjectIcon(location)).toBe(false);
    });
  });

  describe("of the remote project open in the window", () => {
    const location = "wsl://Ubuntu/home/me/app";
    const COMMANDS = ["fs_read_image", "fs_replace_file_bytes", "fs_delete"];
    const connect = (commands = COMMANDS) =>
      enableRemote({
        target: { kind: "wsl", distro: "Ubuntu" },
        root: "/home/me/app",
        host: "Ubuntu",
        os: "linux",
        commands,
      });

    it.each([
      ["data:image/webp;base64,UklGRg==", "data:image/webp;base64,UklGRg=="],
      ["https://example.org/track.png", null],
    ])("only uses inline images detected on the project host: %s", async (reply, expected) => {
      const root = expected ? "/home/me/web" : "/home/me/external";
      enableRemote({
        target: { kind: "wsl", distro: "Ubuntu" },
        root,
        host: "Ubuntu",
        os: "linux",
        commands: [...COMMANDS, "project_detect_icon"],
      });
      detect.mockResolvedValue(reply);
      const { result } = renderHook(() => useProjectIcon(`wsl://Ubuntu${root}`));
      await waitFor(() => expect(detect).toHaveBeenCalledExactlyOnceWith(root));
      expect(result.current).toBe(expected);
      expect(JSON.stringify(localStorage)).not.toContain("example.org");
    });

    it("is read from its host, once connected", async () => {
      hostFiles.set("/home/me/app/.idea/icon.svg", "aWRlYQ==");
      const { result } = renderHook(() => useProjectIcon(location));
      expect(result.current).toBeNull();
      act(() => connect());
      await waitFor(() => expect(result.current).toBe("data:image/svg+xml;base64,aWRlYQ=="));
      await waitFor(() => expect(canChangeProjectIcon(location)).toBe(true));
      expect(canChangeProjectIcon("wsl://Ubuntu/home/me/other")).toBe(false);
    });

    it("is copied from this computer to its host, and removed there", async () => {
      connect();
      files.set("C:\\pics\\logo.svg", "bG9nbw==");
      const { result } = renderHook(() => useProjectIcon(location));
      await waitFor(() => expect(canChangeProjectIcon(location)).toBe(true));
      await act(() => setProjectIcon(location, "C:\\pics\\logo.svg"));
      await waitFor(() => expect(result.current).toBe("data:image/svg+xml;base64,bG9nbw=="));
      expect([...hostFiles.keys()]).toEqual(["/home/me/app/.openidea/icon.svg"]);
      expect([...files.keys()]).toEqual(["C:\\pics\\logo.svg"]);
      expect(hasCustomProjectIcon(location)).toBe(true);

      await act(() => setProjectIcon(location, null));
      await waitFor(() => expect(result.current).toBeNull());
      expect(hostFiles.size).toBe(0);
    });

    it("stays as last seen while the project is not open, and is read again when it opens", async () => {
      hostFiles.set("/home/me/seen/.idea/icon.svg", "b2xk");
      const seen = "wsl://Ubuntu/home/me/seen";
      const open = () =>
        enableRemote({
          target: { kind: "wsl", distro: "Ubuntu" },
          root: "/home/me/seen",
          host: "Ubuntu",
          os: "linux",
          commands: COMMANDS,
        });
      // Each window has its own copy of the module.
      const newWindow = async () => {
        vi.resetModules();
        const [icon, remote] = [await import("./projectIcon"), await import("@/platform/remote")];
        return {
          icon,
          enable: () => remote.enableRemote(useRemote.getState().session!),
          disable: remote.disableRemote,
        };
      };
      open();
      const first = await newWindow();
      first.enable();
      const opened = renderHook(() => first.icon.useProjectIcon(seen));
      await waitFor(() => expect(opened.result.current).toBe("data:image/svg+xml;base64,b2xk"));
      act(() => first.disable());
      expect(opened.result.current).toBe("data:image/svg+xml;base64,b2xk");

      hostLost = true;
      const second = await newWindow();
      second.enable();
      const offline = renderHook(() => second.icon.useProjectIcon(seen));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(offline.result.current).toBe("data:image/svg+xml;base64,b2xk");
      second.disable();

      hostLost = false;
      hostFiles.clear();
      const third = await newWindow();
      third.enable();
      const removed = renderHook(() => third.icon.useProjectIcon(seen));
      expect(removed.result.current).toBe("data:image/svg+xml;base64,b2xk");
      await waitFor(() => expect(removed.result.current).toBeNull());
      third.disable();
    });

    it("can't be changed when the server is too old, though the session lists the command", async () => {
      oldServer = true;
      hostFiles.set("/home/me/app/.idea/icon.svg", "aWRlYQ==");
      connect();
      renderHook(() => useProjectIcon(location));
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(canChangeProjectIcon(location)).toBe(false);
    });

    it("is never written to this computer when the host is too old", async () => {
      connect(["fs_read_image"]);
      files.set("C:\\pics\\logo.svg", "bG9nbw==");
      await expect(setProjectIcon(location, "C:\\pics\\logo.svg")).rejects.toThrow("can't be changed");
      expect(files.size).toBe(1);
      expect(canChangeProjectIcon(location)).toBe(false);
    });

    it("keeps the initials when the host is too old to read it, without reading this computer", async () => {
      files.set("/home/me/app/.idea/icon.svg", "bG9jYWw=");
      connect([]);
      const { result } = renderHook(() => useProjectIcon(location));
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(result.current).toBeNull();
    });

    it("is ignored when the host answers with anything but an image", async () => {
      hostFiles.set("/home/me/app/.idea/icon.svg", "eA==");
      hostReply = "https://example.com/?";
      connect();
      const { result } = renderHook(() => useProjectIcon(location));
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(result.current).toBeNull();
      expect(JSON.stringify(localStorage)).not.toContain("example.com");
    });

    describe("when it is large", () => {
      const large = "A".repeat(200_000);
      const small = "data:image/png;base64,c21hbGw=";
      let decoded: () => void;
      let damaged = false;
      const draw = vi.fn();
      beforeEach(() => {
        damaged = false;
        draw.mockClear();
        vi.stubGlobal(
          "Image",
          class {
            src = "";
            naturalWidth = 1024;
            naturalHeight = 512;
            decode = () =>
              new Promise<void>((resolve, reject) => {
                decoded = () => (damaged ? reject(new Error("damaged")) : resolve());
              });
          },
        );
        vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: draw } as never);
        vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(small);
      });
      afterEach(() => vi.restoreAllMocks());

      /** Its own project per test: what a window knows of an icon outlives the connection. */
      const open = async (root: string) => {
        hostFiles.set(`${root}/.openidea/icon.svg`, large);
        enableRemote({
          target: { kind: "wsl", distro: "Ubuntu" },
          root,
          host: "Ubuntu",
          os: "linux",
          commands: COMMANDS,
        });
        const { result } = renderHook(() => useProjectIcon(`wsl://Ubuntu${root}`));
        await waitFor(() => expect(result.current).toBe(`data:image/svg+xml;base64,${large}`));
        return result;
      };

      it("is seen at a smaller size, undistorted, while the project is not open", async () => {
        const result = await open("/home/me/large1");
        await act(async () => decoded());
        act(() => disableRemote());
        expect(result.current).toBe(small);
        expect(draw).toHaveBeenCalledExactlyOnceWith(expect.anything(), 0, 32, 128, 64);
      });

      it("leaves the initials when it can't be drawn", async () => {
        damaged = true;
        const result = await open("/home/me/large2");
        await act(async () => decoded());
        act(() => disableRemote());
        expect(result.current).toBeNull();
      });

      it("does not come back when it was reset meanwhile", async () => {
        const result = await open("/home/me/large3");
        await waitFor(() => expect(canChangeProjectIcon("wsl://Ubuntu/home/me/large3")).toBe(true));
        await act(() => setProjectIcon("wsl://Ubuntu/home/me/large3", null));
        await waitFor(() => expect(result.current).toBeNull());
        await act(async () => decoded());
        act(() => disableRemote());
        expect(result.current).toBeNull();
      });
    });

    it("is kept per host, and forgotten with the recent project", async () => {
      const recent = (distro: string) =>
        ({
          target: { kind: "wsl", distro },
          path: "/home/me/recent",
          name: "app",
          host: distro,
          openedAtMs: 1,
        }) as const;
      rememberRemote(recent("Debian"));
      rememberRemote(recent("Ubuntu"));
      hostFiles.set("/home/me/recent/.idea/icon.svg", "aWRlYQ==");
      enableRemote({ ...recent("Ubuntu"), root: "/home/me/recent", os: "linux", commands: COMMANDS });
      const { result } = renderHook(() => useProjectIcon("wsl://Ubuntu/home/me/recent"));
      await waitFor(() => expect(result.current).not.toBeNull());
      act(() => disableRemote());
      expect(result.current).not.toBeNull();
      expect(renderHook(() => useProjectIcon("wsl://Debian/home/me/recent")).result.current).toBeNull();

      forgetRemote({ kind: "wsl", distro: "Debian" }, "/home/me/recent");
      expect(renderHook(() => useProjectIcon("wsl://Ubuntu/home/me/recent")).result.current).not.toBeNull();
      forgetRemote({ kind: "wsl", distro: "Ubuntu" }, "/home/me/recent");
      expect(renderHook(() => useProjectIcon("wsl://Ubuntu/home/me/recent")).result.current).toBeNull();
    });
  });
});
