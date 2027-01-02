import { afterEach, describe, expect, it, vi } from "vitest";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { phpEndpointsOf, phpRouteIndex, registerPhpEndpointProvider } from "./routeIndex";

const scanSources = vi.spyOn(commands, "phpRouteSources");
const readText = vi.spyOn(commands, "fsReadText");

const web = (path: string) => `<?php\nRoute::get('${path}', [OrderController::class, 'index']);\n`;
const CONTROLLER = `<?php
#[Route('/blog')]
class BlogController {
    #[Route('/{slug}', methods: ['GET'])]
    public function show() {}
}
`;

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  scanSources.mockReset();
  readText.mockReset();
  useProject.setState({ project: null });
});

const urls = async () => (await phpRouteIndex("/p")).map((e) => `${e.framework} ${e.method} ${e.url}`);
const changed = (kind: "created" | "modified" | "removed", path: string) =>
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], [kind]: [ipcPath(path)] });
const text = (data: string) => ({ status: "ok" as const, data });

describe("the Laravel / Symfony endpoint provider", () => {
  it("scans once, then reads only the changed files again", async () => {
    dispose = registerPhpEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/routes/web.php"), text: web("/orders") },
        { path: ipcPath("/p/src/Controller/BlogController.php"), text: CONTROLLER },
        { path: ipcPath("/p/config/services.yaml"), text: "services:\n  x:\n    controller: y\n" },
      ],
    });
    expect(await urls()).toEqual(["Laravel GET /orders", "Symfony GET /blog/{slug}"]);
    const entry = (await phpRouteIndex("/p"))[0]!;
    expect(entry).toMatchObject({ controller: "OrderController", methodName: "index", rel: "routes/web.php", line: 1 });
    await urls();
    expect(scanSources).toHaveBeenCalledTimes(1);

    readText.mockResolvedValue(text(web("/invoices")));
    changed("modified", "/p/routes/web.php");
    expect(await urls()).toEqual(["Laravel GET /invoices", "Symfony GET /blog/{slug}"]);
    expect(scanSources).toHaveBeenCalledTimes(1);
    expect(readText.mock.calls.map(([path]) => path)).toEqual([ipcPath("/p/routes/web.php")]);

    // A new routes file joins; a removed one, or one that no longer names a route, leaves.
    readText.mockResolvedValue(text("home:\n  path: /\n  controller: App\\Home::index\n"));
    changed("created", "/p/config/routes.yaml");
    expect(await urls()).toContain("Symfony * /");
    readText.mockResolvedValue({ status: "error", error: { kind: "notFound", message: "no such file" } as never });
    changed("removed", "/p/routes/web.php");
    expect(await urls()).toEqual(["Symfony GET /blog/{slug}", "Symfony * /"]);
  });

  it("drops a deleted file without reading the text an editor may still hold", async () => {
    dispose = registerPhpEndpointProvider();
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: ipcPath("/p/routes/web.php"), text: web("/a") }] });
    expect(await urls()).toEqual(["Laravel GET /a"]);
    readText.mockResolvedValue(text(web("/draft")));
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [],
      removed: ["/p/routes", "/p/routes/web.php"].map(ipcPath),
    });
    expect(await urls()).toEqual([]);
    expect(readText).not.toHaveBeenCalled();

    // Saving the draft puts the file back.
    changed("created", "/p/routes/web.php");
    expect(await urls()).toEqual(["Laravel GET /draft"]);
  });

  it("keeps the newer text of a file when an older read of it finishes last", async () => {
    dispose = registerPhpEndpointProvider();
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: ipcPath("/p/routes/web.php"), text: web("/a") }] });
    expect(await urls()).toEqual(["Laravel GET /a"]);

    const reads: ((data: string) => void)[] = [];
    readText.mockImplementation(() => new Promise((resolve) => reads.push((data) => resolve(text(data)))));
    const reading = (count: number) => vi.waitFor(() => expect(reads).toHaveLength(count));
    changed("modified", "/p/routes/web.php");
    const older = urls();
    await reading(1);
    changed("modified", "/p/routes/web.php");
    const newer = urls();
    await reading(2);

    reads[1]!(web("/new"));
    expect(await newer).toEqual(["Laravel GET /new"]);
    reads[0]!(web("/old"));
    expect(await older).toEqual(["Laravel GET /new"]);
    expect(await urls()).toEqual(["Laravel GET /new"]);
    expect(reads).toHaveLength(2);
  });

  it("waits for a change arriving during a read before publishing routes", async () => {
    dispose = registerPhpEndpointProvider();
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: ipcPath("/p/routes/web.php"), text: web("/a") }] });
    expect(await urls()).toEqual(["Laravel GET /a"]);

    const reads: ((data: string) => void)[] = [];
    readText.mockImplementation(() => new Promise((resolve) => reads.push((data) => resolve(text(data)))));
    changed("modified", "/p/routes/web.php");
    const routes = urls();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    changed("modified", "/p/routes/web.php");
    reads[0]!(web("/old"));
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    reads[1]!(web("/new"));
    expect(await routes).toEqual(["Laravel GET /new"]);
  });

  it("checks excluded folders relative to the project's root", () => {
    expect(phpEndpointsOf("/var/site", "/var/site/routes/web.php", web("/ok"))).toHaveLength(1);
    expect(phpEndpointsOf("/var/site", "/var/site/vendor/routes/web.php", web("/ignored"))).toEqual([]);
  });

  it("ignores changes to other files, installed packages and generated ones", async () => {
    dispose = registerPhpEndpointProvider();
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: ipcPath("/p/routes/web.php"), text: web("/a") }] });
    expect(await urls()).toEqual(["Laravel GET /a"]);
    for (const path of ["/p/app.js", "/p/vendor/laravel/framework/routes.php", "/p/var/cache/dev/routes.php"])
      changed("modified", path);
    expect(await urls()).toEqual(["Laravel GET /a"]);
    expect(readText).not.toHaveBeenCalled();
  });

  it("gives the gutter the routes of the text being edited", async () => {
    const routes = phpEndpointsOf("/p", ipcPath("/p/routes/api.php"), `\n\n${web("/edited")}`);
    expect(routes.map((e) => `${e.method} ${e.url} ${e.line}`)).toEqual(["GET /api/edited 3"]);
    expect(phpEndpointsOf("/p", ipcPath("/p/vendor/x/routes/web.php"), web("/x"))).toEqual([]);
    expect(phpEndpointsOf("/p", ipcPath("/p/app/Models/Order.php"), "<?php class Order {}")).toEqual([]);
  });
});
