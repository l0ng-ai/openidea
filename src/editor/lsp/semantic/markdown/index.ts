import { registerLanguageSemantics } from "../languages";
import { markdownCopyFenceIntentions } from "./copyFence";
import { markdownListNumberingIntentions } from "./listNumbering";

registerLanguageSemantics("markdown", {
  intentions: (view) => [...markdownListNumberingIntentions(view), ...markdownCopyFenceIntentions(view)],
});
