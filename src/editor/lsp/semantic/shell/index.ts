import { registerLanguageSemantics } from "../languages";
import { explainShellIntentions } from "./explain";
import { shellGenerateEntries } from "./generate";

registerLanguageSemantics("shellscript", { intentions: explainShellIntentions, generate: shellGenerateEntries });
