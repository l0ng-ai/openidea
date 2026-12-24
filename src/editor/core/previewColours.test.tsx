import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import type * as Ipc from "@/platform/ipc";
import type { Settings } from "@/platform/ipc";

const files = vi.hoisted(() => ({
  "/p/player.gd": "func hurt():\n\tpass # TODO: sound\n",
  "/p/notes.txt": "func in plain words\n",
}));
const textHighlights = vi.hoisted(() => vi.fn());

// GDScript has no CodeMirror mode, in the in-memory backend as in the app.
vi.mock("./backend", async (original) => {
  const module = await original<typeof import("./backend")>();
  return { ...module, ipcBackend: module.createMemoryBackend(files) };
});
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof Ipc>();
  return {
    ...real,
    onIdeEvent: () => () => {},
    commands: {
      ...real.commands,
      fsReadText: async (path: keyof typeof files) => ({ status: "ok", data: files[path] }),
      textHighlights: async (path: string, text: string) => {
        textHighlights(path, text);
        return { status: "ok", data: { kinds: ["keyword"], data: [0, 4, 0] } };
      },
    },
  };
});

import { CodePreview } from "@/features/search/find/parts";
import { PreviewEditor } from "@/features/todo/PreviewEditor";
import { FilePreviewPopup } from "@/editor/lsp/FilePreviewPopup";
import { useProject } from "@/platform/project";
import { activateEmbeddedDocuments } from "./embeddedDocuments";

let documents: ReturnType<typeof activateEmbeddedDocuments>;
beforeAll(() => {
  useProject.setState({ settings: { editor: {}, files: { autoSave: false } } as unknown as Settings });
  documents = activateEmbeddedDocuments();
});
beforeEach(() => textHighlights.mockReset());
afterAll(async () => {
  await documents.dispose();
  useProject.setState({ settings: null });
});

const previews = {
  "Find in Files": (path: string) => <CodePreview path={path} line={0} highlights={[]} />,
  "Quick Preview": (path: string) => <FilePreviewPopup popup={{ kind: "filePreview", path, anchor: { x: 0, y: 0 } }} />,
  TODO: (path: string) => <PreviewEditor path={path} line={0} col={0} fallbackLoad={async () => ""} />,
};

describe.each(Object.entries(previews))("%s preview of a language without a CodeMirror mode", (_name, preview) => {
  it("is coloured by the backend, as its editor is", async () => {
    render(preview("/p/player.gd"));
    await waitFor(() => expect(document.querySelector(".cm-line span[class]")?.textContent).toBe("func"));
    expect(textHighlights).toHaveBeenCalledWith("/p/player.gd", files["/p/player.gd"]);
  });

  it("leaves plain text alone", async () => {
    render(preview("/p/notes.txt"));
    await waitFor(() => expect(document.querySelector(".cm-line")?.textContent).toBe("func in plain words"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(textHighlights).not.toHaveBeenCalled();
  });
});
