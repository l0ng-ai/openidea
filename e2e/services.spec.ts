import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

/** Supply detected configurations without launching desktop processes. */
async function configure(page: Page, extra = 0, useDefaults = false) {
  await page.evaluate(
    async ({ extra, useDefaults }) => {
      const storePath = "/src/features/run/store.ts";
      const projectPath = "/src/platform/project.ts";
      const { useRun } = await import(storePath);
      const { useProject } = await import(projectPath);
      const key = `openidea.services.runTypes:${useProject.getState().project.root}`;
      if (useDefaults) localStorage.removeItem(key);
      else localStorage.setItem(key, '["spring-boot","npm"]');
      useRun.setState({
        configs: [
          ["gateway", "spring-boot"],
          ["portal", "spring-boot"],
          ["web", "npm"],
          ["worker", "npm"],
          ...Array.from({ length: extra }, (_, i) => [`app-${i}`, "spring-boot"]),
        ].map(([id, kind]) => ({
          id,
          name: id,
          kind,
          command: kind,
          args: [],
          env: {},
          cwd: null,
          detected: true,
          isTest: false,
          debugAdapter: null,
        })),
      });
    },
    { extra, useDefaults },
  );
  if (!(await page.getByRole("tree", { name: "Services", exact: true }).isVisible()))
    await page.keyboard.press("Meta+8");
  await expect(page.getByRole("tree", { name: "Services", exact: true })).toBeVisible();
}

async function move(page: Page, source: string, target: string) {
  const tree = page.getByRole("tree", { name: "Services", exact: true });
  const sourceRow = tree.getByRole("treeitem", { name: source, exact: true });
  await sourceRow.click();
  const from = await sourceRow.boundingBox();
  const to = await tree.getByRole("treeitem", { name: target, exact: true }).boundingBox();
  if (!from || !to) throw new Error("Service row is not visible");
  await page.mouse.move(from.x + 70, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 70, to.y + 3, { steps: 8 });
  await page.mouse.up();
}

test("Services shows Spring Boot run configurations and their running ports by default", async ({
  workbench: page,
}) => {
  await configure(page, 0, true);
  const tree = page.getByRole("tree", { name: "Services", exact: true });
  await expect(tree.getByRole("treeitem")).toHaveText(["Spring Boot", "gateway", "portal"]);
  await page.evaluate(async () => {
    const storePath = "/src/features/run/store.ts";
    const { useRun } = (await import(/* @vite-ignore */ storePath)) as typeof import("../src/features/run/store");
    const config = useRun.getState().configs.find((config) => config.id === "gateway")!;
    useRun.setState({
      sessions: [
        {
          id: "gateway-run",
          config,
          runId: null,
          status: "running",
          exitCode: null,
          startedAt: Date.now(),
          endedAt: null,
          stdinClosed: true,
          httpPort: 8080,
          httpPath: "/api",
        },
      ],
    });
  });
  await expect(tree.getByRole("treeitem", { name: /gateway/ })).toContainText(":8080/api/");
});

test("Services favors details and stacks the panes when docked to the side", async ({ workbench: page }) => {
  await configure(page);
  const services = page.getByRole("region", { name: "Services", exact: true });
  const items = services.locator("[data-panel][id=services-items]");
  const detail = services.locator("[data-panel][id=services-detail]");
  const handle = services.locator("[data-separator]");
  const share = async (axis: "width" | "height") => {
    const treeSize = (await items.boundingBox())![axis];
    return treeSize / (treeSize + (await detail.boundingBox())![axis]);
  };
  const dock = (anchor: "bottom" | "right" | "left") =>
    page.evaluate(async (anchor) => {
      const path = "/src/workbench/toolwindows/store.ts";
      const { moveToolWindow, setToolWindowSize } = await import(/* @vite-ignore */ path);
      moveToolWindow("services", anchor);
      if (anchor !== "bottom") setToolWindowSize(anchor, 280);
    }, anchor);

  await expect(handle).toHaveAttribute("aria-orientation", "vertical");
  await expect.poll(() => share("width")).toBeCloseTo(0.3, 2);
  await handle.press("ArrowRight");
  await expect.poll(() => share("width")).toBeGreaterThan(0.31);
  const bottom = await share("width");

  for (const anchor of ["right", "left"] as const) {
    await dock(anchor);
    await expect(handle).toHaveAttribute("aria-orientation", "horizontal");
    const treeBox = (await items.boundingBox())!;
    const detailBox = (await detail.boundingBox())!;
    expect(detailBox.width).toBeCloseTo(treeBox.width, 0);
    expect(detailBox.y).toBeGreaterThanOrEqual(treeBox.y + treeBox.height - 1);
    await expect.poll(() => share("height")).toBeCloseTo(0.3, 2);
  }
  await handle.press("ArrowDown");
  await expect.poll(() => share("height")).toBeGreaterThan(0.31);
  const side = await share("height");

  await dock("bottom");
  await expect(handle).toHaveAttribute("aria-orientation", "vertical");
  await expect.poll(() => share("width")).toBeCloseTo(bottom, 2);
  await dock("right");
  await expect(handle).toHaveAttribute("aria-orientation", "horizontal");
  await expect.poll(() => share("height")).toBeCloseTo(side, 2);
});

/** One configuration of each Docker type, with `saved` as the project's stored Services types. */
async function configureDocker(page: Page, saved: string[]) {
  await configure(page);
  await page.evaluate(async (saved) => {
    const load = (path: string) => import(/* @vite-ignore */ path);
    const { useRun } = await load("/src/features/run/store.ts");
    const { useAddedTypes } = await load("/src/features/run/services.tsx");
    const { useProject } = await load("/src/platform/project.ts");
    localStorage.setItem(`openidea.services.runTypes:${useProject.getState().project.root}`, JSON.stringify(saved));
    useAddedTypes.setState({ root: null, types: [] });
    useRun.setState({
      configs: [
        ["shop-api/Dockerfile", "docker-dockerfile"],
        ["cache", "docker-image"],
        ["compose.yml: Compose Deployment", "docker-compose"],
      ].map(([name, kind]) => ({
        id: name,
        name,
        kind,
        command: "docker",
        args: [],
        env: {},
        cwd: null,
        detected: false,
        isTest: false,
        debugAdapter: null,
      })),
    });
  }, saved);
  return page.getByRole("tree", { name: "Services", exact: true });
}

test("Docker run configurations are listed once their type is added, not by running one", async ({
  workbench: page,
}) => {
  const tree = await configureDocker(page, ["npm"]);
  await expect(tree.getByRole("treeitem")).toHaveText(["npm"]);
  await page.evaluate(async () => {
    const path = "/src/features/run/store.ts";
    const { useRun } = (await import(/* @vite-ignore */ path)) as typeof import("../src/features/run/store");
    const config = useRun.getState().configs.find((c) => c.kind === "docker-compose")!;
    useRun.setState({
      sessions: [
        {
          id: "compose-run",
          config,
          runId: null,
          status: "running",
          exitCode: null,
          startedAt: Date.now(),
          endedAt: null,
          stdinClosed: false,
        },
      ],
    });
  });
  await expect(tree.getByRole("treeitem")).toHaveText(["npm"]);

  for (const type of ["Dockerfile", "Docker Compose"]) {
    await page.locator('[data-toolwindow="services"]').getByRole("button", { name: "Add Service" }).first().click();
    await page.getByRole("menuitem", { name: "Run Configuration Type" }).hover();
    await page.getByRole("menuitem", { name: "Docker", exact: true }).hover();
    await page.getByRole("menuitem", { name: type, exact: true }).click();
  }
  await expect(tree.getByRole("treeitem")).toHaveText([
    "npm",
    "Dockerfile",
    "shop-api/Dockerfile",
    "Docker Compose1 running",
    "compose.yml: Compose DeploymentRunning",
  ]);

  await tree.getByRole("treeitem", { name: "Dockerfile", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove from Services" }).click();
  await expect(tree.getByRole("treeitem", { name: "shop-api/Dockerfile" })).toHaveCount(0);
});

test("a Docker type saved in the project's Services list shows its configurations", async ({ workbench: page }) => {
  const tree = await configureDocker(page, ["docker-compose", "docker-image"]);
  await expect(tree.getByRole("treeitem")).toHaveText([
    "Docker Compose",
    "compose.yml: Compose Deployment",
    "Docker Image",
    "cache",
  ]);
});

test("service pointer ordering works for Java and npm and survives reload", async ({ workbench: page }) => {
  await configure(page);
  const tree = page.getByRole("tree", { name: "Services", exact: true });
  await move(page, "portal", "gateway");
  await expect(tree.getByRole("treeitem")).toHaveText(["Spring Boot", "portal", "gateway", "npm", "web", "worker"]);
  await expect(tree.getByRole("treeitem", { name: "portal", exact: true })).toHaveAttribute("aria-selected", "true");
  await move(page, "worker", "web");
  await expect(tree.getByRole("treeitem")).toHaveText(["Spring Boot", "portal", "gateway", "npm", "worker", "web"]);
  await page.reload();
  await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
  await configure(page);
  await expect(tree.getByRole("treeitem")).toHaveText(["Spring Boot", "portal", "gateway", "npm", "worker", "web"]);
  await tree.getByRole("treeitem", { name: "web", exact: true }).click();
  await page.getByRole("button", { name: "Move Up", exact: true }).click();
  await expect(tree.getByRole("treeitem")).toHaveText(["Spring Boot", "portal", "gateway", "npm", "web", "worker"]);
});

test("service dragging scrolls across virtual rows without losing source identity", async ({ workbench: page }) => {
  test.setTimeout(45_000);
  await configure(page, 100);
  const tree = page.getByRole("tree", { name: "Services", exact: true });
  const source = tree.getByRole("treeitem", { name: "portal", exact: true });
  await source.click();
  const from = await source.boundingBox();
  const bounds = await tree.boundingBox();
  if (!from || !bounds) throw new Error("Service rows are not visible");
  await page.mouse.move(from.x + 70, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 100, bounds.y + bounds.height - 5, { steps: 8 });
  // Portal is the third row and the tree renders twelve overscan rows, so sixteen row heights
  // are enough to detach it; a fixed 1000px depended on a busy runner's animation-frame rate.
  const virtualized = Math.ceil(16 * from.height);
  await expect.poll(() => tree.evaluate((el) => el.scrollTop), { timeout: 20_000 }).toBeGreaterThan(virtualized);
  const target = tree.getByRole("treeitem", { name: "app-99", exact: true });
  await target.scrollIntoViewIfNeeded();
  const to = await target.boundingBox();
  if (!to) throw new Error("Drop target is not visible");
  await page.mouse.move(to.x + 70, to.y + to.height - 3);
  await page.mouse.up();
  await expect(source).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const key = Object.keys(localStorage).find((k) => k.startsWith("openidea.services.runOrder:"));
        return key ? JSON.parse(localStorage.getItem(key)!)["spring-boot"].slice(-2) : [];
      }),
    )
    .toEqual(["app-99", "portal"]);
});

test("Docker Compose editor completes service references and navigates to declarations", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const backendModule = "/src/editor/core/backend.ts";
    const contribModule = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    const { editorService } = await import(/* @vite-ignore */ contribModule);
    const compose = [
      "services:",
      "  postgres:",
      "    image: postgres:16",
      "    networks:",
      "      - backend",
      "  redis:",
      "    image: redis:7",
      "  api:",
      "    build: .",
      "    depends_on:",
      "networks:",
      "  backend:",
      "    driver: bridge",
      "",
    ].join("\n");
    docBackend().files.set("/dev/acme-api/docker-compose.yml", compose);
    await editorService().openFile("/dev/acme-api/docker-compose.yml");
  });

  const editor = page.locator(".cm-editor");
  await expect(editor).toContainText("postgres:16");

  // Complete a service reference under `depends_on:`
  await editor.locator(".cm-line", { hasText: "depends_on:" }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("- ");
  await page.keyboard.press("Control+Space");
  const popup = page.locator(".cm-tooltip-autocomplete");
  await expect(popup.getByText("postgres", { exact: true })).toBeVisible();
  await expect(popup.getByText("redis", { exact: true })).toBeVisible();
  await expect(popup.getByText("api", { exact: true })).toHaveCount(0);
  await page.keyboard.type("post");
  await expect(popup.getByText("redis", { exact: true })).toBeHidden();
  await page.keyboard.press("Enter");
  await expect(popup).toBeHidden();
  await expect(editor.locator(".cm-activeLine")).toHaveText("    - postgres");

  // Go to Declaration (⌘B) on `- postgres` jumps to `  postgres:` declaration
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Meta+b");
  await expect(editor.locator(".cm-activeLine")).toHaveText("  postgres:");

  // Go to Declaration (⌘B) on `- backend` jumps to `  backend:` under `networks:`
  await editor.locator(".cm-line", { hasText: "      - backend" }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Meta+b");
  await expect(editor.locator(".cm-activeLine")).toHaveText("  backend:");

  // An inline list with a quoted name completes while typing and navigates too
  await editor.locator(".cm-line", { hasText: "build: ." }).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type('links: ["red');
  await expect(popup.getByText("redis", { exact: true })).toBeVisible();
  // The lookup ignores Enter for the first 75 ms after it opens.
  await page.waitForTimeout(200);
  await page.keyboard.press("Enter");
  await expect(editor.locator(".cm-activeLine")).toHaveText('    links: ["redis"]');
  await page.keyboard.press("Meta+b");
  await expect(editor.locator(".cm-activeLine")).toHaveText("  redis:");
});

test("the Services detail pane adds no second scrollbar over a console", async ({ workbench: page }) => {
  // A short window: the run toolbar is taller than the detail pane, which used to make
  // the split panel scroll too (the console had its own scrollbar right beside it).
  await page.setViewportSize({ width: 1200, height: 640 });
  await page.evaluate(async () => {
    const store = await import(/* @vite-ignore */ "/src/features/run/store.ts" as string);
    await store.startSampleOutput(200, 50);
    const id = store.useRun.getState().activeSession as string;
    store.useRun.setState((s: { sessions: { id: string }[]; versions: Record<string, number> }) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, status: "running" } : x)),
      versions: { ...s.versions, [id]: (s.versions[id] ?? 0) + 1 },
    }));
    const svc = await import(/* @vite-ignore */ "/src/features/run/services.tsx" as string);
    const tree = await import(/* @vite-ignore */ "/src/features/services/tree.ts" as string);
    const session = store.useRun.getState().sessions.find((s: { id: string }) => s.id === id);
    svc.addType(session.config.kind);
    tree.useServicesTree.setState({
      selectedKey: `run:config:${session.config.id}`,
      selectedKeys: new Set([`run:config:${session.config.id}`]),
    });
  });
  await page.keyboard.press("Meta+8");
  await expect(page.getByRole("log").first()).toBeVisible();
  const result = await page.evaluate(() => {
    const log = document.querySelector('[data-toolwindow="services"] [role="log"]');
    let panel: Element | null = log;
    while (panel && !panel.hasAttribute("data-panel")) panel = panel.parentElement;
    const inner = panel?.firstElementChild as HTMLElement | null;
    const scrollers: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('[data-toolwindow="services"] *')) {
      const cs = getComputedStyle(el);
      if ((cs.overflowY === "auto" || cs.overflowY === "scroll") && el.scrollHeight - el.clientHeight > 2)
        scrollers.push(String(el.className));
    }
    return { overflowY: inner ? getComputedStyle(inner).overflowY : "missing", scrollers };
  });
  // The panel's inner div carries the library's inline `overflow: auto`; the detail pane
  // overrides it, so the console is the only scroller.
  expect(result.overflowY).toBe("hidden");
  expect(result.scrollers.filter((c) => c.includes("detailPane") || c.includes("_panel_"))).toEqual([]);
  expect(result.scrollers.length).toBeGreaterThan(0);
});

test("Docker dashboard keeps multi-line container commands bounded and collapsible", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const script = Array.from({ length: 18 }, (_, i) => `  export STEP_${i}="/persist/slot-${i}"`).join("\n");
    const inspectJson = JSON.stringify([
      {
        Created: "2026-11-22T01:41:28Z",
        State: { Status: "running", Pid: 2048, StartedAt: "2026-11-22T01:41:29Z" },
        HostConfig: { RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 } },
        Config: {
          Entrypoint: ["/bin/bash", "-ec", `set -euo pipefail\n${script}\nexec /entrypoint.sh "$@"\n`, "--"],
          Cmd: ["./bin/Runner.Listener", "run", "--startuptype", "service"],
          WorkingDir: "/actions-runner",
          Env: [],
          Labels: {},
        },
        Mounts: [],
        NetworkSettings: { Ports: {}, Networks: {} },
      },
    ]);
    const containerId = "13de5573bf36a9c8d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3";
    const snapshot = {
      availability: { kind: "ready", clientVersion: "27.3.1", serverVersion: "27.3.1", context: null },
      executable: "/usr/local/bin/docker",
      containers: [
        {
          id: containerId,
          name: "runner-1",
          image: "myoung34/github-runner:latest",
          command: '"/bin/bash -ec \'set…"',
          state: "running",
          status: "Up 2 hours",
          ports: "",
          createdAt: "2026-11-22 01:41:28 +0000 UTC",
          composeProject: "selfhost",
          composeService: "github-runner",
          composeWorkingDir: "/Users/dev/selfhost",
          composeFiles: ["/Users/dev/selfhost/docker-compose.yml"],
        },
      ],
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    };
    window.__ipc.handlers.docker_settings = () => ({
      connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }],
      registries: [],
    });
    window.__ipc.handlers.docker_snapshot = () => snapshot;
    window.__ipc.handlers.docker_inspect = () => inspectJson;
    window.__ipc.handlers.docker_container_stats = () => ({
      cpuPerc: "1.20%",
      memUsage: "256MiB / 8GiB",
      memPerc: "3.12%",
      netIo: "1MB / 1MB",
      blockIo: "0B / 0B",
      pids: "12",
    });
    window.__ipc.handlers.docker_events = () => new Promise(() => {});
    window.__ipc.handlers.cancel_request = () => null;

    const storeModule = "/src/features/services/store.ts";
    const treeModule = "/src/features/services/tree.ts";
    const { useServices } = await import(/* @vite-ignore */ storeModule);
    const { useServicesTree } = await import(/* @vite-ignore */ treeModule);
    useServices.setState({
      settings: { connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }], registries: [] },
      conns: { local: { snapshot, loading: false, error: null } },
      detailTab: "dashboard",
    });
    useServicesTree.setState({
      expanded: new Set(["docker:local", "docker:local:compose:selfhost"]),
      selectedKey: `docker:local:container:${containerId}`,
      selectedKeys: new Set([`docker:local:container:${containerId}`]),
    });
  });

  await page.keyboard.press("Meta+8");
  const services = page.getByRole("region", { name: "Services", exact: true });
  await expect(services.getByText("Container Overview")).toBeVisible();

  const toggle = services.getByRole("button", { name: /^\d+ lines$/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  const preview = services.locator("code[data-no-tooltip]");
  await expect(preview).toContainText("↵");

  // Hovering the truncated command preview must not spawn a giant auto-ellipsis tooltip.
  await preview.hover();
  await page.waitForTimeout(700);
  await expect(page.getByRole("tooltip")).toHaveCount(0);

  // Collapsed row stays strictly between Started and Working directory (no upward overlap).
  const startedLabel = services.getByText("Started", { exact: true });
  const commandLabel = services.getByText("Command", { exact: true });
  const workingDirLabel = services.getByText("Working directory", { exact: true });
  const collapsedStartedBox = (await startedLabel.boundingBox())!;
  const collapsedPreviewBox = (await preview.boundingBox())!;
  const collapsedWorkingBox = (await workingDirLabel.boundingBox())!;
  expect(collapsedPreviewBox.y).toBeGreaterThan(collapsedStartedBox.y + collapsedStartedBox.height);
  expect(collapsedWorkingBox.y).toBeGreaterThan(collapsedPreviewBox.y + collapsedPreviewBox.height);

  // Expanding reveals Entrypoint + Command arguments inside a bounded scroll box growing downward.
  await toggle.click();
  const collapseBtn = services.getByRole("button", { name: "Collapse", exact: true });
  await expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
  await expect(services.getByText("Entrypoint", { exact: true })).toBeVisible();
  await expect(services.getByText("Command arguments", { exact: true })).toBeVisible();

  const expandedStartedBox = (await startedLabel.boundingBox())!;
  const expandedCommandLabelBox = (await commandLabel.boundingBox())!;
  const entrypointPre = services.locator("pre").first();
  const scrollContainer = entrypointPre.locator("xpath=ancestor::div[1]/parent::div");
  const scrollBox = (await scrollContainer.boundingBox())!;
  const expandedWorkingBox = (await workingDirLabel.boundingBox())!;

  expect(expandedCommandLabelBox.y).toBeGreaterThan(expandedStartedBox.y + expandedStartedBox.height);
  expect(scrollBox.y).toBeGreaterThan(expandedCommandLabelBox.y);
  expect(scrollBox.height).toBeLessThanOrEqual(182);
  expect(expandedWorkingBox.y).toBeGreaterThanOrEqual(scrollBox.y + scrollBox.height - 1);

  await collapseBtn.click();
  await expect(services.getByRole("button", { name: /^\d+ lines$/ })).toHaveAttribute("aria-expanded", "false");
});

test("Docker Compose container Jump to Source opens the Compose file at the command or the service", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const composePath = "/dev/acme-api/docker-compose.yml";
    const composeYaml = [
      "services:",
      "  postgres:",
      "    image: postgres:16",
      "  github-runner:",
      "    image: myoung34/github-runner:latest",
      "    entrypoint:",
      "      - /bin/bash",
      "      - -ec",
      "      - |",
      "        mkdir -p /persist/slots",
      '        exec /entrypoint.sh "$@"',
      '    command: ["./bin/Runner.Listener", "run", "--startuptype", "service"]',
      "",
    ].join("\n");

    const backendModule = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    docBackend().files.set(composePath, composeYaml);
    window.__ipc.handlers.fs_read_text = ({ path }) => {
      if (path === composePath) return composeYaml;
      throw { kind: "notFound", message: `not found: ${String(path)}`, detail: null };
    };

    const runnerId = "13de5573bf36a9c8d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3";
    const dbId = "98ab76cd54ef3210fedcba9876543210abcdef0123456789abcdef0123456789";
    const snapshot = {
      availability: { kind: "ready", clientVersion: "27.3.1", serverVersion: "27.3.1", context: null },
      executable: "/usr/local/bin/docker",
      containers: [
        {
          id: runnerId,
          name: "selfhost-github-runner-1",
          image: "myoung34/github-runner:latest",
          command: '"/bin/bash -ec \'mkdir…"',
          state: "running",
          status: "Up 2 hours",
          ports: "",
          createdAt: "2026-11-22 01:41:28 +0000 UTC",
          composeProject: "selfhost",
          composeService: "github-runner",
          composeWorkingDir: "/dev/acme-api",
          composeFiles: [composePath],
        },
        {
          id: dbId,
          name: "selfhost-postgres-1",
          image: "postgres:16",
          command: "postgres",
          state: "running",
          status: "Up 2 hours",
          ports: "",
          createdAt: "2026-11-22 01:41:28 +0000 UTC",
          composeProject: "selfhost",
          composeService: "postgres",
          composeWorkingDir: "/dev/acme-api",
          composeFiles: [composePath],
        },
      ],
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    };

    window.__ipc.handlers.docker_settings = () => ({
      connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }],
      registries: [],
    });
    window.__ipc.handlers.docker_snapshot = () => snapshot;
    window.__ipc.handlers.docker_inspect = () =>
      JSON.stringify([
        {
          Created: "2026-11-22T01:41:28Z",
          State: { Status: "running", Pid: 2048, StartedAt: "2026-11-22T01:41:29Z" },
          HostConfig: { RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 } },
          Config: {
            Entrypoint: ["/bin/bash", "-ec", 'mkdir -p /persist/slots\nexec /entrypoint.sh "$@"'],
            Cmd: ["./bin/Runner.Listener", "run", "--startuptype", "service"],
            WorkingDir: "/actions-runner",
            Env: [],
            Labels: {},
          },
          Mounts: [],
          NetworkSettings: { Ports: {}, Networks: {} },
        },
      ]);
    window.__ipc.handlers.docker_container_stats = () => ({
      cpuPerc: "0.50%",
      memUsage: "128MiB / 8GiB",
      memPerc: "1.56%",
      netIo: "0B / 0B",
      blockIo: "0B / 0B",
      pids: "4",
    });
    window.__ipc.handlers.docker_events = () => new Promise(() => {});
    window.__ipc.handlers.cancel_request = () => null;

    const storeModule = "/src/features/services/store.ts";
    const treeModule = "/src/features/services/tree.ts";
    const { useServices } = await import(/* @vite-ignore */ storeModule);
    const { useServicesTree } = await import(/* @vite-ignore */ treeModule);
    useServices.setState({
      settings: { connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }], registries: [] },
      conns: { local: { snapshot, loading: false, error: null } },
      detailTab: "dashboard",
    });
    useServicesTree.setState({
      expanded: new Set(["docker:local", "docker:local:compose:selfhost"]),
      selectedKey: `docker:local:container:${runnerId}`,
      selectedKeys: new Set([`docker:local:container:${runnerId}`]),
    });
  });

  await page.keyboard.press("Meta+8");
  const services = page.getByRole("region", { name: "Services", exact: true });
  await expect(services.getByText("Container Overview")).toBeVisible();

  // Clicking Jump to Source on the Command row opens docker-compose.yml with caret on `command:` value
  await services.getByRole("button", { name: "Jump to Source", exact: true }).click();
  const editor = page.locator(".cm-editor");
  await expect(editor.locator(".cm-activeLine")).toHaveText(
    '    command: ["./bin/Runner.Listener", "run", "--startuptype", "service"]',
  );
  const caret = await page.evaluate(async () => {
    const api = await import(/* @vite-ignore */ "/src/editor/api.ts" as string);
    const view = api.activeEditor()?.view;
    if (!view) return null;
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    return { line: line.number - 1, col: head - line.from };
  });
  expect(caret).toEqual({ line: 11, col: 13 });

  // F4 on a Compose container node jumps to its service declaration
  const tree = services.getByRole("tree", { name: "Services", exact: true });
  await tree.getByRole("treeitem", { name: /github-runner/ }).click();
  await page.keyboard.press("F4");
  await expect(editor.locator(".cm-activeLine")).toHaveText("  github-runner:");
  await tree.getByRole("treeitem", { name: /postgres/ }).click();
  await page.keyboard.press("F4");
  await expect(editor.locator(".cm-activeLine")).toHaveText("  postgres:");

  const eclipse = (overrides: Record<string, string[]>) =>
    page.evaluate(async (changes) => {
      const keymap = "/src/platform/keymap.ts";
      (await import(/* @vite-ignore */ keymap)).applyKeymapSettings("eclipse-macos", changes);
    }, overrides);
  const runner = tree.getByRole("treeitem", { name: /github-runner/ });
  const db = tree.getByRole("treeitem", { name: /postgres/ });
  const jump = page.getByRole("menuitem", { name: /^Jump to Source/ });
  await eclipse({});
  await runner.click({ button: "right" });
  await expect(jump).toContainText("F4");
  await page.keyboard.press("Escape");
  await runner.click();
  await page.keyboard.press("Meta+ArrowDown");
  await expect(editor.locator(".cm-activeLine")).toHaveText("  github-runner:");

  await eclipse({ "view.jumpToSource": ["F10"] });
  await db.click({ button: "right" });
  await expect(jump).toContainText("F10");
  await page.keyboard.press("Escape");
  await db.click();
  await page.keyboard.press("F4");
  await expect(tree).toBeFocused();
  await page.keyboard.press("F10");
  await expect(editor.locator(".cm-activeLine")).toHaveText("  postgres:");

  await eclipse({ "view.jumpToSource": ["F10"], "docker.jumpToSource": [] });
  await runner.click({ button: "right" });
  await expect(jump).toHaveText("Jump to Source");
  await page.keyboard.press("Escape");
  await runner.click();
  await page.keyboard.press("Meta+ArrowDown");
  await page.keyboard.press("F10");
  await expect(tree).toBeFocused();
  await expect(editor.locator(".cm-activeLine")).toHaveText("  postgres:");
});

test("Docker Compose dashboard shows per-service resource usage and named project volumes", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    (window as unknown as { __cpuPerc: string }).__cpuPerc = "6.25%";
    const anonName = "37cc33a7d603260a82a378d7d3eeb835b748b5712614e2e5b4a3d6572f5e1e71";
    const snapshot = {
      availability: { kind: "ready", clientVersion: "28.0.1", serverVersion: "28.0.1", context: null },
      executable: "/usr/bin/docker",
      containers: [
        {
          id: "db-1",
          name: "shop-db-1",
          image: "postgres:16",
          command: "postgres",
          state: "running",
          status: "Up 15 minutes",
          ports: "127.0.0.1:5432->5432/tcp",
          createdAt: "2026-04-20T05:00:00Z",
          composeProject: "shop",
          composeService: "db",
          composeWorkingDir: "/work/shop",
          composeFiles: ["/work/shop/docker-compose.yml"],
          mounts: ["shop_pgdata"],
          networks: ["shop_default"],
        },
        {
          id: "api-1",
          name: "shop-api-1",
          image: "node:22",
          command: "node server.js",
          state: "exited",
          status: "Exited (0) 2 minutes ago",
          ports: "",
          createdAt: "2026-04-20T05:00:00Z",
          composeProject: "shop",
          composeService: "api",
          composeWorkingDir: "/work/shop",
          composeFiles: ["/work/shop/docker-compose.yml"],
          mounts: [],
          networks: ["shop_default"],
        },
      ],
      images: [],
      volumes: [
        {
          name: anonName,
          driver: "local",
          mountpoint: `/var/lib/docker/volumes/${anonName}/_data`,
          composeProject: "shop",
          scope: "local",
          labels: { "com.docker.volume.anonymous": "" },
        },
        {
          name: "shop_pgdata",
          driver: "local",
          mountpoint: "/var/lib/docker/volumes/shop_pgdata/_data",
          composeProject: "shop",
          scope: "local",
          labels: {
            "com.docker.compose.project": "shop",
            "com.docker.compose.volume": "pgdata",
          },
        },
        {
          name: "other_cache",
          driver: "local",
          mountpoint: "/var/lib/docker/volumes/other_cache/_data",
          composeProject: "other",
          scope: "local",
          labels: {
            "com.docker.compose.project": "other",
            "com.docker.compose.volume": "cache",
          },
        },
      ],
      networks: [{ id: "net-1", name: "shop_default", driver: "bridge", scope: "local", composeProject: "shop" }],
      errors: [],
    };

    window.__ipc.handlers.docker_settings = () => ({
      connections: [{ id: "default", name: "Docker", endpoint: { kind: "default" } }],
      registries: [],
    });
    window.__ipc.handlers.docker_snapshot = () => snapshot;
    window.__ipc.handlers.docker_events = () => new Promise(() => {});
    window.__ipc.handlers.docker_inspect = () => "[]";
    window.__ipc.handlers.docker_container_stats = ({ id }) => {
      if (id !== "db-1") throw { kind: "notFound", message: "container not running", detail: null };
      return {
        cpuPerc: (window as unknown as { __cpuPerc: string }).__cpuPerc,
        memUsage: "128MiB / 2GiB",
        memPerc: "6.25%",
        netIo: "2.4MB / 980kB",
        blockIo: "12MB / 4.1MB",
        pids: "17",
      };
    };

    const storeMod = "/src/features/services/store.ts";
    const treeMod = "/src/features/services/tree.ts";
    const { useServices } = await import(/* @vite-ignore */ storeMod);
    const { useServicesTree } = await import(/* @vite-ignore */ treeMod);
    useServices.setState({
      settings: { connections: [{ id: "default", name: "Docker", endpoint: { kind: "default" } }], registries: [] },
      conns: { default: { snapshot, loading: false, error: null } },
    });
    useServicesTree.setState({
      expanded: new Set(["docker:default"]),
      selectedKey: "docker:default:compose:shop",
      selectedKeys: new Set(["docker:default:compose:shop"]),
    });
  });

  await page.keyboard.press("Meta+8");
  const services = page.getByRole("region", { name: "Services", exact: true });
  const detail = services.locator("[data-panel][id=services-detail]");
  await expect(detail.getByText("Compose project 'shop'")).toBeVisible();

  const dbRow = detail.locator("tr", { hasText: "shop-db-1" });
  const apiRow = detail.locator("tr", { hasText: "shop-api-1" });
  await expect(dbRow).toContainText("6.25%");
  await expect(dbRow).toContainText("128MiB / 2GiB (6.25%)");
  await expect(dbRow).toContainText("2.4MB / 980kB");
  await expect(dbRow).toContainText("12MB / 4.1MB");
  await expect(dbRow).toContainText("17");
  await expect(apiRow).toContainText("Exited (0) 2 minutes ago");

  // Stopped service container is never queried for live stats, and no manual Refresh button is shown.
  const queriedIds = (await ipcCalls(page, "docker_container_stats")).map((c) => c.id);
  expect(new Set(queriedIds)).toEqual(new Set(["db-1"]));
  await expect(detail.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);

  // Running service metrics auto-refresh in place without user action.
  await page.evaluate(() => {
    (window as unknown as { __cpuPerc: string }).__cpuPerc = "18.50%";
  });
  await expect(dbRow).toContainText("18.50%", { timeout: 5000 });

  // Named Compose volume appears with logical name + driver; anonymous and other-project volumes do not.
  const volumeButton = detail.getByRole("button", { name: /shop_pgdata/ });
  await expect(volumeButton).toContainText("pgdata · local");
  await expect(detail.getByText("other_cache")).toHaveCount(0);
  await expect(detail.getByText(/37cc33a7/)).toHaveCount(0);

  // Clicking the named volume opens its Volume dashboard and links back to the Compose project.
  await volumeButton.click();
  await expect(detail.getByText("Volume Overview")).toBeVisible();
  await detail.getByRole("button", { name: "shop", exact: true }).click();
  await expect(detail.getByText("Compose project 'shop'")).toBeVisible();

  // Clicking a service in the table navigates to its Container dashboard, which auto-refreshes live stats.
  await detail.getByRole("button", { name: "shop-db-1", exact: true }).click();
  await expect(detail.getByText("Container Overview")).toBeVisible();
  await expect(detail).toContainText("18.50%");
  await page.evaluate(() => {
    (window as unknown as { __cpuPerc: string }).__cpuPerc = "27.40%";
  });
  await expect(detail).toContainText("27.40%", { timeout: 5000 });
});

test("Docker Compose dashboard keeps its action row pinned when scrolling", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1200, height: 640 });
  await stubDesktop(page);
  await page.evaluate(async () => {
    const containers = Array.from({ length: 10 }, (_, idx) => {
      const n = idx + 1;
      return {
        id: `runner-${n}`,
        name: `selfhost-github-runner-${n}`,
        image: "myoung34/github-runner:latest",
        command: "./bin/Runner.Listener run",
        state: "running",
        status: "Up 24 hours",
        ports: "",
        createdAt: "2026-11-22T20:00:00Z",
        composeProject: "selfhost",
        composeService: `github-runner-${n}`,
        composeWorkingDir: "/work/selfhost",
        composeFiles: ["/work/selfhost/docker-compose.yml"],
        mounts: [],
        networks: ["selfhost_default"],
      };
    });
    const snapshot = {
      availability: { kind: "ready", clientVersion: "28.0.1", serverVersion: "28.0.1", context: "desktop-linux" },
      executable: "/usr/bin/docker",
      containers,
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    };
    window.__ipc.handlers.docker_settings = () => ({
      connections: [{ id: "default", name: "Docker", endpoint: { kind: "default" } }],
      registries: [],
    });
    window.__ipc.handlers.docker_snapshot = () => snapshot;
    window.__ipc.handlers.docker_events = () => new Promise(() => {});
    window.__ipc.handlers.docker_inspect = () => "[]";
    window.__ipc.handlers.docker_container_stats = () => ({
      cpuPerc: "0.04%",
      memUsage: "99.85MiB / 114.3GiB",
      memPerc: "0.09%",
      netIo: "1.1MB / 3.75MB",
      blockIo: "0B / 213kB",
      pids: "15",
    });

    const storeMod = "/src/features/services/store.ts";
    const treeMod = "/src/features/services/tree.ts";
    const { useServices } = await import(/* @vite-ignore */ storeMod);
    const { useServicesTree } = await import(/* @vite-ignore */ treeMod);
    useServices.setState({
      settings: { connections: [{ id: "default", name: "Docker", endpoint: { kind: "default" } }], registries: [] },
      conns: { default: { snapshot, loading: false, error: null } },
    });
    useServicesTree.setState({
      expanded: new Set(["docker:default"]),
      selectedKey: "docker:default:compose:selfhost",
      selectedKeys: new Set(["docker:default:compose:selfhost"]),
    });
  });

  await page.keyboard.press("Meta+8");
  const services = page.getByRole("region", { name: "Services", exact: true });
  const detail = services.locator("[data-panel][id=services-detail]");
  const startBtn = detail.getByRole("button", { name: "Start", exact: true });
  const stopBtn = detail.getByRole("button", { name: "Stop", exact: true });
  const restartBtn = detail.getByRole("button", { name: "Restart", exact: true });
  const downBtn = detail.getByRole("button", { name: "Compose Down", exact: true });
  await expect(downBtn).toBeVisible();

  const beforeStart = (await startBtn.boundingBox())!;
  const beforeDown = (await downBtn.boundingBox())!;
  const beforeBanner = (await detail.getByText("Compose project 'selfhost'").boundingBox())!;

  const scrollState = await detail.evaluate((panel) => {
    const scrollers = Array.from(panel.querySelectorAll<HTMLElement>("*")).filter((el) => {
      const cs = getComputedStyle(el);
      return (cs.overflowY === "auto" || cs.overflowY === "scroll") && el.scrollHeight - el.clientHeight > 2;
    });
    scrollers[0]!.scrollTop = 160;
    return {
      scrollerCount: scrollers.length,
      scrollTop: scrollers[0]!.scrollTop,
      scrollerTop: scrollers[0]!.getBoundingClientRect().top,
    };
  });

  expect(scrollState.scrollerCount).toBe(1);
  expect(scrollState.scrollTop).toBeGreaterThan(100);
  // The scroll container starts strictly below the pinned action row.
  expect(scrollState.scrollerTop).toBeGreaterThanOrEqual(beforeDown.y + beforeDown.height);

  await expect(startBtn).toBeVisible();
  await expect(stopBtn).toBeVisible();
  await expect(restartBtn).toBeVisible();
  await expect(downBtn).toBeVisible();

  const afterStart = (await startBtn.boundingBox())!;
  const afterDown = (await downBtn.boundingBox())!;
  const afterBanner = (await detail.getByText("Compose project 'selfhost'").boundingBox())!;

  expect(afterStart.y).toBe(beforeStart.y);
  expect(afterDown.y).toBe(beforeDown.y);
  expect(afterBanner.y).toBeLessThan(beforeBanner.y - 100);
});

test("Docker volume, Compose, and container dashboards show volume disk usage", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    (window as unknown as { __volSize: string }).__volSize = "145.4kB";
    const inspectJson = JSON.stringify([
      {
        Created: "2026-11-23T02:37:25Z",
        State: { Status: "running", Pid: 2048, StartedAt: "2026-11-23T02:37:26Z" },
        HostConfig: { RestartPolicy: { Name: "unless-stopped", MaximumRetryCount: 0 } },
        Config: { Entrypoint: [], Cmd: ["./bin/Runner.Listener", "run"], Env: [], Labels: {} },
        Mounts: [
          {
            Type: "volume",
            Name: "selfhost_runner-persist",
            Source: "/var/lib/docker/volumes/selfhost_runner-persist/_data",
            Destination: "/persist",
            Mode: "rw",
            RW: true,
          },
        ],
        NetworkSettings: { Ports: {}, Networks: {} },
      },
    ]);
    const snapshot = {
      availability: { kind: "ready", clientVersion: "28.0.1", serverVersion: "28.0.1", context: "desktop-linux" },
      executable: "/usr/bin/docker",
      containers: [
        {
          id: "runner-1",
          name: "selfhost-github-runner-1",
          image: "myoung34/github-runner:latest",
          command: "./bin/Runner.Listener run",
          state: "running",
          status: "Up 24 hours",
          ports: "",
          createdAt: "2026-11-23T02:37:25Z",
          composeProject: "selfhost",
          composeService: "github-runner-1",
          composeWorkingDir: "/work/selfhost",
          composeFiles: ["/work/selfhost/docker-compose.yml"],
          mounts: ["selfhost_runner-persist"],
          networks: ["selfhost_default"],
        },
      ],
      images: [],
      volumes: [
        {
          name: "selfhost_runner-persist",
          driver: "local",
          mountpoint: "/var/lib/docker/volumes/selfhost_runner-persist/_data",
          composeProject: "selfhost",
          scope: "local",
          labels: {
            "com.docker.compose.project": "selfhost",
            "com.docker.compose.volume": "runner-persist",
          },
        },
      ],
      networks: [
        { id: "net-1", name: "selfhost_default", driver: "bridge", scope: "local", composeProject: "selfhost" },
      ],
      errors: [],
    };

    window.__ipc.handlers.docker_settings = () => ({
      connections: [{ id: "default", name: "Docker", endpoint: { kind: "default" } }],
      registries: [],
    });
    window.__ipc.handlers.docker_snapshot = () => snapshot;
    window.__ipc.handlers.docker_events = () => new Promise(() => {});
    window.__ipc.handlers.docker_inspect = () => inspectJson;
    window.__ipc.handlers.docker_container_stats = () => ({
      cpuPerc: "0.02%",
      memUsage: "96MiB / 114GiB",
      memPerc: "0.08%",
      netIo: "1.1MB / 3.8MB",
      blockIo: "512kB / 201kB",
      pids: "16",
    });
    window.__ipc.handlers.docker_volume_sizes = () => ({
      "selfhost_runner-persist": (window as unknown as { __volSize: string }).__volSize,
    });

    const storeMod = "/src/features/services/store.ts";
    const treeMod = "/src/features/services/tree.ts";
    const { useServices } = await import(/* @vite-ignore */ storeMod);
    const { useServicesTree } = await import(/* @vite-ignore */ treeMod);
    useServices.setState({
      settings: { connections: [{ id: "default", name: "Docker", endpoint: { kind: "default" } }], registries: [] },
      conns: { default: { snapshot, loading: false, error: null } },
      detailTab: "dashboard",
    });
    useServicesTree.setState({
      expanded: new Set(["docker:default"]),
      selectedKey: "docker:default:compose:selfhost",
      selectedKeys: new Set(["docker:default:compose:selfhost"]),
    });
  });

  await page.keyboard.press("Meta+8");
  const services = page.getByRole("region", { name: "Services", exact: true });
  const detail = services.locator("[data-panel][id=services-detail]");

  // 1. Compose dashboard shows volume disk usage on the chip and the banner.
  const volumeChip = detail.getByRole("button", { name: /selfhost_runner-persist/ });
  await expect(volumeChip).toContainText("runner-persist · local · 145.4kB");
  await expect(detail).toContainText("Disk usage: 145.4kB");

  // 2. Opening the volume samples again; the dashboard shows the current size.
  await page.evaluate(() => {
    (window as unknown as { __volSize: string }).__volSize = "210.8kB";
  });
  await volumeChip.click();
  await expect(detail.getByText("Volume Overview")).toBeVisible();
  await expect(detail).toContainText("210.8kB");

  // 3. The container dashboard shows the size beside the volume mount.
  await page.evaluate(() => {
    (window as unknown as { __volSize: string }).__volSize = "380.2kB";
  });
  await detail.getByRole("button", { name: /selfhost-github-runner-1/ }).click();
  await expect(detail.getByText("Volume & Bind Mounts")).toBeVisible();
  await expect(detail).toContainText("380.2kB");
});

test("Services Docker routes to the remote host daemon and switches back on disconnect", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const localSnapshot = {
      availability: { kind: "ready", clientVersion: "28.0.1", serverVersion: "28.0.1", context: "desktop-linux" },
      executable: "/Applications/Docker.app/Contents/Resources/bin/docker",
      containers: [
        {
          id: "local-1",
          name: "local-dev-nginx",
          image: "nginx:alpine",
          command: "nginx -g 'daemon off;'",
          state: "running",
          status: "Up 3 hours",
          ports: "8080->80/tcp",
          createdAt: "2026-11-26T20:00:00Z",
          composeProject: null,
          composeService: null,
          composeWorkingDir: null,
          composeFiles: [],
          mounts: [],
          networks: ["bridge"],
        },
      ],
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    };

    const remoteContainers = [
      {
        id: "ec397677d395",
        name: "selfhost-runner-github-runner-1",
        image: "myoung34/github-runner:2.338.2-ubuntu-noble",
        command: '"/bin/bash -ec \'mkdir…"',
        state: "running",
        status: "Up 7 minutes",
        ports: "",
        createdAt: "2026-11-26T20:40:00Z",
        composeProject: "selfhost-runner",
        composeService: "github-runner-1",
        composeWorkingDir: "/home/deng/selfhost-runner",
        composeFiles: ["/home/deng/selfhost-runner/docker-compose.yml"],
        mounts: [],
        networks: ["selfhost_default"],
      },
      {
        id: "4d7591278f60",
        name: "selfhost-runner-github-runner-2",
        image: "myoung34/github-runner:2.338.2-ubuntu-noble",
        command: '"/bin/bash -ec \'mkdir…"',
        state: "running",
        status: "Up 7 minutes",
        ports: "",
        createdAt: "2026-11-26T20:40:00Z",
        composeProject: "selfhost-runner",
        composeService: "github-runner-2",
        composeWorkingDir: "/home/deng/selfhost-runner",
        composeFiles: ["/home/deng/selfhost-runner/docker-compose.yml"],
        mounts: [],
        networks: ["selfhost_default"],
      },
    ];

    (window as unknown as { __emitRemoteDockerEvent?: () => void }).__emitRemoteDockerEvent = undefined;

    window.__ipc.handlers.docker_settings = () => ({
      connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }],
      registries: [],
    });
    window.__ipc.handlers.docker_snapshot = () => localSnapshot;
    window.__ipc.handlers.docker_events = () => new Promise(() => {});
    window.__ipc.handlers.cancel_request = () => null;

    window.__ipc.handlers.remote_invoke = ({ cmd, args, onChannel }) => {
      const parsed = JSON.parse(String(args ?? "{}")) as Record<string, unknown>;
      if (cmd === "docker_settings") {
        return JSON.stringify({
          connections: [{ id: "remote", name: "Docker", endpoint: { kind: "default" } }],
          registries: [],
        });
      }
      if (cmd === "docker_snapshot") {
        return JSON.stringify({
          availability: { kind: "ready", clientVersion: "28.0.1", serverVersion: "28.0.1", context: "default" },
          executable: "/usr/bin/docker",
          containers: [...remoteContainers],
          images: [],
          volumes: [],
          networks: [],
          errors: [],
        });
      }
      if (cmd === "docker_events") {
        const eventChannelId = (parsed.onEvent as { $channel: number }).$channel;
        (window as unknown as { __emitRemoteDockerEvent?: () => void }).__emitRemoteDockerEvent = () => {
          remoteContainers.push({
            ...remoteContainers[0]!,
            id: "256e85609198",
            name: "selfhost-runner-github-runner-3",
            composeService: "github-runner-3",
          });
          window.__ipc.send(onChannel, {
            id: eventChannelId,
            data: JSON.stringify({ kind: "container", action: "start", id: "256e85609198" }),
          });
        };
        return new Promise(() => {});
      }
      if (cmd === "cancel_request") return JSON.stringify(null);
      throw { kind: "unavailable", message: `remote ${String(cmd)} is not stubbed`, detail: null };
    };

    const storeMod = "/src/features/services/store.ts";
    const { loadSettings, useServices } = await import(/* @vite-ignore */ storeMod);
    useServices.setState({ settings: null, conns: {} });
    await loadSettings();
  });

  // 1. Local window initially shows the local desktop-linux Docker daemon and its container.
  await page.keyboard.press("Meta+8");
  const services = page.getByRole("region", { name: "Services", exact: true });
  const tree = services.getByRole("tree", { name: "Services", exact: true });
  await expect(tree.getByRole("treeitem", { name: /desktop-linux/ })).toBeVisible();
  await tree.getByRole("treeitem", { name: /^Containers\b/ }).click();
  await page.keyboard.press("ArrowRight");
  await expect(tree.getByRole("treeitem", { name: /local-dev-nginx/ })).toBeVisible();

  // 2. Attaching the window to SSH host deng@deng-thinkpad.local switches Services to remote Docker.
  await page.evaluate(async () => {
    const remoteMod = "/src/platform/remote.ts";
    const projectMod = "/src/platform/project.ts";
    const { enableRemote } = await import(/* @vite-ignore */ remoteMod);
    const { useProject } = await import(/* @vite-ignore */ projectMod);
    enableRemote({
      target: { kind: "ssh", config: "thinkpad" },
      root: useProject.getState().project.root,
      host: "deng@deng-thinkpad.local",
      os: "linux",
      commands: ["docker_settings", "docker_snapshot", "docker_events", "cancel_request"],
    });
  });

  await expect(page.getByRole("button", { name: "SSH: deng@deng-thinkpad.local" })).toBeVisible();
  await expect(tree.getByRole("treeitem", { name: /desktop-linux/ })).toHaveCount(0);
  const composeNode = tree.getByRole("treeitem", { name: /Docker-compose: selfhost-runner/ });
  await expect(composeNode).toBeVisible();
  await composeNode.click();
  await page.keyboard.press("ArrowRight");
  await expect(tree.getByRole("treeitem", { name: /github-runner-1/ })).toBeVisible();
  await expect(tree.getByRole("treeitem", { name: /github-runner-2/ })).toBeVisible();

  const remoteCmds = (await ipcCalls(page, "remote_invoke")).map((c) => c.cmd);
  expect(remoteCmds).toContain("docker_settings");
  expect(remoteCmds).toContain("docker_snapshot");
  expect(remoteCmds).toContain("docker_events");

  // 3. Live docker_events streamed from the remote daemon update the Services tree in place.
  await page.evaluate(() => {
    (window as unknown as { __emitRemoteDockerEvent?: () => void }).__emitRemoteDockerEvent?.();
  });
  await expect(tree.getByRole("treeitem", { name: /github-runner-3/ })).toBeVisible();

  // 4. Disconnecting from the remote host restores the local Docker connection.
  await page.evaluate(async () => {
    const remoteMod = "/src/platform/remote.ts";
    const { disableRemote } = await import(/* @vite-ignore */ remoteMod);
    disableRemote();
  });
  await expect(tree.getByRole("treeitem", { name: /desktop-linux/ })).toBeVisible();
  await expect(tree.getByRole("treeitem", { name: /selfhost-runner/ })).toHaveCount(0);
});

test("Docker container dashboard renders synchronized 2x2 metrics charts and collapses cleanly when narrow", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const containerId = "aa4adbf07a7a1234567890abcdef1234567890abcdef1234567890abcdef1234";
    const snapshot = {
      availability: { kind: "ready", clientVersion: "28.0.1", serverVersion: "28.0.1", context: "desktop-linux" },
      executable: "/usr/local/bin/docker",
      containers: [
        {
          id: containerId,
          name: "openidea-bench-arm64",
          image: "rust:1.99.1-bookworm",
          command: "tail -f /dev/null",
          state: "running",
          status: "Up 4 minutes",
          ports: "",
          createdAt: "2026-12-04T18:12:06Z",
          composeProject: null,
          composeService: null,
          composeWorkingDir: null,
          composeFiles: [],
          mounts: [],
          networks: [],
          labels: {},
        },
      ],
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    };
    window.__ipc.handlers.docker_settings = () => ({
      connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }],
      registries: [],
    });
    window.__ipc.handlers.docker_snapshot = () => snapshot;
    window.__ipc.handlers.docker_events = () => new Promise(() => {});
    window.__ipc.handlers.docker_inspect = () =>
      JSON.stringify([
        {
          Created: "2026-12-04T18:12:06Z",
          State: { Status: "running", Running: true, Pid: 6927, StartedAt: "2026-12-04T18:12:06Z" },
          HostConfig: { RestartPolicy: { Name: "no", MaximumRetryCount: 0 } },
          Config: { Entrypoint: [], Cmd: ["tail", "-f", "/dev/null"], Env: [], Labels: {} },
          Mounts: [],
          NetworkSettings: { Ports: {}, Networks: {} },
        },
      ]);
    window.__ipc.handlers.docker_container_stats_stream = ({ onSample }) => {
      const GiB = 1024 ** 3;
      const MiB = 1024 ** 2;
      const t0 = Date.parse("2026-12-04T18:12:00Z");
      const cpuSeries = [32, 21, 30, 26, 12, 27, 6, 4, 1, 2, 0.5, 0.2, 0.1, 0.0];
      let diskRead = 40_000_000;
      let diskWrite = 500_000_000;
      let netRx = 20_000_000;
      let netTx = 200_000;
      queueMicrotask(() => {
        for (let i = 0; i < cpuSeries.length; i++) {
          diskRead += i < 6 ? 38_000_000 : 1_000_000;
          diskWrite += i < 5 ? 1_800_000_000 : i < 8 ? 600_000_000 : 20_000_000;
          netRx += i < 4 ? 62_000_000 : 1_500_000;
          netTx += i < 5 ? 180_000 : 20_000;
          window.__ipc.send(onSample, {
            timestampMs: t0 + i * 5000,
            cpuPercent: cpuSeries[i]!,
            onlineCpus: 16,
            memUsedBytes: Math.round((780 + i * 11) * MiB),
            memLimitBytes: Math.round(114.3 * GiB),
            memPercent: ((780 + i * 11) * MiB * 100) / (114.3 * GiB),
            netRxBytes: netRx,
            netTxBytes: netTx,
            diskReadBytes: diskRead,
            diskWriteBytes: diskWrite,
            pids: 1 + (i < 6 ? 8 : 0),
            approximateIo: false,
          });
        }
      });
      return new Promise(() => {});
    };
    window.__ipc.handlers.cancel_request = () => null;

    const storeMod = "/src/features/services/store.ts";
    const treeMod = "/src/features/services/tree.ts";
    const { useServices } = await import(/* @vite-ignore */ storeMod);
    const { useServicesTree } = await import(/* @vite-ignore */ treeMod);

    useServices.setState({
      settings: { connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }], registries: [] },
      conns: { local: { snapshot, loading: false, error: null } },
      detailTab: "dashboard",
    });
    useServicesTree.setState({
      expanded: new Set(["docker:local", "docker:local:group:containers"]),
      selectedKey: `docker:local:container:${containerId}`,
      selectedKeys: new Set([`docker:local:container:${containerId}`]),
    });
  });

  await page.keyboard.press("Meta+8");
  const services = page.getByRole("region", { name: "Services", exact: true });
  const detail = services.locator("[data-panel][id=services-detail]");

  const cpuCard = detail.getByRole("group", { name: "CPU" });
  const memCard = detail.getByRole("group", { name: "Memory" });
  const diskCard = detail.getByRole("group", { name: "Disk I/O" });
  const netCard = detail.getByRole("group", { name: "Network I/O" });
  await cpuCard.scrollIntoViewIfNeeded();
  await expect(cpuCard).toBeVisible();
  await expect(memCard).toBeVisible();
  await expect(diskCard).toBeVisible();
  await expect(netCard).toBeVisible();

  // Wide bottom-docked panel lays cards out in a 2x2 grid (CPU & Memory on row 1, Disk & Net on row 2).
  const cpuBox = (await cpuCard.boundingBox())!;
  const memBox = (await memCard.boundingBox())!;
  const diskBox = (await diskCard.boundingBox())!;
  const netBox = (await netCard.boundingBox())!;
  expect(Math.abs(cpuBox.y - memBox.y)).toBeLessThan(2);
  expect(memBox.x).toBeGreaterThan(cpuBox.x + cpuBox.width - 2);
  expect(Math.abs(diskBox.y - netBox.y)).toBeLessThan(2);
  expect(diskBox.y).toBeGreaterThan(cpuBox.y + cpuBox.height - 2);

  // Hovering CPU chart draws synchronized crosshairs (4 vertical lines + 6 series dots) across all 4 cards.
  const cpuSvg = cpuCard.locator("svg");
  const svgBox = (await cpuSvg.boundingBox())!;
  await page.mouse.move(svgBox.x + svgBox.width * 0.35, svgBox.y + svgBox.height * 0.5);
  await expect(detail.locator("line[class*='chartCrosshair']")).toHaveCount(4);
  await expect(detail.locator("circle[class*='chartCrosshairDot']")).toHaveCount(6);

  // Switching I/O mode to Total switches Disk I/O chart axis and primary readout to cumulative bytes.
  await detail.getByRole("radiogroup", { name: "I/O chart mode" }).getByRole("radio", { name: "Total" }).click();
  await expect(diskCard.locator("svg")).toContainText("15 GB");
  await expect(diskCard.locator("svg")).not.toContainText("/s");

  // Narrow side-docked panel (< 520px) collapses cleanly to a single column.
  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    const { moveToolWindow, setToolWindowSize } = await import(/* @vite-ignore */ path);
    moveToolWindow("services", "right");
    setToolWindowSize("right", 340);
  });
  await cpuCard.scrollIntoViewIfNeeded();
  const narrowCpu = (await cpuCard.boundingBox())!;
  const narrowMem = (await memCard.boundingBox())!;
  expect(Math.abs(narrowCpu.x - narrowMem.x)).toBeLessThan(2);
  expect(narrowMem.y).toBeGreaterThan(narrowCpu.y + narrowCpu.height - 2);
});

test("Compose Project dashboard renders Services table above aggregate Project Resource Usage charts with synchronized scrub attribution", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const makeContainer = (idx: number) => ({
      id: `runner-${idx}`,
      name: `selfhost-runner-github-runner-${idx}`,
      image: "selfhost-runner-github-runner",
      command: "/entrypoint.sh",
      state: "running",
      status: "Up 4 minutes",
      ports: "",
      createdAt: "2026-12-04T18:12:06Z",
      composeProject: "selfhost-runner",
      composeService: "github-runner",
      composeWorkingDir: "/Users/dev/openidea/scripts/selfhost-runner",
      composeFiles: ["/Users/dev/openidea/scripts/selfhost-runner/docker-compose.yml"],
      mounts: ["selfhost-runner_runner-persist"],
      networks: ["selfhost-runner_default"],
      labels: {},
    });
    const snapshot = {
      availability: { kind: "ready", clientVersion: "28.0.1", serverVersion: "28.0.1", context: "desktop-linux" },
      executable: "/usr/local/bin/docker",
      containers: [makeContainer(1), makeContainer(2), makeContainer(3), makeContainer(4)],
      images: [],
      volumes: [
        {
          name: "selfhost-runner_runner-persist",
          driver: "local",
          mountpoint: "/var/lib/docker/volumes/selfhost-runner_runner-persist/_data",
          composeProject: "selfhost-runner",
          scope: "local",
          labels: { "com.docker.compose.project": "selfhost-runner", "com.docker.compose.volume": "runner-persist" },
        },
      ],
      networks: [],
      errors: [],
    };
    const liveStats: Record<string, Record<string, string>> = {
      "runner-1": {
        cpuPerc: "0.20%",
        memUsage: "71.46MiB / 114.3GiB",
        memPerc: "0.06%",
        netIo: "200kB / 18kB",
        blockIo: "36MB / 1.2MB",
        pids: "17",
      },
      "runner-2": {
        cpuPerc: "0.15%",
        memUsage: "38.18MiB / 114.3GiB",
        memPerc: "0.03%",
        netIo: "190kB / 16kB",
        blockIo: "300kB / 560kB",
        pids: "17",
      },
      "runner-3": {
        cpuPerc: "2.10%",
        memUsage: "117.2MiB / 114.3GiB",
        memPerc: "0.10%",
        netIo: "210kB / 20kB",
        blockIo: "90MB / 1.4MB",
        pids: "16",
      },
      "runner-4": {
        cpuPerc: "0.05%",
        memUsage: "38.5MiB / 114.3GiB",
        memPerc: "0.03%",
        netIo: "180kB / 15kB",
        blockIo: "280kB / 540kB",
        pids: "18",
      },
    };

    window.__ipc.handlers.docker_settings = () => ({
      connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }],
      registries: [],
    });
    window.__ipc.handlers.docker_snapshot = () => snapshot;
    window.__ipc.handlers.docker_events = () => new Promise(() => {});
    window.__ipc.handlers.docker_volume_sizes = () => ({ "selfhost-runner_runner-persist": "1.269MB" });
    window.__ipc.handlers.docker_container_stats = ({ id }) => liveStats[String(id)];
    window.__ipc.handlers.cancel_request = () => null;

    const storeMod = "/src/features/services/store.ts";
    const treeMod = "/src/features/services/tree.ts";
    const composeMod = "/src/features/services/composeStats.ts";
    const { useServices } = await import(/* @vite-ignore */ storeMod);
    const { useServicesTree } = await import(/* @vite-ignore */ treeMod);
    const { composeStatsScope, pushComposeStatsTick } = await import(/* @vite-ignore */ composeMod);

    const scope = composeStatsScope("local", "selfhost-runner");
    const t0 = Date.now() - 30_000;
    // Seed an earlier CPU spike on runner-3 (92.40%) so scrubbing attributes it in the Services table.
    pushComposeStatsTick(
      scope,
      {
        "runner-1": {
          cpuPerc: "0.02%",
          memUsage: "70MiB / 114.3GiB",
          memPerc: "0.06%",
          netIo: "170kB / 14kB",
          blockIo: "34MB / 1MB",
          pids: "17",
        },
        "runner-2": {
          cpuPerc: "0.11%",
          memUsage: "38MiB / 114.3GiB",
          memPerc: "0.03%",
          netIo: "172kB / 15kB",
          blockIo: "260kB / 520kB",
          pids: "17",
        },
        "runner-3": {
          cpuPerc: "92.40%",
          memUsage: "115MiB / 114.3GiB",
          memPerc: "0.10%",
          netIo: "176kB / 14kB",
          blockIo: "85MB / 1.1MB",
          pids: "16",
        },
        "runner-4": {
          cpuPerc: "0.02%",
          memUsage: "38MiB / 114.3GiB",
          memPerc: "0.03%",
          netIo: "175kB / 15kB",
          blockIo: "266kB / 528kB",
          pids: "18",
        },
      },
      t0,
    );
    pushComposeStatsTick(
      scope,
      {
        "runner-1": {
          cpuPerc: "0.10%",
          memUsage: "71MiB / 114.3GiB",
          memPerc: "0.06%",
          netIo: "185kB / 16kB",
          blockIo: "35MB / 1.1MB",
          pids: "17",
        },
        "runner-2": {
          cpuPerc: "0.12%",
          memUsage: "38MiB / 114.3GiB",
          memPerc: "0.03%",
          netIo: "180kB / 15.5kB",
          blockIo: "280kB / 540kB",
          pids: "17",
        },
        "runner-3": {
          cpuPerc: "44.00%",
          memUsage: "116MiB / 114.3GiB",
          memPerc: "0.10%",
          netIo: "195kB / 18kB",
          blockIo: "88MB / 1.3MB",
          pids: "16",
        },
        "runner-4": {
          cpuPerc: "0.03%",
          memUsage: "38.2MiB / 114.3GiB",
          memPerc: "0.03%",
          netIo: "178kB / 15kB",
          blockIo: "272kB / 535kB",
          pids: "18",
        },
      },
      t0 + 3000,
    );

    useServices.setState({
      settings: { connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }], registries: [] },
      conns: { local: { snapshot, loading: false, error: null } },
      detailTab: "dashboard",
    });
    useServicesTree.setState({
      expanded: new Set(["docker:local", "docker:local:compose:selfhost-runner"]),
      selectedKey: "docker:local:compose:selfhost-runner",
      selectedKeys: new Set(["docker:local:compose:selfhost-runner"]),
    });
  });

  await page.keyboard.press("Meta+8");
  const services = page.getByRole("region", { name: "Services", exact: true });
  const detail = services.locator("[data-panel][id=services-detail]");

  const table = detail.locator("table");
  const cpuCard = detail.getByRole("group", { name: "CPU" });
  const memCard = detail.getByRole("group", { name: "Memory" });
  await expect(table).toBeVisible();
  await expect(table.locator("thead th")).toHaveText([
    "Service",
    "Status",
    "CPU",
    "Memory",
    "Disk I/O",
    "Network I/O",
    "PIDs",
  ]);
  await expect(detail.getByText("Project Resource Usage")).toBeVisible();
  await cpuCard.scrollIntoViewIfNeeded();
  await expect(cpuCard).toBeVisible();
  await expect(memCard).toBeVisible();

  // Services table stays above the 2x2 Project Resource Usage charts.
  const tableBox = (await table.boundingBox())!;
  const cpuBox = (await cpuCard.boundingBox())!;
  const memBox = (await memCard.boundingBox())!;
  expect(cpuBox.y).toBeGreaterThan(tableBox.y + tableBox.height - 2);
  expect(Math.abs(cpuBox.y - memBox.y)).toBeLessThan(2);
  expect(memBox.x).toBeGreaterThan(cpuBox.x + cpuBox.width - 2);

  // Keyboard scrubbing to the first tick attributes the 92.40% CPU spike to runner-3 in the Services table.
  const metricsRegion = detail.getByRole("region", { name: "Container resource metrics" });
  await metricsRegion.focus();
  await page.keyboard.press("Home");
  await expect(detail.getByText(/^Snapshot /)).toBeVisible();
  await expect(detail.locator("tr", { hasText: "selfhost-runner-github-runner-3" })).toContainText("92.40%");
  await page.keyboard.press("Escape");
  await expect(detail.getByText(/^Snapshot /)).toHaveCount(0);
  await expect(detail.locator("tr", { hasText: "selfhost-runner-github-runner-3" })).toContainText("2.10%");
});

test("Services context menu shows shortcuts and keyboard shortcuts control the selected service", async ({
  workbench: page,
}) => {
  await configure(page);
  await stubDesktop(page);
  await page.evaluate(async () => {
    const h = window.__ipc.handlers;
    let nextId = 41;
    h.run_configs = () => [];
    h.run_apply_settings = (args) => args.configs;
    h.run_start = (args) => {
      const id = ++nextId;
      const cfg = (args as { config: { id: string; name: string } }).config;
      return { id, configId: cfg.id, name: cfg.name, pid: 4200 + id, running: true, pty: false };
    };
    h.run_stop = () => {
      window.__ipc.emit({ type: "runExited", run: 42, code: 143 });
      window.__ipc.emit({ type: "runExited", run: 43, code: 143 });
      return null;
    };
  });

  const tree = page.getByRole("tree", { name: "Services", exact: true });
  const web = tree.getByRole("treeitem", { name: /web/ });
  await web.click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: /^Run\b/ })).toContainText("⌃R");
  await expect(menu.getByRole("menuitem", { name: /^Debug\b/ })).toContainText("⌃D");
  await expect(menu.getByRole("menuitem", { name: /^Stop\b/ })).toContainText("⌘F2");
  await page.keyboard.press("Escape");

  // Trigger Run with Ctrl+R while focused in Services, then verify Rerun shows ⌘R and Meta+R reruns it.
  await web.click();
  await page.keyboard.press("Control+r");
  await expect.poll(async () => (await ipcCalls(page, "run_start")).length).toBe(1);

  await web.click({ button: "right" });
  await expect(page.getByRole("menu").getByRole("menuitem", { name: /^Rerun\b/ })).toContainText("⌘R");
  await page.keyboard.press("Escape");

  await web.click();
  await page.keyboard.press("Meta+r");
  await expect.poll(async () => (await ipcCalls(page, "run_start")).length).toBe(2);

  await web.click();
  await page.keyboard.press("Meta+F2");
  await expect.poll(async () => (await ipcCalls(page, "run_stop")).length).toBe(1);
});

test("Exec… runs a typed command in the container, or one run before", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const snapshot = {
      availability: { kind: "ready", clientVersion: "27.3.1", serverVersion: "27.3.1", context: null },
      executable: "/usr/local/bin/docker",
      globalArgs: ["--context", "demo"],
      containers: [
        { id: "c1", name: "web", image: "nginx", state: "running", status: "Up", ports: "", composeFiles: [] },
      ],
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    };
    const settings = { connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }], registries: [] };
    window.__ipc.handlers.docker_settings = () => settings;
    window.__ipc.handlers.docker_snapshot = () => snapshot;
    window.__ipc.handlers.docker_inspect = () => "[]";
    window.__ipc.handlers.docker_events = () => new Promise(() => {});
    window.__ipc.handlers.cancel_request = () => null;
    window.__ipc.handlers.term_spawn = () => 1;
    const storeModule = "/src/features/services/store.ts";
    const treeModule = "/src/features/services/tree.ts";
    const { useServices } = await import(/* @vite-ignore */ storeModule);
    const { useServicesTree } = await import(/* @vite-ignore */ treeModule);
    useServices.setState({
      settings,
      conns: { local: { snapshot, loading: false, error: null } },
      detailTab: "inspect",
    });
    useServicesTree.setState({ expanded: new Set(["docker:local", "docker:local:group:containers"]) });
  });
  const row = page.getByRole("treeitem", { name: /^web/ });
  const dialog = page.getByRole("dialog", { name: "Run Command in Container" });
  const field = dialog.getByRole("combobox");
  const open = async () => {
    // Running a command shows the terminal in place of Services.
    await expect(row).toBeHidden();
    await page.keyboard.press("Meta+8");
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Exec…", exact: true }).click();
    await expect(field).toBeFocused();
  };
  for (const command of ["ls -la '/my dir'", "env"]) {
    await open();
    // Nothing to list the first time.
    if (command.startsWith("ls")) {
      await page.keyboard.press("ArrowDown");
      await expect(field).toHaveAttribute("aria-expanded", "false");
    }
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
  }
  await open();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option")).toHaveText(["env", "ls -la '/my dir'"]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.down("Enter");
  await expect(field).toHaveValue("ls -la '/my dir'");
  await expect(field).toBeFocused();
  // Still held after the choice: the command waits for an Enter of its own.
  await page.keyboard.down("Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.up("Enter");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  const prefix = ["--context", "demo", "exec", "-it", "c1"];
  await expect
    .poll(async () => (await ipcCalls(page, "term_spawn")).map((c) => (c.options as { args: string[] }).args))
    .toEqual([
      [...prefix, "ls", "-la", "/my dir"],
      [...prefix, "env"],
      [...prefix, "ls", "-la", "/my dir"],
    ]);
});

test("Create Container… runs the image under a name no container has", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const snapshot = {
      availability: { kind: "ready", clientVersion: "27.3.1", serverVersion: "27.3.1", context: null },
      executable: "/usr/local/bin/docker",
      containers: [
        {
          id: "c1",
          name: "postgres",
          image: "postgres:16",
          state: "running",
          status: "Up",
          ports: "",
          composeFiles: [],
        },
      ],
      images: [{ id: "sha256:0a1b2c", repository: "postgres", tag: "16", size: "432MB", createdSince: "2 weeks ago" }],
      volumes: [],
      networks: [],
      errors: [],
    };
    const settings = { connections: [{ id: "local", name: "Docker", endpoint: { kind: "default" } }], registries: [] };
    window.__ipc.handlers.docker_settings = () => settings;
    window.__ipc.handlers.docker_snapshot = () => snapshot;
    window.__ipc.handlers.docker_inspect = () => "[]";
    window.__ipc.handlers.docker_events = () => new Promise(() => {});
    window.__ipc.handlers.docker_run_env = () => ({ DOCKER_HOST: "tcp://box.example.com:2375" });
    window.__ipc.handlers.cancel_request = () => null;
    window.__ipc.handlers.run_start = ({ config }) => ({ id: 1, configId: (config as { id: string }).id, pid: 1 });
    const storeModule = "/src/features/services/store.ts";
    const treeModule = "/src/features/services/tree.ts";
    const { useServices } = await import(/* @vite-ignore */ storeModule);
    const { useServicesTree } = await import(/* @vite-ignore */ treeModule);
    useServices.setState({
      settings,
      conns: { local: { snapshot, loading: false, error: null } },
      detailTab: "dashboard",
    });
    useServicesTree.setState({ expanded: new Set(["docker:local", "docker:local:group:images"]) });
  });
  await page.keyboard.press("Meta+8");
  await page.getByRole("treeitem", { name: /^postgres/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Create Container…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Container" });
  const name = dialog.getByLabel("Container name");
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("postgres-2");
  await name.fill("postgres");
  await expect(dialog.getByRole("alert")).toHaveText("A container named 'postgres' already exists.");
  await expect(dialog.getByRole("button", { name: "Run" })).toBeDisabled();
  await name.fill("orders-db");
  await dialog.getByLabel("Bind ports").fill("5432:5432");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await ipcCalls(page, "run_start")).length).toBe(1);
  expect((await ipcCalls(page, "run_start"))[0]).toMatchObject({
    config: {
      name: "orders-db",
      command: "docker run -d --name orders-db -p 5432:5432 postgres:16",
      env: { DOCKER_HOST: "tcp://box.example.com:2375" },
    },
  });
});
