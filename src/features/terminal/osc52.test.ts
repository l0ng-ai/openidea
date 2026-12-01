import { describe, expect, it } from "vitest";
import { OSC52_MAX_BYTES, osc52Text } from "./osc52";

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

describe("osc52Text", () => {
  it("decodes the clipboard selection as UTF-8", () => {
    expect(osc52Text(`c;${b64("hello")}`)).toBe("hello");
    expect(osc52Text(`c;${b64("中文 ✓")}`)).toBe("中文 ✓");
  });

  it("accepts the default, primary and select selections", () => {
    expect(osc52Text(`;${b64("x")}`)).toBe("x");
    expect(osc52Text(`p;${b64("x")}`)).toBe("x");
    expect(osc52Text(`s0;${b64("x")}`)).toBe("x");
  });

  it("never answers a read request", () => {
    expect(osc52Text("c;?")).toBeNull();
    expect(osc52Text(";?")).toBeNull();
  });

  it("ignores cut buffers only, invalid base64, empty and malformed payloads", () => {
    expect(osc52Text(`0;${b64("x")}`)).toBeNull();
    expect(osc52Text("c;not base64!")).toBeNull();
    expect(osc52Text("c;a")).toBeNull();
    expect(osc52Text("c;")).toBeNull();
    expect(osc52Text(b64("no selections"))).toBeNull();
  });

  it("drops payloads over the size limit", () => {
    expect(osc52Text(`c;${btoa("a".repeat(OSC52_MAX_BYTES))}`)).toBe("a".repeat(OSC52_MAX_BYTES));
    expect(osc52Text(`c;${btoa("a".repeat(OSC52_MAX_BYTES + 1))}`)).toBeNull();
  });
});
