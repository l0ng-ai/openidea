import { useEffect, useState } from "react";
import { editorController } from "@/editor/core/controller";

export function usePreviewSourcePath(path: string, tabId: string, active: boolean): string {
  const controller = editorController();
  const [documentPath, setDocumentPath] = useState<string>();

  useEffect(() => {
    if (!active) return;
    let current = true;
    void controller.ensureSlot(tabId).then((slot) => {
      if (current) setDocumentPath(slot?.ctx.path);
    });
    return () => {
      current = false;
    };
  }, [active, controller, path, tabId]);

  return documentPath ?? path;
}
