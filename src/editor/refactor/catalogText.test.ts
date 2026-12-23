import { afterAll, describe, expect, it } from "vitest";
import { setLocale, tx, txTemplate } from "@/platform/i18n";
import { cannotPerform, refactoring, REFACTORINGS } from "./catalog";

describe("why a refactoring cannot run", () => {
  afterAll(() => setLocale("en"));

  it("reads in Chinese as a whole, for every refactoring", async () => {
    await setLocale("zh");
    const untranslated = REFACTORINGS.flatMap((r) => [r.reason(true), r.reason(false)])
      .map((reason) => txTemplate(cannotPerform(reason)))
      .filter((text) => /[A-Za-z]{3,}/.test(text));
    expect([...new Set(untranslated)]).toEqual([]);
  });

  it("translates the Invert Boolean caret and selection reasons in Chinese", async () => {
    await setLocale("zh");
    const r = refactoring("invertBoolean");
    expect(txTemplate(cannotPerform(r.reason(false)))).toBe(
      "无法执行重构。光标应位于布尔变量、参数、属性或方法上",
    );
    expect(txTemplate(cannotPerform(r.reason(true)))).toBe(
      "无法执行重构。所选代码应包含布尔变量、参数、属性或方法",
    );
  });

  it("keeps the server's and the error's own words inside the sentence", async () => {
    await setLocale("zh");
    const reason = tx(refactoring("extractConstant").reason(true));
    expect(txTemplate(cannotPerform(tx`${reason} (fix the error first: ${"cannot find symbol"})`))).toBe(
      "无法执行重构。所选代码块应为一个表达式（请先修复错误：cannot find symbol）",
    );
    expect(txTemplate(cannotPerform(tx`No language server for ${"Java"} is running`))).toBe(
      "无法执行重构。Java 的语言服务器未运行",
    );
  });
});
