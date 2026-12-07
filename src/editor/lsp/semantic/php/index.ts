/**
 * PHP: its language constructs (`empty`, `isset`) have no source declaration, so hover
 * and completion get their documentation from here; variables are coloured by name from
 * the parse tree, as the default server sends no semantic tokens.
 */
import type { LanguageSemantics } from "../languages";
import { registerLanguageSemantics } from "../languages";
import { phpConstructAt, phpConstructDocumentation } from "./constructs";
import { phpLocalRanges } from "./locals";

const phpSemantics: LanguageSemantics = {
  constructAt: (state, pos) => phpConstructAt(state, pos, "php"),
  constructDocumentation: (name) => phpConstructDocumentation("php", name),
  fallbackRanges: (tree, doc, rainbow) => phpLocalRanges(tree, doc, rainbow),
};

registerLanguageSemantics("php", phpSemantics);
