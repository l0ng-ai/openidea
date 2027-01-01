import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commands } from "@/platform/ipc";
import { PageContext } from "../components/context";
import { useSdks } from "../languages/api";
import { TypeScriptPage } from "../languages/LanguagePages";
import { validateSettings } from "../model/schema";
import { useSettingsDialog } from "../model/staging";

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      sdkDetect: vi.fn(async () => ({ status: "ok", data: [] })),
    },
  };
});

const savedDialog = useSettingsDialog.getState();
const CONTEXT = { pageId: "languages.typescript", scope: "project" } as const;

afterEach(() => {
  cleanup();
  useSdks.setState({ byKind: {}, probed: {}, loading: {}, errors: {} });
  useSettingsDialog.setState(savedDialog, true);
  vi.mocked(commands.sdkDetect).mockResolvedValue({ status: "ok", data: [] });
});

function mount(version?: string) {
  const base = validateSettings(version === undefined ? {} : { languages: { typescript: { version } } });
  useSettingsDialog.setState({ base, globalBase: validateSettings({}), staged: {} });
  render(
    <PageContext.Provider value={CONTEXT}>
      <TypeScriptPage />
    </PageContext.Provider>,
  );
}

describe("TypeScriptPage version selector", () => {
  it("defaults to Auto and lists the detected project TypeScript", async () => {
    vi.mocked(commands.sdkDetect).mockResolvedValue({
      status: "ok",
      data: [
        {
          path: "/project/node_modules/typescript/lib",
          name: "TypeScript 6.0.3",
          version: "6.0.3",
          source: "workspace",
          home: "/project/node_modules/typescript",
          extra: null,
        },
      ],
    });
    mount();
    const trigger = screen.getByRole("button", { name: "TypeScript version" });
    expect(trigger).toHaveTextContent("Auto");
    await userEvent.click(trigger);
    expect(
      await screen.findByRole("option", { name: /Auto.*uses TypeScript 6\.0\.3 in trusted projects, else bundled/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Bundled/ })).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /TypeScript 6\.0\.3.*node_modules\/typescript\/lib/ }),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole("option", { name: /Bundled/ }));
    expect(useSettingsDialog.getState().staged["project|languages.typescript.version"]?.value).toBe("bundled");
  });

  it("preserves explicit Bundled and custom path selections", () => {
    mount("bundled");
    expect(screen.getByRole("button", { name: "TypeScript version" })).toHaveTextContent("Bundled");
    cleanup();
    mount("/opt/ts/lib");
    expect(screen.getByRole("button", { name: "TypeScript version" })).toHaveTextContent("/opt/ts/lib");
  });
});
