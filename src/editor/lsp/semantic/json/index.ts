import { registerLanguageSemantics } from "../languages";
import { jsonSortIntentions } from "./sortProperties";

registerLanguageSemantics(["json", "jsonc"], { intentions: jsonSortIntentions });
