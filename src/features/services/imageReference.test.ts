import { languages } from "@codemirror/language-data";
import type { LanguageSupport } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({ pull: vi.fn(), settings: vi.fn(), snapshot: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: { dockerPull: backend.pull, dockerSettings: backend.settings, dockerSnapshot: backend.snapshot },
}));
import { contributedIntentions, type EditorDocContext } from "@/editor/api";
import { clearContext, setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { provideNotificationService, provideToolWindowService } from "@/workbench/contributions";
import { useComposeFiles } from "./compose";
import { imageAt, pullImageIntention } from "./imageReference";
import { activate } from "./index";
import * as docker from "./docker";
import * as ops from "./ops";
import { useServices } from "./store";

let yaml: LanguageSupport;
beforeAll(async () => {
  yaml = await languages.find((language) => language.name === "YAML")!.load();
});

/** The image at the `|` of `text`. */
function at(path: string, text: string) {
  const pos = text.replaceAll("\r\n", "\n").indexOf("|");
  const doc = text.replace("|", "");
  const state = EditorState.create({ doc, extensions: path.endsWith("ml") ? [yaml] : [] });
  return imageAt(state, path, pos);
}
const dockerfile = (text: string) => at("/p/Dockerfile", text);
const compose = (text: string) => at("/p/compose.yaml", text);
const image = (reference: string, platform: string | null = null) => ({ reference, platform, resolved: true });
const unsettled = (reference: string, platform: string | null = null) => ({ reference, platform, resolved: false });

describe("Dockerfile", () => {
  it.each([
    ["the start of the name", "FROM |nginx:1.27", image("nginx:1.27")],
    ["the end of the name", "FROM nginx:1.27|", image("nginx:1.27")],
    [
      "a registry with a port and a digest",
      "from r.example.com:5000/a/b:1@sha256:0a|b AS x",
      image("r.example.com:5000/a/b:1@sha256:0ab"),
    ],
    ["a continuation line", "FROM \\\r\n  # base\r\n  ngi|nx \\\r\n  AS web\r\n", image("nginx")],
    ["a platform", "FROM --platform=linux/amd64 ng|inx", image("nginx", "linux/amd64")],
    ["a quoted platform", 'FROM --platform="linux/amd64" "ng|inx"', image("nginx", "linux/amd64")],
    ["the platform of an ARG", "ARG P=linux/arm64\nFROM --platform=$P ng|inx", image("nginx", "linux/arm64")],
    ["a platform nothing sets", "ARG P\nFROM --platform=$P ng|inx", unsettled("nginx")],
    ["the builder's platform", "FROM --platform=$BUILDPLATFORM ng|inx", image("nginx")],
    ["a stage of the same name as the image", "FROM ng|inx AS nginx", image("nginx")],
    ["a stage named only later", "FROM ba|se\nFROM alpine AS base", image("base")],
    ["an image files are copied from", "FROM alpine\nCOPY --from=ngi|nx:1 /etc /etc", image("nginx:1")],
    ["a quoted image files are copied from", 'FROM alpine\nCOPY --from="ngi|nx" /etc /etc', image("nginx")],
  ])("finds the image at %s", (_, text, expected) => expect(dockerfile(text)).toEqual(expected));

  it.each([
    ["a default", 'ARG V="3.12" X\nARG TAG=$V-slim\nFROM python:${T|AG}', image("python:3.12-slim")],
    ["a fallback", "ARG V\nFROM python:${V:-3}|", image("python:3")],
    ["an alternative", "ARG V=1\nFROM python:3${V:+-slim}|", image("python:3-slim")],
    ["no value", "ARG V\nFROM python:$V|", unsettled("python:$V")],
    ["a default made of an unset one", "ARG A\nARG B=$A-x\nFROM python:${B:-3}|", unsettled("python:${B:-3}")],
    ["no value, after a stage", "ARG V\nFROM alpine AS build\nFROM $V|", unsettled("$V")],
    ["the target platform", "FROM app:${TARGETARCH}|", unsettled("app:${TARGETARCH}")],
    ["an argument of a stage", "FROM alpine\nARG V=1\nFROM python:$V|", unsettled("python:$V")],
  ])("reads an ARG with %s", (_, text, expected) => expect(dockerfile(text)).toEqual(expected));

  it.each([
    ["the keyword", "FR|OM nginx"],
    ["the platform", "FROM --platform=linux/|amd64 nginx"],
    ["a platform with no image yet", "FROM --platform=linux/amd|64"],
    ["the name of the stage", "FROM nginx AS ngi|nx"],
    ["an earlier stage", "FROM alpine AS Base\nFROM ba|se"],
    ["an earlier stage chosen by a variable", "FROM alpine AS b-arm64\nFROM b-${TARGETARCH}|"],
    ["an empty image", "FROM scr|atch"],
    ["a comment", "FROM nginx\n# ng|inx"],
    ["another instruction", "FROM nginx\nRUN ng|inx"],
    ["a heredoc", "FROM nginx\nRUN <<EOF\nFROM ngi|nx\nEOF"],
    ["a stage files are copied from", "FROM alpine AS build\nFROM alpine\nCOPY --from=bui|ld /a /a"],
    ["a quoted stage files are copied from", 'FROM alpine AS build\nFROM alpine\nCOPY --from="bui|ld" /a /a'],
    ["an empty image files are copied from", "FROM alpine\nCOPY --from=scr|atch /a /a"],
    ["the number of a stage", "FROM alpine\nFROM alpine\nCOPY --from=0| /a /a"],
    ["the option before the copied image", "FROM alpine\nCOPY --fr|om=nginx /a /a"],
    ["a blank line", "FROM nginx\n|\n"],
  ])("offers nothing at %s", (_, text) => expect(dockerfile(text)).toBeNull());
});

describe("Compose", () => {
  it.each([
    ["a plain name", "services:\n  db:\n    image: post|gres:16 # db\n", image("postgres:16")],
    ["a quoted name", 'services:\r\n  db:\r\n    image: "postgres:16|"\r\n', image("postgres:16")],
    ["an inline service", "services:\n  db: { image: post|gres }\n", image("postgres")],
    ["an anchor", "services:\n  db:\n    image: &pg post|gres\n", image("postgres")],
    [
      "a platform",
      "services:\n  db:\n    platform: linux/amd64\n    image: my|sql:8\n",
      image("mysql:8", "linux/amd64"),
    ],
    ["a default another value can replace", "services:\n  db:\n    image: pg:${V:-16}|\n", unsettled("pg:16")],
    ["an aliased platform", "services:\n  db:\n    image: pg|\n    platform: *p\n", unsettled("pg")],
    ["a merged mapping", "services:\n  db:\n    <<: *base\n    image: pg|\n", unsettled("pg")],
    [
      "a merged mapping and its own platform",
      "services:\n  db:\n    <<: *base\n    image: pg|\n    platform: linux/arm64\n",
      image("pg", "linux/arm64"),
    ],
    [
      "a platform another value can replace",
      "services:\n  db:\n    image: pg|\n    platform: ${P:-linux/amd64}\n",
      unsettled("pg", "linux/amd64"),
    ],
    ["a variable", "services:\n  db:\n    image: pg:$V|\n    platform: $P\n", unsettled("pg:$V")],
    ["a required variable", "services:\n  db:\n    image: pg:${V:?set V}|\n", null],
  ])("finds the image of %s", (_, text, expected) => expect(compose(text)).toEqual(expected));

  it.each([
    ["the key", "services:\n  db:\n    im|age: postgres\n"],
    ["an alias", "services:\n  db:\n    image: *p|g\n"],
    ["another key", "services:\n  db:\n    build: post|gres\n"],
    ["a service called image", "services:\n  image:\n    build: post|gres\n"],
    ["a label", "services:\n  db:\n    labels:\n      image: post|gres\n"],
    ["an item of a list", "services:\n  db:\n    - image: post|gres\n"],
    ["another section", "configs:\n  db:\n    image: post|gres\n"],
    ["a comment", "services:\n  db:\n    image: postgres # post|gres\n"],
  ])("offers nothing at %s", (_, text) => expect(compose(text)).toBeNull());

  it("follows the Compose file detection", () => {
    const text = "services:\n  db:\n    image: post|gres\n";
    expect(at("/p/stack.yml", text)).toEqual(image("postgres"));
    useComposeFiles.setState({ overrides: { "/p/stack.yml": "excluded" } });
    expect(at("/p/stack.yml", text)).toBeNull();
    useComposeFiles.setState({ overrides: {} });
    expect(at("/p/values.yaml", "image: post|gres\n")).toBeNull();
  });
});

describe("Pull Docker image", () => {
  const show = vi.fn();
  let deactivate: () => void;
  beforeEach(() => {
    const ok = (data: unknown) => ({ status: "ok", data });
    backend.pull.mockReset().mockResolvedValue(ok(null));
    backend.settings.mockResolvedValue(
      ok({ connections: [{ id: "box", name: "Box", endpoint: { kind: "default" } }] }),
    );
    backend.snapshot.mockResolvedValue(ok({ availability: { kind: "ready", context: null }, errors: [] }));
    useServices.setState({ conns: {}, task: null });
    useProject.setState({ project: { root: "/p" } as never });
    setContext("projectOpen", true);
    provideToolWindowService({ show } as never);
    deactivate = activate();
  });
  afterEach(() => {
    deactivate();
    clearContext("projectOpen");
    vi.restoreAllMocks();
    useProject.setState({ project: null });
  });

  function run(doc: string) {
    const view = new EditorView({
      doc,
      selection: { anchor: doc.length },
      extensions: pullImageIntention({ path: "/p/Dockerfile" } as EditorDocContext),
    });
    const [intention] = contributedIntentions(view);
    view.destroy();
    expect(intention?.label).toBe("Pull Docker image");
    void intention!.run();
  }

  it("pulls through the first connection before Services was ever opened", async () => {
    run("FROM --platform=linux/amd64 nginx:1.27");
    await vi.waitFor(() => expect(backend.pull).toHaveBeenCalledOnce());
    expect(backend.pull.mock.calls[0]!.slice(1, 4)).toEqual([{ kind: "default" }, "nginx:1.27", "linux/amd64"]);
    expect(show).toHaveBeenCalledWith("services", false);
  });

  it("is left out without a project", () => {
    useProject.setState({ project: null });
    const view = new EditorView({
      doc: "FROM nginx",
      selection: { anchor: 6 },
      extensions: pullImageIntention({ path: "/p/Dockerfile" } as EditorDocContext),
    });
    expect(contributedIntentions(view)).toEqual([]);
    view.destroy();
  });

  it("asks for the name when a variable is left in it", async () => {
    const prompt = vi.spyOn(ops, "pullPrompt").mockResolvedValue();
    run("ARG V\nFROM python:$V");
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledWith("box", "python:$V", null));
    expect(backend.pull).not.toHaveBeenCalled();
  });

  it("passes over a disconnected connection, and pulls nothing when all are", async () => {
    const connection = (id: string, name: string) => ({ id, name, endpoint: { kind: "context", name } });
    const connected = { snapshot: null, error: null, disconnected: false };
    useServices.setState({
      settings: { connections: [connection("a", "far"), connection("b", "near")], registries: [] } as never,
      conns: { a: { ...connected, disconnected: true } } as never,
    });
    run("FROM nginx");
    await vi.waitFor(() => expect(backend.pull).toHaveBeenCalledOnce());
    expect(backend.pull.mock.calls[0]![1]).toEqual({ kind: "context", name: "near" });

    await vi.waitFor(() => expect(useServices.getState().task).toBeNull());
    const notify = vi.fn();
    // The disconnected one is selected: another daemon must not get the image instead.
    vi.spyOn(docker, "selectedTarget").mockReturnValue({ conn: "a" } as never);
    provideNotificationService({ notify } as never);
    run("FROM nginx");
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    vi.mocked(docker.selectedTarget).mockReturnValue(null);
    notify.mockClear();
    useServices.setState((s) => ({ conns: { ...s.conns, b: { ...connected, disconnected: true } as never } }));
    run("FROM nginx");
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(backend.pull).toHaveBeenCalledOnce();
  });
});
