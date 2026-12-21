import { expect, stubDesktop, test } from "./fixtures";

test("project tabs mirror degraded P2P relay state and return to calm styling after upgrading to direct", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const remote = "/src/platform/remote.ts";
    const windowGroups = "/src/platform/windowGroups.ts";
    const context = "/src/platform/context.ts";
    const { enableRemote } = await import(/* @vite-ignore */ remote);
    const { useWindowGroup } = await import(/* @vite-ignore */ windowGroups);
    const { setContext } = await import(/* @vite-ignore */ context);

    let direct = false;
    window.__ipc.handlers.iroh_hosts = () => [{ id: "host-1", name: "dev-box", pairedAt: 1, sshConfig: "ssh-dev" }];
    window.__ipc.handlers.iroh_link_status = () => {
      const link = direct
        ? { hostId: "host-1", direct: true, rttMs: 14, customRelay: false }
        : { hostId: "host-1", direct: false, rttMs: 84, customRelay: false };
      // Second poll simulates UDP hole punching upgrading the path from relay to direct.
      direct = true;
      return link;
    };

    useWindowGroup.setState({
      tabs: [
        {
          label: "main",
          name: "acme-api",
          root: "iroh://host-1/home/dev/acme-api",
          remoteHost: "dev-box",
          current: true,
        },
        {
          label: "project-1",
          name: "api-server",
          root: "iroh://host-2/home/dev/api-server",
          remoteHost: "lab-box",
          current: false,
        },
      ],
    });

    enableRemote({
      target: { kind: "iroh", host: "host-1" },
      root: "/home/dev/acme-api",
      host: "dev-box",
      os: "linux",
      commands: [],
      takenOver: false,
    });
    setContext("projectRemote", true);
  });

  const mainChip = page.locator('[data-project-tab="main"] [data-remote-kind="iroh"]');
  const otherChip = page.locator('[data-project-tab="project-1"] [data-remote-kind="iroh"]');

  // Initial poll reports relayed P2P: both top project tab and bottom status bar reflect Relay.
  await expect(mainChip).toHaveAttribute("data-remote-relayed", "");
  await expect(mainChip).toContainText("P2P (Relay) · dev-box");
  await expect(otherChip).not.toHaveAttribute("data-remote-relayed");
  await expect(otherChip).toContainText("P2P · lab-box");
  await expect(page.getByRole("button", { name: "P2P (Relay): dev-box" })).toBeVisible();

  // Next early poll (1s) reports Direct P2P: both clear the warning state automatically.
  await expect(mainChip).not.toHaveAttribute("data-remote-relayed");
  await expect(mainChip).toContainText("P2P · dev-box");
  await expect(page.getByRole("button", { name: "P2P: dev-box" })).toBeVisible();
});
