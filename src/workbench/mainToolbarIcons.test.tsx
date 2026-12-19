import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Icon } from "@/ui";

const ipc = vi.hoisted(() => ({
  files: new Map<string, string>(),
  remote: false,
  local: [] as string[],
  desktop: [] as string[],
}));
const read = (path: string) => {
  const content = ipc.files.get(path);
  return content === undefined ? Promise.reject(new Error("not found")) : Promise.resolve(content);
};
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  call: (result: Promise<string>) => result,
  callDesktop: (command: string, { path }: { path: string }) => {
    ipc.desktop.push(`${command} ${path}`);
    return read(path);
  },
  commands: {
    fsReadSvgIcon: (path: string) => (ipc.local.push(`fs_read_svg_icon ${path}`), read(path)),
    fsReadImage: (path: string) => (ipc.local.push(`fs_read_image ${path}`), read(path)),
  },
}));
vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  isRemoteWindow: () => ipc.remote,
}));
const { readIconFile } = await import("./mainToolbar");

const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
let decodes: boolean;

beforeEach(() => {
  ipc.files.clear();
  ipc.remote = false;
  ipc.local = [];
  ipc.desktop = [];
  decodes = true;
  // jsdom has no decode().
  HTMLImageElement.prototype.decode = () => (decodes ? Promise.resolve() : Promise.reject(new Error("broken")));
});
afterEach(() => {
  delete (HTMLImageElement.prototype as Partial<HTMLImageElement>).decode;
});

describe("main toolbar icon files", () => {
  it("draws an SVG whose shapes rely on the default fill", async () => {
    ipc.files.set(
      "/icons/a.svg",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M1 1h14v14H1z"/></svg>',
    );
    const name = (await readIconFile("/icons/a.svg"))!;
    const { container } = render(<Icon name={name} />);
    expect(container.querySelector("g")?.getAttribute("fill")).toBe("#000");
  });

  it("uses <name>_dark.svg beside the file in dark themes", async () => {
    ipc.files.set("/icons/d.svg", '<svg viewBox="0 0 16 16"><path d="M1 1h1"/></svg>');
    ipc.files.set("/icons/d_dark.svg", '<svg viewBox="0 0 16 16"><path fill="#fff" d="M1 1h1"/></svg>');
    const name = (await readIconFile("/icons/d.svg"))!;
    document.documentElement.dataset.theme = "dark";
    try {
      const { container } = render(<Icon name={name} />);
      expect(container.innerHTML).toContain("#fff");
    } finally {
      delete document.documentElement.dataset.theme;
    }
  });

  it("refuses a PNG that doesn't decode", async () => {
    ipc.files.set("/icons/bad.png", "data:image/png;base64,SGk=");
    decodes = false;
    expect(await readIconFile("/icons/bad.png")).toBeNull();
    decodes = true;
    ipc.files.set("/icons/good.png", png);
    expect(await readIconFile("/icons/good.png")).toBe(png);
  });

  it("reads a file picked again, which may have changed", async () => {
    ipc.files.set("/icons/b.svg", '<svg viewBox="0 0 16 16"><path d="M1 1h1"/></svg>');
    const first = await readIconFile("/icons/b.svg");
    ipc.files.set("/icons/b.svg", '<svg viewBox="0 0 16 16"><path d="M2 2h2"/></svg>');
    expect(await readIconFile("/icons/b.svg")).toBe(first);
    const second = await readIconFile("/icons/b.svg", true);
    expect(second).not.toBe(first);
    expect(await readIconFile("/icons/b.svg")).toBe(second);
  });

  it("reads the file on the desktop in a remote window", async () => {
    ipc.remote = true;
    ipc.files.set("/Users/me/c.svg", '<svg viewBox="0 0 16 16"><path d="M3 3h3"/></svg>');
    ipc.files.set("/Users/me/c.png", png);
    await readIconFile("/Users/me/c.svg");
    await readIconFile("/Users/me/c.png");
    expect(ipc.desktop).toEqual([
      "fs_read_svg_icon /Users/me/c.svg",
      "fs_read_svg_icon /Users/me/c_dark.svg",
      "fs_read_image /Users/me/c.png",
    ]);
    expect(ipc.local).toEqual([]);
  });
});
