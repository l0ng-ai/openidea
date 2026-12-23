/**
 * Gherkin (`.feature`): the legacy-mode highlighting (keywords in every Gherkin
 * language, tags, tables, doc strings, `<placeholders>`), here with Gherkin 6's `Rule:` and
 * `Example:` and doc strings in backticks, plus folding of each section, step argument and
 * doc string by indentation, as Cucumber's outline does.
 */
import { LanguageSupport, StreamLanguage, foldService, type StreamParser } from "@codemirror/language";
import { gherkin } from "@codemirror/legacy-modes/mode/gherkin";
import type { EditorState } from "@codemirror/state";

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
}

const parser: StreamParser<State> = {
  name: gherkin.name,
  startState: (indentUnit) => ({ ...(gherkin.startState!(indentUnit) as State), inBackticks: false }),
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
