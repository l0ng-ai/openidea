/** Editable JavaDoc code templates (File and Code Templates › Code) and their small template renderer. */
export interface JavaDocCodeTemplate {
  name: string;
  description: string;
  body: string;
}

export const JAVA_DOC_TEMPLATE_NAMES = {
  class: "JavaDoc Class",
  constructor: "JavaDoc Constructor",
  field: "JavaDoc Field",
  method: "JavaDoc Method",
  overridingMethod: "JavaDoc Overriding Method",
} as const;

/** IDEA's default JavaDoc templates; the body syntax is the subset of Velocity they use. */
export const JAVADOC_CODE_TEMPLATES: readonly JavaDocCodeTemplate[] = [
  {
    name: JAVA_DOC_TEMPLATE_NAMES.class,
    description: "Java Class, Interface, Enum or Record › Javadoc",
    body:
      "#foreach($param in $RECORD_COMPONENTS)\n" +
      " $COMMENT_PREFIX @param $param\n" +
      "#end\n" +
      "#foreach($param in $TYPE_PARAMS)\n" +
      " $COMMENT_PREFIX @param <$param>\n" +
      "#end\n",
  },
  {
    name: JAVA_DOC_TEMPLATE_NAMES.constructor,
    description: "Java Constructor › Javadoc",
    body:
      "#foreach($param in $PARAMS)\n" +
      " $COMMENT_PREFIX @param $param\n" +
      "#end\n" +
      "#foreach($param in $TYPE_PARAMS)\n" +
      " $COMMENT_PREFIX @param <$param>\n" +
      "#end\n" +
      "#foreach($exception in $THROWS)\n" +
      " $COMMENT_PREFIX @throws $exception\n" +
      "#end\n",
  },
  {
    name: JAVA_DOC_TEMPLATE_NAMES.method,
    description: "Java Method › Javadoc",
    body:
      "#foreach($param in $PARAMS)\n" +
      " $COMMENT_PREFIX @param $param\n" +
      "#end\n" +
      "#foreach($param in $TYPE_PARAMS)\n" +
      " $COMMENT_PREFIX @param <$param>\n" +
      "#end\n" +
      '#if($RETURN_TYPE != "void")\n' +
      " $COMMENT_PREFIX @return\n" +
      "#end\n" +
      "#foreach($exception in $THROWS)\n" +
      " $COMMENT_PREFIX @throws $exception\n" +
      "#end\n",
  },
  {
    name: JAVA_DOC_TEMPLATE_NAMES.overridingMethod,
    description: "Java Overriding Method › Javadoc",
    body:
      "#foreach($param in $PARAMS_INHERITED)\n" +
      " $COMMENT_PREFIX @param $param\n" +
      "#end\n" +
      "#if(!$PARAMS_INHERITED)\n" +
      "#foreach($param in $PARAMS)\n" +
      " $COMMENT_PREFIX @param $param\n" +
      "#end\n" +
      "#end\n" +
      '#if($RETURN_TYPE != "void")\n' +
      " $COMMENT_PREFIX @return\n" +
      "#end\n" +
      "#foreach($param in $TYPE_PARAMS)\n" +
      " $COMMENT_PREFIX @param <$param>\n" +
      "#end\n" +
      "#foreach($exception in $THROWS)\n" +
      " $COMMENT_PREFIX @throws $exception\n" +
      "#end\n",
  },
  {
    name: JAVA_DOC_TEMPLATE_NAMES.field,
    description: "Java Field › Javadoc",
    body: "",
  },
];

type TemplateValue = string | readonly string[];
export type JavaDocTemplateVariables = Readonly<Record<string, TemplateValue>>;

type TemplateNode =
  | { kind: "text"; text: string }
  | { kind: "each"; item: string; list: string; children: TemplateNode[] }
  | { kind: "if"; expression: string; then: TemplateNode[]; otherwise: TemplateNode[] };

function parseTemplate(body: string): TemplateNode[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  const parseBlock = (): { nodes: TemplateNode[]; stop?: "else" | "end" } => {
    const nodes: TemplateNode[] = [];
    while (index < lines.length) {
      const line = lines[index++]!;
      const trimmed = line.trim();
      if (trimmed === "#end") return { nodes, stop: "end" };
      if (trimmed === "#else") return { nodes, stop: "else" };
      const each = /^#foreach\s*\(\s*\$(\w+)\s+in\s+\$(\w+)\s*\)$/.exec(trimmed);
      if (each) {
        const children = parseBlock().nodes;
        nodes.push({ kind: "each", item: each[1]!, list: each[2]!, children });
        continue;
      }
      const condition = /^#if\s*\((.*)\)$/.exec(trimmed);
      if (condition) {
        const thenBlock = parseBlock();
        const otherwise = thenBlock.stop === "else" ? parseBlock().nodes : [];
        nodes.push({ kind: "if", expression: condition[1]!, then: thenBlock.nodes, otherwise });
        continue;
      }
      nodes.push({ kind: "text", text: line });
    }
    return { nodes };
  };
  return parseBlock().nodes;
}

const truthy = (value: TemplateValue | undefined): boolean =>
  Array.isArray(value) ? value.length > 0 : value !== undefined && value !== "" && value !== "false";

function evaluateCondition(expression: string, variables: JavaDocTemplateVariables): boolean {
  const test = expression.trim();
  const negated = /^!(.+)$/.exec(test);
  if (negated) return !evaluateCondition(negated[1]!, variables);
  const comparison = /^\$(\w+)\s*(==|!=)\s*"([^"]*)"$/.exec(test);
  if (comparison) {
    const value = variables[comparison[1]!];
    const text = Array.isArray(value) ? value.join(",") : (value ?? "");
    return comparison[2] === "==" ? text === comparison[3] : text !== comparison[3];
  }
  const variable = /^\$(\w+)$/.exec(test);
  return variable ? truthy(variables[variable[1]!]) : false;
}

/** `$NAME$` as in the other templates, `${NAME}` or `$NAME`. */
const VARIABLE = /\$(\w+)\$(?!\w)|\$\{(\w+)\}|\$(\w+)/g;

function renderNodes(nodes: readonly TemplateNode[], variables: JavaDocTemplateVariables): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    if (node.kind === "text") {
      out.push(
        node.text.replace(VARIABLE, (whole, closed?: string, braced?: string, bare?: string) => {
          const value = variables[closed ?? braced ?? bare!];
          if (value === undefined) return whole;
          return typeof value === "string" ? value : value.join(", ");
        }),
      );
      continue;
    }
    if (node.kind === "each") {
      const list = variables[node.list];
      if (!Array.isArray(list)) continue;
      for (const item of list) out.push(...renderNodes(node.children, { ...variables, [node.item]: item }));
      continue;
    }
    out.push(...renderNodes(evaluateCondition(node.expression, variables) ? node.then : node.otherwise, variables));
  }
  return out;
}

/** Expands a JavaDoc code template into the comment's body lines (without the opening `/**`). */
export function renderJavaDocTemplate(body: string, variables: JavaDocTemplateVariables): string[] {
  return renderNodes(parseTemplate(body), { COMMENT_PREFIX: "*", ...variables })
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return "";
      return trimmed.startsWith("*") ? trimmed : `* ${trimmed}`;
    })
    .filter((line, index, lines) => line !== "" || (index > 0 && index < lines.length - 1));
}

interface JavaDocTemplateSource {
  templates: () => readonly { name: string; body: string }[];
  user: () => string;
}

let source: JavaDocTemplateSource | null = null;

/** Connects Settings › File and Code Templates (the open scheme) to the editor. */
export function registerJavaDocTemplateSource(next: JavaDocTemplateSource) {
  source = next;
}

export const javaDocTemplateUser = (): string => source?.user() ?? "";

export function javaDocTemplate(name: string): string | undefined {
  return (
    source?.templates().find((template) => template.name === name)?.body ??
    JAVADOC_CODE_TEMPLATES.find((template) => template.name === name)?.body
  );
}
