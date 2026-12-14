import { createContext } from "react";
import { registerFrameDocument } from "@/platform/popupFrame";

/** The document containing this part of the workbench, including detached tool windows. */
export const PopupDocument = createContext<Document | null>(null);
const secondary = new Set<Document>();

export function registerPopupDocument(doc: Document) {
  secondary.add(doc);
  const unregisterFrames = registerFrameDocument(doc);
  return () => {
    secondary.delete(doc);
    unregisterFrames();
  };
}

/** Context menus can be opened asynchronously with only screen-local coordinates. */
export function focusedPopupDocument() {
  for (const doc of secondary) if (doc.hasFocus()) return doc;
  return document;
}
