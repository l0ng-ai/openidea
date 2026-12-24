import { registerLanguageSemantics } from "../languages";
import { markdownListNumberingIntentions } from "./listNumbering";

registerLanguageSemantics("markdown", { intentions: markdownListNumberingIntentions });
