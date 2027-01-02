/**
 * Pure logic for AI inline prompting: the prompt sent to a model, the code
 * taken out of its reply, and which model answers. Kept free of the editor so
 * it can be tested on its own.
 */
import type { AiCatalog, AiModel, AiProtocol } from "@/bindings";

/** The `AiCatalog.bindings` key for the model used by inline prompting. */
export const INLINE_PROMPT_CONSUMER = "inlinePrompt";

/** Characters of surrounding code sent on each side of the caret or selection. */
export const CONTEXT_BUDGET = 4_000;

/** The context a prompt is built from: the file, the code around the caret, and the selection. */
export interface InlinePromptContext {
  /** File name as shown to the model. */
  fileName: string;
  /** Backend language id, e.g. `rust`. */
  language: string;
  /** Code before the caret or selection, nearest the caret at its end. */
  before: string;
  /** Code after the caret or selection, nearest the caret at its start. */
  after: string;
  /** The selected text to rewrite, or `null` to insert at the caret. */
  selection: string | null;
}

/**
 * `doc` cut at `[from, to)`, keeping at most `budget` characters on each side
 * and cutting on line boundaries so the model sees whole lines. The end of
 * `before` and the start of `after` stay nearest the range.
 */
export function contextWindow(
  doc: string,
  from: number,
  to: number,
  budget = CONTEXT_BUDGET,
): { before: string; after: string } {
  const before = tailAtLineBoundary(doc.slice(0, from), budget);
  const after = headAtLineBoundary(doc.slice(to), budget);
  return { before, after };
}

function tailAtLineBoundary(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const cut = text.slice(text.length - budget);
  const nl = cut.indexOf("\n");
  return nl === -1 ? cut : cut.slice(nl + 1);
}

function headAtLineBoundary(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const cut = text.slice(0, budget);
  const nl = cut.lastIndexOf("\n");
  return nl === -1 ? cut : cut.slice(0, nl + 1);
}

function contextBlock(ctx: InlinePromptContext): string {
  // The marker keeps a mid-line caret readable: `before` and `after` are the
  // two halves of the line the caret sits on.
  return `${ctx.before}<<< caret >>>${ctx.after ? `\n${ctx.after}` : ""}`.trim();
}

/** The request for the model: code only, matched to the surrounding code. */
export function buildInlinePrompt(prompt: string, ctx: InlinePromptContext): string {
  const lines = [`You are editing a ${ctx.language} file: ${ctx.fileName}.`, ""];
  if (ctx.selection !== null) {
    lines.push(
      "Rewrite the selected code according to the prompt below.",
      "Reply with only the replacement code: no markdown fence, no explanation, no surrounding code.",
      "Match the indentation and style of the surrounding code.",
      "",
      "<selection>",
      ctx.selection,
      "</selection>",
    );
  } else {
    lines.push(
      "Write code to insert at the caret, according to the prompt below.",
      "Reply with only the code to insert: no markdown fence, no explanation, no surrounding code.",
      "Match the indentation and style of the surrounding code.",
      "",
      "<context>",
      contextBlock(ctx),
      "</context>",
    );
  }
  if (ctx.selection !== null && (ctx.before || ctx.after)) {
    lines.push(
      "",
      "Surrounding code, for context:",
      "",
      "<context>",
      contextBlock({ ...ctx, selection: null }),
      "</context>",
    );
  }
  lines.push("", "Prompt:", prompt.trim());
  return lines.join("\n");
}

/**
 * The code in a model's reply: a whole reply wrapped in one fence is unwrapped,
 * a stray leading fence is dropped, and anything else is taken as-is. Empty
 * when the reply holds no code. Only edge newlines are stripped, so the first
 * line keeps the indentation the model chose for the insertion point.
 */
export function extractGeneratedCode(reply: string): string {
  const text = reply.replace(/\r\n?/g, "\n");
  if (!text.trim()) return "";
  const fenced = /^```[^\n]*\n([\s\S]*?)\n?```\s*$/.exec(text.trim());
  if (fenced) return stripEdgeNewlines(fenced[1]!);
  const stray = /^```[^\n]*\n([\s\S]*)$/.exec(text.trim());
  if (stray) return stripEdgeNewlines(stray[1]!.replace(/\n?```\s*$/, ""));
  return stripEdgeNewlines(text);
}

function stripEdgeNewlines(text: string): string {
  return text.replace(/^\n+/, "").replace(/[ \t\n]+$/, "");
}

/** The model answering an inline prompt: the configured binding, else the first enabled model. */
export function resolveInlinePromptModel(
  catalog: AiCatalog,
): { serviceId: string; modelId: string; protocol: AiProtocol } | null {
  const bound = catalog.bindings[INLINE_PROMPT_CONSUMER];
  if (bound) {
    const service = catalog.services.find((s) => s.id === bound.serviceId);
    const model = service?.models.find((m) => m.enabled && m.id === bound.model && m.protocol === bound.protocol);
    if (service && model) return { serviceId: service.id, modelId: model.id, protocol: model.protocol };
  }
  for (const service of catalog.services) {
    const model = service.models.find((m: AiModel) => m.enabled);
    if (model) return { serviceId: service.id, modelId: model.id, protocol: model.protocol };
  }
  return null;
}
