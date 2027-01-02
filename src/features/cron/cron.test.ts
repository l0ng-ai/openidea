import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { useProject } from "@/platform/project";
import { cronHintExtension } from "./index";
import { scheduledCrons } from "./scheduled";

const SPRING = "import org.springframework.scheduling.annotation.Scheduled;\n";
const expressions = (text: string) => scheduledCrons(text).map((c) => c.expression);

it("reads the cron argument of @Scheduled", () => {
  expect(expressions(`${SPRING}@Scheduled(cron = "0 0 9 * * *") void a() {}`)).toEqual(["0 0 9 * * *"]);
  expect(expressions(`${SPRING}@Scheduled(\n  zone = zone("UTC)"), // cron = "x"\n  cron="1"\n)`)).toEqual(["1"]);
  expect(expressions(`${SPRING}@Schedules({ @Scheduled(cron = "1"), @Scheduled(cron = "2", zone = "UTC") })`)).toEqual([
    "1",
    "2",
  ]);
  expect(expressions(`import org.springframework.scheduling.annotation.*\n@Scheduled(cron = "1") fun a() {}`)).toEqual([
    "1",
  ]);
});

it("knows which framework the annotation comes from", () => {
  const quarkus = `import io.quarkus.scheduler.Scheduled;\n@Scheduled(cron = "0 0 9 ? * MON")`;
  expect(scheduledCrons(quarkus)).toEqual([
    { expression: "0 0 9 ? * MON", end: quarkus.length - 1, dialect: "quartz" },
  ]);
  expect(scheduledCrons(`import com.acme.jobs.Scheduled;\n@Scheduled(cron = "0 0 9 * * *")`)).toEqual([]);
  expect(scheduledCrons(`@Scheduled(cron = "0 0 9 * * *")`)).toEqual([]);
});

it("skips comments, strings, other arguments and values that are more than one string", () => {
  for (const code of [
    `// @Scheduled(cron = "1")`,
    `/* @Scheduled(cron = "1") */`,
    `String s = "@Scheduled(cron = \\"1\\")";`,
    `String s = """\n@Scheduled(cron = "1")\n""";`,
    `char q = '"'; // @Scheduled(cron = "1")`,
    `@Scheduled(fixedRateString = "1000")`,
    `@Scheduled(cron = CRON)`,
    `@Scheduled(cron = "0 0 " + "9 * * *")`,
    `@Scheduled(cron = PREFIX + "9 * * *")`,
    `@Scheduled(fixedRate = 1) void a() {} @Job(cron = "1")`,
    `@Scheduled(mycron = "1")`,
    `@ScheduledJob(cron = "1")`,
    `@Scheduled(cron = "1`,
  ])
    expect(expressions(SPRING + code), code).toEqual([]);
});

const settings = useProject.getState().settings;
let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  useProject.setState({ settings });
});

function open(doc: string, ctx: Partial<EditorDocContext> = {}): EditorView {
  const context: EditorDocContext = {
    doc: 1,
    path: "/acme/Jobs.java",
    language: "java",
    uiMode: "Java",
    readOnly: false,
    ...ctx,
  };
  view?.destroy();
  return (view = new EditorView({ state: EditorState.create({ doc, extensions: cronHintExtension(context) }) }));
}
const hints = () => [...view!.dom.querySelectorAll(".cm-lsp-inlay-other")].map((el) => el.textContent);

it("shows the hint after the string and follows edits", () => {
  const view = open(`${SPRING}@Scheduled(cron = "0 0 9 * * *")`);
  expect(hints()).toEqual(["At 09:00"]);
  expect(view.contentDOM.lastElementChild!.textContent).toBe('@Scheduled(cron = "0 0 9 * * *"At 09:00)');
  const nine = view.state.doc.toString().indexOf("9 *");
  view.dispatch({ changes: { from: nine, to: nine + 1, insert: "10" } });
  expect(hints()).toEqual(["At 10:00"]);
  view.dispatch({ changes: { from: nine, to: nine + 2, insert: "25" } });
  expect(hints()).toEqual([]);
});

it("follows the inlay hint settings", () => {
  open(`${SPRING}@Scheduled(cron = "0 0 9 * * *")`);
  for (const editor of [
    { inlayHints: false },
    { inlay: { other: false } },
    { inlay: { disabledLanguages: ["java"] } },
  ]) {
    useProject.setState({ settings: { editor } as never });
    expect(hints(), JSON.stringify(editor)).toEqual([]);
    useProject.setState({ settings: { editor: { inlayHints: true } } as never });
    expect(hints()).toEqual(["At 09:00"]);
  }
});

it("is for Java and Kotlin source files", () => {
  const doc = `${SPRING}@Scheduled(cron = "0 0 9 * * *")`;
  open(doc, { language: "kotlin" });
  expect(hints()).toEqual(["At 09:00"]);
  for (const ctx of [{ language: "groovy" }, { virtual: true }, { large: true }]) {
    open(doc, ctx);
    expect(hints(), JSON.stringify(ctx)).toEqual([]);
  }
});
