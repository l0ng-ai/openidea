/** Direct uploads use fictional SFTP listings and the production Project / Remote Host trees. */
import { test, expect, ipcCalls, stubDesktop } from "./fixtures";
import type { Locator, Page } from "@playwright/test";

async function showRemoteHost(page: Page) {
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const settingsModule = "/src/platform/remoteSettings.ts";
    const routeModule = "/src/platform/tauriCore.ts";
    const actionsModule = "/src/platform/actions.ts";
    const [{ useProject }, { DEFAULT_DEPLOYMENT_SERVER, DEFAULT_SSH_CONFIG }, { setInvokeRoute }, { executeAction }] =
      await Promise.all([
        import(/* @vite-ignore */ projectModule),
        import(/* @vite-ignore */ settingsModule),
        import(/* @vite-ignore */ routeModule),
        import(/* @vite-ignore */ actionsModule),
      ]);
    const entry = (path: string, isDir: boolean) => ({
      path,
      name: path.split("/").at(-1)!,
      isDir,
      isSymlink: false,
      size: 0,
      mtime: null,
      permissions: "",
    });
    const state = {
      uploads: [] as { paths: string[]; target: string; replace: boolean }[],
      listings: {
        "/srv/demo": [entry("/srv/demo/assets", true), entry("/srv/demo/index.html", false)],
        "/srv/demo/assets": [entry("/srv/demo/assets/keep.txt", false)],
      } as Record<string, ReturnType<typeof entry>[]>,
    };
    (window as unknown as { uploadDemo: typeof state }).uploadDemo = state;
    setInvokeRoute((command: string, args?: Record<string, unknown>) => {
      if (command === "deploy_server_root") return Promise.resolve({ root: "/srv/demo", mappings: [] });
      if (command === "remote_list") return Promise.resolve(state.listings[String(args?.path)] ?? []);
      if (command === "remote_upload_into") {
        const upload = args as unknown as { paths: string[]; target: string; replace: boolean };
        state.uploads.push({ paths: [...upload.paths], target: upload.target, replace: upload.replace });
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
      return null;
    });
    useProject.setState({
      settings: {
        ...useProject.getState().settings,
        ssh: { configs: [{ ...DEFAULT_SSH_CONFIG, id: "demo", name: "Demo", host: "demo.example" }] },
        deployment: {
          servers: [
            {
              ...DEFAULT_DEPLOYMENT_SERVER,
              id: "demo-sftp",
              name: "Demo SFTP",
              sshConfig: "demo",
              rootPath: "/srv/demo",
              mappings: [],
            },
          ],
          defaultServer: "demo-sftp",
        },
      },
    });
    await executeAction("deployment.browseRemoteHost");
  });
  await expect(page.getByRole("tree", { name: "Remote files" })).toBeVisible();
}

async function drag(page: Page, source: Locator, target: Locator) {
  const from = (await source.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + Math.min(80, from.width / 2), from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
  await expect(page.getByRole("status").filter({ hasText: "Upload to /srv/demo/assets" })).toBeVisible();
  await page.mouse.up();
}

const uploads = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { uploadDemo: { uploads: { paths: string[]; target: string; replace: boolean }[] } })
        .uploadDemo.uploads,
  );

test("Project drops upload without mappings; repeated names require confirmation", async ({
  workbench: page,
}, info) => {
  await showRemoteHost(page);
  const project = page.getByRole("tree", { name: "Project", exact: true });
  const remote = page.getByRole("tree", { name: "Remote files" });
  const source = project.getByRole("treeitem", { name: "README.md", exact: true });
  const folder = remote.getByRole("treeitem", { name: "assets", exact: true });
  await folder.dblclick();
  await expect(remote.getByRole("treeitem", { name: "keep.txt", exact: true })).toBeVisible();
  await drag(page, source, folder);
  await expect(remote.getByRole("treeitem", { name: "README.md", exact: true })).toBeVisible();
  expect(await uploads(page)).toEqual([
    { paths: ["/dev/acme-api/README.md"], target: "/srv/demo/assets", replace: false },
  ]);
  await drag(page, source, folder);
  const dialog = page.getByRole("dialog", { name: "Replace Existing Files?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await uploads(page)).toHaveLength(1);
  await drag(page, source, folder);
  await dialog.getByRole("button", { name: "Replace", exact: true }).click();
  await expect.poll(async () => (await uploads(page)).at(-1)?.replace).toBe(true);
  await expect(remote.getByRole("treeitem", { name: "keep.txt", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("remote-host-upload.png"), animations: "disabled" });
});

test("desktop drops use file parents or blank root space and avoid opening editor tabs", async ({
  workbench: page,
}) => {
  await showRemoteHost(page);
  const remote = page.getByRole("tree", { name: "Remote files" });
  const target = remote.getByRole("treeitem", { name: "index.html", exact: true });
  const point = await target.boundingBox();
  await page.evaluate(
    async ({ x, y }) => {
      const module = "/src/workbench/fileDrop.ts";
      const { handleFileDrop } = await import(/* @vite-ignore */ module);
      await handleFileDrop(["C:/Demo Downloads/banner.svg", "C:/Demo Downloads/photos"], x, y);
    },
    { x: point!.x + 80, y: point!.y + point!.height / 2 },
  );
  await expect(remote.getByRole("treeitem", { name: "banner.svg", exact: true })).toBeVisible();
  const treeBox = (await remote.boundingBox())!;
  await page.evaluate(
    async ({ x, y }) => {
      const module = "/src/workbench/fileDrop.ts";
      const { handleFileDrop } = await import(/* @vite-ignore */ module);
      await handleFileDrop(["C:/Demo Downloads/notes.txt"], x, y);
    },
    { x: treeBox.x + 70, y: treeBox.y + 180 },
  );
  await expect.poll(async () => (await uploads(page)).length).toBe(2);
  expect(await uploads(page)).toEqual([
    { paths: ["C:/Demo Downloads/banner.svg", "C:/Demo Downloads/photos"], target: "/srv/demo", replace: false },
    { paths: ["C:/Demo Downloads/notes.txt"], target: "/srv/demo", replace: false },
  ]);
  await expect(page.getByRole("tab", { name: "banner.svg", exact: true })).toHaveCount(0);
});

test("Upload Folder… opens a directory picker and cancellation leaves the server untouched", async ({
  workbench: page,
}) => {
  await showRemoteHost(page);
  await stubDesktop(page);
  await page.evaluate(() => {
    let picked = false;
    window.__ipc.handlers["plugin:dialog|open"] = () => {
      if (picked) return null;
      picked = true;
      return "C:/Demo Downloads/photos";
    };
  });
  const remote = page.getByRole("tree", { name: "Remote files" });
  const folder = remote.getByRole("treeitem", { name: "assets", exact: true });
  await folder.dblclick();
  await folder.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Upload Files…", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "Upload Folder…", exact: true }).click();
  await expect(remote.getByRole("treeitem", { name: "photos", exact: true })).toBeVisible();
  expect(await ipcCalls(page, "plugin:dialog|open")).toEqual([
    expect.objectContaining({ options: expect.objectContaining({ directory: true, multiple: false }) }),
  ]);
  expect(await uploads(page)).toEqual([
    { paths: ["C:/Demo Downloads/photos"], target: "/srv/demo/assets", replace: false },
  ]);
  await folder.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Upload Folder…", exact: true }).click();
  await expect.poll(async () => (await ipcCalls(page, "plugin:dialog|open")).length).toBe(2);
  expect(await uploads(page)).toHaveLength(1);
});

test("Start SSH Session in Directory opens a shell in the folder, a file's folder or the root", async ({
  workbench: page,
}) => {
  await showRemoteHost(page);
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers["ssh_open_terminal"] = () => {
      throw new Error("connection refused");
    };
  });
  const remote = page.getByRole("tree", { name: "Remote files" });
  const item = page.getByRole("menuitem", { name: "Start SSH Session in Directory", exact: true });
  const sessions = async () => (await ipcCalls(page, "ssh_open_terminal")).map(({ id, cwd }) => ({ id, cwd }));
  // A hidden terminal tab connects only when it is shown, so wait for each session before opening the next.
  await remote.getByRole("treeitem", { name: "assets", exact: true }).click({ button: "right" });
  await item.click();
  await expect.poll(async () => (await sessions()).length).toBe(1);
  await remote.getByRole("treeitem", { name: "index.html", exact: true }).click({ button: "right" });
  await item.click();
  await expect.poll(async () => (await sessions()).length).toBe(2);
  const box = (await remote.boundingBox())!;
  await page.mouse.click(box.x + 70, box.y + box.height - 10, { button: "right" });
  await item.click();
  await expect.poll(async () => (await sessions()).length).toBe(3);
  expect(await sessions()).toEqual([
    { id: "demo", cwd: "/srv/demo/assets" },
    { id: "demo", cwd: "/srv/demo" },
    { id: "demo", cwd: "/srv/demo" },
  ]);
});

test("paired P2P hosts appear in Remote Host with SSH-parity path navigation and uploads", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const settingsModule = "/src/platform/remoteSettings.ts";
    const routeModule = "/src/platform/tauriCore.ts";
    const actionsModule = "/src/platform/actions.ts";
    const [{ useProject }, { DEFAULT_SSH_CONFIG }, { setInvokeRoute }, { executeAction }] = await Promise.all([
      import(/* @vite-ignore */ projectModule),
      import(/* @vite-ignore */ settingsModule),
      import(/* @vite-ignore */ routeModule),
      import(/* @vite-ignore */ actionsModule),
    ]);
    const entry = (path: string, isDir: boolean) => ({
      path,
      name: path.split("/").at(-1)!,
      isDir,
      isSymlink: false,
      size: 0,
      mtime: null,
      permissions: "",
    });
    const state = {
      connections: [] as unknown[],
      uploads: [] as { connection: unknown; paths: string[]; target: string; replace: boolean }[],
      listings: {
        "/home/coder": [entry("/home/coder/.config", true), entry("/home/coder/notes.txt", false)],
        "/home/coder/.config": [entry("/home/coder/.config/settings.toml", false)],
      } as Record<string, ReturnType<typeof entry>[]>,
    };
    (window as unknown as { p2pDemo: typeof state }).p2pDemo = state;
    setInvokeRoute((command: string, args?: Record<string, unknown>) => {
      if (command === "iroh_hosts") {
        return Promise.resolve([
          { id: "iroh-devbox-id", name: "devbox", pairedAt: 100, sshConfig: "demo" },
          { id: "iroh-nat-id", name: "home-nat", pairedAt: 200, sshConfig: null },
        ]);
      }
      if (command === "remote_resolve_root") {
        state.connections.push(args?.connection);
        const path = String(args?.path ?? "~");
        return Promise.resolve(path === "~" ? "/home/coder" : path);
      }
      if (command === "remote_list") {
        state.connections.push(args?.connection);
        return Promise.resolve(state.listings[String(args?.path)] ?? []);
      }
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
      return null;
    });
    useProject.setState({
      settings: {
        ...useProject.getState().settings,
        ssh: { configs: [{ ...DEFAULT_SSH_CONFIG, id: "demo", name: "devbox", host: "devbox.example" }] },
        deployment: { servers: [], defaultServer: "" },
      },
    });
    await executeAction("deployment.browseRemoteHost", "p2p:iroh-devbox-id");
  });

  const remote = page.getByRole("tree", { name: "Remote files" });
  await expect(remote).toBeVisible();
  const serverButton = page.getByRole("button", { name: "Deployment server" });
  await expect(serverButton).toHaveText("P2P: devbox");
  const pathInput = page.getByRole("textbox", { name: "Remote path" });
  await expect(pathInput).toHaveValue("/home/coder");
  await expect(remote.getByRole("treeitem", { name: ".config", exact: true })).toBeVisible();
  await expect(remote.getByRole("treeitem", { name: "notes.txt", exact: true })).toBeVisible();

  // Navigate to a custom directory using the path bar, then return home via `~`.
  await pathInput.fill("/home/coder/.config");
  await pathInput.press("Enter");
  await expect(remote.getByRole("treeitem", { name: "settings.toml", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Home Folder" }).click();
  await expect(pathInput).toHaveValue("/home/coder");

  // Linked P2P host shows Start SSH Session in Directory; pure P2P host omits it.
  await remote.getByRole("treeitem", { name: ".config", exact: true }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Start SSH Session in Directory", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  // Switch to pure P2P host (no linked SSH).
  await serverButton.click();
  await page.getByRole("option", { name: "P2P: home-nat" }).click();
  await expect(remote.getByRole("treeitem", { name: "notes.txt", exact: true })).toBeVisible();
  await remote.getByRole("treeitem", { name: ".config", exact: true }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Upload Files…", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Start SSH Session in Directory", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Dragging a project file onto the P2P host uploads via `{ kind: "iroh", host }`.
  const project = page.getByRole("tree", { name: "Project", exact: true });
  const source = project.getByRole("treeitem", { name: "README.md", exact: true });
  const target = remote.getByRole("treeitem", { name: ".config", exact: true });
  const from = (await source.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + Math.min(80, from.width / 2), from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
  await page.mouse.up();
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { p2pDemo: { uploads: unknown[] } }).p2pDemo.uploads))
    .toEqual([
      {
        connection: { kind: "iroh", host: "iroh-nat-id" },
        paths: ["/dev/acme-api/README.md"],
        target: "/home/coder/.config",
        replace: false,
      },
    ]);
});
