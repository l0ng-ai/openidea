import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CapabilityInfo, ConsentedPackage, InstallPreview, InstallSet, MarketPlugin } from "@/bindings";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { ConsentDialogHost, installProblemText } from "../consent";
import { provideConsentDialog } from "../consentQueue";
import { installFromMarket, updateAllPlugins, usePlugins } from "../store";

const cap = (id: string, more: Partial<CapabilityInfo> = {}): CapabilityInfo => ({
  id,
  description: `May ${id}`,
  risk: "low",
  optional: false,
  granted: false,
  ...more,
});

const preview = (id: string, more: Partial<InstallPreview> = {}): InstallPreview => ({
  id,
  name: id.toUpperCase(),
  version: "1.0.0",
  description: "",
  authors: [],
  hasCode: false,
  capabilities: [],
  gained: (more.capabilities ?? []).map((c) => c.id),
  contributions: [],
  warnings: [],
  replaces: null,
  unsigned: false,
  publisher: "acme",
  signerChanged: false,
  needsConsent: true,
  ...more,
});

let stop: () => void;
beforeEach(() => (stop = provideConsentDialog()));
afterEach(() => {
  stop();
  setPluginsBackend(null);
  usePlugins.setState({ market: null, plugins: [] });
});

/** `sets` by the optional plugins asked for. */
function market(sets: Record<string, Partial<InstallSet>>, previews: InstallPreview[]) {
  const installed: ConsentedPackage[][] = [];
  const downloads: string[] = [];
  const released: string[] = [];
  const memory = createMemoryPluginsBackend([]);
  const backend = {
    ...memory,
    marketInstallSet: async (_id: string, optional: string[]): Promise<InstallSet> => ({
      plugins: [],
      optional: [],
      problem: null,
      ...sets[optional.join()],
    }),
    marketDownload: async (id: string) => {
      downloads.push(id);
      return `/dl/${id}`;
    },
    previewInstall: async (dir: string) => previews.find((p) => dir === `/dl/${p.id}`)!,
    installSet: async (packages: ConsentedPackage[]) => {
      installed.push(packages);
      return packages.map((p) => ({ ...previews.find((x) => p.path === `/dl/${x.id}`)!, status: "static" }) as never);
    },
    releasePackagePreview: async (dir: string) => void released.push(dir),
  };
  setPluginsBackend(backend);
  return { backend, installed, downloads, released };
}

const items = (...previews: InstallPreview[]) =>
  previews.map((p) => ({ id: p.id, name: p.name, version: p.version, replaces: p.replaces }));

it("installs a plugin and what it needs from one dialog, each with its own permissions", async () => {
  const app = preview("app", { capabilities: [cap("project.read"), cap("clipboard.read", { optional: true })] });
  const base = preview("base", {
    version: "2.0.0",
    replaces: "1.0.0",
    capabilities: [cap("storage", { optional: true, granted: true }), cap("editor.read")],
    gained: ["editor.read"],
  });
  const { installed, released } = market({ "": { plugins: items(base, app) } }, [app, base]);
  render(<ConsentDialogHost />);
  const done = installFromMarket("app");

  await screen.findByRole("dialog", { name: "Install APP 1.0.0?" });
  const own = screen.getByRole("list", { name: "Permissions of APP" });
  expect(within(own).getAllByRole("listitem")).toHaveLength(2);
  // Already installed: only what the update adds.
  const theirs = screen.getByRole("list", { name: "Permissions of BASE" });
  expect(within(theirs).getAllByRole("listitem")).toHaveLength(1);
  expect(within(theirs).getByText("editor.read")).toBeInTheDocument();
  expect(screen.getByText("1.0.0 → 2.0.0")).toBeInTheDocument();

  const user = userEvent.setup();
  await user.click(within(own).getByRole("checkbox", { name: "Allow clipboard.read" }));
  await user.click(screen.getByRole("button", { name: "Install" }));
  expect(await done).toBe("app");
  expect(installed).toEqual([
    [
      { path: "/dl/base", consent: { optional: ["storage"], signerChange: false } },
      { path: "/dl/app", consent: { optional: [], signerChange: false } },
    ],
  ]);
  await waitFor(() => expect(released.sort()).toEqual(["/dl/app", "/dl/base"]));
});

it("shows whose API a plugin calls, for a plugin installed with it", async () => {
  const api = cap("plugin:orm.entities", { risk: "low", api: { plugin: "ORM", description: "Entities it found" } });
  const { backend } = market({ "": { plugins: items(preview("orm"), preview("app")) } }, [
    preview("app", { capabilities: [api] }),
    preview("orm"),
  ]);
  const together: (readonly string[] | undefined)[] = [];
  setPluginsBackend({
    ...backend,
    previewInstall: (dir, dirs?: readonly string[]) => {
      together.push(dirs);
      return backend.previewInstall(dir);
    },
  });
  render(<ConsentDialogHost />);
  const done = installFromMarket("app");
  const own = within(await screen.findByRole("list", { name: "Permissions of APP" }));
  expect(own.getByText("Call an API of the ORM plugin, which answers with its own permissions")).toBeInTheDocument();
  expect(own.getByText("ORM describes it as:")).toBeInTheDocument();
  expect(own.getByText("Entities it found")).toBeInTheDocument();
  expect(together).toEqual([
    ["/dl/orm", "/dl/app"],
    ["/dl/orm", "/dl/app"],
  ]);
  await userEvent.setup().click(screen.getByRole("button", { name: "Cancel" }));
  await done;
});

it("offers optional plugins unchecked and downloads them once chosen", async () => {
  const [app, extra] = [preview("app"), preview("extra", { capabilities: [cap("storage")] })];
  const optional = items(extra);
  const { installed, downloads } = market(
    { "": { plugins: items(app), optional }, extra: { plugins: items(extra, app), optional } },
    [app, extra],
  );
  render(<ConsentDialogHost />);
  const done = installFromMarket("app");
  const box = await screen.findByRole("checkbox", { name: "EXTRA 1.0.0" });
  expect(box).not.toBeChecked();
  expect(downloads).toEqual(["app"]);

  const user = userEvent.setup();
  await user.click(box);
  expect(await screen.findByRole("list", { name: "Permissions of EXTRA" })).toBeInTheDocument();
  expect(downloads).toEqual(["app", "extra"]);
  await user.click(screen.getByRole("button", { name: "Install" }));
  await done;
  expect(installed[0]!.map((p) => p.path)).toEqual(["/dl/extra", "/dl/app"]);
});

it("installs without the optional plugins when none is chosen", async () => {
  const [app, extra] = [preview("app"), preview("extra")];
  const { installed } = market({ "": { plugins: items(app), optional: items(extra) } }, [app, extra]);
  render(<ConsentDialogHost />);
  const done = installFromMarket("app");
  await userEvent.setup().click(await screen.findByRole("button", { name: "Install" }));
  await done;
  expect(installed[0]!.map((p) => p.path)).toEqual(["/dl/app"]);
});

it("keeps Install off while the chosen plugins can't be installed together", async () => {
  const [app, extra] = [preview("app"), preview("extra")];
  const optional = items(extra);
  const cycle = { kind: "cycle" as const, ring: ["a", "b", "a"] };
  market({ "": { plugins: items(app), optional }, extra: { problem: cycle } }, [app, extra]);
  render(<ConsentDialogHost />);
  const done = installFromMarket("app");
  const user = userEvent.setup();
  const box = await screen.findByRole("checkbox", { name: "EXTRA 1.0.0" });
  await user.click(box);
  expect(await screen.findByRole("alert")).toHaveTextContent("a → b → a");
  expect(screen.getByRole("button", { name: "Install" })).toBeDisabled();
  await user.click(box);
  await waitFor(() => expect(screen.getByRole("button", { name: "Install" })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await done).toBeNull();
});

it("names a missing requirement and downloads nothing", async () => {
  const problem = { kind: "missing" as const, need: { by: "App", requirement: "acme.base ^1.0" } };
  const { downloads, installed } = market({ "": { problem } }, []);
  render(<ConsentDialogHost />);
  const done = installFromMarket("app");
  expect(await screen.findByText("App requires acme.base ^1.0, which is not in the marketplace.")).toBeInTheDocument();
  await userEvent.setup().click(screen.getByRole("button", { name: "Close" }));
  expect(await done).toBeNull();
  expect([downloads, installed]).toEqual([[], []]);
});

it("words every other problem with the plugins involved", () => {
  const need = { by: "App", requirement: "b ^2.0" };
  expect(installProblemText({ kind: "version", need, found: "1.0.0", installed: true })).toContain(
    "1.0.0 is installed",
  );
  expect(installProblemText({ kind: "version", need, found: "1.0.0", installed: false })).toContain(
    "has version 1.0.0",
  );
  expect(installProblemText({ kind: "engine", need, version: "2.0.0" })).toContain("newer OpenIDEA");
  expect(installProblemText({ kind: "conflict", id: "b", needs: [need, { by: "Other", requirement: "b ^1.0" }] })).toBe(
    "No version suits both plugins: App requires b ^2.0, and Other requires b ^1.0.",
  );
});

it("updates with their dependencies without asking when nothing is new, each once", async () => {
  const update = (id: string) => preview(id, { version: "2.0.0", replaces: "1.0.0", needsConsent: false });
  const [app, base] = [update("app"), update("base")];
  const { backend, installed } = market({ "": { plugins: items(base, app) } }, [app, base]);
  const list = vi.fn(async () => ({
    plugins: installed.flat().map((p) => ({ id: p.path.slice(4), version: "2.0.0" })) as never[],
    activeTheme: null,
    ui: [],
  }));
  const offered = (id: string) => ({ id, name: id, version: "2.0.0", installed: "1.0.0", compatible: true });
  setPluginsBackend({
    ...backend,
    list,
    marketUrl: async () => "https://plugins.example/index.json",
    market: async () => [offered("app"), offered("base")] as MarketPlugin[],
  });
  render(<ConsentDialogHost />);
  await act(async () => expect(await updateAllPlugins()).toBe(2));
  expect(installed).toHaveLength(1);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
