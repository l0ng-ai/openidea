/**
 * Central package management in the NuGet Packages window (#7427) over a stubbed `dotnet` host
 * (`dotnetHost.ts`): the spec checks what the window shows and the exact commands it starts;
 * `src/features/dotnet/central.cli.test.ts` runs the real CLI and shows what `dotnet add package`
 * writes.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { dotnetRuns, installDotnetHost, openNuget, PROJECT, shot } from "./dotnetHost";

const PROPS = "/dev/acme/Directory.Packages.props";

/** `override`: the project carries `VersionOverride`, the props file keeps 1.0.0. */
async function stubCentral(page: Page, mode: "central" | "override") {
  await installDotnetHost(page);
  await page.evaluate(
    ({ mode, props }) => {
      let current = "1.0.0";
      const latest = "1.1.0";
      const json = (value: unknown) => JSON.stringify(value);
      window.__dotnetOut = (args) => {
        if (args[0] === "msbuild") {
          if (!args.some((a) => a.includes("ManagePackageVersionsCentrally")))
            return json({ Properties: { MSBuildProjectName: "App", TargetFramework: "net9.0" }, Items: {} });
          return json({
            Properties: { ManagePackageVersionsCentrally: "true", CentralPackageTransitivePinningEnabled: "true" },
            Items: {
              PackageVersion: [
                {
                  Identity: "Demo.Pkg",
                  Version: mode === "central" ? current : "1.0.0",
                  DefiningProjectFullPath: props,
                },
                { Identity: "Child.Pkg", Version: "1.0.0", DefiningProjectFullPath: props },
              ],
              PackageReference: [
                { Identity: "Demo.Pkg", ...(mode === "override" ? { VersionOverride: current } : {}) },
              ],
            },
          });
        }
        if (args[0] === "add") {
          current = args[args.indexOf("--version") + 1]!;
          return "ok\n";
        }
        if (args[0] === "list") {
          const demo = { id: "Demo.Pkg", requestedVersion: current, resolvedVersion: current };
          const framework = (extra: object) =>
            json({ projects: [{ frameworks: [{ framework: "net9.0", ...extra }] }] });
          if (args.includes("--outdated"))
            return framework({ topLevelPackages: current === latest ? [] : [{ ...demo, latestVersion: latest }] });
          return framework({
            topLevelPackages: [demo],
            transitivePackages: [{ id: "Child.Pkg", resolvedVersion: "1.0.0" }],
          });
        }
        return "ok\n";
      };
    },
    { mode, props: PROPS },
  );
  await openNuget(page);
}

const row = (page: Page, id: string) => page.getByRole("listitem").filter({ hasText: id }).last();

test("a centrally managed project shows where versions are defined, marks a newer version and Update writes through dotnet add package", async ({
  workbench: page,
}) => {
  await stubCentral(page, "central");
  await expect(page.getByRole("status")).toContainText("Directory.Packages.props");
  await expect(row(page, "Demo.Pkg")).toContainText("Defined in Directory.Packages.props");
  await expect(row(page, "Child.Pkg")).toContainText("Pinned in Directory.Packages.props");
  await expect(row(page, "Demo.Pkg")).not.toContainText("Newer version");
  await page.getByRole("button", { name: "Check for updates" }).click();
  await expect(row(page, "Demo.Pkg")).toContainText("Newer version available: 1.1.0");
  await shot(page, "d2-central", row(page, "Demo.Pkg"));
  await row(page, "Demo.Pkg").getByRole("button", { name: "Update to 1.1.0" }).click();
  await expect
    .poll(() => dotnetRuns(page))
    .toContainEqual(["add", PROJECT, "package", "Demo.Pkg", "--version", "1.1.0"]);
  // The window re-reads the props file and the outdated list afterwards.
  await expect(row(page, "Demo.Pkg")).toContainText("1.1.0");
  await expect(row(page, "Demo.Pkg")).toContainText("Defined in Directory.Packages.props");
  await expect(row(page, "Demo.Pkg")).not.toContainText("Newer version");
});

test("a VersionOverride in the project is shown as the project's, and Update rewrites it there", async ({
  workbench: page,
}) => {
  await stubCentral(page, "override");
  await expect(row(page, "Demo.Pkg")).toContainText("Version override 1.0.0 in the project");
  await expect(row(page, "Demo.Pkg")).not.toContainText("Defined in");
  await page.getByRole("button", { name: "Check for updates" }).click();
  await expect(row(page, "Demo.Pkg")).toContainText("Newer version available: 1.1.0");
  await shot(page, "d2-override", row(page, "Demo.Pkg"));
  await row(page, "Demo.Pkg").getByRole("button", { name: "Update to 1.1.0" }).click();
  await expect
    .poll(() => dotnetRuns(page))
    .toContainEqual(["add", PROJECT, "package", "Demo.Pkg", "--version", "1.1.0"]);
  await expect(row(page, "Demo.Pkg")).toContainText("Version override 1.1.0 in the project");
});

test("without central management nothing is labelled as central", async ({ workbench: page }) => {
  await stubCentral(page, "central");
  await page.evaluate(() => {
    const ok = window.__dotnetOut;
    window.__dotnetOut = (args) =>
      args[0] === "msbuild" && args.some((a) => a.includes("ManagePackageVersionsCentrally"))
        ? JSON.stringify({ Properties: { ManagePackageVersionsCentrally: "" }, Items: {} })
        : ok(args);
  });
  await page.getByRole("button", { name: "Refresh packages" }).click();
  await expect(row(page, "Demo.Pkg")).toBeVisible();
  await page.evaluate(async () => {
    const central = "/src/features/dotnet/central.ts";
    const { refreshCentral } = await import(/* @vite-ignore */ central);
    await refreshCentral();
  });
  await expect(page.getByText("Defined in")).toHaveCount(0);
  await expect(page.getByText("Pinned in")).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveCount(0);
});
