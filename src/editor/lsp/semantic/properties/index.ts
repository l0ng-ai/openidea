import { registerLanguageSemantics } from "../languages";
import { propertiesCopyIntentions } from "./copyEntry";

registerLanguageSemantics("properties", { intentions: propertiesCopyIntentions });
