import { expect, it } from "vitest";
import { serviceMessage, TeamcityOutput } from "./teamcity";

it("reads escaped delimiters and optional whitespace in TeamCity messages", () => {
  expect(serviceMessage("  ##teamcity[testFailed\tname='a|'b||'  a.b-c='' out='|[|]|r|n|0x0041|?' ]\r")).toEqual({
    kind: "testFailed",
    attrs: { name: "a'b|", "a.b-c": "", out: "[]\r\nA?" },
  });
  expect(serviceMessage("##teamcity[done]")).toEqual({ kind: "done", attrs: {} });
});

it("keeps malformed messages as ordinary console output", () => {
  for (const line of [
    "text ##teamcity[testFailed]",
    "##teamcity[testFailed name='one'out='two']",
    "##teamcity[testFailed name='unfinished|']",
    "##teamcity[testFailed name='one|\u2028two']",
    "##teamcity[testFailed name='one'",
    "##teamcity[testFailed] extra",
  ]) {
    expect(serviceMessage(line)).toBeNull();
    for (const testOutput of [false, true]) {
      const stdout = new TeamcityOutput(() => {}, testOutput);
      stdout.feed(line);
      expect(stdout.end()).toEqual([{ kind: "stdout", text: line + "\n" }]);
    }
  }
});
