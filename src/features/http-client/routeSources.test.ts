import { afterEach, expect, it, vi } from "vitest";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { searchEndpoints } from "@/workbench/contributions";
import { endpointRow } from "./endpointsWindow/model";
import { registerRouteProviders } from "./routeProviders";

const GO = 'package main\nimport "net/http"\nfunc main() { http.HandleFunc("GET /go", list) }\n';
/** Sources of each language that declare one route. */
const SOURCES = {
  springRouteSources: [
    ["Api.java", '@RestController class Api { @GetMapping("/spring") String list() {} }'],
    ["Orders.java", 'import jakarta.ws.rs.*;\n@Path("/orders") class Orders { @GET String list() {} }'],
  ],
  pythonRouteSources: [["main.py", 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/items")\ndef f(): ...']],
  phpRouteSources: [["routes/web.php", "<?php\nRoute::get('/blog', [BlogController::class, 'index']);"]],
  aspnetRouteSources: [["Program.cs", 'var app = builder.Build();\napp.MapGet("/health", () => 1);']],
  nodeRouteSources: [["src/app.ts", 'import express from "express";\nconst app = express();\napp.get("/node", list);']],
  goRouteSources: [["main.go", GO]],
} as const;

afterEach(() => {
  vi.restoreAllMocks();
  useProject.setState({ project: null });
});

it("lists the routes of modules outside the project folder under their own name (#15808)", async () => {
  for (const [command, files] of Object.entries(SOURCES))
    vi.spyOn(commands, command as keyof typeof SOURCES).mockResolvedValue({
      status: "ok",
      data: files.flatMap(([name, text]) => [
        { path: `/elsewhere/shop/${name}`, root: "/elsewhere/shop", text },
        // Starts with the module's path, but lies outside it.
        { path: `/elsewhere/shopping/${name}`, text },
      ]),
    });
  vi.spyOn(commands, "fsReadTexts").mockImplementation(async (paths) => ({
    status: "ok",
    data: paths.map(() => null),
  }));
  const project = { root: "/p", name: "p", trusted: true, settings: {}, isGit: false };
  useProject.setState({ project });
  const dispose = registerRouteProviders();
  try {
    const found = await searchEndpoints("/p");
    expect(found.map((e) => e.url).sort()).toEqual([
      "/blog",
      "/go",
      "/health",
      "/items",
      "/node",
      "/orders",
      "/spring",
    ]);
    expect(new Set(found.map((e, i) => endpointRow(e, i, project).module))).toEqual(new Set(["shop"]));
  } finally {
    dispose();
  }
});
