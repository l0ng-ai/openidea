import { registerLanguageSemantics } from "../languages";
import { markdownCopyFenceIntentions } from "./copyFence";
import { markdownListNumberingIntentions } from "./listNumbering";
import { markdownReferenceLinkIntentions } from "./referenceLink";

registerLanguageSemantics("markdown", {
  intentions: (view) => [
    ...markdownListNumberingIntentions(view),
    ...markdownCopyFenceIntentions(view),
    ...markdownReferenceLinkIntentions(view),
  ],
});
