/** IDEA's Convert to PNG: draws `logo.svg` as `logo.svg.png` next to it. */
import { toBase64 } from "@/platform/base64";
import { commandSession } from "@/platform/hostCommands";
import { notifyFileOperation } from "@/platform/fileOps";
import { tx } from "@/platform/i18n";
import { call, commands, isErrorKind } from "@/platform/ipc";
import { basename } from "@/platform/project";
import { svgAtViewport, svgIntrinsicSize } from "@/ui/svgSize";
import { notifications } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { imagePng } from "../imagePixels";

async function svgPng(source: string): Promise<string> {
  const doc = new DOMParser().parseFromString(source, "image/svg+xml");
  const svg = doc.documentElement as unknown as SVGSVGElement;
  const invalid = () => new Error(tx("The SVG source is not valid."));
  if (svg.localName !== "svg" || !svg.style || doc.querySelector("parsererror")) throw invalid();
  const img = new Image();
  // As an image the SVG runs no scripts and loads nothing from elsewhere.
  img.src = svgAtViewport(svg, svgIntrinsicSize(svg));
  await img.decode().catch(() => {
    throw invalid();
  });
  const png = await imagePng(img);
  return toBase64(new Uint8Array(await png.arrayBuffer()));
}

export async function convertSvgToPng(path: string): Promise<void> {
  const target = `${path}.png`;
  const name = basename(target);
  const session = commandSession();
  try {
    // An open file is converted as typed, like its preview.
    const png = await svgPng(await call(commands.fsReadText(path)));
    const existing = await call(commands.fsEntryKind(target)).catch((e: unknown) => {
      if (isErrorKind(e, "notFound")) return null;
      throw e;
    });
    if (existing === "dir") throw new Error(tx`${target} is a directory`);
    if (
      existing &&
      !(await confirm({
        title: "Convert to PNG",
        message: tx`File '${name}' already exists. Do you want to overwrite it?`,
        ok: "Overwrite",
      }))
    )
      return;
    if (commandSession() !== session) throw new Error(tx("Server disconnected"));
    if (existing) await call(commands.fsReplaceFileBytes(target, png));
    else {
      await call(commands.fsCreateFileBytes(target, png));
      notifyFileOperation({ kind: "created", paths: [target] });
    }
    notifications().notify({ level: "info", title: tx`Converted to ${name}` });
  } catch (error) {
    notifications().notify({
      level: "error",
      title: tx`Cannot convert ${basename(path)} to PNG`,
      body: error instanceof Error ? error.message : String(error),
    });
  }
}
