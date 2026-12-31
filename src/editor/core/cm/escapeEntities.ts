/**
 * Edit › Encode XML/HTML Special Characters (IDEA's EscapeEntities): the selected text of an HTML or
 * XML file with `<`, `>`, `&`, `"` and `'` as entity references, and in HTML also the
 * characters that have an HTML 4 entity name. Only text and attribute values change: markup,
 * comments, CDATA, embedded scripts and styles, and existing references stay as they are.
 */
import { ensureSyntaxTree, language } from "@codemirror/language";
import { EditorSelection, type EditorState, type Transaction, type TransactionSpec } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";

const XML_NAMES: Record<string, string> = { "<": "lt", ">": "gt", "&": "amp", '"': "quot", "'": "apos" };

/** HTML 4 entity names by code point (hex); XML defines only the five above. */
const HTML_TABLE = `
  a0:nbsp a1:iexcl a2:cent a3:pound a4:curren a5:yen a6:brvbar a7:sect a8:uml a9:copy aa:ordf
  ab:laquo ac:not ad:shy ae:reg af:macr b0:deg b1:plusmn b2:sup2 b3:sup3 b4:acute b5:micro b6:para
  b7:middot b8:cedil b9:sup1 ba:ordm bb:raquo bc:frac14 bd:frac12 be:frac34 bf:iquest c0:Agrave
  c1:Aacute c2:Acirc c3:Atilde c4:Auml c5:Aring c6:AElig c7:Ccedil c8:Egrave c9:Eacute ca:Ecirc
  cb:Euml cc:Igrave cd:Iacute ce:Icirc cf:Iuml d0:ETH d1:Ntilde d2:Ograve d3:Oacute d4:Ocirc
  d5:Otilde d6:Ouml d7:times d8:Oslash d9:Ugrave da:Uacute db:Ucirc dc:Uuml dd:Yacute de:THORN
  df:szlig e0:agrave e1:aacute e2:acirc e3:atilde e4:auml e5:aring e6:aelig e7:ccedil e8:egrave
  e9:eacute ea:ecirc eb:euml ec:igrave ed:iacute ee:icirc ef:iuml f0:eth f1:ntilde f2:ograve
  f3:oacute f4:ocirc f5:otilde f6:ouml f7:divide f8:oslash f9:ugrave fa:uacute fb:ucirc fc:uuml
  fd:yacute fe:thorn ff:yuml 152:OElig 153:oelig 160:Scaron 161:scaron 178:Yuml 192:fnof 2c6:circ
  2dc:tilde 391:Alpha 392:Beta 393:Gamma 394:Delta 395:Epsilon 396:Zeta 397:Eta 398:Theta 399:Iota
  39a:Kappa 39b:Lambda 39c:Mu 39d:Nu 39e:Xi 39f:Omicron 3a0:Pi 3a1:Rho 3a3:Sigma 3a4:Tau 3a5:Upsilon
  3a6:Phi 3a7:Chi 3a8:Psi 3a9:Omega 3b1:alpha 3b2:beta 3b3:gamma 3b4:delta 3b5:epsilon 3b6:zeta
  3b7:eta 3b8:theta 3b9:iota 3ba:kappa 3bb:lambda 3bc:mu 3bd:nu 3be:xi 3bf:omicron 3c0:pi 3c1:rho
  3c2:sigmaf 3c3:sigma 3c4:tau 3c5:upsilon 3c6:phi 3c7:chi 3c8:psi 3c9:omega 3d1:thetasym 3d2:upsih
  3d6:piv 2002:ensp 2003:emsp 2009:thinsp 200c:zwnj 200d:zwj 200e:lrm 200f:rlm 2013:ndash 2014:mdash
  2018:lsquo 2019:rsquo 201a:sbquo 201c:ldquo 201d:rdquo 201e:bdquo 2020:dagger 2021:Dagger 2022:bull
  2026:hellip 2030:permil 2032:prime 2033:Prime 2039:lsaquo 203a:rsaquo 203e:oline 2044:frasl
  20ac:euro 2111:image 2118:weierp 211c:real 2122:trade 2135:alefsym 2190:larr 2191:uarr 2192:rarr
  2193:darr 2194:harr 21b5:crarr 21d0:lArr 21d1:uArr 21d2:rArr 21d3:dArr 21d4:hArr 2200:forall
  2202:part 2203:exist 2205:empty 2207:nabla 2208:isin 2209:notin 220b:ni 220f:prod 2211:sum
  2212:minus 2217:lowast 221a:radic 221d:prop 221e:infin 2220:ang 2227:and 2228:or 2229:cap 222a:cup
  222b:int 2234:there4 223c:sim 2245:cong 2248:asymp 2260:ne 2261:equiv 2264:le 2265:ge 2282:sub
  2283:sup 2284:nsub 2286:sube 2287:supe 2295:oplus 2297:otimes 22a5:perp 22c5:sdot 2308:lceil
  2309:rceil 230a:lfloor 230b:rfloor 25ca:loz 2660:spades 2663:clubs 2665:hearts
  2666:diams
`;

let htmlNames: Map<string, string> | undefined;
function htmlName(c: string): string | undefined {
  if (!htmlNames) {
    htmlNames = new Map(Object.entries(XML_NAMES));
    for (const entry of HTML_TABLE.split(/\s+/).filter(Boolean)) {
      const [code = "", name = ""] = entry.split(":");
      htmlNames.set(String.fromCharCode(parseInt(code, 16)), name);
    }
  }
  return htmlNames.get(c);
}

/** The parser leaves references inside unquoted attributes and textarea text without their own nodes. */
const REFERENCE = /^&(?:[a-z][a-z0-9]*|#[0-9]+|#x[0-9a-f]+);/i;

/** `node` (a tag start) is followed right away by a tag name. */
function startsTag(node: SyntaxNode): boolean {
  const name = node.nextSibling;
  return name?.name === "TagName" && name.from === node.to;
}

/**
 * Character data: text, attribute values inside their quotes, and a `<` or `&` the parser could not
 * read as markup. Within a malformed tag only those two count, so its `>` and quotes stay.
 */
function isCharacterData(state: EditorState, tree: Tree, pos: number, c: string): boolean {
  const node = tree.resolve(pos, 1);
  if (node.type.isError) return c === "<" || c === "&" || !/Tag$/.test(node.parent?.name ?? "");
  switch (node.name) {
    case "Text": {
      // HTML ends a malformed tag early and reads the rest of it, up to its `>`, as text.
      const tag = node.prevSibling;
      if (tag?.name !== "OpenTag" || tag.getChild("EndTag")) return true;
      const end = state.sliceDoc(node.from, node.to).indexOf(">");
      return end < 0 || pos > node.from + end;
    }
    case "InvalidEntity":
    case "IncompleteTag":
      return true;
    case "TextareaText":
    case "UnquotedAttributeValue":
      return c !== "&" || !REFERENCE.test(state.sliceDoc(pos, node.to));
    case "AttributeValue": {
      const quote = state.sliceDoc(node.from, node.from + 1);
      if (quote !== '"' && quote !== "'") return true;
      // An unterminated value runs on over the markup after it.
      const closed = node.to - node.from > 1 && state.sliceDoc(node.to - 1, node.to) === quote;
      return closed && pos > node.from && pos < node.to - 1;
    }
    case "StartTag":
      return !startsTag(node);
    case "IncompleteCloseTag":
      // `</` with no tag name: the `<` is text.
      return pos === node.from;
    default:
      return false;
  }
}

/** IDEA offers the action in XML-based files only. */
export function canEscapeEntities(state: EditorState): boolean {
  const lang = state.facet(language)?.name;
  return lang === "html" || lang === "xml";
}

const CANDIDATE = /[<>&"'\u0080-\uffff]/g;

export function escapeEntitiesSpec(state: EditorState): TransactionSpec | null {
  if (!canEscapeEntities(state)) return null;
  const nameOf = state.facet(language)?.name === "html" ? htmlName : (c: string) => XML_NAMES[c];
  const end = Math.max(...state.selection.ranges.map((r) => r.to));
  // Without a tree up to the selection end, part of it could not be told apart from markup.
  const tree = ensureSyntaxTree(state, end, 5000);
  if (!tree) return null;
  let changed = false;
  const spec = state.changeByRange((range) => {
    const text = state.sliceDoc(range.from, range.to);
    const insert = text.replace(CANDIDATE, (c, offset: number) => {
      const name = nameOf(c);
      return name && isCharacterData(state, tree, range.from + offset, c) ? `&${name};` : c;
    });
    if (insert === text) return { range };
    changed = true;
    const to = range.from + insert.length;
    return {
      changes: { from: range.from, to: range.to, insert },
      range: range.anchor > range.head ? EditorSelection.range(to, range.from) : EditorSelection.range(range.from, to),
    };
  });
  return changed ? { ...spec, scrollIntoView: true, userEvent: "input.escape" } : null;
}

type Dispatch = { state: EditorState; dispatch: (tr: Transaction | TransactionSpec) => void };

export function escapeEntities(view: Dispatch): boolean {
  if (view.state.readOnly) return false;
  const spec = escapeEntitiesSpec(view.state);
  if (spec) view.dispatch(spec);
  return !!spec;
}
