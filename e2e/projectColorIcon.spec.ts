import { expect, stubDesktop, test } from "./fixtures";

const ICON =
  "data:image/svg+xml;base64," +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="8" fill="#e44"/></svg>',
  ).toString("base64");

test("a project's own icon replaces its initials; any project's colour changes from the project widget", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate((icon) => {
    const handlers = window.__ipc.handlers;
    handlers.recent_projects = () => [
      { name: "billing", path: "/dev/billing", branch: null, openedAtMs: 1 },
      { name: "auto-api", path: "/dev/auto-api", branch: null, openedAtMs: 2 },
      { name: "plain", path: "/dev/plain", branch: null, openedAtMs: 3 },
      { name: "avatar", path: "/dev/avatar", branch: null, openedAtMs: 4 },
    ];
    handlers.recent_project_groups = () => [];
    handlers.window_open_projects = () => [{ name: "acme-api", root: "/dev/acme-api", remote: null }];
    // An IntelliJ project with `.idea/icon.svg`.
    handlers.fs_read_image = (args) => {
      if ((args as { path: string }).path === "/dev/billing/.idea/icon.svg") return icon;
      return null;
    };
    // Auto-detected favicon for `auto-api`, a GitHub avatar for `avatar`.
    handlers.project_detect_icon = (args) => {
      const root = (args as { root: string }).root;
      if (root === "/dev/auto-api") return { src: icon, source: "file", label: "public/favicon.svg" };
      if (root === "/dev/avatar")
        return { src: "https://github.com/l0ng-ai.png?size=64", source: "github", label: "l0ng-ai/openidea" };
      return null;
    };
  }, ICON);

  const widget = page.getByRole("button", { name: /acme-api/ });
  await widget.click();
  const popup = page.getByRole("dialog", { name: "Projects" });
  const billing = popup.getByRole("option", { name: /billing/ });
  await expect(billing.locator("img")).toHaveAttribute("src", ICON);
  // A project with no icon keeps its initials.
  const plain = popup.getByRole("option", { name: /plain/ });
  await expect(plain.locator("img")).toHaveCount(0);
  await expect(plain).toContainText("P");

  // View Project Icon… shows where the icon came from and lets the project use its initials.
  const auto = popup.getByRole("option", { name: /auto-api/ });
  await expect(auto.locator("img")).toHaveAttribute("src", ICON);
  await auto.click({ button: "right" });
  await page.getByRole("menuitem", { name: "View Project Icon…" }).click();
  const iconDialog = page.getByRole("dialog", { name: "Project Icon" });
  await expect(iconDialog).toContainText("Auto-detected");
  await expect(iconDialog).toContainText("public/favicon.svg");
  await expect(iconDialog).toContainText("data:image/svg+xml;base64,…");
  await iconDialog.getByRole("button", { name: "Use Coloured Initials" }).click();
  await expect(iconDialog).toContainText("Icon hidden, showing coloured initials");
  await iconDialog.getByRole("button", { name: "Close" }).click();
  // The project widget's popup closed behind the dialog: reopen it to see the initials.
  await widget.click();
  const reopened = page.getByRole("dialog", { name: "Projects" });
  const autoAfter = reopened.getByRole("option", { name: /auto-api/ });
  await expect(autoAfter.locator("img")).toHaveCount(0);
  await expect(autoAfter).toContainText("AA");

  // A GitHub avatar shows its URL whole.
  const avatar = reopened.getByRole("option", { name: /avatar/ });
  await avatar.click({ button: "right" });
  await page.getByRole("menuitem", { name: "View Project Icon…" }).click();
  const avatarDialog = page.getByRole("dialog", { name: "Project Icon" });
  await expect(avatarDialog).toContainText("GitHub avatar");
  await expect(avatarDialog).toContainText("l0ng-ai/openidea");
  await expect(avatarDialog).toContainText("https://github.com/l0ng-ai.png?size=64");
  await avatarDialog.getByRole("button", { name: "Close" }).click();

  await widget.click();
  const menuPopup = page.getByRole("dialog", { name: "Projects" });
  const avatarButton = widget.locator("span[aria-hidden]").first();
  const color = () => avatarButton.evaluate((el) => getComputedStyle(el).backgroundImage);
  const before = await color();
  const acme = menuPopup.getByRole("option", { name: /acme-api/ });
  await acme.click({ button: "right" });
  // An open project has the recent project's folder actions too.
  await expect(page.getByRole("menuitem", { name: /^Show in / })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Copy Path" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Change Project Color…" }).click();
  const picker = page.getByRole("dialog", { name: "Project Color" });
  await expect(picker).toBeVisible();
  await picker.getByRole("radio", { name: "Violet" }).click();
  await expect(picker).toBeHidden();
  await expect.poll(color).not.toBe(before);
  expect(await page.evaluate(() => localStorage.getItem("openidea.tabColor.v1:/dev/acme-api"))).toBe("7");
});

test("changing a remote project's colour updates its frame and avatar while preserving tab selection", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const remoteMod = "/src/platform/remote.ts";
    const windowGroupsMod = "/src/platform/windowGroups.ts";
    const projectMod = "/src/platform/project.ts";
    const { enableRemote, remoteLocation } = await import(/* @vite-ignore */ remoteMod);
    const { useWindowGroup } = await import(/* @vite-ignore */ windowGroupsMod);
    const { useProject } = await import(/* @vite-ignore */ projectMod);

    const target = { kind: "ssh" as const, config: "coder" };
    const remoteRoot = "/home/coder/git/acme-api";
    const cur = useProject.getState().project;
    if (cur) {
      useProject.setState({ project: { ...cur, name: "acme-api", displayName: "acme-api", root: remoteRoot } });
    }
    enableRemote({
      target,
      root: remoteRoot,
      host: "dengliu@deng-devbox.coder:22",
      os: "linux",
      commands: [],
      idlePolicy: null,
      takenOver: false,
    });
    useWindowGroup.setState({
      tabs: [
        { label: "local", name: "acme-api", root: "/Users/deng/acme-api", current: false },
        {
          label: "main",
          name: "acme-api [dengliu@deng-devbox.coder:22]",
          root: remoteLocation(target, remoteRoot),
          current: true,
        },
      ],
    });
  });

  const widget = page.getByRole("button", { name: "acme-api", exact: true });
  const avatar = widget.locator("span[aria-hidden]").first();
  const avatarBg = () => avatar.evaluate((el) => getComputedStyle(el).backgroundImage);
  const beforeAvatar = await avatarBg();

  const remoteTab = page.locator('[data-project-tab="main"]');
  await expect(remoteTab).toBeVisible();
  const tabBg = await remoteTab.evaluate((el) => getComputedStyle(el).backgroundColor);

  await remoteTab.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Change Project Color…" }).click();
  const picker = page.getByRole("dialog", { name: "Project Color" });
  await expect(picker).toBeVisible();
  await picker.getByRole("radio", { name: "Rose" }).click();
  await expect(picker).toBeHidden();

  await expect.poll(avatarBg).not.toBe(beforeAvatar);
  await expect(page.locator("[data-project-frame]")).toHaveCSS(
    "--project-color",
    await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--project-color-6").trim()),
  );
  await expect(remoteTab).toHaveCSS("background-color", tabBg);
  expect(
    await page.evaluate(() => localStorage.getItem("openidea.tabColor.v1:ssh://coder/home/coder/git/acme-api")),
  ).toBe("6");
});
