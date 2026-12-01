/**
 * Names in views, pages and controllers that Go to Declaration follows to the file they name:
 * views, partials and layouts (`<partial name="_Nav" />`, `Html.PartialAsync("_Nav")`,
 * `Layout = "_Layout"`, `return View("Edit")`), actions and controllers (`asp-action="Privacy"`
 * with its `asp-controller`, `Url.Action("Index", "Home")`, `RedirectToAction("Index")`,
 * `Html.ActionLink("Home", "Index", "Home")`) and pages (`asp-page="/Privacy"`,
 * `RedirectToPage("./Index")`). Only the string literals: identifiers are the language server's.
 */
import { aspNetFile, controllerTarget, findPage, findView, type AspNetFs, type AspNetTarget } from "./conventions";

export type AspNetReference = { from: number; to: number } & (
  | { kind: "view"; name: string }
  | { kind: "action"; action: string | null; controller: string | null; area?: string }
  | { kind: "page"; page: string; area?: string }
);

/** The quoted text holding `offset`: its value and where the value is. */
function literalAt(text: string, offset: number): { value: string; from: number; to: number } | null {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  const end = text.indexOf("\n", offset);
  const line = text.slice(start, end < 0 ? text.length : end);
  for (const m of line.matchAll(/"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'/g)) {
    const from = start + m.index + 1;
    const to = from + m[0].length - 2;
    if (offset >= from && offset <= to) return { value: m[1] ?? m[2]!, from, to };
  }
  // C# in an attribute value (`href="@Url.Action("Details")"`): the quotes nearest around it.
  const col = offset - start;
  const left = line.lastIndexOf('"', col - 1);
  const right = line.indexOf('"', col);
  const value = left >= 0 && right >= 0 ? line.slice(left + 1, right) : "";
  return /^[\w~./-]+$/.test(value) ? { value, from: start + left + 1, to: start + right } : null;
}

/** The start tag holding `pos`, as `{ name, attrs }`. */
function tagAround(text: string, pos: number): { name: string; attrs: Map<string, string> } | null {
  const open = text.lastIndexOf("<", pos);
  if (open < 0 || text.slice(open, pos).includes(">")) return null;
  const name = /^<([A-Za-z][\w:.-]*)/.exec(text.slice(open, open + 100))?.[1];
  const close = text.indexOf(">", pos);
  if (!name || close < 0) return null;
  const attrs = new Map<string, string>();
  for (const m of text.slice(open, close).matchAll(/([\w:@-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs.set(m[1]!.toLowerCase(), m[2] ?? m[3]!);
  }
  return { name: name.toLowerCase(), attrs };
}

/** The call whose argument list holds `pos`: the callee (`Html.PartialAsync`) and the argument's index. */
function callAround(text: string, pos: number): { callee: string; index: number; open: number } | null {
  let depth = 0,
    index = 0;
  for (let i = pos - 1; i >= 0 && pos - i < 2000; i--) {
    const c = text[i];
    if (c === '"') {
      const start = text.lastIndexOf('"', i - 1);
      if (start < 0) return null;
      i = start;
    } else if (c === ")" || c === "]" || c === "}") depth++;
    else if (c === "(" || c === "[" || c === "{") {
      if (depth-- > 0) continue;
      if (c !== "(") return null;
      const callee = /([A-Za-z_][\w.]*)\s*$/.exec(text.slice(Math.max(0, i - 200), i))?.[1];
      return callee ? { callee, index, open: i } : null;
    } else if (depth === 0 && c === ",") index++;
    else if (depth === 0 && (c === ";" || c === "@" || c === ">")) return null;
  }
  return null;
}

/**
 * The string arguments of the call opened at `open`, positional and named (`controllerName: "Home"`),
 * and the area its route values name (`new { area = "Admin" }`).
 */
function callArguments(
  text: string,
  open: number,
): { positional: (string | null)[]; named: Map<string, string>; area?: string } {
  const positional: (string | null)[] = [];
  const named = new Map<string, string>();
  let area: string | undefined;
  let depth = 0,
    start = open + 1;
  for (let i = open + 1; i < text.length && i - open < 2000; i++) {
    const c = text[i];
    if (c === '"') {
      const end = text.indexOf('"', i + 1);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if ((c === ")" || c === "]" || c === "}") && depth > 0) depth--;
    else if (depth === 0 && (c === "," || c === ")")) {
      const arg = text.slice(start, i).trim();
      area ??= /^new\b[^{]*\{[^}]*\barea\s*=\s*"([^"]*)"/.exec(arg)?.[1];
      const m = /^(?:(\w+)\s*:\s*)?"([^"]*)"$/.exec(arg);
      if (m?.[1]) named.set(m[1], m[2]!);
      else positional.push(m ? m[2]! : null);
      start = i + 1;
      if (c === ")") break;
    }
  }
  return { positional, named, area };
}

const VIEW_CALLS = /(?:^|\.)(?:View|PartialView|Partial|PartialAsync|RenderPartial|RenderPartialAsync)$/;
const ACTION_CALLS =
  /(?:^|\.)(?:RedirectToAction|RedirectToActionPermanent|Action|ActionLink|BeginForm|AcceptedAtAction|CreatedAtAction)$/;
const PAGE_CALLS = /(?:^|\.)(?:RedirectToPage|RedirectToPagePermanent|Page|PageLink)$/;

/** The reference at `offset` of a view, page or controller's `text`, if it is in one of the names above. */
export function aspNetReferenceAt(text: string, offset: number): AspNetReference | null {
  const literal = literalAt(text, offset);
  if (!literal || !literal.value || /[{}@]/.test(literal.value)) return null;
  const { value, from, to } = literal;
  const tag = tagAround(text, from);
  // An attribute's own value; C# in one (`href="@Url.Action("Index")"`) is a call below.
  const attr = tag && /([\w:@-]+)\s*=\s*["']$/.exec(text.slice(Math.max(0, from - 60), from))?.[1]?.toLowerCase();
  if (tag && attr) {
    const area = tag.attrs.get("asp-area");
    if (tag.name === "partial" && attr === "name") return { kind: "view", name: value, from, to };
    if (attr === "asp-action")
      return { kind: "action", action: value, controller: tag.attrs.get("asp-controller") ?? null, area, from, to };
    if (attr === "asp-controller") return { kind: "action", action: null, controller: value, area, from, to };
    if (attr === "asp-page") return { kind: "page", page: value, area, from, to };
    return null;
  }
  if (/\bLayout\s*=\s*"$/.test(text.slice(Math.max(0, from - 40), from)))
    return { kind: "view", name: value, from, to };
  const call = callAround(text, from - 1);
  if (!call) return null;
  if (VIEW_CALLS.test(call.callee)) return call.index === 0 ? { kind: "view", name: value, from, to } : null;
  if (PAGE_CALLS.test(call.callee)) {
    if (call.index !== 0) return null;
    return { kind: "page", page: value, area: callArguments(text, call.open).area, from, to };
  }
  if (!ACTION_CALLS.test(call.callee)) return null;
  // `Html.ActionLink(linkText, action, controller)`; the others start with the action.
  const first = /(?:^|\.)ActionLink$/.test(call.callee) ? 1 : 0;
  const args = callArguments(text, call.open);
  const area = args.area;
  const action = args.named.get("actionName") ?? args.named.get("action") ?? args.positional[first] ?? null;
  const controller =
    args.named.get("controllerName") ?? args.named.get("controller") ?? args.positional[first + 1] ?? null;
  if (value === controller && call.index === first + 1)
    return { kind: "action", action: null, controller, area, from, to };
  if (value === action) return { kind: "action", action, controller, area, from, to };
  return null;
}

/** Where `ref`, found in the file at `path`, leads. */
export async function resolveAspNetReference(
  path: string,
  ref: AspNetReference,
  fs: AspNetFs,
): Promise<AspNetTarget | null> {
  // A page model (`Index.cshtml.cs`) sees what its page sees.
  const file = aspNetFile(path.replace(/(\.cshtml)\.cs$/, "$1"));
  if (!file) return null;
  switch (ref.kind) {
    case "view": {
      const view = await findView(fs, file, ref.name);
      return view ? { path: view, group: "view" } : null;
    }
    case "page": {
      const page = await findPage(fs, file, ref.page, ref.area);
      return page ? { path: page, group: "page" } : null;
    }
    case "action": {
      const controller = ref.controller ?? (file.kind === "page" ? null : file.controller);
      if (!controller) return null;
      const area = ref.area !== undefined ? ref.area || null : file.area;
      return controllerTarget(fs, { root: file.root, area }, controller, ref.action);
    }
  }
}
