import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import * as actions from "@/platform/actions";
import { commands, type FileEntry, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import * as ui from "@/ui";
import * as store from "./store";
import { terraformConfigs, terraformEntries, terraformGutter } from "./terraformGutter";

const line = (text: string) => terraformEntries(text).map((e) => e.line);

describe("the first block of a Terraform file", () => {
  it.each([
    ["a block with labels", 'resource "aws_s3_bucket" "logs" {\n}\n\nresource "a" "b" {}\n', 0],
    ["a block without labels", "terraform {\n}\n", 0],
    ["a one-line block without spaces", 'variable"region"{}', 0],
    ["an unquoted label", "variable region {}", 0],
    ["an escaped quote in a label", 'variable "a\\"b" {}', 0],
    ["after comments", '# one\n// two {\n/* three\nlocals {\n*/\n\nprovider "aws" {}\n', 6],
    ["after a comment on its line", "/* note */ locals {\n}", 0],
    ["CRLF and a byte order mark", "\uFEFF# one\r\n\r\nlocals {\r\n}\r\n", 2],
  ])("%s", (_name, text, expected) => expect(line(text)).toEqual([expected]));

  it.each([
    ["an empty file", ""],
    ["a commented-out file", '# provider "aws" {\n# }\n/* locals {\n} */'],
    ["an unclosed comment", "/* locals {\n}"],
    ["an attribute", "region = {\n}"],
    ["an unfinished block", 'resource "aws_s3_bucket\nlocals {\n}'],
  ])("none in %s", (_name, text) => expect(line(text)).toEqual([]));
});

const saved = (id: string, command: string, args: string[], cwd: string | null) =>
  ({ id, name: id, kind: "shell", command, args, cwd, env: {} }) as unknown as RunConfig;

describe("the configurations of a module", () => {
  it("are temporary ones that run in its folder", () => {
    const { standard, others } = terraformConfigs([], [], "/p", "/p/envs/prod", "terraform");
    expect(standard.map((c) => c.name)).toEqual([
      "envs/prod: terraform init",
      "envs/prod: terraform validate",
      "envs/prod: terraform plan",
      "envs/prod: terraform apply",
      "envs/prod: terraform destroy",
    ]);
    expect(standard[3]).toMatchObject({
      kind: "shell",
      command: "terraform",
      args: ["apply"],
      cwd: "envs/prod",
      emulateTerminal: true,
    });
    expect(others).toEqual([]);
    expect(terraformConfigs([], [], "/p", "/p", "tofu").standard[2]).toMatchObject({
      name: "tofu plan",
      command: "tofu",
      args: ["plan"],
      cwd: null,
    });
  });

  it("give way to the user's own, and leave other folders' alone", () => {
    const plan = saved("plan", "/opt/bin/terraform", ["plan"], "/p/envs/prod");
    const vars = saved("vars", "terraform.exe", ["plan", "-var-file=eu.tfvars"], "envs/prod");
    const configs = [
      saved("root", "terraform", ["plan"], null),
      saved("staging", "terraform", ["apply"], "envs/staging"),
      saved("docs", "terraform-docs", ["init"], "envs/prod"),
      vars,
      plan,
    ];
    const { standard, others } = terraformConfigs(configs, [], "/p", "/p/envs/prod", "terraform");
    expect(standard[2]).toBe(plan);
    expect(standard[3]!.id).toBe("context:terraform:envs/prod:apply");
    expect(others).toEqual([vars]);
  });

  it.each([
    ["other arguments", ["apply", "-auto-approve"], null],
    ["another folder", ["plan"], "envs/staging"],
  ])("don't run one that was edited to use %s", (_name, args, cwd) => {
    const edited = saved("context:terraform::plan", "terraform", args, cwd);
    const { standard, others } = terraformConfigs([edited], [], "/p", "/p", "terraform");
    // A new id: a temporary configuration gives way to an existing one with its id.
    expect(standard[2]).toMatchObject({ id: "context:terraform::plan:2", args: ["plan"], cwd: null });
    expect(others).toEqual(cwd ? [] : [edited]);
  });

  it("prefer a saved one to one left from an earlier run", () => {
    const earlier = saved("context:terraform::apply", "terraform", ["apply"], null);
    const own = saved("own", "terraform", ["apply"], null);
    const { standard, others } = terraformConfigs([earlier, own], [earlier.id], "/p", "/p", "terraform");
    expect(standard[3]).toBe(own);
    expect(others).toEqual([earlier]);
    expect(terraformConfigs([earlier], [earlier.id], "/p", "/p", "terraform").standard[3]).toBe(earlier);
  });

  it.each(["envs/prod/", "./envs/prod", "$PROJECT_DIR$/envs/prod", "envs/dev/../prod"])(
    "match the folder %s",
    (cwd) => {
      const plan = saved("plan", "terraform", ["plan"], cwd);
      expect(terraformConfigs([plan], [], "/p", "/p/envs/prod", "terraform").standard[2]).toBe(plan);
      expect(terraformConfigs([plan], [], "/p", "/p", "terraform").standard[2]).not.toBe(plan);
    },
  );

  it("match the folder of -chdir", () => {
    const plan = saved("plan", "terraform", ["-chdir=envs/prod", "plan"], null);
    expect(terraformConfigs([plan], [], "/p", "/p/envs/prod", "terraform").standard[2]).toBe(plan);
    const root = terraformConfigs([plan], [], "/p", "/p", "terraform");
    expect(root.standard).not.toContain(plan);
    expect(root.others).toEqual([]);
  });

  it("include ones with the whole line as their command", () => {
    const plan = saved("plan", "terraform plan", [], ".");
    const vars = saved("vars", "'C:\\Program Files\\terraform.exe' plan -var-file=eu.tfvars", [], null);
    const { standard, others } = terraformConfigs([vars, plan], [], "/p", "/p", "terraform");
    expect(standard[2]).toBe(plan);
    expect(others).toEqual([vars]);
  });

  it("don't run a terraform configuration for an OpenTofu module", () => {
    const apply = saved("apply", "terraform", ["apply"], null);
    const { standard, others } = terraformConfigs([apply], [], "/p", "/p", "tofu");
    expect(standard[3]).toMatchObject({ command: "tofu", args: ["apply"] });
    expect(others).toEqual([apply]);
  });
});

describe("the menu", () => {
  const LOCK = (tool: string) => `# This file is maintained automatically by "${tool} init".\n`;
  let view: EditorView | undefined;

  beforeEach(() => {
    useProject.setState({ project: { root: "/p", trusted: true } as never });
    vi.spyOn(store, "loadConfigs").mockResolvedValue();
  });
  afterEach(() => {
    view?.destroy();
    vi.restoreAllMocks();
    useProject.setState({ project: null });
    store.useRun.setState({ configs: [], temporary: [] });
  });

  async function open(files: string[], lock = "", file = "main.tf") {
    vi.spyOn(commands, "fsReadDir").mockResolvedValue({
      status: "ok",
      data: files.map((name) => ({ name, path: `/p/${name}` }) as FileEntry),
    });
    vi.spyOn(commands, "fsReadText").mockResolvedValue({ status: "ok", data: lock });
    const show = vi.spyOn(ui, "showContextMenu").mockImplementation(() => {});
    view = new EditorView({
      doc: "# main\nlocals {\n}\n",
      parent: document.body,
      extensions: [
        iconAreaExtension,
        terraformGutter({ doc: 1, path: `/p/${file}`, language: "terraform", uiMode: null, readOnly: false }),
      ],
    });
    const marker = () => view!.dom.querySelector<HTMLButtonElement>('button[aria-label="Run Terraform"]');
    await vi.waitFor(() => expect(marker()).not.toBeNull());
    marker()!.click();
    await vi.waitFor(() => expect(show).toHaveBeenCalled());
    return show.mock.calls[0]![1] as { kind?: string; label?: string; run?: () => void }[];
  }
  const labels = (items: { label?: string }[]) => items.map((i) => i.label);

  it("offers the five commands once the folder is initialized", async () => {
    const items = await open(["main.tf", ".terraform", ".terraform.lock.hcl"], LOCK("terraform"));
    expect(labels(items)).toEqual([
      "Run 'terraform init'",
      "Run 'terraform validate'",
      "Run 'terraform plan'",
      "Run 'terraform apply'",
      "Run 'terraform destroy'",
    ]);
  });

  it("says when it isn't, and lists the folder's other configurations last", async () => {
    store.useRun.setState({ configs: [saved("plan eu", "terraform", ["plan", "-var-file=eu.tfvars"], null)] });
    const items = await open(["main.tf"]);
    expect(items[0]).toEqual({ kind: "header", label: "Not initialized yet: 'terraform init' may be needed" });
    expect(items.at(-2)).toEqual({ kind: "separator" });
    expect(items.at(-1)!.label).toBe("Run 'plan eu'");
  });

  it.each([
    ["a .tofu file", ["main.tf", "extra.tofu", ".terraform"], ""],
    ["a .tofu.json file", ["main.tf", "override.tofu.json", ".terraform"], ""],
    ["a lock file written by tofu init", ["main.tf", ".terraform", ".terraform.lock.hcl"], LOCK("tofu")],
  ])("uses tofu with %s", async (_name, files, lock) => {
    expect(labels(await open(files, lock))[2]).toBe("Run 'tofu plan'");
  });

  it("uses the project's tool while the folder doesn't tell", async () => {
    // A `terraform init` tried from the gutter doesn't count.
    const tried = saved("context:terraform::init", "terraform", ["init"], null);
    store.useRun.setState({ configs: [saved("other", "tofu", ["plan"], "envs/dev"), tried], temporary: [tried.id] });
    expect(labels(await open(["main.tf"]))[1]).toBe("Run 'tofu init'");
  });

  it("keeps terraform where terraform init wrote the lock file", async () => {
    store.useRun.setState({ configs: [saved("other", "tofu", ["plan"], "envs/dev")] });
    const items = await open(["main.tf", ".terraform", ".terraform.lock.hcl"], LOCK("terraform"));
    expect(labels(items)[2]).toBe("Run 'terraform plan'");
  });

  it("shows the command line of an edited configuration that kept its name", async () => {
    const edited = {
      ...saved("context:terraform::apply", "terraform", ["apply", "-auto-approve"], null),
      name: "terraform apply",
    };
    store.useRun.setState({ configs: [edited] });
    const items = await open(["main.tf", ".terraform"]);
    expect(items[3]!.label).toBe("Run 'terraform apply'");
    expect(items.at(-1)!.label).toBe("Run 'terraform apply -auto-approve'");
  });

  it("runs a saved configuration by id and anything else as a temporary one", async () => {
    const run = vi.spyOn(actions, "executeAction").mockResolvedValue(undefined as never);
    const plan = saved("my-plan", "terraform", ["plan"], null);
    const apply = saved("context:terraform::apply", "terraform", ["apply"], null);
    store.useRun.setState({ configs: [plan, apply], temporary: [apply.id] });
    const items = await open(["main.tf", ".terraform"]);
    items[2]!.run!();
    expect(run).toHaveBeenLastCalledWith("run.runConfig", "my-plan");
    items[3]!.run!();
    expect(run).toHaveBeenLastCalledWith("run.runConfig", { config: apply, temporary: true });
    items[4]!.run!();
    expect(run).toHaveBeenLastCalledWith("run.runConfig", {
      config: expect.objectContaining({ command: "terraform", args: ["destroy"] }),
      temporary: true,
    });
  });
});
