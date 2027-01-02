import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _emitEditorEvent } from "@/editor/api";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { commands, emitLocalIdeEvent, type ProjectInfo, type SearchEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { controllerMethods, feignMethods } from "./feign";
import { feignClients, feignTargets, registerFeignNavigation, restTargets } from "./feignNavigation";
import { restCalls } from "./restCalls";
import { registerSpringEndpointProvider } from "./routeIndex";

const root = "/p";
const clientPath = "/p/client/src/main/java/Client.java";
const client = `import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.GetMapping;
@FeignClient(name="users") interface Client { @GetMapping("/users/{id}") String find(); }`;
const server = `import org.springframework.web.bind.annotation.*;
@RestController class Users { @GetMapping("/users/{userId}") String find() { return ""; } }`;
const users = "/p/users/src/main/java/Users.java";
const admin = "/p/admin/src/main/java/Users.java";
let files: Map<string, string>;
let dispose: () => void;

function project(path = root): ProjectInfo {
  return { root: path, name: "fixture", settings: {}, trusted: true, isGit: false };
}
const resolve = (text = client) => feignTargets(clientPath, feignMethods(text)[0]!);

beforeEach(() => {
  files = new Map([
    [users, server],
    [admin, server],
    ["/p/users/src/main/resources/application.properties", "spring.application.name=users\n"],
    ["/p/admin/src/main/resources/application.yaml", "spring.application.name: admin\n"],
  ]);
  useProject.setState({ project: project() });
  vi.spyOn(commands, "springRouteSources").mockImplementation(async () => ({
    status: "ok",
    data: [...files].filter(([p]) => p.endsWith(".java") || p.endsWith(".kt")).map(([path, text]) => ({ path, text })),
  }));
  vi.spyOn(commands, "fsReadText").mockImplementation(async (path) =>
    files.has(path)
      ? { status: "ok", data: files.get(path)! }
      : { status: "error", error: { kind: "notFound", message: "Fixture file missing", detail: null } },
  );
  vi.spyOn(commands, "fsReadDir").mockImplementation(async (path) => ({
    status: "ok",
    data: [
      ...new Set(
        [...files.keys()].filter((p) => p.startsWith(`${path}/`)).map((p) => p.slice(path.length + 1).split("/")[0]!),
      ),
    ].map((name) => ({
      path: `${path}/${name}`,
      name,
      kind: files.has(`${path}/${name}`) ? "file" : "dir",
      size: files.get(`${path}/${name}`)?.length ?? 0,
      mtimeMs: 0,
      ignored: false,
      excluded: false,
      hidden: false,
    })),
  }));
  mockWindows("main");
  mockIPC(() => null, { shouldMockEvents: true });
  // Find in Files over the fixture: a regex per line, in the project's content roots.
  vi.spyOn(commands, "searchStart").mockImplementation(async (_request, query, channel) => {
    const state = useProject.getState().project;
    const roots = state?.workspace?.projects ?? [state?.root ?? ""];
    const pattern = new RegExp(query.pattern);
    for (const [path, text] of files) {
      if (!roots.some((r) => path.startsWith(`${r}/`)) || !/\.(java|kt|kts)$/.test(path)) continue;
      if (query.scope.kind === "files" && !query.scope.paths.includes(path)) continue;
      const matches = text
        .split("\n")
        .flatMap((line, i) => (pattern.test(line) ? [{ line: i, text: line, textOffset: 0, ranges: [] }] : []));
      if (matches.length) channel.onmessage({ type: "file", file: { path, relPath: path, matches } } as SearchEvent);
    }
    const summary = { files: 0, matches: 0, limitHit: false, cancelled: false, elapsedMs: 0 };
    channel.onmessage({ type: "done", summary } as SearchEvent);
    return { status: "ok", data: null };
  });
  dispose = registerFeignNavigation();
});
afterEach(() => {
  dispose();
  clearMocks();
  vi.restoreAllMocks();
  useProject.setState({ project: null });
});

describe("core service-aware Feign navigation", () => {
  it("selects the correct service despite identical paths, and caches the project/configuration inventory", async () => {
    expect((await resolve()).map((t) => t.path)).toEqual([users]);
    expect((await resolve()).map((t) => t.path)).toEqual([users]);
    expect(commands.springRouteSources).toHaveBeenCalledTimes(1);
    expect(commands.fsReadDir).toHaveBeenCalledTimes(4);
    expect((await resolve())[0]?.range).toEqual({
      start: { line: 1, col: server.split("\n")[1]!.indexOf("find()") },
      end: { line: 1, col: server.split("\n")[1]!.indexOf("find()") + 4 },
    });
  });

  it("resolves a service when its YAML mapping keys have trailing comments", async () => {
    files.set(
      "/p/admin/src/main/resources/application.yaml",
      "spring: # Boot\n  application: # identity\n    name: admin # local\n",
    );
    expect((await resolve()).map((t) => t.path)).toEqual([users]);
  });

  it("returns every candidate for unknown identities and explicit URLs", async () => {
    expect((await resolve(client.replace('name="users"', 'name="${service}"'))).map((t) => t.path)).toEqual([
      admin,
      users,
    ]);
    expect(
      (await resolve(client.replace('name="users"', 'name="users",url="https://api.example"'))).map((t) => t.path),
    ).toEqual([admin, users]);
    files.delete("/p/admin/src/main/resources/application.yaml");
    expect((await resolve()).map((t) => t.path)).toEqual([admin, users]);
  });

  it("refreshes identities and targets after configuration and source filesystem events", async () => {
    expect((await resolve()).map((t) => t.path)).toEqual([users]);
    const config = "/p/admin/src/main/resources/application.yaml";
    files.set(config, "spring.application.name: users\n");
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [config], removed: [] });
    expect((await resolve()).map((t) => t.path)).toEqual([admin, users]);
    files.set(users, server.replace("/users/{userId}", "/elsewhere"));
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [users], removed: [] });
    expect((await resolve()).map((t) => t.path)).toEqual([admin]);
    files.delete(admin);
    expect(await resolve()).toEqual([]); // Current source revalidation rejects the cached target.
  });

  it("keeps the disk index while a controller is edited", async () => {
    await resolve();
    for (let version = 2; version < 6; version++) {
      _emitEditorEvent({ type: "docChanged", doc: 9, path: users, baseVersion: version - 1, version, changes: [] });
      // oxlint-disable-next-line no-await-in-loop -- each emitted edit must be revalidated before the next edit
      await resolve();
    }
    expect(commands.springRouteSources).toHaveBeenCalledTimes(1);
  });

  it("overlays recently edited unsaved controllers absent from the disk index", async () => {
    await resolve();
    const path = "/p/users/src/main/kotlin/Added.kt";
    const text = `import org.springframework.web.bind.annotation.*\n@RestController class Added { @GetMapping("/users/{id}") fun added(): String = "" }`;
    files.set(path, text);
    vi.mocked(commands.springRouteSources).mockResolvedValue({
      status: "ok",
      data: [
        { path: users, text: server },
        { path: admin, text: server },
      ],
    });
    _emitEditorEvent({ type: "docChanged", doc: 9, path, baseVersion: 1, version: 2, changes: [] });
    expect((await resolve()).map((t) => t.path)).toEqual([users, path]);
  });

  it("reads a saved controller again without rescanning the project", async () => {
    const provider = registerSpringEndpointProvider();
    await resolve();
    const path = "/p/users/src/main/kotlin/Added.kt";
    files.set(
      path,
      `import org.springframework.web.bind.annotation.*\n@RestController class Added { @GetMapping("/users/{id}") fun added(): String = "" }`,
    );
    vi.spyOn(commands, "fsReadTexts").mockImplementation(async (paths) => ({
      status: "ok",
      data: paths.map((p) => files.get(p) ?? null),
    }));
    _emitEditorEvent({ type: "docSaved", doc: 9, path });
    emitLocalIdeEvent({ type: "fsChanged", created: [path], modified: [], removed: [] });
    expect((await resolve()).map((t) => t.path)).toEqual([users, path]);
    expect(commands.springRouteSources).toHaveBeenCalledTimes(1);
    expect(commands.fsReadTexts).toHaveBeenCalledWith([path]);
    provider();
  });

  it("rescans the route index when a service configuration changes, as a generated source may have too", async () => {
    await resolve();
    const config = "/p/admin/src/main/resources/application.yaml";
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [config], removed: [] });
    await resolve();
    expect(commands.springRouteSources).toHaveBeenCalledTimes(2);
  });

  it("matches only the Kotlin controller method whose arrayOf includes the requested verb", async () => {
    files.delete(users);
    files.set(
      "/p/users/src/main/kotlin/Users.kt",
      `import org.springframework.web.bind.annotation.*
@RestController class Users {
  @RequestMapping("/users/{id}", method = arrayOf(RequestMethod.GET, RequestMethod.HEAD))
  fun find(): String = ""
  @RequestMapping("/users/{id}", method = arrayOf(RequestMethod.POST))
  fun create(): String = ""
}`,
    );
    expect((await resolve()).map((t) => t.name)).toEqual(["Users.find"]);
  });

  it("does not inherit parent module identities or leave the open project", async () => {
    files.set("/p/src/main/resources/application.properties", "spring.application.name=admin\n");
    files.set("/p/users/child/src/main/java/Child.java", server);
    files.set("/outside/src/main/java/Other.java", server);
    expect((await resolve()).map((t) => t.path)).toEqual(["/p/users/child/src/main/java/Child.java", users]);
    useProject.setState({ project: { ...project(), trusted: false } });
    expect(await resolve()).toEqual([]);
  });

  it("discards a delayed result after a project switch and retries a failed inventory", async () => {
    let finish!: (result: Awaited<ReturnType<typeof commands.springRouteSources>>) => void;
    vi.mocked(commands.springRouteSources).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = resolve();
    useProject.setState({ project: project("/other") });
    finish({ status: "ok", data: [{ path: users, text: server }] });
    expect(await pending).toEqual([]);
    useProject.setState({ project: project() });
    vi.mocked(commands.springRouteSources).mockRejectedValueOnce(new Error("temporarily unavailable"));
    await expect(resolve()).rejects.toThrow("temporarily unavailable");
    expect((await resolve()).map((t) => t.path)).toEqual([users]);
  });

  it("keeps service configuration reads inside the controller's owning project member", async () => {
    useProject.setState({
      project: {
        ...project("/workspace"),
        workspace: {
          version: 1,
          name: "Sources only",
          projects: ["/p/client/src/main/java", "/p/users/src/main/java", "/p/admin/src/main/java"],
        },
      },
    });
    expect((await resolve()).map((t) => t.path)).toEqual([admin, users]);
    expect(commands.fsReadDir).not.toHaveBeenCalled();
    expect(vi.mocked(commands.fsReadText).mock.calls.every(([path]) => path.endsWith(".java"))).toBe(true);
  });
});

describe("controllers that leave the mapping on an interface", () => {
  const apiPath = "/p/api/src/main/java/api/UsersApi.java";
  const api = (path = "/users/{id}") =>
    `package api;\nimport org.springframework.web.bind.annotation.*;\npublic interface UsersApi { @GetMapping("${path}") String load(Long id); }`;
  const inheriting = `import api.UsersApi;
import org.springframework.web.bind.annotation.RestController;
@RestController class Users implements UsersApi { public String load(Long id) { return ""; } }`;
  const edit = (path: string) =>
    _emitEditorEvent({ type: "docChanged", doc: 9, path, baseVersion: 1, version: 2, changes: [] });

  beforeEach(() => {
    files.set(apiPath, api());
    files.set(users, inheriting);
  });

  it("opens the implementing method of the client's service", async () => {
    const col = inheriting.split("\n")[2]!.indexOf("load(");
    expect(await resolve()).toEqual([
      { path: users, name: "Users.load", range: { start: { line: 2, col }, end: { line: 2, col: col + 4 } } },
    ]);
    files.set(admin, inheriting);
    expect((await resolve()).map((t) => t.path)).toEqual([users]);
  });

  it("still lists the controllers with their own mappings", async () => {
    files.set("/p/users/src/main/java/Direct.java", server);
    expect((await resolve()).map((t) => t.name)).toEqual(["Users.find", "Users.load"]);
  });

  it("follows a controller or an interface edited but not saved", async () => {
    const scanned = [...files].filter(([p]) => p.endsWith(".java")).map(([path, text]) => ({ path, text }));
    vi.mocked(commands.springRouteSources).mockResolvedValue({ status: "ok", data: scanned });
    expect((await resolve()).map((t) => t.path)).toEqual([users]);
    files.set(apiPath, api("/people/{id}"));
    edit(apiPath);
    expect(await resolve()).toEqual([]);
    expect((await resolve(client.replace("/users/{id}", "/people/{id}"))).map((t) => t.path)).toEqual([users]);
    files.set(apiPath, api());
    files.set(users, inheriting.replace("implements UsersApi", ""));
    edit(users);
    expect(await resolve()).toEqual([]);
    expect(commands.springRouteSources).toHaveBeenCalledTimes(1);
  });

  it("finds the endpoint of a RestTemplate call too", async () => {
    const calls = 'class Calls { RestTemplate r; void f() { r.getForObject("http://users/users/1", String.class); } }';
    expect((await restTargets(clientPath, restCalls(calls)[0]!)).map((t) => t.name)).toEqual(["Users.load"]);
  });
});

describe("RestTemplate and WebClient call sites", () => {
  const call = (url: string) =>
    restTargets(
      clientPath,
      restCalls(`class Calls { RestTemplate rest; void run() { rest.getForObject("${url}", String.class); } }`)[0]!,
    );

  it("uses a load-balanced host as the service, falling back to every candidate for other hosts", async () => {
    expect((await call("http://users/users/{id}")).map((t) => t.path)).toEqual([users]);
    expect((await call("http://admin/users/7")).map((t) => t.path)).toEqual([admin]);
    expect((await call("/users/{id}")).map((t) => t.path)).toEqual([admin, users]);
    expect((await call("https://api.example.com/users/{id}")).map((t) => t.path)).toEqual([admin, users]);
    expect(await call("http://users/orders/{id}")).toEqual([]);
    expect((await call("http://user-svc/users/{id}")).map((t) => t.path)).toEqual([admin, users]);
  });
});

describe("finding Feign declarations from a controller", () => {
  const lookup = (controller = server, source = users) => feignClients(source, controllerMethods(controller)[0]!);
  const clients = async (controller = server, source = users) => (await lookup(controller, source)).targets;
  const config = "/p/users/src/main/resources/application.properties";

  it("orders service matches first, excludes other services and returns each declaration at its UTF-16 identifier", async () => {
    const unknown = "/p/a/src/main/java/Dynamic.java";
    const direct = "/p/b/src/main/java/Direct.java";
    const source = client.replace(
      '@GetMapping("/users/{id}")',
      '@GetMapping({"/users/{key}", "/users/{id}"}) /* 🛒 */',
    );
    files.set(clientPath, source);
    files.set(unknown, client.replace('name="users"', 'name="${service}"'));
    files.set(direct, client.replace('name="users"', 'name="elsewhere",url="https://example.org"'));
    files.set("/p/z/src/main/java/Other.java", client.replace('name="users"', 'name="admin"'));
    files.set("/p/admin/src/main/java/OtherVerb.java", client.replaceAll("GetMapping", "PostMapping"));
    files.set("/p/admin/src/main/java/OtherPath.java", client.replace("/users/{id}", "/users/all/active"));
    await resolve(); // Both lookups share the same inventory.
    const results = await clients();
    expect(results.map((t) => [t.path, !!t.possible])).toEqual([
      [clientPath, false],
      [unknown, true],
      [direct, true],
    ]);
    const col = source.split("\n")[2]!.indexOf("find()");
    expect(results[0]).toMatchObject({
      name: "Client.find",
      range: { start: { line: 2, col }, end: { line: 2, col: col + 4 } },
    });
    expect(commands.springRouteSources).toHaveBeenCalledTimes(1);
  });

  it("lists RestTemplate, WebClient and RestClient calls to the endpoint, searching only when asked", async () => {
    files.set(clientPath, client);
    const orders = "/p/orders/src/main/java/OrderService.java";
    files.set(
      orders,
      `import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;
@Service class OrderService {
  RestTemplate rest;
  String load(long id) { return rest.getForObject("http://users/users/{id}", String.class, id); }
  String create() { return rest.postForObject("http://users/users/{id}", null, String.class); }
  String built(long id) { return rest.getForObject("http://users/users/" + id, String.class); }
  String other() { return rest.getForObject("http://admin/users/1", String.class); }
  String dns() { return rest.getForObject("http://payments/users/1", String.class); }
}`,
    );
    const billing = "/p/billing/src/main/kotlin/Billing.kt";
    files.set(
      billing,
      `import org.springframework.web.reactive.function.client.WebClient
import org.springframework.web.client.RestClient
class Billing(val web: WebClient, val rest: RestClient) {
  fun user() = web.get().uri("http://users/users/42").retrieve()
  fun local() = rest.get().uri("/users/7").retrieve()
}`,
    );
    await resolve();
    expect(commands.searchStart).not.toHaveBeenCalled();
    const results = await clients();
    expect(results.map((t) => [t.name, !!t.possible])).toEqual([
      ["Client.find", false],
      ["Billing.user", false],
      ["OrderService.load", false],
      ["Billing.local", true],
      ["OrderService.dns", true],
    ]);
    const line = files.get(orders)!.split("\n")[4]!;
    expect(results[2]).toMatchObject({
      path: orders,
      range: { start: { line: 4, col: line.indexOf("http://") }, end: { line: 4, col: line.indexOf('", String') } },
    });
    expect(commands.searchStart).toHaveBeenCalledTimes(2);
    expect(commands.springRouteSources).toHaveBeenCalledTimes(1);
  });

  it("checks every search hit, keeps to the project's members and names top-level Kotlin functions", async () => {
    useProject.setState({
      project: {
        ...project("/workspace"),
        workspace: { version: 1, name: "Services", projects: ["/p/users", "/p/b"] },
      },
    });
    for (let i = 0; i < 300; i++)
      files.set(
        `/p/b/src/main/java/Noise${i}.java`,
        `class Noise${i} { RestTemplate r; void f() { log("/users/7"); } }`,
      );
    files.set("/p/b/src/main/kotlin/Calls.kt", 'fun lookup(web: WebClient) = web.get().uri("/users/7").retrieve()');
    files.set(
      "/lib/src/main/java/Outside.java",
      'class Outside { RestTemplate r; void f() { r.getForObject("/users/3", String.class); } }',
    );
    vi.mocked(commands.searchStart).mockImplementationOnce(async (_request, _query, channel) => {
      for (const path of [...files.keys()]
        .filter((p) => p.includes("Noise"))
        .concat(["/p/b/src/main/kotlin/Calls.kt", "/lib/src/main/java/Outside.java"]))
        channel.onmessage({ type: "file", file: { path, relPath: path, matches: [] } } as SearchEvent);
      channel.onmessage({
        type: "done",
        summary: { files: 0, matches: 0, limitHit: false, cancelled: false, elapsedMs: 0 },
      } as SearchEvent);
      return { status: "ok", data: null };
    });
    expect((await clients()).map((t) => [t.name, t.path])).toEqual([["lookup", "/p/b/src/main/kotlin/Calls.kt"]]);
  });

  it("finds calls with a comment before the URL or the URL on the next line, and only in files naming a client", async () => {
    files.set(
      "/p/a/src/main/java/Calls.java",
      `class Calls {
  RestTemplate r;
  String a() { return r.getForObject(/* id */ "http://users/users/1", String.class); }
  String b() { return r.getForObject("/users/{userId}", String.class); }
  String c() {
    return r.getForObject(
        "http://users/users/1?full=true", String.class);
  }
}`,
    );
    files.set(
      "/p/b/src/main/kotlin/K.kt",
      'class K(val r: RestTemplate) { fun d() = r.getForObject<User>("/users/1") }',
    );
    files.set("/p/c/src/main/java/Plain.java", 'class Plain { String s = "/users/1"; }');
    expect((await clients()).map((t) => t.name)).toEqual(["Calls.a", "Calls.c", "Calls.b", "K.d"]);
    const [first, second] = vi.mocked(commands.searchStart).mock.calls.map((c) => c[1]);
    expect(second!.scope).toEqual({
      kind: "files",
      paths: ["/p/a/src/main/java/Calls.java", "/p/b/src/main/kotlin/K.kt"],
    });
    expect(new RegExp(first!.pattern).test('String s = "/users/1";')).toBe(false);
  });

  it("checks another service against its unsaved controller, whatever order the calls come in", async () => {
    files.set(admin, server.replace("/users/{userId}", "/users/1"));
    vi.mocked(commands.springRouteSources).mockResolvedValue({
      status: "ok",
      data: [
        { path: users, text: server },
        { path: admin, text: server.replace("/users/{userId}", "/other") },
      ],
    });
    _emitEditorEvent({ type: "docChanged", doc: 9, path: admin, baseVersion: 1, version: 2, changes: [] });
    const calls = "/p/a/src/main/java/Calls.java";
    for (const [a, b] of [
      ["1", "2"],
      ["2", "1"],
    ]) {
      files.set(
        calls,
        `class Calls { RestTemplate r;
  String get${a}() { return r.getForObject("http://admin/users/${a}", String.class); }
  String get${b}() { return r.getForObject("http://admin/users/${b}", String.class); } }`,
      );
      // oxlint-disable-next-line no-await-in-loop -- each order is a separate lookup
      expect(await lookup()).toMatchObject({ complete: true, targets: [{ name: "Calls.get2", possible: true }] });
    }
  });

  it("marks the answer incomplete only when more than 256 clients were found", async () => {
    files.set(clientPath, client);
    const calls = "/p/a/src/main/java/Calls.java";
    const write = (confirmed: number, possible: number) =>
      files.set(
        calls,
        `class Calls { RestTemplate r; void f() {
${Array.from({ length: confirmed }, (_, i) => `r.getForObject("http://users/users/${i}", String.class);`).join("\n")}
${Array.from({ length: possible }, (_, i) => `r.getForObject("/users/p${i}", String.class);`).join("\n")}
} }`,
      );
    // The Feign method is one more confirmed client.
    for (const [confirmed, possible, complete] of [
      [255, 0, true],
      [256, 0, false],
      [254, 1, true],
      [254, 2, false],
    ] as const) {
      write(confirmed, possible);
      // oxlint-disable-next-line no-await-in-loop -- each size is a separate lookup
      const result = await lookup();
      expect([result.targets.length, result.complete]).toEqual([Math.min(1 + confirmed + possible, 256), complete]);
    }
  });

  it("marks the answer incomplete when a candidate or an endpoint cannot be read", async () => {
    files.set(clientPath, client);
    const calls = "/p/a/src/main/java/Calls.java";
    files.set(
      calls,
      'class Calls { RestTemplate r; void f() { r.getForObject("http://payments/users/1", String.class); } }',
    );
    const big = "/p/b/src/main/java/Big.java";
    files.set(
      big,
      `class Big { RestTemplate r; void f() { r.getForObject("/users/1", String.class); } }${" ".repeat(200_000)}`,
    );
    expect(await lookup()).toMatchObject({ complete: false, targets: [{ name: "Client.find" }, { name: "Calls.f" }] });
    files.delete(big);
    expect((await lookup()).complete).toBe(true);
    // An open file this lookup did not ask for is only rechecked: too large, it is skipped quietly.
    const open = "/p/b/src/main/java/Generated.java";
    files.set(open, `class Generated {}${" ".repeat(200_000)}`);
    _emitEditorEvent({ type: "docChanged", doc: 9, path: open, baseVersion: 1, version: 2, changes: [] });
    expect((await lookup()).complete).toBe(true);
    const read = vi.mocked(commands.fsReadText).getMockImplementation()!;
    vi.mocked(commands.fsReadText).mockImplementation(async (path) =>
      path === admin ? { status: "error", error: { kind: "io", message: "unreadable", detail: null } } : read(path),
    );
    // The other service's endpoint could not be checked: the call stays, as a possible match.
    expect(await lookup()).toMatchObject({
      complete: false,
      targets: [{ name: "Client.find" }, { name: "Calls.f", possible: true }],
    });
  });

  it("keeps Feign results and reports an incomplete search when the search fails or stops", async () => {
    files.set(clientPath, client);
    vi.mocked(commands.searchStart).mockRejectedValueOnce(new Error("search unavailable"));
    expect(await lookup()).toMatchObject({ complete: false, targets: [{ name: "Client.find" }] });
    vi.mocked(commands.searchStart).mockImplementationOnce(async (_request, _query, channel) => {
      channel.onmessage({
        type: "done",
        summary: { files: 0, matches: 10_000, limitHit: true, cancelled: false, elapsedMs: 0 },
      } as SearchEvent);
      return { status: "ok", data: null };
    });
    expect((await lookup()).complete).toBe(false);
    expect((await lookup()).complete).toBe(true);
  });

  it("keeps the roles of client and server for HEAD and unconstrained mappings", async () => {
    files.set(
      clientPath,
      client
        .replace(
          "import org.springframework.web.bind.annotation.GetMapping",
          "import org.springframework.web.bind.annotation.*",
        )
        .replace('@GetMapping("/users/{id}")', '@RequestMapping(path="/users/{id}", method=RequestMethod.HEAD)'),
    );
    const post = "/p/client/src/main/java/Post.java";
    files.set(post, client.replaceAll("GetMapping", "PostMapping"));
    expect((await clients()).map((t) => t.path)).toEqual([clientPath]);
    expect((await clients(server.replace("GetMapping", "RequestMapping"))).map((t) => t.path)).toEqual([
      clientPath,
      post,
    ]);
    expect(await clients(server.replace("GetMapping", "PutMapping"))).toEqual([]);
  });

  it("rechecks edited and deleted declarations and the controller's current service without rescanning on typing", async () => {
    const edit = (path: string) =>
      _emitEditorEvent({ type: "docChanged", doc: 9, path, baseVersion: 1, version: 2, changes: [] });
    files.set(clientPath, client);
    expect((await clients()).map((t) => t.name)).toEqual(["Client.find"]);
    files.set(clientPath, client.replace('name="users"', 'name="admin"'));
    expect(await clients()).toEqual([]); // Revalidate even when the source event has not arrived yet.
    const added = "/p/orders/src/main/kotlin/New.kt";
    files.set(
      added,
      `import org.springframework.cloud.openfeign.FeignClient
import org.springframework.web.bind.annotation.GetMapping
@FeignClient("users")
interface New { @GetMapping("/users/{key}") fun lookup(): String }`,
    );
    edit(added); // Newly edited, without a visible editor or an entry in the disk index.
    expect((await clients()).map((t) => t.name)).toEqual(["New.lookup"]);
    files.set(config, "spring.application.name=admin\n");
    edit(config);
    edit(clientPath);
    expect((await clients()).map((t) => t.name)).toEqual(["Client.find"]);
    files.delete(clientPath);
    expect(await clients()).toEqual([]);
    expect(commands.springRouteSources).toHaveBeenCalledTimes(1);
  });

  it("marks every match as possible if the controller's owning module has no unique identity", async () => {
    files.set(clientPath, client);
    files.set("/p/src/main/resources/application.properties", "spring.application.name=users\n");
    files.set("/p/users/src/main/resources/application-live.yml", "spring.application.name: alternate\n");
    files.set("/outside/src/main/java/Other.java", client);
    expect((await clients()).map((t) => [t.path, t.possible])).toEqual([[clientPath, true]]);
    expect(vi.mocked(commands.fsReadText).mock.calls.every(([path]) => path.startsWith("/p/"))).toBe(true);
  });

  it("finds a Java client for a Kotlin endpoint across linked projects and ignores unattached siblings", async () => {
    const kotlin = `import org.springframework.web.bind.annotation.*
@RestController class Users { @GetMapping("/users/{user}") fun find(): String = "" }`;
    const source = "/p/users/src/main/kotlin/Users.kt";
    useProject.setState({
      project: {
        ...project("/workspace"),
        workspace: {
          version: 1,
          name: "Services",
          projects: ["/p/users", "/p/client"],
        },
      },
    });
    files.set(source, kotlin);
    files.set(clientPath, client);
    files.set("/p/unattached/src/main/java/Other.java", client);
    expect((await clients(kotlin, source)).map((t) => [t.path, !!t.possible])).toEqual([[clientPath, false]]);
    expect(commands.fsReadText).not.toHaveBeenCalledWith("/p/unattached/src/main/java/Other.java");
  });

  it("skips untrusted and outside sources, and cancels a pending lookup on workspace switch", async () => {
    useProject.setState({ project: { ...project(), trusted: false } });
    expect(await clients()).toEqual([]);
    useProject.setState({ project: project() });
    expect(await clients(server, "/elsewhere/Users.java")).toEqual([]);
    expect(commands.springRouteSources).not.toHaveBeenCalled();
    expect(commands.fsReadDir).not.toHaveBeenCalled();
    let finish!: (value: Awaited<ReturnType<typeof commands.springRouteSources>>) => void;
    vi.mocked(commands.springRouteSources).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = clients();
    useProject.setState({ project: project("/elsewhere") });
    finish({ status: "ok", data: [{ path: clientPath, text: client }] });
    expect(await pending).toEqual([]);
    expect(commands.fsReadText).not.toHaveBeenCalledWith(clientPath);
  });
});
