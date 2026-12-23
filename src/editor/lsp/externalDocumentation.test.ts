import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { DEFAULT_EXTERNAL_DOCS_SETTINGS, useExternalDocsSettings } from "@/platform/externalDocsSettings";
import * as openUrl from "@/platform/openUrl";
import { findLanguageDescription, loadSupport } from "../core/cm/languages";
import { externalDocumentation, quickDocumentation } from "./hover";
import * as lsp from "./lsp";
import { closePopup, useLspPopup } from "./popupStore";

const LIBRARY = "https://docs.python.org/3/library/";
const python = await loadSupport(findLanguageDescription("Python", "demo.py")!);
const views: EditorView[] = [];

afterEach(() => {
  closePopup();
  vi.restoreAllMocks();
  useExternalDocsSettings.setState(DEFAULT_EXTERNAL_DOCS_SETTINGS, true);
  localStorage.clear();
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

function editor(doc: string, pos: number) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: pos },
      extensions: [
        python!,
        lsp.lspDoc.of({ doc: 1, path: "/p/demo.py", language: "python", uiMode: "Python", readOnly: false }),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function hoverResult() {
  return vi.spyOn(lsp, "lspRequest").mockResolvedValue({
    contents: { kind: "markdown", value: "Documentation" },
    range: null,
  });
}

describe("Python External Documentation", () => {
  it("gives Quick Documentation an External Documentation URL for Python symbols", async () => {
    hoverResult();
    const doc = "import numpy as np\nvalue = np.array([1, 2])\n";
    const view = editor(doc, doc.indexOf("array") + 2);
    await quickDocumentation(view);
    const popup = useLspPopup.getState().popup;
    expect(popup?.kind).toBe("doc");
    if (popup?.kind === "doc") {
      expect(popup.entries[0]?.externalUrl).toBe("https://numpy.org/doc/stable/reference/generated/numpy.array.html");
    }
  });

  it("uses the user's prefix mappings for Quick Documentation", async () => {
    hoverResult();
    useExternalDocsSettings.setState({ mappings: [{ prefix: "numpy", url: "https://docs.example.com/{name}" }] }, true);
    const doc = "import numpy as np\nvalue = np.array([1, 2])\n";
    const view = editor(doc, doc.indexOf("array") + 2);
    await quickDocumentation(view);
    const popup = useLspPopup.getState().popup;
    expect(popup?.kind).toBe("doc");
    if (popup?.kind === "doc") expect(popup.entries[0]?.externalUrl).toBe("https://docs.example.com/array");
  });

  it("opens the resolved URL in the browser from Shift+F1", async () => {
    const openExternal = vi.spyOn(openUrl, "openExternalUrl").mockResolvedValue(undefined);
    const doc = "from datetime import datetime as dt\nvalue = dt.now()\n";
    const view = editor(doc, doc.indexOf("now") + 1);
    await externalDocumentation(view);
    expect(openExternal).toHaveBeenCalledWith(`${LIBRARY}datetime.html#datetime.datetime.now`);
  });

  it("opens a mapped URL instead of the built-in table", async () => {
    const openExternal = vi.spyOn(openUrl, "openExternalUrl").mockResolvedValue(undefined);
    useExternalDocsSettings.setState(
      { mappings: [{ prefix: "json", url: "https://docs.example.com/json/{qname}" }] },
      true,
    );
    const doc = "import json\nvalue = json.loads('{}')\n";
    const view = editor(doc, doc.indexOf("loads") + 1);
    await externalDocumentation(view);
    expect(openExternal).toHaveBeenCalledWith("https://docs.example.com/json/json.loads");
  });

  it("shows a hint when no documentation URL is found", async () => {
    const openExternal = vi.spyOn(openUrl, "openExternalUrl").mockResolvedValue(undefined);
    const doc = "class Thing:\n    pass\nvalue = Thing()\n";
    const view = editor(doc, doc.indexOf("Thing()") + 2);
    await externalDocumentation(view);
    expect(openExternal).not.toHaveBeenCalled();
    expect(document.querySelector(".cm-lsp-hint")?.textContent).toBe("No external documentation found");
  });
});
