import { describe, expect, it } from "vitest";
import { cycleIdentifierCase, identifierCase, identifierWords, wordSpan } from "./identifierCase";

describe("identifier case", () => {
  it("reads the style an identifier is written in", () => {
    expect(identifierCase("my_var_name")).toBe("snake");
    expect(identifierCase("MY_VAR_NAME")).toBe("screaming");
    expect(identifierCase("my-var-name")).toBe("kebab");
    expect(identifierCase("myVarName")).toBe("camel");
    expect(identifierCase("MyVarName")).toBe("pascal");
    expect(identifierCase("user name")).toBe("kebab");
    expect(identifierCase("FOO_1")).toBe("screaming");
  });

  it("splits a name into words at separators, case changes and the end of an acronym", () => {
    expect(identifierWords("myHTTPServer2_v2")).toEqual(["my", "HTTP", "Server2", "v2"]);
    expect(identifierWords("user  name.is_mine-here")).toEqual(["user", "name", "is", "mine", "here"]);
    expect(identifierWords("--")).toEqual([]);
  });

  it("spans a selection from its first to its last word character", () => {
    expect(wordSpan("  user name \n")).toEqual({ from: 2, to: 11 });
    expect(wordSpan(" -- ")).toBeNull();
  });

  it("has no style without a cased letter", () => {
    expect(identifierCase("2024")).toBeNull();
    expect(identifierCase("")).toBeNull();
    expect(identifierCase("变量")).toBeNull();
  });
});

describe("cycle identifier case", () => {
  it("goes snake_case → SCREAMING_SNAKE_CASE → kebab-case → camelCase → PascalCase", () => {
    expect(cycleIdentifierCase("my_var_name")).toBe("MY_VAR_NAME");
    expect(cycleIdentifierCase("MY_VAR_NAME")).toBe("my-var-name");
    expect(cycleIdentifierCase("my-var-name")).toBe("myVarName");
    expect(cycleIdentifierCase("myVarName")).toBe("MyVarName");
    expect(cycleIdentifierCase("MyVarName")).toBe("my_var_name");
  });

  it("goes only through the styles turned on, starting from the one the name is written in", () => {
    const camelSnake = { screaming: false, kebab: false, pascal: false };
    expect(cycleIdentifierCase("myVarName", camelSnake)).toBe("my_var_name");
    expect(cycleIdentifierCase("my_var_name", camelSnake)).toBe("myVarName");
    // A name in a style that is turned off still moves on to the next one that is on.
    expect(cycleIdentifierCase("my-var-name", camelSnake)).toBe("myVarName");
    expect(cycleIdentifierCase("MyVarName", camelSnake)).toBe("my_var_name");
    // Only the name's own style on: nothing else to go to.
    expect(
      cycleIdentifierCase("myVarName", { snake: false, screaming: false, kebab: false, pascal: false }),
    ).toBeNull();
    // One word in snake_case is written as in camelCase, so with Name and NAME off it stays.
    expect(cycleIdentifierCase("name", { pascal: false, screaming: false })).toBeNull();
  });

  it("gives one word its three spellings: name → Name → NAME", () => {
    expect(cycleIdentifierCase("name")).toBe("Name");
    expect(cycleIdentifierCase("Name")).toBe("NAME");
    expect(cycleIdentifierCase("NAME")).toBe("name");
  });

  it("skips a style that writes the name the same way", () => {
    // A word that starts with a digit looks the same in camelCase and PascalCase.
    expect(cycleIdentifierCase("2nd place")).toBe("2ndPlace");
    expect(cycleIdentifierCase("2ndPlace")).toBe("2nd_place");
  });

  it("reads a selected phrase as words and converts it", () => {
    expect(cycleIdentifierCase("user name")).toBe("userName");
    expect(cycleIdentifierCase("user.name")).toBe("userName");
    expect(cycleIdentifierCase("User  Name")).toBe("userName");
  });

  it("splits acronyms and keeps digits with their word", () => {
    expect(cycleIdentifierCase("parseHTTPResponse")).toBe("ParseHTTPResponse");
    expect(cycleIdentifierCase("ParseHTTPResponse")).toBe("parse_http_response");
    expect(cycleIdentifierCase("v2Api")).toBe("V2Api");
    expect(cycleIdentifierCase("XMLHttpRequest")).toBe("xml_http_request");
  });

  it("follows the lower and upper case of letters, not of the whole string", () => {
    expect(cycleIdentifierCase("a_b")).toBe("A_B");
    expect(cycleIdentifierCase("a-b")).toBe("aB");
    expect(cycleIdentifierCase("ab")).toBe("Ab");
    expect(cycleIdentifierCase("grüße")).toBe("Grüße");
    expect(cycleIdentifierCase("Grüße")).toBe("GRÜSSE");
  });

  it("reads the words of a name without lower-case letters in lower case for camelCase and PascalCase", () => {
    expect(cycleIdentifierCase("MY_VAR_NAME", { kebab: false })).toBe("myVarName");
    expect(cycleIdentifierCase("MY_VAR_NAME", { kebab: false, camel: false })).toBe("MyVarName");
    expect(cycleIdentifierCase("USER NAME")).toBe("userName");
    expect(cycleIdentifierCase("NAME", { snake: false })).toBe("name");
    expect(cycleIdentifierCase("NAME", { snake: false, camel: false })).toBe("Name");
    expect(cycleIdentifierCase("ÜBER_GRÖSSE", { kebab: false })).toBe("überGrösse");
    expect(cycleIdentifierCase("HTTP2_SERVER", { kebab: false })).toBe("http2Server");
    expect(cycleIdentifierCase("ΟΔΟΣ_ΚΑΛΟΣ", { kebab: false })).toBe("οδοςΚαλος");
    // With a lower-case letter the acronyms stay, except in camelCase's first word.
    expect(cycleIdentifierCase("parseHTTP", { snake: false, screaming: false, kebab: false })).toBe("ParseHTTP");
    expect(cycleIdentifierCase("XMLHttpRequest", { snake: false, screaming: false, kebab: false })).toBe(
      "xmlHttpRequest",
    );
    expect(cycleIdentifierCase("HTTP_server", { screaming: false, kebab: false })).toBe("httpServer");
    // The other styles keep converting the letters themselves.
    expect(cycleIdentifierCase("MY_VAR_NAME")).toBe("my-var-name");
  });

  it("keeps combining marks with their letter", () => {
    // Decomposed letters (é, ü, й), as in a file name copied from macOS.
    expect(identifierWords("cafe\u0301AuLait")).toEqual(["cafe\u0301", "Au", "Lait"]);
    expect(cycleIdentifierCase("cafe\u0301AuLait")).toBe("Cafe\u0301AuLait");
    expect(cycleIdentifierCase("Cafe\u0301AuLait")).toBe("cafe\u0301_au_lait");
    expect(cycleIdentifierCase("cafe\u0301_au_lait")).toBe("CAFE\u0301_AU_LAIT");
    expect(cycleIdentifierCase("U\u0308ber")).toBe("U\u0308BER");
    expect(cycleIdentifierCase("и\u0306ога")).toBe("И\u0306ога");
    expect(identifierWords("XME\u0301cole")).toEqual(["XM", "E\u0301cole"]);
    // Hindi vowel signs.
    expect(cycleIdentifierCase("\u0939\u093f\u0928\u094d\u0926\u0940_name")).toBe(
      "\u0939\u093f\u0928\u094d\u0926\u0940_NAME",
    );
    expect(cycleIdentifierCase("foo_\u0301bar")).toBe("FOO_\u0301BAR");
    // An emoji is a separator together with its variation selector.
    expect(identifierWords("a \u2764\ufe0f b")).toEqual(["a", "b"]);
    expect(wordSpan(" le cafe\u0301.")).toEqual({ from: 1, to: 9 });
  });

  it("leaves text without a cased letter alone", () => {
    expect(cycleIdentifierCase("2024")).toBeNull();
    expect(cycleIdentifierCase("")).toBeNull();
    expect(cycleIdentifierCase("变量")).toBeNull();
  });
});
