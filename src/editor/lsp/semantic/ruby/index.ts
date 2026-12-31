import { registerLanguageSemantics } from "../languages";
import { conditionIntentions } from "./conditions";

registerLanguageSemantics("ruby", { asyncIntentions: conditionIntentions });
