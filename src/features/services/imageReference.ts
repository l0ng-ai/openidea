/** Pull Docker image (⌥↵ on an image name in a Dockerfile or a Compose file), as in IDEA. */
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { intentionProviders, type EditorDocContext } from "@/editor/api";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { COMPOSE_SCAN_LIMIT, dockerfileInstructions, isComposeFile, isDockerfile, isYamlFile } from "./compose";

export interface ImageReference {
  reference: string;
  platform: string | null;
  /** False when the file does not settle the name or the platform: they are a suggestion to confirm. */
  resolved: boolean;
}

/** A variable's value; undefined when it is not set, null when that is not known. */
type Lookup = (name: string) => string | null | undefined;

const VARIABLE = /\$(?:(\w+)|\{(\w+)(?:(:?[-+])([^{}$]*))?\})/g;

/** `text` with its variables replaced; those without a known value stay as written. */
function expand(text: string, lookup: Lookup): string {
  return text.replace(VARIABLE, (raw, plain?: string, braced?: string, operator?: string, word = "") => {
    const value = lookup(plain ?? braced!);
    if (value === null) return raw;
    const set = operator?.startsWith(":") ? !!value : value !== undefined;
    if (operator?.endsWith("+")) return set ? word : "";
    return set ? value! : operator ? word : raw;
  });
}

/** Set by the builder, to the platform of the daemon unless the build asks for another one. */
const PLATFORM_ARG = /^(?:BUILD|TARGET)(?:PLATFORM|OS|OSVERSION|ARCH|VARIANT)$/;

const unquote = (text: string) => text.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single);

/** Whether `name` is one of `stages`, or can become one (`build-$TARGETARCH`) once its variables are known. */
function namesStage(name: string, stages: readonly string[]): boolean {
  const parts = name.split(/\$(?:\w+|\{[^}]*\})/).map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
  if (!parts[0]) return false;
  const pattern = new RegExp(`^${parts.join(".*")}$`, "i");
  return stages.some((stage) => pattern.test(stage));
}

const FROM = /^\s*FROM\s+((?:--\S+\s+)*)((?!--)\S+)(?:\s+AS\s+(\S+))?/i;

/** The values of the `ARG`s before the first stage: the only ones `FROM` can use. */
function globalArgs(instructions: readonly string[]): Lookup {
  const args = new Map<string, string | null | undefined>();
  const lookup: Lookup = (name) => (PLATFORM_ARG.test(name) ? null : args.get(name));
  for (const instruction of instructions) {
    if (FROM.test(instruction)) break;
    const declared = /^\s*ARG\s+(.*)$/i.exec(instruction)?.[1] ?? "";
    for (const [, name, value] of declared.matchAll(/(\w+)(?:=((?:"[^"]*"|'[^']*'|[^\s"'])*))?(?:\s+|$)/g)) {
      const expanded = value === undefined ? undefined : expand(unquote(value), lookup);
      args.set(name!, expanded?.includes("$") ? null : expanded);
    }
  }
  return lookup;
}

function dockerfileImageAt(doc: Text, pos: number): ImageReference | null {
  const line = doc.lineAt(pos);
  if (/^\s*#/.test(line.text)) return null;
  const column = pos - line.from;
  const start = column - /\S*$/.exec(line.text.slice(0, column))![0].length;
  const word = /^\S*/.exec(line.text.slice(start))![0];
  const instructions = dockerfileInstructions(doc.toString())
    .filter((instruction) => instruction.line < line.number)
    .map((instruction) => instruction.text);
  const current = instructions.pop();
  if (!word || current === undefined) return null;
  const stages = instructions.flatMap((instruction) => FROM.exec(instruction)?.[3] ?? []);

  if (/^\s*(?:ONBUILD\s+)?COPY\s/i.test(current)) {
    const reference = unquote(/^--from=(.+)$/.exec(word)?.[1] ?? "");
    // Docker expands no variables here; a number is the index of a stage.
    if (column < start + "--from=".length || /^(?:|scratch|\d+|.*\$.*)$/.test(reference)) return null;
    return namesStage(reference, stages) ? null : { reference, platform: null, resolved: true };
  }

  const from = FROM.exec(current);
  if (from?.[2] !== word || /\sAS\s+$/i.test(line.text.slice(0, start))) return null;
  const lookup = globalArgs(instructions);
  const reference = expand(unquote(word), lookup);
  if (!reference || reference === "scratch" || namesStage(reference, stages)) return null;
  const platform = expand(unquote(/--platform=(\S+)/i.exec(from[1]!)?.[1] ?? ""), lookup);
  // The builder's own platform is the one the daemon pulls anyway.
  const usual = /^\$(?:(?:BUILD|TARGET)PLATFORM\b|\{(?:BUILD|TARGET)PLATFORM\b[^{}]*\})$/.test(platform);
  return {
    reference,
    platform: knownPlatform(platform),
    resolved: !reference.includes("$") && (usual || !platform.includes("$")),
  };
}

const knownPlatform = (platform: string) => (platform && !platform.includes("$") ? platform : null);

const SCALARS = new Set(["Literal", "QuotedLiteral"]);

function scalarOf(pair: SyntaxNode, part: "Key" | "value"): SyntaxNode | null {
  let node = part === "Key" ? (pair.getChild("Key")?.firstChild ?? null) : pair.lastChild;
  while (node && (node.name === "Anchored" || node.name === "Tagged")) node = node.lastChild;
  return node && SCALARS.has(node.name) ? node : null;
}

const scalarText = (doc: Text, node: SyntaxNode | null) => {
  const text = node ? doc.sliceString(node.from, node.to) : "";
  return node?.name === "QuotedLiteral" ? text.slice(1, -1) : text;
};

/** The variables of a Compose file come from the environment and `.env`, which can override a default. */
const composeLookup: Lookup = () => undefined;

function composeImageAt(state: EditorState, pos: number): ImageReference | null {
  const { doc } = state;
  const tree = syntaxTree(state);
  for (const side of [-1, 1] as const) {
    const scalar = tree.resolveInner(pos, side);
    if (!SCALARS.has(scalar.name)) continue;
    const path: SyntaxNode[] = [];
    let node: SyntaxNode | null = scalar;
    for (; node && !/Sequence$/.test(node.name); node = node.parent) if (node.name === "Pair") path.unshift(node);
    if (node || path.length !== 3) continue;
    const [services, , image] = path as [SyntaxNode, SyntaxNode, SyntaxNode];
    const key = (pair: SyntaxNode) => scalarText(doc, scalarOf(pair, "Key"));
    if (key(services) !== "services" || key(image) !== "image") continue;
    const value = scalarOf(image, "value");
    if (value?.from !== scalar.from) continue;
    const written = scalarText(doc, value);
    const reference = expand(written, composeLookup);
    if (!reference || /\s/.test(reference)) continue;
    // A merged mapping (`<<`) can hold the platform; an alias is not followed.
    const siblings = image.parent!.getChildren("Pair");
    const source = siblings.find((pair) => key(pair) === "platform") ?? siblings.find((pair) => key(pair) === "<<");
    const platformValue = source && key(source) === "platform" ? scalarOf(source, "value") : null;
    const platform = scalarText(doc, platformValue);
    return {
      reference,
      platform: knownPlatform(expand(platform, composeLookup)),
      resolved: !`${written}${platform}`.includes("$") && (!source || !!platformValue),
    };
  }
  return null;
}

/** The image named at `pos`; null on anything else, an earlier stage of the Dockerfile included. */
export function imageAt(state: EditorState, path: string, pos: number): ImageReference | null {
  if (isDockerfile(path)) return dockerfileImageAt(state.doc, pos);
  const image = composeImageAt(state, pos);
  return image && isComposeFile(path, state.doc.sliceString(0, COMPOSE_SCAN_LIMIT)) ? image : null;
}

export function pullImageIntention(ctx: EditorDocContext): Extension {
  if (!isDockerfile(ctx.path) && !isYamlFile(ctx.path)) return [];
  return intentionProviders.of((view) => {
    if (!useProject.getState().project) return [];
    const image = imageAt(view.state, ctx.path, view.state.selection.main.head);
    if (!image) return [];
    return [
      {
        id: "docker.pullImage",
        label: tx("Pull Docker image"),
        icon: "docker-pull",
        run: () => void executeAction("docker.pullImage", image),
      },
    ];
  });
}
