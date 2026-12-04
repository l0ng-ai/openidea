import { afterEach, expect, it, vi } from "vitest";
import { _resetI18nForTests, setLocale, t, tx, txTemplate, useI18n } from "./i18n";

vi.mock("./locales/text/en.json", () => {
  throw new Error("unavailable");
});

afterEach(() => _resetI18nForTests());

it("loads a locale even when the English source texts fail to load", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await setLocale("zh-TW");
  expect(useI18n.getState().locale).toBe("zh-TW");
  expect(t("common.cancel")).not.toBe("Cancel");
  expect(tx("Sync with OS")).not.toBe("Sync with OS");
  // Without them txTemplate matches templates as before.
  expect(txTemplate("Merge failed")).toBe("合併失敗");
});
