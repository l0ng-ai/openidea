/**
 * Gherkin (`.feature`): the legacy-mode highlighting (keywords in every Gherkin
 * language, tags, tables, doc strings, `<placeholders>`), here with the keywords it lacks in the
 * file's own language, Gherkin 6's `Rule:` and `Example:` and doc strings in backticks, plus
 * folding of each section, step argument and doc string by indentation, as Cucumber's outline does.
 */
import { LanguageSupport, StreamLanguage, foldService, type StreamParser } from "@codemirror/language";
import { gherkin } from "@codemirror/legacy-modes/mode/gherkin";
import type { EditorState } from "@codemirror/state";
import { GHERKIN_DIALECTS, type GherkinDialect } from "@/platform/gherkinDialects";

// `Rule` and the `Scenario` synonyms the legacy mode lacks, in every language of Cucumber's
// gherkin-languages.json (MIT License, Copyright (c) Cucumber Ltd, Gaspar Nagy, Björn
// Rasmusson, Peter Sergeant and contributors).
const RULE =
  /^\s*(?:Aturan|Hüküm|Kaide|Kural|Madde|Pravidlo|Pravilo|Quy tắc|Reegel|Reel|Reël|Regel|Regla|Regla de negocio|Regola|Regra|Regulo|Reguła|Riail|Rule|Règle|Szabály|Zasada|İş Kuralı|Правило|Правілы|כלל|قانون|नियम|નિયમ|നിയമം|წესი|ህግ|ルール|规则|규칙):/;
const EXAMPLE =
  /^\s*(?:All hat and no cattle|Beispiel|Beispill|Caso|Casu|Cás|Cцэнар|Durum|Eixemplo|Ejemplo|Eksempel|Ekzemplo|Enghraifft|Esempio|Example|Exemplo|Exemplu|Juhtum|Kazo|Na primer|Nümunə|Pavyzdys|Piemērs|Primjer|Przykład|Príklad|Példa|Příklad|Sampla|Scenariju|Situasi|Situasie|Ssenari|Vaka|Voorbeeld|lut|Örnek|Παράδειγμα|На пример|Приклад|Сценар|Сцэнарый|Սցենար|Օրինակ|דוגמא|مثال|منظرنامہ|ਉਦਾਹਰਨ|ઉદાહરણ|સ્થિતિ|உதாரணமாக|காட்சி|ఉదాహరణ|ಉದಾಹರಣೆ|രംഗം|მაგ|მაგალითად|მაგალითი|სცენარი|ሁናቴ|ምሳሌ|📕|🥒):/;

/** The legacy state with the fields used here, plus whether a backtick doc string is open. */
interface State {
  allowBackground: boolean;
  allowScenario: boolean;
  allowSteps: boolean;
  allowPlaceholders: boolean;
  allowMultilineArgument: boolean;
  inMultilineString: boolean;
  inMultilineTable: boolean;
  inKeywordLine: boolean;
  inBackticks: boolean;
  /** The file's language: its `# language:`, else those its first keyword belongs to. */
  dialects: GherkinDialect[];
}

const SECTIONS = ["examples", "features", "rules", "backgrounds", "scenarios", "outlines"] as const;

/** The section keyword of `dialect` that opens `text`, and which of its lists has it. */
function sectionOf(text: string, dialect: GherkinDialect) {
  for (const kind of SECTIONS) {
    const keyword = dialect[kind].find((k) => text.startsWith(`${k}:`));
    if (keyword) return { kind, keyword };
  }
  return null;
}

/** The end of the keyword of the file's own language that opens the line, its state set as the legacy mode does. */
function dialectKeyword(line: string, state: State): number | null {
  const text = line.trimStart();
  const indent = line.length - text.length;
  if (!state.allowScenario) {
    const code = /^#\s*language\s*:\s*(\S+)/.exec(text)?.[1];
    if (code) state.dialects = Object.hasOwn(GHERKIN_DIALECTS, code) ? [GHERKIN_DIALECTS[code]!] : [];
    else if (!state.dialects.length) state.dialects = Object.values(GHERKIN_DIALECTS).filter((d) => sectionOf(text, d));
  }
  for (const dialect of state.dialects) {
    const section = sectionOf(text, dialect);
    if (!section || (section.kind === "backgrounds" && !state.allowBackground)) continue;
    // A description follows these two, then perhaps a Background; steps follow the others.
    const container = section.kind === "features" || section.kind === "rules";
    state.allowScenario = true;
    state.allowBackground = container;
    state.allowSteps = !container;
    state.allowPlaceholders = section.kind === "outlines";
    state.allowMultilineArgument = section.kind === "examples";
    return indent + section.keyword.length + 1;
  }
  if (!state.allowSteps) return null;
  const steps = state.dialects.flatMap((d) => [d.given, d.when, d.then, d.and, d.but].flat());
  const step = steps.filter((k) => text.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  if (!step) return null;
  state.allowPlaceholders = true;
  state.allowMultilineArgument = true;
  return indent + step.length;
}

const parser: StreamParser<State> = {
  name: gherkin.name,
  startState: (indentUnit) => ({ ...(gherkin.startState!(indentUnit) as State), inBackticks: false, dialects: [] }),
  token(stream, state) {
    if (stream.sol() && !state.inMultilineString) {
      // Examples take a table but, unlike a step, neither placeholders nor a doc string.
      const afterStep = state.allowMultilineArgument && state.allowPlaceholders && !state.inMultilineTable;
      if (state.inBackticks || afterStep) {
        const fence = stream.match(/^\s*```/);
        if (fence || state.inBackticks) {
          if (fence) state.inBackticks = !state.inBackticks;
          // One doc string per step, as the legacy mode has it for `"""`.
          if (!state.inBackticks) state.allowMultilineArgument = false;
          stream.skipToEnd();
          return "string";
        }
      }
      const end = dialectKeyword(stream.string, state);
      if (end !== null) {
        stream.pos = end;
        state.inMultilineTable = false;
        state.inKeywordLine = true;
        return "keyword";
      }
      const rule = stream.match(RULE);
      if (rule || stream.match(EXAMPLE)) {
        state.allowScenario = true;
        // A rule may open with its own Background. Steps stay allowed after a rule: the legacy
        // mode does not know every language's Background and Scenario Outline.
        state.allowBackground = !!rule;
        if (!rule) state.allowSteps = true;
        state.allowPlaceholders = false;
        state.allowMultilineArgument = false;
        state.inMultilineTable = false;
        state.inKeywordLine = true;
        return "keyword";
      }
    }
    return gherkin.token(stream, state);
  },
};

export const gherkinLanguage = StreamLanguage.define(parser);

const indentOf = (text: string) => /^\s*/.exec(text)![0].replace(/\t/g, "  ").length;

/**
 * A header line — `Feature:`, `Scenario:`, a step ending in `:` before its table, an
 * opening `"""` — folds the more indented lines below it, up to the last of them.
 */
export function gherkinFold(
  state: EditorState,
  lineStart: number,
  lineEnd: number,
): { from: number; to: number } | null {
  const doc = state.doc;
  const header = doc.lineAt(lineStart);
  const text = header.text.trim();
  if (!text || text.startsWith("#") || text.startsWith("|") || text.startsWith("@")) return null;
  const docString = /^("""|```)/.exec(text);
  if (docString) {
    // The matching closing fence, at any indentation.
    for (let n = header.number + 1; n <= doc.lines; n++) {
      const line = doc.line(n);
      if (line.text.trim().startsWith(docString[1]!))
        return n > header.number + 1 ? { from: lineEnd, to: line.to } : null;
    }
    return null;
  }
  if (!text.endsWith(":") && !/^[^\s:]+(\s[^\s:]+)*:\s/.test(text)) return null;
  const own = indentOf(header.text);
  let last = header.number;
  for (let n = header.number + 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    if (!line.text.trim()) continue;
    if (indentOf(line.text) <= own && !line.text.trim().startsWith("#")) break;
    last = n;
  }
  return last > header.number ? { from: lineEnd, to: doc.line(last).to } : null;
}

export function gherkinSupport(): LanguageSupport {
  return new LanguageSupport(gherkinLanguage, [foldService.of(gherkinFold)]);
}
