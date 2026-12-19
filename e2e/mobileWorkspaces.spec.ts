import type { Page, TestInfo } from "@playwright/test";
import { expect, finger, hitSize, ipcCalls, stubDesktop, test, waitForPhoneSheetLayout } from "./fixtures";

test.use({
  hasTouch: true,
  isMobile: true,
  viewport: { width: 393, height: 852 },
  screen: { width: 393, height: 852 },
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
});

/** Use the actual phone entry and scoped invoke bridge, not the browser's sample Workbench. */
async function boot(page: Page, mode: "new" | "empty" | "saved" = "saved") {
  await page.route("**/src/main.tsx*", (route) => route.fulfill({ contentType: "text/javascript", body: "" }));
  await page.goto("/");
  await stubDesktop(page);
  await page.evaluate(async (mode) => {
    const windowBoot = "/src/windowBoot.tsx";
    const app = "/src/phone/boot.tsx";
    const { handlers: h } = window.__ipc;
    const connected = new Set<number>();
    const names = ["Studio Mac", "Home PC", "Orbit VM", "Lab VM"];
    const commands = [
      "open_project",
      "close_project",
      "project_current",
      "recent_projects",
      "host_list_dir",
      "agent_subscribe",
      "agent_unsubscribe",
      "agent_entries",
      "agent_mark_read",
      "agent_providers",
      "agent_changes",
      "fs_read_dir",
    ];
    const projects = new Map<number, string>();
    const host = (id: number) => ({
      id: `peer-${id}`,
      name: names[id - 1],
      transport: id === 4 ? "ssh" : "iroh",
      connection: connected.has(id) ? id : null,
      link: id !== 4 && connected.has(id) ? { peer: names[id - 1], relayed: id === 3, rttMs: 12 } : null,
    });
    const saved = new Set(mode === "new" ? [] : mode === "empty" ? [3] : [1, 2, 3, 4]);
    const connect = (id: number) => {
      connected.add(id);
      const peer = host(id);
      return {
        id: peer.id,
        desktop: peer.name,
        transport: peer.transport,
        host: id >= 3,
        connection: id,
        os: "linux",
        home: "/work",
        commands: [
          ...commands,
          ...(id < 3
            ? ["mobile_close_project", "mobile_host_allow", "mobile_host_names", "mobile_workspace_identity"]
            : ["host_instance"]),
        ],
      };
    };
    h.phone_status = () => ({
      connected: !!connected.size,
      desktops: [...saved].filter((id) => id < 3).map(host),
      hosts: [...saved].filter((id) => id >= 3).map(host),
    });
    h.phone_connect = ({ desktop }) => connect(Number(String(desktop).slice(5)));
    h.phone_pair_preview = ({ code }) => {
      if (code === "bad") throw { kind: "invalidInput" };
      return { ...host(code === "desktop" ? 2 : 3), deviceName: "Blue Heron · iPhone" };
    };
    h.phone_pair = ({ code }) => {
      if (code === "expired") throw { kind: "permissionDenied" };
      const id = code === "desktop" ? 2 : 3;
      saved.add(id);
      return connect(id);
    };
    h.phone_ssh_info = () => ({ publicKey: "test public key", algorithm: "Ed25519" });
    h.phone_ssh_probe = ({ address }) => {
      const { host } = address as { host: string };
      return {
        fingerprint: "SHA256:example-received",
        saved: host === "changed.example.com" ? "SHA256:example-saved" : null,
      };
    };
    h.phone_ssh_pair = () => {
      saved.add(4);
      return connect(4);
    };
    h.phone_forget = ({ desktop }) => {
      const id = Number(String(desktop).slice(5));
      saved.delete(id);
      connected.delete(id);
      if (!navigator.onLine)
        window.__ipc.dispatch("phone://unpair", { status: "pending", name: names[id - 1], server: id >= 3 });
      return null;
    };
    h.phone_release_channels = h.phone_cancel_connect = () => null;
    h["plugin:barcode-scanner|check_permissions"] = () => "denied";
    h.phone_host_save = ({ addr }) => (addr as { id: string }).id;
    h.remote_invoke = ({ cmd, connection, view, args }) => {
      const id = Number(connection);
      const window = Number(view);
      const { path } = JSON.parse(String(args)) as { path: string };
      const answer = (data: unknown) => JSON.stringify(data);
      const info = (root: string) => ({
        root,
        name: root.split("/").pop(),
        displayName: root.split("/").pop(),
        settings: { appearance: { theme: "system" } },
        trusted: true,
        isGit: false,
      });
      switch (cmd) {
        case "recent_projects": {
          if (mode !== "saved") return answer([]);
          const list =
            id === 1
              ? [
                  "/work/checkout-api",
                  "/work/storefront",
                  "ssh://lab/work/render-worker",
                  "iroh://orbit/work/release-kit",
                  "wsl://Ubuntu/work/site",
                  "devcontainer://%2Fwork%2Fdevbox/workspaces/app",
                ]
              : id === 3
                ? ["/work/checkout-api", "/work/release-kit"]
                : ["/work/docs-site"];
          return answer(
            list.map((path, index) => ({ path, name: path.split("/").pop(), branch: "main", openedAtMs: 10 - index })),
          );
        }
        case "host_list_dir":
          return answer(
            path === "/work"
              ? [
                  { path: "/work/checkout-api", name: "checkout-api", isDir: true },
                  { path: "/work/file", name: "file", isDir: false },
                ]
              : [],
          );
        case "host_instance":
          return answer(`instance-${id}`);
        case "mobile_workspace_identity":
          return answer({
            instance: projects.get(window)?.startsWith("iroh://orbit/") ? "instance-3" : `instance-${id}`,
            home: "/work",
          });
        case "mobile_host_names":
          return answer({ ssh: { lab: "Lab VM" }, iroh: { orbit: "Orbit VM" } });
        case "open_project":
          projects.set(window, path);
          return answer(info(path.replace(/^iroh:\/\/orbit/, "")));
        case "project_current":
          return answer(info(projects.get(window)!.replace(/^iroh:\/\/orbit/, "")));
        case "close_project":
          projects.delete(window);
          return answer(null);
        case "mobile_host_allow":
          return answer({ name: "orbit", addr: { id: "peer-3" }, pairingId: "grant-3" });
        case "agent_subscribe":
          return answer([
            {
              id: "a",
              title: id === 3 ? "Fix retry handling" : "Review checkout copy",
              status: "needsInput",
              provider: "codex",
              branch: "fix/retries",
              isolation: "worktree",
              cwd: "/work/retries",
              config: [],
              commands: [],
              queue: [],
              updatedMs: Date.now() - 60000 * id,
              createdMs: Date.now() - 3600000,
            },
          ]);
        case "agent_entries":
          return answer([
            {
              type: "permission",
              id: 7,
              title: "Run tests",
              command: "pnpm test checkout",
              options: [
                { id: "once", name: "Allow once", kind: "allow_once" },
                { id: "no", name: "Decline", kind: "reject_once" },
              ],
              chosen: null,
            },
          ]);
        case "agent_changes":
        case "agent_providers":
        case "fs_read_dir":
          return answer([]);
        case "agent_unsubscribe":
        case "agent_mark_read":
          return answer(null);
        default:
          throw Error(`Unexpected RPC: ${cmd}`);
      }
    };
    await (await import(windowBoot)).installCommonWindowBoot();
    (await import(app)).bootPhone();
  }, mode);
  await expect(page.locator("#splash")).toHaveCount(0);
}
const button = (p: Page, name: string | RegExp) => p.getByRole("button", { name, exact: typeof name === "string" });
const widget = (p: Page, name: RegExp) =>
  p.getByRole("banner").getByRole("button", { name, description: "Switch Project…" });
async function photo(page: Page, info: TestInfo, name: string, minimum = 44) {
  await waitForPhoneSheetLayout(page);
  const small = [];
  for (const control of await page.locator("[data-phone-bar-surface] :is(button,input,[role=tab])").all()) {
    if (!(await control.isVisible()) || !(await control.evaluate(onScreen))) continue;
    const target = (await control.evaluate((el) => el.matches("input[type=checkbox]")))
      ? control.locator("xpath=ancestor::label[1]")
      : control;
    const { width, height } = await hitSize(target);
    if (width < minimum || height < minimum) {
      const label = await control.evaluate((el) => el.getAttribute("aria-label") || el.textContent);
      small.push({ name: label, width, height });
    }
  }
  expect(small, name).toEqual([]);
  await page.screenshot({ path: info.outputPath(`${name}.png`), animations: "disabled" });
}
/** Hit areas are probed on screen; a control scrolled out of view is checked when it is in view. */
function onScreen(el: Element) {
  const r = el.getBoundingClientRect();
  const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if (oy === "auto" || oy === "scroll") {
      const pr = p.getBoundingClientRect();
      const stuck = p.querySelector("[data-stuck]");
      const top = stuck && !stuck.contains(el) ? Math.max(pr.top, stuck.getBoundingClientRect().bottom) : pr.top;
      if (r.top < top || r.bottom > pr.bottom) return false;
    }
  }
  const at = document.elementFromPoint(x, y);
  return (
    !!at && (el.contains(at) || (el instanceof HTMLInputElement && [...(el.labels ?? [])].some((l) => l.contains(at))))
  );
}
async function connect(page: Page, name: RegExp) {
  await page.getByRole("button", { name: new RegExp(`^(Connect to|Projects on) .*${name.source}`) }).tap();
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
}

for (const scheme of ["light", "dark"] as const) {
  test(`first launch, help sheet, rejected and expired code, review, and the first server folder (${scheme})`, async ({
    page,
  }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await boot(page, "new");
    await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
    await expect(page.getByText("Pair a computer or server")).toBeVisible();
    await expect(button(page, "Scan QR Code")).toBeVisible();
    await expect(button(page, "Enter pairing code manually")).toBeVisible();
    await expect(button(page, /Connect via SSH/)).toBeVisible();
    await expect(page.getByText("Join a Desktop")).toHaveCount(0);
    await expect(page.getByText("Through a Desktop")).toHaveCount(0);
    await photo(page, info, `01-add-${scheme}`);
    await button(page, "Where do I find my QR code?").tap();
    const help = page.getByRole("dialog", { name: "Where do I find my QR code?" });
    await expect(help.getByText(/Tools › Pair Mobile Device/)).toBeVisible();
    await expect(help.getByText("openidea-server --serve")).toBeVisible();
    await expect(help.getByText("openidea-server pair")).toBeVisible();
    await photo(page, info, `02-help-${scheme}`);
    await help.getByRole("button", { name: "Close" }).tap();
    await button(page, "Scan QR Code").tap();
    await expect(page.getByRole("alert")).toContainText("camera");
    const input = page.getByLabel("Pairing code", { exact: true });
    await expect(input).toBeVisible();
    await input.fill("bad");
    await button(page, "Continue").tap();
    await expect(page.getByRole("alert")).toContainText("isn’t an OpenIDEA");
    await input.fill("expired");
    await button(page, "Continue").tap();
    await expect(page.getByText("Orbit VM", { exact: true })).toBeVisible();
    expect(await ipcCalls(page, "phone_pair")).toEqual([]);
    await button(page, "Pair").tap();
    await expect(page.getByRole("alert")).toContainText("expired");
    await input.fill("fresh");
    await button(page, "Continue").tap();
    await photo(page, info, `pair-review-${scheme}`);
    const device = page.getByRole("textbox", { name: "Device name" });
    await expect(device).toHaveValue("Blue Heron · iPhone");
    await device.fill("  ");
    await expect(button(page, "Pair")).toBeDisabled();
    await device.fill("  Studio iPhone  ");
    await button(page, "Pair").tap();
    expect(await ipcCalls(page, "phone_pair")).toEqual([
      { code: "expired", deviceName: "Blue Heron · iPhone" },
      { code: "fresh", deviceName: "Studio iPhone" },
    ]);
    await expect(page.getByText("No recent projects on Orbit VM")).toBeVisible();
    await button(page, "Open Folder").tap();
    await expect(page.getByText("file", { exact: true })).toHaveCount(0);
    await button(page, "checkout-api").tap();
    await expect(page.getByLabel("Folder path")).toHaveValue("/work/checkout-api");
    await photo(page, info, `03-folder-${scheme}`);
    await button(page, "Open Folder").tap();
    await expect(widget(page, /checkout-api.*Orbit VM/)).toBeVisible();
    const opened = (await ipcCalls(page, "remote_invoke")).filter((a) => a.cmd === "open_project");
    expect(opened).toMatchObject([{ connection: 3, args: JSON.stringify({ path: "/work/checkout-api" }) }]);
  });
}

test("a changed SSH host key blocks the server; a desktop pairs directly over P2P", async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await boot(page, "new");
  await button(page, /Connect via SSH/).tap();
  await page.getByLabel("Host", { exact: true }).fill("changed.example.com");
  await page.getByLabel("User", { exact: true }).fill("dev");
  await button(page, "Verify Host Key").tap();
  await expect(page.getByRole("alert")).toContainText("Host key changed");
  await expect(button(page, "Trust and Connect")).toHaveCount(0);
  expect(await ipcCalls(page, "phone_ssh_pair")).toEqual([]);
  await photo(page, info, "04-changed-key");
  await button(page, "Close").tap();
  await button(page, "Enter pairing code manually").tap();
  await page.getByLabel("Pairing code", { exact: true }).fill("desktop");
  await button(page, "Continue").tap();
  await expect(page.getByText("Home PC", { exact: true })).toBeVisible();
  await expect(page.getByText("P2P", { exact: true })).toBeVisible();
  await button(page, "Pair").tap();
  await expect(page.getByText("No recent projects on Home PC")).toBeVisible();
  expect(await ipcCalls(page, "phone_pair")).toEqual([{ code: "desktop", deviceName: "Blue Heron · iPhone" }]);
  expect(await ipcCalls(page, "phone_ssh_pair")).toEqual([]);
});

test("direct SSH opens a server folder without pairing with a desktop", async ({ page }, info) => {
  await boot(page, "new");
  await button(page, /Connect via SSH/).tap();
  await expect(page.getByLabel("Pairing code", { exact: true })).toHaveCount(0);
  await expect(button(page, "Scan QR Code")).toHaveCount(0);
  await page.getByLabel("Host", { exact: true }).fill("lab.example.com");
  await page.getByLabel("User", { exact: true }).fill("dev");
  await button(page, "Verify Host Key").tap();
  await expect(page.getByText(/Compare this fingerprint/)).toBeVisible();
  await photo(page, info, "05-server-ssh");
  await button(page, "Trust and Connect").tap();
  await expect(page.getByText("No recent projects on Lab VM")).toBeVisible();
  expect(await ipcCalls(page, "phone_ssh_pair")).toEqual([
    {
      request: {
        address: { host: "lab.example.com", port: 22, user: "dev" },
        key: "phone",
        start: false,
        fingerprint: "SHA256:example-received",
      },
    },
  ]);
  await button(page, "Open Folder").tap();
  await button(page, "checkout-api").tap();
  await button(page, "Open Folder").tap();
  await expect(widget(page, /checkout-api.*Lab VM.*SSH/)).toBeVisible();
  expect(await ipcCalls(page, "phone_pair")).toHaveLength(0);
  expect((await ipcCalls(page, "remote_invoke")).filter((a) => a.cmd === "open_project")).toMatchObject([
    { connection: 4, args: JSON.stringify({ path: "/work/checkout-api" }) },
  ]);
});

test.describe("narrow Android phone", () => {
  test.use({
    screen: { width: 360, height: 760 },
    viewport: { width: 360, height: 760 },
    userAgent: "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
  });

  test("keeps hosts, inline projects, add connection and the SSH form touch sized", async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await boot(page);
    await connect(page, /Studio Mac/);
    await button(page, "Back").tap();
    await expect(button(page, /Host details for Studio Mac/)).toBeVisible();
    await expect(button(page, /Open checkout-api on Studio Mac/)).toBeVisible();
    await photo(page, info, "android-hosts", 48);
    await button(page, "Add Connection").tap();
    await photo(page, info, "android-add", 48);
    await button(page, /Connect via SSH/).tap();
    await expect(button(page, "Share Public Key")).toBeVisible();
    await photo(page, info, "android-ssh", 48);
  });
});

test("a long host label leaves room for the project and Git branch", async ({ page }) => {
  await boot(page);
  await connect(page, /Studio Mac/);
  await button(page, /Open checkout-api/)
    .first()
    .tap();
  const project = widget(page, /checkout-api.*Studio Mac/);
  await expect(project).toBeVisible();
  await page.evaluate(async () => {
    const phone = "/src/platform/phoneWorkspace.ts";
    const vcs = "/src/features/vcs/store.ts";
    const { useActiveWorkspace } = await import(/* @vite-ignore */ phone);
    const { useVcs } = await import(/* @vite-ignore */ vcs);
    const root = "/work/checkout-api";
    useActiveWorkspace.setState({
      current: { ...useActiveWorkspace.getState().current, hostName: "Development Laptop (3)" },
    });
    useVcs.setState({
      available: true,
      roots: [root],
      root,
      repo: root,
      branch: {
        head: "develop",
        headCommit: "1111111",
        upstream: "origin/develop",
        ahead: 2,
        behind: 1,
        operation: null,
      },
    });
  });
  const branch = page.locator('[data-branches-widget="toolbar"] [data-toolbar-label]');
  await expect(branch).toHaveText("develop");
  await page.evaluate(() => document.fonts.ready);
  for (const text of [page.locator("[data-phone-project-text] strong span"), branch]) {
    await expect(text).toBeVisible();
    expect(await text.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
});

test("shows local, bridged remote and direct projects under hosts on Connections without a separate via flow", async ({
  page,
}, info) => {
  await boot(page);
  await connect(page, /Studio Mac/);
  await button(page, "Back").tap();
  await connect(page, /Orbit VM/);
  await button(page, "Back").tap();
  const localRow = button(page, /Open checkout-api on Studio Mac/);
  const sshBridgedRow = button(page, /Open render-worker on Lab VM via Studio Mac/);
  const p2pBridgedRow = button(page, /Open release-kit on Orbit VM via Studio Mac/);
  const wslBridgedRow = button(page, /Open site on Ubuntu via Studio Mac/);
  const directRow = button(page, /Open checkout-api on Orbit VM/);
  await expect(localRow).toContainText("Local");
  await expect(localRow.locator("[data-remote-hops]")).toHaveCount(0);
  await expect(localRow.locator("[data-remote-hop]")).toHaveCount(0);
  await expect(sshBridgedRow).toContainText("SSH · Lab VM");
  await expect(sshBridgedRow.locator('[data-remote-hops="iroh->ssh"]')).toBeVisible();
  await expect(sshBridgedRow.locator("[data-remote-hop]")).toBeVisible();
  await expect(p2pBridgedRow).toContainText("P2P · Orbit VM");
  await expect(p2pBridgedRow).not.toContainText("via Studio Mac");
  await expect(p2pBridgedRow.locator('[data-remote-hops="iroh->iroh"]')).toBeVisible();
  await expect(p2pBridgedRow.locator("[data-remote-hop]")).toBeVisible();
  await expect(wslBridgedRow).toContainText("WSL · Ubuntu");
  await expect(wslBridgedRow.locator('[data-remote-hops="iroh->wsl"]')).toBeVisible();
  await expect(directRow).toContainText("Direct");
  await expect(directRow.locator("[data-remote-hops]")).toHaveCount(0);
  await expect(directRow.locator("[data-remote-hop]")).toHaveCount(0);
  await photo(page, info, "06-connections-tree");

  await button(page, "Collapse projects on Studio Mac").tap();
  await expect(sshBridgedRow).toHaveCount(0);
  await button(page, "Expand projects on Studio Mac").tap();

  await sshBridgedRow.tap();
  const active = widget(page, /render-worker.*Lab VM.*SSH/);
  await expect(active).toBeVisible();
  await expect(active.locator('[data-remote-hops="iroh->ssh"]')).toBeVisible();
  expect((await ipcCalls(page, "remote_invoke")).filter((a) => a.cmd === "open_project")).toMatchObject([
    { connection: 1, args: JSON.stringify({ path: "ssh://lab/work/render-worker", keepOpen: true }) },
  ]);
  expect(await ipcCalls(page, "phone_ssh_pair")).toHaveLength(0);
});

test("desktop-local targets stay on the paired desktop without a direct grant", async ({ page }) => {
  await boot(page);
  await connect(page, /Studio Mac/);
  await button(page, "Back").tap();
  await button(page, /Actions for site on Ubuntu via Studio Mac/).tap();
  await expect(page.getByRole("menuitem", { name: "Pin", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Connect without/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await button(page, /Open site on Ubuntu via Studio Mac/).tap();
  await expect(widget(page, /site.*Ubuntu.*WSL.*via Studio Mac/)).toBeVisible();
  expect((await ipcCalls(page, "remote_invoke")).filter((a) => a.cmd === "open_project")).toMatchObject([
    { connection: 1, args: JSON.stringify({ path: "wsl://Ubuntu/work/site", keepOpen: true }) },
  ]);
});

test("returns to Connections without closing the project and filters a long list by the named destination", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await boot(page);
  await page.evaluate(() => {
    const { handlers } = window.__ipc;
    const invoke = handlers.remote_invoke!;
    const peer = "ab".repeat(32);
    const paths = [
      "/work/site",
      `iroh://${peer}/work/site`,
      ...Array.from({ length: 16 }, (_, i) => `ssh://ssh-mw123abc-1/work/api-${i}`),
    ];
    handlers.remote_invoke = (args) => {
      if (args.cmd === "recent_projects") {
        return JSON.stringify(
          paths.map((path) => ({ path, name: path.split("/").pop(), branch: null, openedAtMs: 1 })),
        );
      }
      if (args.cmd === "mobile_host_names")
        return JSON.stringify({ ssh: { "ssh-mw123abc-1": "Build VM" }, iroh: { [peer]: "lab-dell" } });
      return invoke(args);
    };
  });
  await connect(page, /Studio Mac/);
  await button(page, /Open site on Studio Mac/).tap();
  const project = widget(page, /site.*Studio Mac/);
  await project.tap();
  const sheet = page.getByRole("dialog", { name: "Switch Project" });
  const list = sheet.locator("[data-dialog-body]");
  await expect(sheet.getByRole("button", { name: /Open api-15/ })).toBeAttached();
  await photo(page, info, "switch-long-list");
  await sheet.getByRole("textbox", { name: "Search projects" }).fill("Build VM");
  await expect(sheet.getByRole("button", { name: /Open site/ })).toHaveCount(0);
  const row = sheet.getByRole("button", { name: /Open api-0 on Build VM via Studio Mac/ });
  await expect(row.getByText("SSH · Build VM", { exact: true })).toBeVisible();
  await expect(row).not.toContainText(/via Studio Mac|\/work\/api-0/);
  await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
  expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(button(page, "Close Project…")).toBeInViewport();
  await button(page, "Connections").tap();
  await expect(page.getByRole("heading", { name: "Paired Computers" })).toBeVisible();
  await photo(page, info, "switch-to-hosts");
  await button(page, "Host details for Studio Mac").tap();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Projects/ })
    .tap();
  await expect(button(page, /Open site on lab-dell/)).toContainText("P2P · lab-dell");
  await button(page, /Open site on Studio Mac/).tap();
  await expect(project).toBeVisible();
  expect((await ipcCalls(page, "remote_invoke")).filter((a) => a.cmd === "close_project")).toHaveLength(0);
});

test("a desktop grant and a direct route to the same verified checkout share a project", async ({ page }) => {
  await boot(page);
  await connect(page, /Studio Mac/);
  await button(page, /Open release-kit on Orbit VM via Studio Mac/).tap();
  await widget(page, /release-kit.*via Studio Mac/).tap();
  await button(page, "Connections").tap();
  await button(page, /Actions for release-kit on Orbit VM via Studio Mac/).tap();
  await page.getByRole("menuitem", { name: "Connect without Studio Mac" }).tap();
  await button(page, /Open release-kit on Orbit VM/).tap();
  await expect(widget(page, /release-kit.*Orbit VM/)).not.toContainText("via");
  expect(await ipcCalls(page, "phone_host_save")).toMatchObject([{ addr: { id: "peer-3" }, pairingId: "grant-3" }]);
  await widget(page, /release-kit/).tap();
  const sheet = page.getByRole("dialog", { name: "Switch Project" });
  await expect(sheet.getByRole("button", { name: /Open release-kit/ })).toHaveCount(1);
  await sheet.getByRole("button", { name: "Close", exact: true }).tap();
  await button(page, /Agents/).tap();
  await page
    .getByRole("listitem")
    .getByRole("button", { name: /Fix retry handling/ })
    .tap();
  await expect(button(page, "Allow Once")).toBeVisible();
  await widget(page, /release-kit.*Orbit VM/).tap();
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Close", exact: true }).tap();
  await button(page, "Back").tap();
  await button(page, "More").tap();
  await expect(page.getByText("Could not check or update ssh-passwords.json")).toHaveCount(0);
  await button(page, "Settings").tap();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("switch same-named projects on two hosts without disconnecting on failure", async ({ page }, info) => {
  // Two full phone launches plus the failed switch and retry can exceed 30 s on CI.
  test.slow();
  await boot(page);
  await connect(page, /Studio Mac/);
  await button(page, "Back").tap();
  await connect(page, /Orbit VM/);
  await button(page, "Back").tap();
  await button(page, /Actions for checkout-api on Studio Mac/).tap();
  await page.getByRole("menuitem", { name: "Pin", exact: true }).tap();
  await button(page, /Open checkout-api on Studio Mac/).tap();
  await expect(widget(page, /checkout-api.*Studio Mac/)).toBeVisible();
  await boot(page);
  expect(await ipcCalls(page, "phone_connect")).toHaveLength(0);
  await photo(page, info, "07-home");
  await button(page, /Open checkout-api on Studio Mac/).tap();
  const project = widget(page, /checkout-api.*Studio Mac/);
  await project.tap();
  await expect(page.getByRole("dialog", { name: "Switch Project" })).toBeVisible();
  await photo(page, info, "08-switch-project");
  await page.evaluate(() => {
    const { handlers } = window.__ipc;
    const connect = handlers.phone_connect!;
    handlers.phone_connect = () => {
      handlers.phone_connect = connect;
      throw new Error("Orbit VM is offline");
    };
  });
  await button(page, /Open checkout-api on Orbit VM/).tap();
  await expect(page.getByRole("alert")).toContainText("Orbit VM is offline");
  await expect(project).toBeVisible();
  await photo(page, info, "08-keep-working");
  await button(page, "Keep Working").tap();
  await project.tap();
  await button(page, /Open checkout-api on Orbit VM/).tap();
  await expect(widget(page, /checkout-api.*Orbit VM/)).toBeVisible();
  await widget(page, /checkout-api.*Orbit VM/).tap();
  await button(page, /Open checkout-api on Studio Mac.*Previous Project/).tap();
  await expect(project).toBeVisible();
  const calls = await ipcCalls(page, "remote_invoke");
  expect(calls.filter((c) => c.cmd === "close_project")).toHaveLength(0);
  expect(calls.filter((c) => c.cmd === "open_project").map((c) => c.connection)).toEqual([1, 3]);
  await page.evaluate(() => window.__ipc.dispatch("phone://disconnected", 3));
  await expect(project).toBeVisible();
  expect(await ipcCalls(page, "phone_disconnect")).toEqual([]);
});

for (const scheme of ["light", "dark"] as const) {
  test(`swiping a connection reveals Delete without connecting or deleting (${scheme})`, async ({
    page,
    browserName,
  }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await boot(page);
    await button(page, "Host details for Home PC").tap();
    await page.getByLabel("Display name on this phone").fill("Studio Mac");
    await button(page, "Save").tap();
    const touch = browserName === "chromium" ? await finger(page) : null;
    const swipe = async (name: string) => {
      const box = (await button(page, `Connect to ${name}`).boundingBox())!;
      const y = box.y + box.height / 2;
      if (touch) {
        await touch.down(250, y);
        for (let x = 230; x >= 90; x -= 20) await touch.move(x, y);
        await touch.up();
      } else {
        // Playwright's mobile WebKit has no touch drag. Scroll to the same native snap point.
        await page.getByLabel(`Delete connection to ${name}`).evaluate((el) => el.scrollIntoView({ inline: "end" }));
      }
      return y;
    };
    const peer = "Studio Mac · peer-2";
    const remove = button(page, `Delete connection to ${peer}`);
    await expect(remove).toHaveCount(0);
    const y = await swipe(peer);
    await expect(remove).toBeInViewport({ ratio: 1 });
    await photo(page, info, `11-swipe-${scheme}`);
    await page.touchscreen.tap(110, y);
    await expect(remove).toHaveCount(0);
    await page.setViewportSize({ width: 320, height: 667 });
    await swipe("Lab VM");
    await expect(button(page, "Delete connection to Lab VM")).toBeInViewport({ ratio: 1 });
    await swipe(peer);
    await expect(button(page, "Delete connection to Lab VM")).toHaveCount(0);
    await expect(remove).toBeInViewport({ ratio: 1 });
    await expect(page.getByTitle(peer, { exact: true })).toBeInViewport({ ratio: 1 });
    await remove.tap();
    await photo(page, info, `12-confirm-${scheme}`);
    const prompt = page.getByRole("dialog", { name: "Delete connection?" });
    await expect(prompt.getByText(peer, { exact: true })).toBeVisible();
    await expect(prompt.getByText(/unpair this phone/)).toBeVisible();
    await expect(prompt.getByRole("checkbox")).toHaveCount(0);
    expect(await ipcCalls(page, "phone_forget")).toHaveLength(0);
    await button(page, "Delete").tap();
    await expect(button(page, "Connect to Studio Mac")).toBeVisible();
    await photo(page, info, `13-removed-${scheme}`);
    expect(await ipcCalls(page, "phone_forget")).toEqual([{ desktop: "peer-2" }]);
    expect(await ipcCalls(page, "phone_connect")).toHaveLength(0);
  });
}

for (const scheme of ["light", "dark"] as const) {
  test(`pins the active connection header while scrolling long project lists and anchors scroll on fold (${scheme})`, async ({
    page,
  }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await boot(page);
    await page.evaluate(() => {
      const { handlers } = window.__ipc;
      const invoke = handlers.remote_invoke!;
      handlers.remote_invoke = (args) => {
        if (args.cmd === "recent_projects") {
          const id = Number(args.connection);
          const list =
            id === 1
              ? Array.from({ length: 18 }, (_, i) =>
                  i % 2 === 0 ? `/work/studio-app-${i + 1}` : `ssh://lab/work/lab-service-${i + 1}`,
                )
              : id === 3
                ? Array.from({ length: 14 }, (_, i) => `/work/orbit-worker-${i + 1}`)
                : ["/work/docs-site"];
          return JSON.stringify(
            list.map((path, index) => ({
              path,
              name: path.split("/").pop(),
              branch: "main",
              openedAtMs: 100 - index,
            })),
          );
        }
        return invoke(args);
      };
    });
    await connect(page, /Studio Mac/);
    await button(page, "Back").tap();
    await connect(page, /Orbit VM/);
    await button(page, "Back").tap();

    const studioHeader = button(page, /^(Collapse|Expand) projects on Studio Mac$/);
    const orbitHeader = button(page, /^(Collapse|Expand) projects on Orbit VM$/);
    await expect(studioHeader).toContainText("18");
    await expect(orbitHeader).toContainText("14");
    await button(page, "Show 13 more").tap();
    await button(page, "Show 9 more").tap();

    const list = page.locator("main [class*='list']").first();
    const listBox = (await list.boundingBox())!;
    const studioGroup = studioHeader.locator("xpath=ancestor::div[contains(@class, 'group')][1]");
    const orbitGroup = orbitHeader.locator("xpath=ancestor::div[contains(@class, 'group')][1]");

    // Return to the top after tapping Show 9 more (which scrolled the second host into view).
    await list.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(studioGroup).not.toHaveAttribute("data-stuck", "");
    await expect(orbitGroup).not.toHaveAttribute("data-stuck", "");

    // Scroll deep into Studio Mac's projects: Studio Mac pins at the top of the list above scrolling rows.
    await list.evaluate((el) => {
      el.scrollTop = 520;
    });
    await expect(studioGroup).toHaveAttribute("data-stuck", "");
    await expect(orbitGroup).not.toHaveAttribute("data-stuck", "");
    const pinnedBox = (await studioHeader.boundingBox())!;
    expect(Math.abs(pinnedBox.y - listBox.y)).toBeLessThanOrEqual(4);
    const topHit = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.getAttribute("aria-label"),
      { x: pinnedBox.x + pinnedBox.width / 2, y: pinnedBox.y + pinnedBox.height / 2 },
    );
    expect(topHit).toBe("Collapse projects on Studio Mac");
    await photo(page, info, `14-sticky-pinned-${scheme}`);

    // Tap the center of the pinned header to fold: projects collapse and Studio Mac anchors right under the thumb.
    await studioHeader.tap();
    await expect(button(page, /Open studio-app-1 on Studio Mac/)).toHaveCount(0);
    const foldedStudio = button(page, "Expand projects on Studio Mac");
    await expect(foldedStudio).toHaveAttribute("aria-expanded", "false");
    await expect(studioGroup).not.toHaveAttribute("data-stuck", "");
    const anchoredBox = (await foldedStudio.boundingBox())!;
    expect(anchoredBox.y).toBeGreaterThanOrEqual(listBox.y - 2);
    expect(anchoredBox.y).toBeLessThanOrEqual(listBox.y + 60);
    await expect(orbitHeader).toBeInViewport();
    await photo(page, info, `15-sticky-folded-${scheme}`);

    // Unfold Studio Mac, then scroll down into Orbit VM: Studio Mac unsticks and Orbit VM takes over pinned at top.
    await foldedStudio.tap();
    await expect(button(page, /Open studio-app-1 on Studio Mac/)).toBeVisible();
    const orbitScroll = await orbitHeader.evaluate((el) => {
      const container = el.closest("[class*='list']") as HTMLElement;
      const delta = el.getBoundingClientRect().top - container.getBoundingClientRect().top;
      return container.scrollTop + delta + 260;
    });
    await list.evaluate((el, y) => {
      el.scrollTop = y;
    }, orbitScroll);
    await expect(studioGroup).not.toHaveAttribute("data-stuck", "");
    await expect(orbitGroup).toHaveAttribute("data-stuck", "");
    const orbitPinnedBox = (await orbitHeader.boundingBox())!;
    expect(Math.abs(orbitPinnedBox.y - listBox.y)).toBeLessThanOrEqual(4);
  });
}

test("deleting an offline server is a cancellable local operation", async ({ page }, info) => {
  await boot(page, "empty");
  await page.context().setOffline(true);
  const forget = async () => {
    await button(page, "Host details for Orbit VM").tap();
    await button(page, "Delete Connection…").tap();
    await expect(page.getByText(/unpair this phone/)).toBeVisible();
  };
  await forget();
  await photo(page, info, "10-offline-forget");
  await button(page, "Cancel").tap();
  expect(await ipcCalls(page, "phone_forget")).toHaveLength(0);
  await button(page, "Delete Connection…").tap();
  await button(page, "Delete").tap();
  await expect(page.getByText("Pair a computer or server")).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Unpairing will finish");
  await photo(page, info, "11-unpair-pending");
  expect(await ipcCalls(page, "phone_forget")).toEqual([{ desktop: "peer-3" }]);
  expect(await ipcCalls(page, "phone_connect")).toHaveLength(0);
});

test("a connected P2P server unpairs without an opt-in and reports an unconfirmed removal", async ({ page }) => {
  await boot(page);
  await connect(page, /Orbit VM/);
  await button(page, "Back").tap();
  await button(page, "Host details for Orbit VM").tap();
  await button(page, "Delete Connection…").tap();
  const dialog = page.getByRole("dialog", { name: "Delete connection?" });
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await dialog.getByRole("button", { name: "Delete" }).tap();
  await expect(button(page, "Host details for Orbit VM")).toHaveCount(0);
  await expect(button(page, "Connect to Studio Mac")).toBeVisible();
  await page.evaluate(() => {
    window.__ipc.dispatch("phone://unpair", { status: "manual", name: "Orbit VM", server: true });
  });
  await expect(page.getByRole("alert")).toContainText("Unpairing with Orbit VM was not confirmed");
  await expect(page.getByRole("alert")).toContainText("openidea-server devices revoke");
  expect(await ipcCalls(page, "phone_forget")).toEqual([{ desktop: "peer-3" }]);
});
