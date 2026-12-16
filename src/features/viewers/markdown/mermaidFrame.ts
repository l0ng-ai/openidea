/**
 * Entry of the hidden frame Mermaid draws in (`./mermaidRealm`). This copy of
 * Mermaid measures text in the frame's own small document.
 */
import mermaid from "mermaid";

(globalThis as { openideaMermaid?: typeof mermaid }).openideaMermaid = mermaid;
