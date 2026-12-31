import { beforeEach, describe, expect, it } from "vitest";
import {
  abbreviationMatches,
  abbreviationsFor,
  actionsForAbbreviation,
  applyActionAbbreviations,
  useActionAbbreviations,
  validateActionAbbreviations,
} from "./actionAbbreviations";

beforeEach(() => applyActionAbbreviations(undefined));

describe("action abbreviations", () => {
  it("validates persisted values by trimming, deduping and dropping empty entries", () => {
    expect(validateActionAbbreviations(null)).toEqual({});
    expect(validateActionAbbreviations([])).toEqual({});
    expect(validateActionAbbreviations("cp")).toEqual({});
    expect(
      validateActionAbbreviations({
        " test.alpha ": [" cp ", "", "cp", 7, "CP"],
        "test.beta": ["   "],
        "": ["x"],
        "test.gamma": "cp",
      }),
    ).toEqual({ "test.alpha": ["cp", "CP"] });
    expect(validateActionAbbreviations({ "test.alpha": ["cp"], " test.alpha ": ["save"] })).toEqual({
      "test.alpha": ["cp", "save"],
    });
  });

  it("applies settings to the lookup and reverse index", () => {
    applyActionAbbreviations({
      "test.alpha": ["cp", "picker"],
      "test.beta": ["cp"],
      "test.gamma": ["gp"],
    });
    expect(useActionAbbreviations.getState().byAction).toEqual({
      "test.alpha": ["cp", "picker"],
      "test.beta": ["cp"],
      "test.gamma": ["gp"],
    });
    expect(abbreviationsFor("test.alpha")).toEqual(["cp", "picker"]);
    expect(abbreviationsFor("test.missing")).toEqual([]);
    expect(actionsForAbbreviation("cp")).toEqual(["test.alpha", "test.beta"]);
    expect(actionsForAbbreviation("gp")).toEqual(["test.gamma"]);
    expect(actionsForAbbreviation("CP")).toBeUndefined();
    expect(actionsForAbbreviation("missing")).toBeUndefined();
  });

  it("replaces the previous settings and clears on an empty value", () => {
    applyActionAbbreviations({ "test.alpha": ["cp"], "test.beta": ["cp"] });
    applyActionAbbreviations({ "test.alpha": [" cp ", "", "cp"] });
    expect(useActionAbbreviations.getState().byAction).toEqual({ "test.alpha": ["cp"] });
    expect(actionsForAbbreviation("cp")).toEqual(["test.alpha"]);
    applyActionAbbreviations(undefined);
    expect(useActionAbbreviations.getState().byAction).toEqual({});
    expect(actionsForAbbreviation("cp")).toBeUndefined();
  });

  it("matches abbreviations case-insensitively as substrings for the Keymap filter", () => {
    expect(abbreviationMatches(["ColorPicker"], "color")).toBe(true);
    expect(abbreviationMatches(["ColorPicker"], "PICKER")).toBe(true);
    expect(abbreviationMatches(["cp"], " cp ")).toBe(true);
    expect(abbreviationMatches(["cp"], "picker")).toBe(false);
    expect(abbreviationMatches(["cp"], "")).toBe(false);
    expect(abbreviationMatches(["cp"], "   ")).toBe(false);
    expect(abbreviationMatches(undefined, "cp")).toBe(false);
  });
});
