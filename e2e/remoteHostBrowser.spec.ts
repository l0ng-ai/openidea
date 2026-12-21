/** End-to-end tests for direct SSH host browsing, path navigation, drag-in, and macOS drag-out. */
import { test, expect, stubDesktop } from "./fixtures";
import type { Page } from "@playwright/test";

interface DragCall {
  source: unknown;
  items: { path: string; name: string; isDir: boolean }[];
}

async function setupDirectSshHost(page: Page) {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const settingsModule = "/src/platform/remoteSettings.ts";
    const routeModule = "/src/platform/tauriCore.ts";
    const platformModule = "/src/platform/platformInfo.ts";
    const [{ useProject }, { DEFAULT_SSH_CONFIG }, { setInvokeRoute }, { usePlatform }] = await Promise.all([
      import(/* @vite-ignore */ projectModule),
      import(/* @vite-ignore */ settingsModule),
      import(/* @vite-ignore */ routeModule),
      import(/* @vite-ignore */ platformModule),
    ]);
    usePlatform.setState({ os: "macos" });
    const entry = (path: string, isDir: boolean) => ({
      path,
      name: path.split("/").at(-1)!,
      isDir,
      isSymlink: false,
      size: isDir ? 0 : 128,
      mtime: null,
      permissions: isDir ? "rwxr-xr-x" : "rw-r--r--",
    });
    const state = {
      uploads: [] as { connection: unknown; paths: string[]; target: string; replace: boolean }[],
      drags: [] as DragCall[],
      resolved: [] as string[],
      listings: {
        "/home/dev": [entry("/home/dev/logs", true), entry("/home/dev/notes.txt", false)],
        "/home/dev/logs": [entry("/home/dev/logs/app.log", false)],
        "/var": [entry("/var/log", true)],
        "/var/log": [entry("/var/log/syslog", false)],
      } as Record<string, ReturnType<typeof entry>[]>,
    };
    (window as unknown as { sshBrowserDemo: typeof state }).sshBrowserDemo = state;
    setInvokeRoute((command: string, args?: Record<string, unknown>) => {
      if (command === "remote_resolve_root") {
        const requested = String(args?.path ?? "~");
        state.resolved.push(requested);
        return Promise.resolve(requested === "~" ? "/home/dev" : requested);
      }
      if (command === "remote_list") return Promise.resolve(state.listings[String(args?.path)] ?? []);
      if (command === "remote_upload_into") {
        const upload = args as unknown as {
          connection: unknown;
          paths: string[];
          target: string;
          replace: boolean;
        };
        state.uploads.push({
          connection: upload.connection,
          paths: [...upload.paths],
          target: upload.target,
          replace: upload.replace,
        });
        for (const source of upload.paths) {
          const name = source
            .replace(/[\\/]+$/, "")
            .split(/[\\/]/)
            .at(-1)!;
          const entries = (state.listings[upload.target] ??= []);
          if (!entries.some((e) => e.name === name)) entries.push(entry(`${upload.target}/${name}`, false));
        }
        return Promise.resolve({ files: upload.paths.length, skipped: 0, errors: [] });
      }
      if (command === "window_drag_remote_files") {
        const payload = args as unknown as DragCall;
        state.drags.push({ source: payload.source, items: payload.items });
        return Promise.resolve(true);
      }
      return null;
    });
    useProject.setState({
      settings: {
        ...useProject.getState().settings,
        ssh: {
          configs: [{ ...DEFAULT_SSH_CONFIG, id: "prod", name: "Prod Box", host: "prod.example", user: "dev" }],
        },
        deployment: { servers: [], groups: [], defaultServer: "" },
      },
    });
  });
}

const demo = (page: Page) =>
  page.evaluate(
    () =>
      (
        window as unknown as {
          sshBrowserDemo: {
            uploads: { connection: unknown; paths: string[]; target: string; replace: boolean }[];
            drags: DragCall[];
            resolved: string[];
          };
        }
      ).sshBrowserDemo,
  );

test("Browse SSH Host opens an SSH configuration directly without Deployment servers and navigates paths", async ({
  workbench: page,
}, info) => {
  await setupDirectSshHost(page);
  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("ssh.browseHost", "prod");
  });

  const remote = page.getByRole("tree", { name: "Remote files" });
  await expect(remote.getByRole("treeitem", { name: "notes.txt", exact: true })).toBeVisible();
  const pathInput = page.getByRole("textbox", { name: "Remote path" });
  await expect(pathInput).toHaveValue("/home/dev");

  // Navigate to /var/log via the editable remote path bar.
  await pathInput.fill("/var/log");
  await pathInput.press("Enter");
  await expect(remote.getByRole("treeitem", { name: "syslog", exact: true })).toBeVisible();

  // Navigate up via Parent Folder button, then back home via Home Folder (~) button.
  await page.getByRole("button", { name: "Parent Folder" }).click();
  await expect(pathInput).toHaveValue("/var");
  await expect(remote.getByRole("treeitem", { name: "log", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Home Folder" }).click();
  await expect(pathInput).toHaveValue("/home/dev");
  await expect(remote.getByRole("treeitem", { name: "notes.txt", exact: true })).toBeVisible();

  // Direct SSH targets have no deployment mappings: Sync with Local… stays disabled on the toolbar and omitted from context menus.
  await expect(page.getByRole("button", { name: "Sync with Local…" })).toBeDisabled();
  await remote.getByRole("treeitem", { name: "notes.txt", exact: true }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Download to…", exact: true })).toBeEnabled();
  await expect(page.getByRole("menuitem", { name: "Sync with Local…", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.screenshot({ path: info.outputPath("ssh-remote-browser-light.png"), animations: "disabled" });
  await page.evaluate(async () => {
    const themeModule = "/src/workbench/theme.ts";
    const { setTheme } = await import(/* @vite-ignore */ themeModule);
    await setTheme("dark");
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.screenshot({ path: info.outputPath("ssh-remote-browser-dark.png"), animations: "disabled" });
});

test("Direct SSH host browser supports desktop drag-in uploads and macOS file-promise drag-out", async ({
  workbench: page,
}) => {
  await setupDirectSshHost(page);
  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("ssh.browseHost", "prod");
  });

  const remote = page.getByRole("tree", { name: "Remote files" });
  const logsFolder = remote.getByRole("treeitem", { name: "logs", exact: true });
  await expect(logsFolder).toBeVisible();
  await logsFolder.dblclick();
  await expect(remote.getByRole("treeitem", { name: "app.log", exact: true })).toBeVisible();

  // Drag a desktop file into the remote logs folder.
  const folderBox = (await logsFolder.boundingBox())!;
  await page.evaluate(
    async ({ x, y }) => {
      const module = "/src/workbench/fileDrop.ts";
      const { handleFileDrop } = await import(/* @vite-ignore */ module);
      await handleFileDrop(["/Users/dev/Desktop/release.tar.gz"], x, y);
    },
    { x: folderBox.x + 60, y: folderBox.y + folderBox.height / 2 },
  );
  await expect(remote.getByRole("treeitem", { name: "release.tar.gz", exact: true })).toBeVisible();
  expect((await demo(page)).uploads).toEqual([
    {
      connection: { kind: "sftp", ssh: "prod" },
      paths: ["/Users/dev/Desktop/release.tar.gz"],
      target: "/home/dev/logs",
      replace: false,
    },
  ]);

  // Drag a remote file out of the window viewport to hand off to NSFilePromiseProvider.
  const notes = remote.getByRole("treeitem", { name: "notes.txt", exact: true });
  const notesBox = (await notes.boundingBox())!;
  const viewport = page.viewportSize()!;
  await page.mouse.move(notesBox.x + 40, notesBox.y + notesBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(notesBox.x + 70, notesBox.y + notesBox.height / 2, { steps: 5 });
  await page.mouse.move(viewport.width + 20, notesBox.y + notesBox.height / 2, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => (await demo(page)).drags.length).toBe(1);
  expect((await demo(page)).drags[0]).toEqual({
    source: { kind: "connection", connection: { kind: "sftp", ssh: "prod" } },
    items: [{ path: "/home/dev/notes.txt", name: "notes.txt", isDir: false }],
  });
});

test("SSH remote development Project view drags selected files and folders out via NSFilePromiseProvider", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const remoteModule = "/src/platform/remote.ts";
    const platformModule = "/src/platform/platformInfo.ts";
    const routeModule = "/src/platform/tauriCore.ts";
    const [{ useRemote }, { usePlatform }, { setInvokeRoute }] = await Promise.all([
      import(/* @vite-ignore */ remoteModule),
      import(/* @vite-ignore */ platformModule),
      import(/* @vite-ignore */ routeModule),
    ]);
    usePlatform.setState({ os: "macos" });
    useRemote.setState({
      session: {
        target: { kind: "ssh", config: "prod" },
        host: "prod.example",
        root: "/dev/acme-api",
        os: "linux",
        displayName: "acme-api",
        serverVersion: "0.1.58",
        commands: [],
        idlePolicy: null,
        takenOver: false,
      } as never,
    });
    const drags: DragCall[] = [];
    (window as unknown as { remoteProjectDrags: DragCall[] }).remoteProjectDrags = drags;
    setInvokeRoute((command: string, args?: Record<string, unknown>) => {
      if (command === "window_drag_remote_files") {
        const payload = args as unknown as DragCall;
        drags.push({ source: payload.source, items: payload.items });
        return Promise.resolve(true);
      }
      return null;
    });
  });

  const project = page.getByRole("tree", { name: "Project", exact: true });
  const readme = project.getByRole("treeitem", { name: "README.md", exact: true });
  await expect(readme).toBeVisible();
  const box = (await readme.boundingBox())!;
  await page.mouse.move(box.x + 50, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + box.height / 2, { steps: 5 });
  await page.mouse.move(-20, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();

  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { remoteProjectDrags: DragCall[] }).remoteProjectDrags.length),
    )
    .toBe(1);
  const drags = await page.evaluate(() => (window as unknown as { remoteProjectDrags: DragCall[] }).remoteProjectDrags);
  expect(drags[0]).toEqual({
    source: { kind: "remoteProject" },
    items: [{ path: "/dev/acme-api/README.md", name: "README.md", isDir: false }],
  });
});

test("Browse P2P Host opens a paired P2P host, supports macOS drag-out, and renders light and dark themes", async ({
  workbench: page,
}, info) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const settingsModule = "/src/platform/remoteSettings.ts";
    const routeModule = "/src/platform/tauriCore.ts";
    const platformModule = "/src/platform/platformInfo.ts";
    const [{ useProject }, { DEFAULT_SSH_CONFIG }, { setInvokeRoute }, { usePlatform }] = await Promise.all([
      import(/* @vite-ignore */ projectModule),
      import(/* @vite-ignore */ settingsModule),
      import(/* @vite-ignore */ routeModule),
      import(/* @vite-ignore */ platformModule),
    ]);
    usePlatform.setState({ os: "macos" });
    const entry = (path: string, isDir: boolean) => ({
      path,
      name: path.split("/").at(-1)!,
      isDir,
      isSymlink: false,
      size: isDir ? 0 : 128,
      mtime: null,
      permissions: isDir ? "rwxr-xr-x" : "rw-r--r--",
    });
    const drags: DragCall[] = [];
    (window as unknown as { p2pDrags: DragCall[] }).p2pDrags = drags;
    setInvokeRoute((command: string, args?: Record<string, unknown>) => {
      if (command === "iroh_hosts") {
        return Promise.resolve([
          { id: "devbox-iroh-id", name: "devbox", pairedAt: 100, sshConfig: "devbox-ssh" },
          { id: "home-nat-id", name: "home-nat", pairedAt: 200, sshConfig: null },
        ]);
      }
      if (command === "remote_resolve_root") {
        const requested = String(args?.path ?? "~");
        return Promise.resolve(requested === "~" ? "/home/coder" : requested);
      }
      if (command === "remote_list") {
        return Promise.resolve([
          entry("/home/coder/.azure", true),
          entry("/home/coder/.cache", true),
          entry("/home/coder/.cargo", true),
          entry("/home/coder/.config", true),
          entry("/home/coder/notes.txt", false),
        ]);
      }
      if (command === "window_drag_remote_files") {
        const payload = args as unknown as DragCall;
        drags.push({ source: payload.source, items: payload.items });
        return Promise.resolve(true);
      }
      return null;
    });
    useProject.setState({
      settings: {
        ...useProject.getState().settings,
        ssh: {
          configs: [{ ...DEFAULT_SSH_CONFIG, id: "devbox-ssh", name: "devbox", host: "devbox.example", user: "coder" }],
        },
        deployment: { servers: [], groups: [], defaultServer: "" },
      },
    });
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("remote.browseP2pHost", "devbox-iroh-id");
  });

  const remote = page.getByRole("tree", { name: "Remote files" });
  await expect(remote.getByRole("treeitem", { name: "notes.txt", exact: true })).toBeVisible();
  const serverButton = page.getByRole("button", { name: "Deployment server" });
  await expect(serverButton).toHaveText("P2P: devbox");
  await expect(page.getByRole("textbox", { name: "Remote path" })).toHaveValue("/home/coder");

  // Capture Islands Light and Islands Dark screenshots with the target dropdown open.
  await serverButton.click();
  await expect(page.getByRole("option", { name: "P2P: home-nat" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("p2p-remote-browser-light.png"), animations: "disabled" });
  await page.keyboard.press("Escape");

  await page.evaluate(async () => {
    const themeModule = "/src/workbench/theme.ts";
    const { setTheme } = await import(/* @vite-ignore */ themeModule);
    await setTheme("dark");
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await serverButton.click();
  await expect(page.getByRole("option", { name: "P2P: home-nat" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("p2p-remote-browser-dark.png"), animations: "disabled" });
  await page.keyboard.press("Escape");

  // Drag a P2P remote file out of the window viewport to verify `{ kind: "iroh", host }` promise drags.
  const notes = remote.getByRole("treeitem", { name: "notes.txt", exact: true });
  const notesBox = (await notes.boundingBox())!;
  const viewport = page.viewportSize()!;
  await page.mouse.move(notesBox.x + 40, notesBox.y + notesBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(notesBox.x + 70, notesBox.y + notesBox.height / 2, { steps: 5 });
  await page.mouse.move(viewport.width + 20, notesBox.y + notesBox.height / 2, { steps: 5 });
  await page.mouse.up();

  await expect.poll(() => page.evaluate(() => (window as unknown as { p2pDrags: DragCall[] }).p2pDrags.length)).toBe(1);
  const drags = await page.evaluate(() => (window as unknown as { p2pDrags: DragCall[] }).p2pDrags);
  expect(drags[0]).toEqual({
    source: { kind: "connection", connection: { kind: "iroh", host: "devbox-iroh-id" } },
    items: [{ path: "/home/coder/notes.txt", name: "notes.txt", isDir: false }],
  });
});

test("P2P remote development Project view drags selected files out via NSFilePromiseProvider", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const remoteModule = "/src/platform/remote.ts";
    const platformModule = "/src/platform/platformInfo.ts";
    const routeModule = "/src/platform/tauriCore.ts";
    const [{ useRemote }, { usePlatform }, { setInvokeRoute }] = await Promise.all([
      import(/* @vite-ignore */ remoteModule),
      import(/* @vite-ignore */ platformModule),
      import(/* @vite-ignore */ routeModule),
    ]);
    usePlatform.setState({ os: "macos" });
    useRemote.setState({
      session: {
        target: { kind: "iroh", host: "devbox-iroh-id" },
        host: "devbox",
        root: "/dev/acme-api",
        os: "linux",
        displayName: "acme-api",
        serverVersion: "0.1.61",
        commands: [],
        idlePolicy: null,
        takenOver: false,
      } as never,
    });
    const drags: DragCall[] = [];
    (window as unknown as { p2pProjectDrags: DragCall[] }).p2pProjectDrags = drags;
    setInvokeRoute((command: string, args?: Record<string, unknown>) => {
      if (command === "window_drag_remote_files") {
        const payload = args as unknown as DragCall;
        drags.push({ source: payload.source, items: payload.items });
        return Promise.resolve(true);
      }
      return null;
    });
  });

  const project = page.getByRole("tree", { name: "Project", exact: true });
  const readme = project.getByRole("treeitem", { name: "README.md", exact: true });
  await expect(readme).toBeVisible();
  const box = (await readme.boundingBox())!;
  await page.mouse.move(box.x + 50, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 90, box.y + box.height / 2, { steps: 5 });
  await page.mouse.move(-20, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();

  await expect
    .poll(() => page.evaluate(() => (window as unknown as { p2pProjectDrags: DragCall[] }).p2pProjectDrags.length))
    .toBe(1);
  const drags = await page.evaluate(() => (window as unknown as { p2pProjectDrags: DragCall[] }).p2pProjectDrags);
  expect(drags[0]).toEqual({
    source: { kind: "remoteProject" },
    items: [{ path: "/dev/acme-api/README.md", name: "README.md", isDir: false }],
  });
});
