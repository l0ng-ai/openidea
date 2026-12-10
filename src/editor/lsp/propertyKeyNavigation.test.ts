import { describe, expect, it } from "vitest";
import { propertyKeyAt, yamlKeyPath } from "./propertyKeyNavigation";

const at = (line: string, marker: string) => propertyKeyAt(line.replace(marker, ""), line.indexOf(marker));

describe("property key navigation (#9161)", () => {
  it("takes a literal that names a key, or the placeholder segment the caret is in", () => {
    expect(at('Util.getProperty("instant.confirm.|wechat.key", "x")', "|")).toEqual({
      key: "instant.confirm.wechat.key",
      placeholder: false,
    });
    expect(at('@Scheduled(initialDelayString = "${rc.group.in|it.delay:0}")', "|")).toEqual({
      key: "rc.group.init.delay",
      placeholder: true,
    });
    // Kotlin escapes the placeholder's `$`.
    expect(at('@Value("\\${app.n|ame}")', "|")).toEqual({ key: "app.name", placeholder: true });
    // The default value, prose, and code outside a literal name no key.
    expect(at('@Value("${rc.delay:12|0}")', "|")).toBeNull();
    expect(at('log("Hello w|orld")', "|")).toBeNull();
    expect(at('get|Property("a.b")', "|")).toBeNull();
  });

  it("names a YAML key by its path, nested or flat", () => {
    const lines = ["rc:", "  group:", "    # comment", "    init:", "      delay: 0", "server.port: 8080"];
    expect(yamlKeyPath(lines, 4)).toBe("rc.group.init.delay");
    expect(yamlKeyPath(lines, 5)).toBe("server.port");
    expect(yamlKeyPath(lines, 2)).toBeNull();
  });
});
