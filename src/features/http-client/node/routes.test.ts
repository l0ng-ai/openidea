import { describe, expect, it } from "vitest";
import {
  maskJavaScript,
  mentionsNodeRoutes,
  missingRelativeModules,
  nodeRoutes,
  normalizePath,
  parseNode,
  resolveRelativeCandidates,
  routesOf,
  type NodeSource,
} from "./routes";

const file = (rel: string, text: string): NodeSource => ({ path: `/p/${rel}`, rel, text });
const summary = (sources: NodeSource[]) =>
  nodeRoutes(sources).map(
    (r) =>
      `${r.framework} ${r.method} ${r.url} (${r.controller}${r.handler ? `.${r.handler}` : ""} @ ${r.rel}:${r.line})`,
  );

describe("JavaScript masking and path normalization", () => {
  it("preserves exact UTF-16 length and lines across comments, strings, regexes and nested templates", () => {
    const src = [
      "#!/usr/bin/env node",
      '// app.get("/comment", h)',
      '/* app.post("/block\n", h) */',
      "const s = \"app.get('/str', h)\";",
      "const re = /\"app.get('\\/regex', h)\"/gi;",
      "const div = a / b / c;",
      "const tpl = `head ${fn({ a: `inner ${1}` })} tail`;",
    ].join("\n");
    const { code } = maskJavaScript(src);
    expect(code.length).toBe(src.length);
    expect(code.split("\n").length).toBe(src.split("\n").length);
    expect(code).not.toContain("/comment");
    expect(code).not.toContain("/block");
    expect(code).not.toContain("/str");
    expect(code).not.toContain("/regex");
    expect(code).toContain("a / b / c");
  });

  it("normalizes Node.js path parameters to {name} without mangling literal colons or wildcards", () => {
    expect(normalizePath("/users/:id")).toBe("/users/{id}");
    expect(normalizePath("/users/:id?")).toBe("/users/{id}");
    expect(normalizePath("/users/:id(\\d+)")).toBe("/users/{id}");
    expect(normalizePath("/users/:id{[0-9]+}")).toBe("/users/{id}");
    expect(normalizePath("/posts/:date{[0-9]{4}-[0-9]{2}}")).toBe("/posts/{date}");
    expect(normalizePath("/users/:id.json")).toBe("/users/{id}.json");
    expect(normalizePath("/files/*")).toBe("/files/*");
    expect(normalizePath("/files/*splat")).toBe("/files/{splat}");
    expect(normalizePath("/users{/:id}")).toBe("/users/{id}");
    expect(normalizePath("/v1/items:batchGet")).toBe("/v1/items:batchGet");
    expect(normalizePath("/users/:id:archive")).toBe("/users/{id}:archive");
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("")).toBe("/");
  });

  it("reads several parameters in one path segment", () => {
    expect(normalizePath("/flights/:from-:to")).toBe("/flights/{from}-{to}");
    expect(normalizePath("/f/:a-:b?")).toBe("/f/{a}-{b}");
    expect(normalizePath("/plantae/:genus.:species")).toBe("/plantae/{genus}.{species}");
    expect(normalizePath("/at/:lat(\\d+)-:lng(\\d+)/near")).toBe("/at/{lat}-{lng}/near");
    expect(normalizePath("/@:username")).toBe("/@{username}");
    expect(normalizePath("/posts/:id-draft")).toBe("/posts/{id}-draft");
  });

  it("leaves out Express 5 optional parts of a segment, so the shorter request still matches", () => {
    expect(normalizePath("/files/:name{.:ext}")).toBe("/files/{name}");
    expect(normalizePath("/flights/:from-:to{.:ext}")).toBe("/flights/{from}-{to}");
    expect(normalizePath("/archive{/:year{-:month}}")).toBe("/archive/{year}");
    expect(normalizePath("/posts/:id-draft{.:ext}")).toBe("/posts/{id}-draft");
  });

  it("keeps groups whole", () => {
    expect(normalizePath("/archive{-:year-:month}")).toBe("/archive{-:year-:month}");
    expect(normalizePath("/files{\\.:ext}")).toBe("/files{\\.:ext}");
    expect(normalizePath("/([^:id]+)/x")).toBe("/([^:id]+)/x");
    expect(normalizePath("/:slug-(\\d+)/edit")).toBe("/{slug}-*/edit");
    expect(normalizePath("/v/:a-(?:x|:y)")).toBe("/v/{a}-*");
    expect(normalizePath("/posts/:slug-(\\d+)?")).toBe("/posts/{slug}-*");
    // NestJS joins its global prefix to an already normalized URL.
    expect(normalizePath("/api/{from}-{to}")).toBe("/api/{from}-{to}");
  });

  it("keeps colons that start no parameter", () => {
    expect(normalizePath("/users/:id(\\d+):archive")).toBe("/users/{id}:archive");
    expect(normalizePath("/a/::name")).toBe("/a/::name");
    expect(normalizePath("/a/\\:name")).toBe("/a/\\:name");
    expect(normalizePath("/(?:en|de)/news")).toBe("/(?:en|de)/news");
    expect(normalizePath("/files{.:ext}")).toBe("/files{.:ext}");
    expect(normalizePath("/f/\\{:x\\}")).toBe("/f/\\{:x\\}");
  });

  it("takes a whole segment as the parameter in Hono", () => {
    expect(normalizePath("/users/:user-id", "Hono")).toBe("/users/{user-id}");
    expect(normalizePath("/v/:tag{.:x}", "Hono")).toBe("/v/{tag}");
    expect(normalizePath("/@:name", "Hono")).toBe("/@:name");
  });
});

describe("parameters inside a path segment", () => {
  it("splits them in Express, across a mount prefix, and keeps the dashed name in Hono", () => {
    const routes = summary([
      file(
        "src/app.ts",
        `import express from "express";
const app = express();
const router = express.Router();
router.get("/seats/:row-:col", seat);
app.use("/flights/:from-:to", router);
`,
      ),
      file(
        "src/hono.ts",
        `import { Hono } from "hono";
const app = new Hono();
app.get("/users/:user-id", (c) => c.text("ok"));
`,
      ),
    ]);
    expect(routes.map((r) => r.split(" (")[0])).toEqual([
      "Express GET /flights/{from}-{to}/seats/{row}-{col}",
      "Hono GET /users/{user-id}",
    ]);
  });
});

describe("Express routes", () => {
  it("indexes apps, nested routers, sub-apps, middlewares, route() chains, ESM & CJS and skips setting getters", () => {
    const routes = summary([
      file(
        "src/app.ts",
        `import express from "express";
import usersRouter from "./routes/users.js";
import adminApp from "./admin";
import { API_V1 } from "./constants";

const app = express();
const port = app.get("port");
const env = app.get("env");
app.get("/health", healthCheck);
app.all("/status", statusHandler);
app.use(API_V1, authMiddleware, usersRouter);
app.use("/admin", adminApp);
`,
      ),
      file(
        "src/constants.ts",
        `export const API_V1 = "/api/v1";
export const ROUTES = { PROFILE: "/profile" } as const;
`,
      ),
      file(
        "src/routes/users.ts",
        `import { Router } from "express";
import postsRouter from "./posts";
import { ROUTES } from "../constants";

const router = Router({ mergeParams: true });
router.get("/", listUsers);
router.post(["/", "/bulk"], createUser);
router.get(ROUTES.PROFILE, getProfile);
router
  .route("/:id")
  .get(getUser)
  .put(updateUser)
  .delete(deleteUser);
router.use("/:userId/posts", postsRouter);

export default router;
`,
      ),
      file(
        "src/routes/posts.cjs",
        `const router = require("express").Router();
router.get("/", listPosts).post("/", createPost);
module.exports = router;
`,
      ),
      file(
        "src/admin.ts",
        `import express from "express";
const admin = express();
admin.get("/metrics", showMetrics);
export default admin;
`,
      ),
    ]);

    expect(routes).toEqual([
      "Express GET /health (src/app.healthCheck @ src/app.ts:8)",
      "Express * /status (src/app.statusHandler @ src/app.ts:9)",
      "Express GET /api/v1 (src/routes/users.listUsers @ src/routes/users.ts:5)",
      "Express POST /api/v1 (src/routes/users.createUser @ src/routes/users.ts:6)",
      "Express POST /api/v1/bulk (src/routes/users.createUser @ src/routes/users.ts:6)",
      "Express GET /api/v1/profile (src/routes/users.getProfile @ src/routes/users.ts:7)",
      "Express GET /api/v1/{id} (src/routes/users.getUser @ src/routes/users.ts:10)",
      "Express PUT /api/v1/{id} (src/routes/users.updateUser @ src/routes/users.ts:11)",
      "Express DELETE /api/v1/{id} (src/routes/users.deleteUser @ src/routes/users.ts:12)",
      "Express GET /api/v1/{userId}/posts (src/routes/posts.listPosts @ src/routes/posts.cjs:1)",
      "Express POST /api/v1/{userId}/posts (src/routes/posts.createPost @ src/routes/posts.cjs:1)",
      "Express GET /admin/metrics (src/admin.showMetrics @ src/admin.ts:2)",
    ]);
  });

  it("supports inline require, barrel re-exports, factory functions, typed helpers and multiple mounts", () => {
    const routes = summary([
      file(
        "app.js",
        `const app = require("express")();
const { createItemsRouter, registerBilling } = require("./routes");
app.use(["/v1", "/v2"], require("./health"));
app.use("/items", createItemsRouter());
registerBilling(app);
`,
      ),
      file(
        "health.js",
        `const { Router } = require("express");
module.exports = Router().get("/ping", ping);
`,
      ),
      file(
        "routes/index.ts",
        `export { createItemsRouter } from "./items";
export { registerBilling } from "./billing";
`,
      ),
      file(
        "routes/items.ts",
        `import { Router } from "express";
export function createItemsRouter() {
  const r = Router();
  r.get("/:id", getItem);
  return r;
}
`,
      ),
      file(
        "routes/billing.ts",
        `import type { Express } from "express";
export function registerBilling(app: Express) {
  app.post("/charge", charge);
}
`,
      ),
    ]);

    expect(routes).toEqual([
      "Express GET /v1/ping (health.ping @ health.js:1)",
      "Express GET /v2/ping (health.ping @ health.js:1)",
      "Express GET /items/{id} (routes/items.getItem @ routes/items.ts:3)",
      "Express POST /charge (routes/billing.charge @ routes/billing.ts:2)",
    ]);
  });

  it("omits dynamic or regex routes/prefixes and ignores non-Express receivers", () => {
    const routes = summary([
      file(
        "app.ts",
        `import express, { Router } from "express";
import axios from "axios";

const app = express();
const dynRouter = Router();
const PREFIX = process.env.API_PREFIX || "/api";

dynRouter.get("/hidden", hidden);
app.use(\`/v/\${getVer()}\`, dynRouter);

const dynRouter2 = Router();
dynRouter2.get("/hidden2", hidden2);
app.use(PREFIX, dynRouter2);

const STATIC = "/ok";
app.get(\`\${STATIC}/items\`, okHandler);
app.get(\`/users/\${userId}\`, dynHandler);
app.get(/^\\/regex/, regexHandler);
app.get(computedPath(), computedHandler);

const map = new Map();
map.get("/not-a-route", x);
axios.get("/also-not-a-route", {});
// app.get("/in-comment", ghost);
const fake = 'app.get("/in-string", ghost)';
`,
      ),
    ]);

    expect(routes).toEqual(["Express GET /ok/items (app.okHandler @ app.ts:15)"]);
  });
});

describe("Fastify routes", () => {
  it("indexes shorthand verbs with TS generics, route(), typed plugins, plain-JS plugins, fp() and shadowed inline scopes", () => {
    const routes = summary([
      file(
        "src/server.ts",
        `import Fastify from "fastify";
import usersPlugin from "./plugins/users";
import plainPlugin from "./plugins/plain";

const fastify = Fastify({ logger: true });

fastify.get<{ Params: { id: string } }>("/health/:id", health);
fastify.route({
  method: ["GET", "HEAD"],
  url: "/ready",
  handler: readyCheck,
});

fastify.register(usersPlugin, { prefix: "/api/users" });
fastify.register(plainPlugin, { prefix: "/api/plain" });

fastify.register(async (instance) => {
  instance.get("/a", handleA);
}, { prefix: "/v1" });

fastify.register(async (instance) => {
  instance.post("/b", handleB);
}, { prefix: "/v2" });
`,
      ),
      file(
        "src/plugins/users.ts",
        `import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";

export default fp(async function usersPlugin(app: FastifyInstance) {
  app.get("/", listUsers);
  app.post("/:id", { schema: {} }, updateUser);
});
`,
      ),
      file(
        "src/plugins/plain.js",
        `export default async function (app) {
  app.delete("/:id", deletePlain);
}
`,
      ),
    ]);

    expect(routes).toEqual([
      "Fastify GET /health/{id} (src/server.health @ src/server.ts:6)",
      "Fastify GET /ready (src/server.readyCheck @ src/server.ts:7)",
      "Fastify HEAD /ready (src/server.readyCheck @ src/server.ts:7)",
      "Fastify GET /v1/a (src/server.handleA @ src/server.ts:17)",
      "Fastify POST /v2/b (src/server.handleB @ src/server.ts:21)",
      "Fastify GET /api/users (src/plugins/users.listUsers @ src/plugins/users.ts:4)",
      "Fastify POST /api/users/{id} (src/plugins/users.updateUser @ src/plugins/users.ts:5)",
      "Fastify DELETE /api/plain/{id} (src/plugins/plain.deletePlain @ src/plugins/plain.js:1)",
    ]);
  });

  it("omits Fastify plugin routes when the registration prefix is dynamic", () => {
    const routes = summary([
      file(
        "server.ts",
        `import Fastify from "fastify";
const app = Fastify();
app.register(async (f) => {
  f.get("/secret", secret);
}, { prefix: getPrefix() });
app.get("/public", pub);
`,
      ),
    ]);

    expect(routes).toEqual(["Fastify GET /public (server.pub @ server.ts:5)"]);
  });
});

describe("NestJS routes", () => {
  it("indexes @Controller, HTTP decorators, arrays, options object, aliases, inheritance and setGlobalPrefix with exclude", () => {
    const routes = summary([
      file(
        "src/main.ts",
        `import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.setGlobalPrefix("api", { exclude: ["health"] });
  await app.listen(3000);
}
`,
      ),
      file(
        "src/base.controller.ts",
        `import { Get } from "@nestjs/common";

export abstract class BaseController {
  @Get("meta")
  getMeta() {
    return {};
  }

  @Get()
  findAll() {
    return [];
  }
}
`,
      ),
      file(
        "src/users.controller.ts",
        `import { Controller as Ctrl, Get, Post, Patch, Delete, Param, Query } from "@nestjs/common";
import { BaseController } from "./base.controller";

@ApiTags("users")
@Ctrl({ path: ["users", "members"], version: "1" })
export class UsersController extends BaseController {
  @Get()
  async findAll(@Query("q") q?: string) {
    return [];
  }

  @Post()
  create() {
    return {};
  }

  @Get(":id")
  findOne(@Param("id") id: string) {
    return { id };
  }

  @Patch(":id")
  update(@Param("id") id: string) {
    return { id };
  }

  @Delete(":id")
  remove(@Param("id") id: string) {}
}
`,
      ),
      file(
        "src/health.controller.ts",
        `import * as nest from "@nestjs/common";

@nest.Controller("health")
export class HealthController {
  @nest.Get()
  check() {
    return "ok";
  }
}
`,
      ),
      file(
        "src/fake.ts",
        `import { Controller, Get } from "./my-decorators";
@Controller("fake")
export class FakeController {
  @Get("nope")
  nope() {}
}
`,
      ),
    ]);

    expect(routes).toEqual([
      "NestJS GET /api/users/meta (UsersController.getMeta @ src/base.controller.ts:3)",
      "NestJS GET /api/members/meta (UsersController.getMeta @ src/base.controller.ts:3)",
      "NestJS GET /api/users (UsersController.findAll @ src/users.controller.ts:6)",
      "NestJS GET /api/members (UsersController.findAll @ src/users.controller.ts:6)",
      "NestJS POST /api/users (UsersController.create @ src/users.controller.ts:11)",
      "NestJS POST /api/members (UsersController.create @ src/users.controller.ts:11)",
      "NestJS GET /api/users/{id} (UsersController.findOne @ src/users.controller.ts:16)",
      "NestJS GET /api/members/{id} (UsersController.findOne @ src/users.controller.ts:16)",
      "NestJS PATCH /api/users/{id} (UsersController.update @ src/users.controller.ts:21)",
      "NestJS PATCH /api/members/{id} (UsersController.update @ src/users.controller.ts:21)",
      "NestJS DELETE /api/users/{id} (UsersController.remove @ src/users.controller.ts:26)",
      "NestJS DELETE /api/members/{id} (UsersController.remove @ src/users.controller.ts:26)",
      "NestJS GET /health (HealthController.check @ src/health.controller.ts:4)",
    ]);
  });
});

describe("Koa routes", () => {
  it("indexes @koa/router & koa-router prefixes, named routes, del(), register() and nested router.routes()", () => {
    const routes = summary([
      file(
        "src/index.ts",
        `import Koa from "koa";
import Router from "@koa/router";
import usersRouter from "./users";

const app = new Koa();
const api = new Router({ prefix: "/api" });
api.use("/v1", usersRouter.routes(), usersRouter.allowedMethods());
app.use(api.routes());
`,
      ),
      file(
        "src/users.ts",
        `import Router from "@koa/router";

const router = new Router();
router.prefix("/users");
router.get("/", listUsers);
router.get("user-detail", "/:id", getUser);
router.del("/:id", deleteUser);
router.register("/search", ["GET", "POST"], searchUsers);

export default router;
`,
      ),
    ]);

    expect(routes).toEqual([
      "Koa GET /api/v1/users (src/users.listUsers @ src/users.ts:4)",
      "Koa GET /api/v1/users/{id} (src/users.getUser @ src/users.ts:5)",
      "Koa DELETE /api/v1/users/{id} (src/users.deleteUser @ src/users.ts:6)",
      "Koa GET /api/v1/users/search (src/users.searchUsers @ src/users.ts:7)",
      "Koa POST /api/v1/users/search (src/users.searchUsers @ src/users.ts:7)",
    ]);
  });
});

describe("Hono routes", () => {
  it("indexes Hono chains, basePath(), route() sub-apps, on(), regex params and ignores app.use() middleware", () => {
    const routes = summary([
      file(
        "src/index.tsx",
        `import { Hono } from "hono";
import books from "./books";

const app = new Hono<{ Bindings: Env }>()
  .basePath("/api")
  .get("/health", healthCheck)
  .post("/echo", echo);

app.use("/api/*", authMiddleware);
app.on(["PUT", "DELETE"], "/cache/:key{[a-z0-9-]+}", mutateCache);
app.route("/books", books);
`,
      ),
      file(
        "src/books.ts",
        `import { Hono } from "hono/tiny";

export default new Hono()
  .get("/", listBooks)
  .get("/:id{[0-9]+}", getBook);
`,
      ),
    ]);

    expect(routes).toEqual([
      "Hono GET /api/health (src/index.healthCheck @ src/index.tsx:5)",
      "Hono POST /api/echo (src/index.echo @ src/index.tsx:6)",
      "Hono PUT /api/cache/{key} (src/index.mutateCache @ src/index.tsx:9)",
      "Hono DELETE /api/cache/{key} (src/index.mutateCache @ src/index.tsx:9)",
      "Hono GET /api/books (src/books.listBooks @ src/books.ts:3)",
      "Hono GET /api/books/{id} (src/books.getBook @ src/books.ts:4)",
    ]);
  });

  it("handles cyclic router mounts and cyclic class inheritance without throwing", () => {
    const routes = nodeRoutes([
      file(
        "a.ts",
        `import { Router } from "express";
import b from "./b";
const a = Router();
a.get("/a", handleA);
a.use("/b", b);
export default a;
`,
      ),
      file(
        "b.ts",
        `import { Router } from "express";
import a from "./a";
const b = Router();
b.get("/b", handleB);
b.use("/a", a);
export default b;
`,
      ),
      file(
        "nest-cycle.ts",
        `import { Controller, Get } from "@nestjs/common";
@Controller("one")
class One extends Two {
  @Get("a")
  a() {}
}
@Controller("two")
class Two extends One {
  @Get("b")
  b() {}
}
`,
      ),
    ]);
    expect(routes.map((r) => r.url)).toEqual(
      expect.arrayContaining(["/a/a", "/b/b", "/one/a", "/one/b", "/two/b", "/two/a"]),
    );
  });

  it("is pure across repeated routesOf calls on cached NodeFile instances", () => {
    const parsed = [
      parseNode(
        file(
          "koa.ts",
          `import Router from "@koa/router";
const router = new Router();
router.prefix("/api");
router.get("/items", list);
`,
        ),
      ),
      parseNode(
        file(
          "hono.ts",
          `import { Hono } from "hono";
const app = new Hono().basePath("/edge").get("/a", handleA);
const routes = app.post("/b", handleB);
routes.delete("/c", handleC);
`,
        ),
      ),
    ];
    const first = routesOf(parsed);
    const second = routesOf(parsed);
    expect(second).toEqual(first);
    expect(first.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET /api/items",
      "GET /edge/a",
      "POST /edge/b",
      "DELETE /edge/c",
    ]);
  });

  it("handles JSX/TSX closing tags and apostrophes, shorthand object props, cross-file mount order and dynamic paths", () => {
    // JSX closing tags & apostrophes in Hono TSX
    const jsxRoutes = summary([
      file(
        "src/app.tsx",
        `import { Hono } from "hono";
const app = new Hono()
  .get("/", (c) => c.html(<div><span>Hi</span><img src="/logo.png" /><h1>Don't panic</h1></div>)) // home
  .get("/list", (c) => { return c.html(<div>{items.map((x) => <span>{x}</span>)}</div>); })
  .post("/submit", submit);
`,
      ),
    ]);
    expect(jsxRoutes).toEqual([
      "Hono GET / (src/app @ src/app.tsx:2)",
      "Hono GET /list (src/app @ src/app.tsx:3)",
      "Hono POST /submit (src/app.submit @ src/app.tsx:4)",
    ]);

    // Shorthand properties `{ prefix }`, `{ path }`, `{ method, url, handler }`, `module.exports = { usersRouter }`
    const shorthandRoutes = summary([
      file(
        "src/app.ts",
        `import Fastify from "fastify";
import express from "express";
const { usersRouter } = require("./users");
const prefix = "/v1";
const method = "GET";
const url = "/ready";
const handler = readyCheck;
const f = Fastify();
f.route({ method, url, handler });
f.register(async (app) => { app.get("/ping", ping); }, { prefix });
const e = express();
e.use("/api", usersRouter);
`,
      ),
      file(
        "src/users.js",
        `const { Router } = require("express");
const usersRouter = Router();
usersRouter.get("/list", listUsers);
module.exports = { usersRouter };
`,
      ),
    ]);
    expect(shorthandRoutes).toEqual([
      "Fastify GET /ready (src/app.handler @ src/app.ts:8)",
      "Fastify GET /v1/ping (src/app.ping @ src/app.ts:9)",
      "Express GET /api/list (src/users.listUsers @ src/users.js:2)",
    ]);

    // Cross-file mounts where mounting file (`a.ts`) precedes target (`z.ts`) creating `.basePath()` / fluent alias
    const orderedRoutes = summary([
      file(
        "a.ts",
        `import { Hono } from "hono";
import express from "express";
import sub from "./z_hono";
import users from "./z_express";
const h = new Hono();
h.route("/api", sub);
const e = express();
e.use("/api", users);
`,
      ),
      file(
        "z_hono.ts",
        `import { Hono } from "hono";
const base = new Hono();
const sub = base.basePath("/v1");
sub.get("/items", listItems);
export default sub;
`,
      ),
      file(
        "z_express.ts",
        `import { Router } from "express";
const base = Router();
const users = base.get("/list", listUsers);
export default users;
`,
      ),
    ]);
    expect(orderedRoutes).toEqual([
      "Hono GET /api/v1/items (z_hono.listItems @ z_hono.ts:3)",
      "Express GET /api/list (z_express.listUsers @ z_express.ts:2)",
    ]);

    // Assigned `register(...)` chains keep callback bodies scannable; named `fp(plugin)` resolves; factory in variable links
    const pluginFactoryRoutes = summary([
      file(
        "server.ts",
        `import Fastify from "fastify";
import express from "express";
import usersPlugin from "./fp_plugin";
import { createItemsRouter } from "./factory";
const f = Fastify().register(async (inst) => { inst.get("/inline", inlineH); }, { prefix: "/in" });
const r = await f.register(usersPlugin, { prefix: "/fp" });
const app = express();
const itemsRouter = createItemsRouter(db);
app.use("/items", itemsRouter);
`,
      ),
      file(
        "fp_plugin.js",
        `const fp = require("fastify-plugin");
async function usersPlugin(app) {
  app.get("/list", listFp);
}
module.exports = fp(usersPlugin);
`,
      ),
      file(
        "factory.ts",
        `import { Router } from "express";
export function createItemsRouter(db: unknown) {
  const r = Router();
  r.get("/:id", getItem);
  return r;
}
`,
      ),
    ]);
    expect(pluginFactoryRoutes).toEqual([
      "Fastify GET /in/inline (server.inlineH @ server.ts:4)",
      "Fastify GET /fp/list (fp_plugin.listFp @ fp_plugin.js:2)",
      "Express GET /items/{id} (factory.getItem @ factory.ts:3)",
    ]);

    // Koa named dynamic/regex routes omitted; Express imported dynamic const / array / ternary omitted; NestJS exclude method honored
    const guardRoutes = summary([
      file(
        "koa.ts",
        `import Router from "@koa/router";
const r = new Router({ prefix: "/k" });
r.get("dyn-name", \`/users/\${id}\`, dynH);
r.get("re-name", /^\\/users\\/\\d+$/, reH);
r.get("ok-name", "/ok", okH);
`,
      ),
      file(
        "dyn_cfg.ts",
        `export const API_PREFIX = process.env.API_PREFIX || "/api";
`,
      ),
      file(
        "exp_dyn.ts",
        `import express, { Router } from "express";
import { API_PREFIX } from "./dyn_cfg";
const app = express();
const r1 = Router(); r1.get("/s1", s1); app.use(API_PREFIX, r1);
const r2 = Router(); r2.get("/s2", s2); app.use(["/v1", /^\\/v2/], r2);
const r3 = Router(); r3.get("/s3", s3); app.use(isProd ? "/v2" : "/v1", r3);
`,
      ),
      file(
        "nest/main.ts",
        `import { NestFactory } from "@nestjs/core";
import { RequestMethod } from "@nestjs/common";
const app = await NestFactory.create(AppModule);
app.setGlobalPrefix("api", { exclude: [{ path: "cats", method: RequestMethod.GET }] });
`,
      ),
      file(
        "nest/cats.controller.ts",
        `import { Controller, Get, Post } from "@nestjs/common";
@Controller("cats")
export class CatsController {
  @Get() findAll() {}
  @Post() create() {}
}
`,
      ),
    ]);
    expect(guardRoutes).toEqual([
      "Koa GET /k/ok (koa.okH @ koa.ts:4)",
      "NestJS GET /cats (CatsController.findAll @ nest/cats.controller.ts:3)",
      "NestJS POST /api/cats (CatsController.create @ nest/cats.controller.ts:4)",
    ]);
  });

  it("supports namespace re-exports, fluent aliases on imports, default-import TS types, CJS require.member, arrow-typed vars and scoped missingRelativeModules", () => {
    const routes = summary([
      file(
        "app.ts",
        `import express from "express";
import { routes, cfg } from "./barrel";
import myApp from "./base_hono";
import { registerTyped } from "./typed_helper";
import { arrowPlugin, multilinePlugin } from "./typed_plugins";
import Fastify from "fastify";

const app = express();
app.use("/ns", routes.users);
app.use("/cjs", require("./cjs_named").namedRouter);
app.get(cfg.PING, ping);
registerTyped(app);

const chained = myApp.get("/a", handleA);
chained.post("/b", handleB);

const f = Fastify();
f.register(arrowPlugin, { prefix: "/arr" });
f.register(multilinePlugin, { prefix: "/ml" });

function inlineBlock() { const r = new (require("@koa/router"))({ prefix: "/kb" }); r.get("/x", hx); }
`,
      ),
      file("barrel.ts", `export * as routes from "./u";\nexport * as cfg from "./cfg";\n`),
      file("u.ts", `import { Router } from "express";\nconst r = Router();\nexport const users = r.get("/x", ux);\n`),
      file("cfg.ts", `export const PING = "/ping";\n`),
      file(
        "cjs_named.js",
        `const { Router } = require("express");\nconst namedRouter = Router();\nnamedRouter.get("/ok", cjsOk);\nmodule.exports = { namedRouter };\n`,
      ),
      file("base_hono.ts", `import { Hono } from "hono";\nexport default new Hono().basePath("/h");\n`),
      file(
        "typed_helper.ts",
        `import express from "express";\nexport function registerTyped(app: express.Express) {\n  app.get("/typed", typedH);\n}\n`,
      ),
      file(
        "typed_plugins.ts",
        `import type { FastifyInstance, FastifyPluginAsync } from "fastify";
export const arrowPlugin: (app: FastifyInstance) => Promise<void> = async (app) => {
  app.get("/one", one);
};
export const multilinePlugin: FastifyPluginAsync<{
  flag?: boolean;
}> = async (fastify) => {
  fastify.get("/two", two);
};
`,
      ),
    ]);

    expect(routes).toEqual([
      "Express GET /ping (app.ping @ app.ts:10)",
      "Hono GET /h/a (app.handleA @ app.ts:13)",
      "Hono POST /h/b (app.handleB @ app.ts:14)",
      "Koa GET /kb/x (app.hx @ app.ts:20)",
      "Express GET /ns/x (u.ux @ u.ts:2)",
      "Express GET /cjs/ok (cjs_named.cjsOk @ cjs_named.js:2)",
      "Express GET /typed (typed_helper.typedH @ typed_helper.ts:2)",
      "Fastify GET /arr/one (typed_plugins.one @ typed_plugins.ts:2)",
      "Fastify GET /ml/two (typed_plugins.two @ typed_plugins.ts:7)",
    ]);

    // Exact specifier matching avoids `expression` / `honor` false positives.
    expect(mentionsNodeRoutes("const expression = honor();")).toBe(false);
    expect(mentionsNodeRoutes('import express from "express";')).toBe(true);

    // Asset imports and root-level `.` / `..` resolution, plus multi-root isolation.
    expect(resolveRelativeCandidates("src/app.ts", "./styles.module.css")).toEqual([]);
    expect(resolveRelativeCandidates("src/app.ts", "../package.json")).toEqual([]);
    expect(resolveRelativeCandidates("src/app.ts", "./users.controller")).toContain("src/users.controller.ts");
    expect(resolveRelativeCandidates("app.ts", ".")).toContain("index.ts");
    expect(resolveRelativeCandidates("src/a.ts", "..")).toContain("index.ts");

    // Scoped missingRelativeModules skips unused service/CSS imports and isolates workspace roots.
    const wsA = parseNode({ path: "/ws/a/src/config.ts", rel: "src/config.ts", text: 'export const P = "/a";' });
    const wsB = parseNode({
      path: "/ws/b/src/app.ts",
      rel: "src/app.ts",
      text: `import express from "express";
import { P } from "./config";
import { unusedService } from "./unused";
import "./styles.css";
const app = express();
app.get(P, handle);
`,
    });
    const missing = missingRelativeModules([wsA, wsB]).map((m) => m.specifier);
    expect(missing).toEqual(["./config"]);
  });

  it("stays linear on large semicolon-free files containing `<` comparisons", () => {
    const lines = ['import express from "express";', "const app = express()"];
    for (let i = 0; i < 2000; i++) lines.push(`const c_${i} = a.len < b_${i}`);
    lines.push('app.get("/fast", fast)');
    const start = performance.now();
    const routes = nodeRoutes([file("semi_free.ts", lines.join("\n"))]);
    const elapsed = performance.now() - start;
    expect(routes.map((r) => r.url)).toEqual(["/fast"]);
    expect(elapsed).toBeLessThan(200);
  });

  it("handles TSX generics/multiline JSX, pure typed inline Fastify plugins, shadowed params, scoped constants and parser edge cases", () => {
    // 1. TSX generics, JSX comments, multiline attrs and generic JSX tags
    const tsxRoutes = summary([
      file(
        "src/page.tsx",
        `import { Hono } from "hono";
const pick = <T extends object>(x: T) => x;
type Id = <T>(x: T) => T;
interface Api { get: <T>(u: string) => T }
const app = new Hono()
  .get("/a", (c) => c.html(<Img /* a -> b */ src="/x.png" />))
  .get("/b", (c) => c.html(<Img title="line1\n> line2" />))
  .get("/c", (c) => c.html(<List<Item>>Don't panic</List>))
  .post("/d", handleD);
`,
      ),
    ]);
    expect(tsxRoutes).toEqual([
      "Hono GET /a (src/page @ src/page.tsx:5)",
      "Hono GET /b (src/page @ src/page.tsx:6)",
      "Hono GET /c (src/page @ src/page.tsx:8)",
      "Hono POST /d (src/page.handleD @ src/page.tsx:9)",
    ]);

    // 2. Typed inline Fastify plugin stays pure across repeated routesOf calls, preserves prefix and omits dynamic prefix
    const typedInline = parseNode(
      file(
        "typed_inline.ts",
        `import Fastify, { type FastifyInstance } from "fastify";
const app = Fastify();
app.register(async (instance: FastifyInstance) => {
  instance.get("/metrics", getMetrics);
}, { prefix: "/internal" });
app.register(async (instance: FastifyInstance) => {
  instance.get("/secret", getSecret);
}, { prefix: getPrefix() });
`,
      ),
    );
    const beforeLen = typedInline.objects.length;
    const run1 = routesOf([typedInline]).map((r) => `${r.method} ${r.url}`);
    const run2 = routesOf([typedInline]).map((r) => `${r.method} ${r.url}`);
    expect(run1).toEqual(["GET /internal/metrics"]);
    expect(run2).toEqual(run1);
    expect(typedInline.objects.length).toBe(beforeLen);

    // 3. Shadowed parameter names in inline/nested/local Fastify plugins and Hono helpers
    const shadowed = summary([
      file(
        "shadow.ts",
        `import Fastify from "fastify";
import { Hono } from "hono";
const fastify = Fastify();
fastify.register(async function (fastify) {
  fastify.get("/users", listUsers);
  fastify.register(async (fastify) => {
    fastify.get("/deep", deepUsers);
  }, { prefix: "/v2" });
}, { prefix: "/v1" });
fastify.register(async (fastify) => {
  fastify.get("/secret", secret);
}, { prefix: getPrefix() });

const app = Fastify();
async function usersPlugin(app) { app.get("/local", localH); }
app.register(usersPlugin, { prefix: "/api" });

const h = new Hono();
const api = h.basePath("/edge");
function mount(h) { h.get("/ping", ping); }
mount(api);
`,
      ),
    ]);
    expect(shadowed).toEqual([
      "Fastify GET /v1/users (shadow.listUsers @ shadow.ts:4)",
      "Fastify GET /v1/v2/deep (shadow.deepUsers @ shadow.ts:6)",
      "Fastify GET /api/local (shadow.localH @ shadow.ts:14)",
      "Hono GET /edge/ping (shadow.ping @ shadow.ts:19)",
    ]);

    // 4. Function-local constants in NestJS bootstrap(), default type params, multi-segment decorators, computed object keys, large generics, standalone fp(), fp(named) in register
    const longGeneric = `{ Params: { ${"a".repeat(200)}: string }; Querystring: { ${"b".repeat(200)}: string }; Reply: { ${"c".repeat(200)}: string } }`;
    const edgeRoutes = summary([
      file(
        "nest/main.ts",
        `import { NestFactory } from "@nestjs/core";
async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const globalPrefix = "api";
  app.setGlobalPrefix(globalPrefix);
}
`,
      ),
      file(
        "nest/users.controller.ts",
        `import { Controller, Get } from "@nestjs/common";
@Controller("users")
@Swagger.Api.Tags("users")
export class UsersController {
  @Get(":id")
  findOne<T = User>(id: string) {}
}
`,
      ),
      file(
        "fastify_edges.ts",
        `import Fastify from "fastify";
import fp from "fastify-plugin";
const app = Fastify();
app.route({ [Symbol.for("meta")]: { tag: "a" }, method: "GET", url: "/computed", handler: compH });
app.post<${longGeneric}>("/long", longH);
async function namedP(f) { f.get("/named", namedH); }
app.register(fp(namedP), { prefix: "/p" });
`,
      ),
      file(
        "standalone_fp.js",
        `const fp = require("fastify-plugin");
module.exports = fp(async function (app) { app.get("/standalone", standH); });
`,
      ),
    ]);
    expect(edgeRoutes).toEqual([
      "NestJS GET /api/users/{id} (UsersController.findOne @ nest/users.controller.ts:4)",
      "Fastify GET /computed (fastify_edges.compH @ fastify_edges.ts:3)",
      "Fastify POST /long (fastify_edges.longH @ fastify_edges.ts:4)",
      "Fastify GET /p/named (fastify_edges.namedH @ fastify_edges.ts:5)",
      "Fastify GET /standalone (standalone_fp.standH @ standalone_fp.js:1)",
    ]);

    // 5. Semicolon-free uninitialized typed `let`, CJS destructured member resolution, dynamic namespace re-export & CJS default object
    const cjsAndDyn = summary([
      file(
        "cfg.js",
        `const a = { USERS: "/a/users" };
const USERS = "/wrong/users";
module.exports = { a, USERS };
`,
      ),
      file("dyn_raw.ts", `const raw = process.env.API || "/api";\nexport { raw as API };\n`),
      file("dyn_barrel.ts", `export * as cfg from "./dyn_raw";\n`),
      file("dyn_cjs.js", `const cfg = { API: process.env.API || "/api" };\nmodule.exports = cfg;\n`),
      file(
        "semi.ts",
        `import express, { Router } from "express"
import { cfg } from "./dyn_barrel"
const dynCjs = require("./dyn_cjs")
const { a } = require("./cfg")
let currentUser: User
export const API_PREFIX = "/stolen"
const app = express()
const r = Router()
r.get("/items", listItems)
app.use(currentUser, r)
app.get(a.USERS, listUsers)
const h1 = Router(); h1.get("/s1", s1); app.use(cfg.API, h1)
const h2 = Router(); h2.get("/s2", s2); app.use(dynCjs.API, h2)
`,
      ),
    ]);
    expect(cjsAndDyn).toEqual([
      "Express GET /items (semi.listItems @ semi.ts:8)",
      "Express GET /a/users (semi.listUsers @ semi.ts:10)",
    ]);

    // 6. Directory specifiers resolve only to index.* and multi-hop missingRelativeModules follows 2-hop constants & barrels
    expect(resolveRelativeCandidates("src/routes/v1/users.ts", "..")).toEqual([
      "src/routes/index.ts",
      "src/routes/index.tsx",
      "src/routes/index.mts",
      "src/routes/index.cts",
      "src/routes/index.js",
      "src/routes/index.jsx",
      "src/routes/index.mjs",
      "src/routes/index.cjs",
    ]);
    const multiHopMissing = missingRelativeModules([
      parseNode(
        file(
          "app.ts",
          `import Fastify from "fastify";
import { API } from "./config";
import { items } from "./plugins";
const app = Fastify();
app.register(items, { prefix: API });
app.register(require("./req_barrel"), { prefix: "/req" });
`,
        ),
      ),
      parseNode(file("config.ts", `import { BASE } from "./base";\nexport const API = BASE + "/v1";\n`)),
      parseNode(file("plugins/index.ts", `export * from "./v1";\n`)),
      parseNode(file("plugins/v1.ts", `export { items } from "./items";\n`)),
      parseNode(file("req_barrel/index.js", `const { r } = require("./inner");\nmodule.exports = r;\n`)),
    ]).map((m) => m.specifier);
    expect(multiHopMissing).toEqual(expect.arrayContaining(["./base", "./items", "./inner"]));
  });

  it("handles atomic TSX rollback, const/call-signature generics, JSX backslashes, deferred shadowing, scoped Fastify opts and helper calls on derived apps", () => {
    // Atomic JSX rollback + TS 5 `<const T>` + interface call signatures + closing tag mismatch + literal `\` in JSX attr
    const tsxEdge = summary([
      file(
        "edge.tsx",
        `import { Hono } from "hono";
const pick = <const T extends object>(x: T): T => x;
interface Api { <T>(u: string): T; }
const s = \`open {\`;
const app = new Hono()
  .get("/files/{/:id}/raw", getFile)
  .get("/raw", (c) => c.text("</div>"))
  .get("/input", (c) => c.html(<Input pattern="\\" />))
  .post("/after", handleAfter);
`,
      ),
    ]);
    expect(tsxEdge).toEqual([
      "Hono GET /files/{id}/raw (edge.getFile @ edge.tsx:5)",
      "Hono GET /raw (edge @ edge.tsx:6)",
      "Hono GET /input (edge @ edge.tsx:7)",
      "Hono POST /after (edge.handleAfter @ edge.tsx:8)",
    ]);

    // Deferred shadowing in nested inline Fastify plugin inside untyped plugin + deferred local chain assignment inside helper
    const deferredShadow = summary([
      file(
        "deferred.ts",
        `import Fastify from "fastify";
import { Hono } from "hono";
const fastify = Fastify();
const plugin = async (inner) => {
  inner.register(async (fastify) => {
    fastify.get("/items", listItems);
  }, { prefix: "/v2" });
  inner.register(async (fastify) => {
    fastify.get("/secret", getSecret);
  }, { prefix: getPrefix() });
};
fastify.register(plugin, { prefix: "/v1" });

const app = new Hono();
const sub = app.basePath("/v1");
function mount(base) {
  const app = base.basePath("/v2");
  app.get("/ping", ping);
}
mount(sub);
`,
      ),
    ]);
    expect(deferredShadow).toEqual([
      "Fastify GET /v1/v2/items (deferred.listItems @ deferred.ts:5)",
      "Hono GET /v1/v2/ping (deferred.ping @ deferred.ts:17)",
    ]);

    // Function-scoped Fastify plugin options (`opts` & `dynOpts`) + semicolon-free uninitialized `let` before non-keyword assignment
    const scopedOptsAndSemi = summary([
      file(
        "scoped_opts.ts",
        `import Fastify from "fastify"
import express, { Router } from "express"
async function buildServer() {
  const app = Fastify()
  const opts = { prefix: "/api/v1" }
  const dynOpts = { prefix: getPrefix() }
  app.register(async (f) => { f.get("/items", listItems) }, opts)
  app.register(async (f) => { f.get("/secret", getSecret) }, dynOpts)
  return app
}
let currentUser: User
other = "/stolen"
const e = express()
const r = Router()
r.get("/ok", okH)
e.use(currentUser, r)
`,
      ),
    ]);
    expect(scopedOptsAndSemi).toEqual([
      "Fastify GET /api/v1/items (scoped_opts.listItems @ scoped_opts.ts:6)",
      "Express GET /ok (scoped_opts.okH @ scoped_opts.ts:14)",
    ]);

    // `missingRelativeModules` follows helper call whose argument is a chain-assigned derived app
    const derivedMissing = missingRelativeModules([
      parseNode(
        file(
          "derived.ts",
          `import { Hono } from "hono";
import { mountUsers } from "./users";
const api = new Hono().basePath("/api");
mountUsers(api);
`,
        ),
      ),
    ]).map((m) => m.specifier);
    expect(derivedMissing).toEqual(["./users"]);
  });
});
