import { registerLanguageSemantics } from "../languages";
import { tomlInlineTableIntentions } from "./inlineTable";

registerLanguageSemantics("toml", { intentions: tomlInlineTableIntentions });
