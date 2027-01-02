import { registerLanguageSemantics } from "../languages";
import { groovyStringIntentions } from "./gstring";

registerLanguageSemantics("groovy", { intentions: groovyStringIntentions });
