import { describe, expect, it } from "vitest";
import { releaseDetached, takeDetachedHtml } from "./detachedDocument";

describe("detached documents", () => {
  it("returns the markup and empties a document the page does not own", () => {
    const doc = document.implementation.createHTMLDocument("");
    const body = doc.body;
    body.innerHTML = "<p>kept</p><span>too</span>";
    expect(takeDetachedHtml(body)).toBe("<p>kept</p><span>too</span>");
    expect(body.childNodes).toHaveLength(0);
    expect(doc.documentElement.childNodes).toHaveLength(0);
  });

  it("leaves a node in the live document alone", () => {
    const host = document.createElement("div");
    host.innerHTML = "<b>live</b>";
    document.body.append(host);
    try {
      expect(takeDetachedHtml(host)).toBe("<b>live</b>");
      expect(host.childNodes).toHaveLength(1);
      expect(document.body.contains(host)).toBe(true);
    } finally {
      host.remove();
    }
  });

  it("empties a fragment that was queried outside the document element", () => {
    const doc = document.implementation.createHTMLDocument("");
    const fragment = doc.createDocumentFragment();
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.append(doc.createElementNS("http://www.w3.org/2000/svg", "path"));
    fragment.append(svg);
    releaseDetached(fragment);
    expect(fragment.childNodes).toHaveLength(0);
    expect(doc.documentElement.childNodes).toHaveLength(0);
    expect(document.body.querySelector("svg")).toBeNull();
  });
});
