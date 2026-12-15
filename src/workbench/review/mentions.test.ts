import { describe, expect, it } from "vitest";
import { insertMention, mentionQuery } from "./mentions";

describe("mentions", () => {
  it("finds the query before the caret", () => {
    expect(mentionQuery("hi @al", 6)).toEqual({ start: 3, query: "al" });
    expect(mentionQuery("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionQuery("mail@x", 6)).toBeNull();
    expect(mentionQuery("hi @al ", 7)).toBeNull();
  });

  it("replaces the query and places the caret after the inserted login", () => {
    expect(insertMention("hi @al!", 3, 6, "alice")).toEqual({ text: "hi @alice !", caret: 10 });
  });
});
