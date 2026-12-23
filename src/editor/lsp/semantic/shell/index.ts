import { registerLanguageSemantics } from "../languages";
import { explainShellIntentions } from "./explain";

registerLanguageSemantics("shellscript", { intentions: explainShellIntentions });
