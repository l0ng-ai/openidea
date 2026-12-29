/** What makes a string with no marker SQL, in the hosts that write queries as plain strings (C#, Go). */

/** A table or procedure name as written, with `?` for a hole. */
const NAME = '[\\w.\\[\\]"`@#$?]+';
export const OBJECTS = "table|view|index|procedure|proc|function|trigger|schema|database|sequence|type";
/** The end of the text: a statement typed so far, for completion to name what comes next. */
const END = "\\s*$";
/** A word of prose where SQL names a table: `Select a file from the list`, `Insert into the list`. */
const PROSE = "(?!(?:the|a|an|this|that|these|those|your|my|our|its|their|which|each|every|all)\\b)";
/** What follows the table of an `INSERT`. */
const INSERTED = "(?:\\s*\\(|\\s+(?:values|select|default\\s+values|output|exec|execute|with)\\b)";
/**
 * A statement's opening word with what makes it SQL, not prose: its partner word followed by a
 * name, a subquery or a column list as SQL has it there (or nothing yet, while it is typed). An
 * aliased table needs what follows it too: `Update your data set`, `Insert into list as text`.
 */
export const STATEMENTS = [
  `select\\b[\\s\\S]*?\\bfrom(?:${END}|\\s*\\(|\\s+${PROSE}${NAME})`,
  `insert\\s+into(?:${END}|\\s+${PROSE}${NAME}(?:${END}|(?:\\s+as\\s+${NAME})?${INSERTED}))`,
  `update\\s+${NAME}(?:\\s+set${END}|(?:\\s+(?:as\\s+)?${NAME})?\\s+set\\s+${NAME}\\s*=)`,
  `delete\\s+(?:${NAME}\\s+)?from(?:${END}|\\s+${PROSE}${NAME})`,
  `merge\\s+(?:into\\b|${NAME}(?:\\s+(?:as\\s+)?\\w+)?\\s+using\\b)`,
  `with\\s+(?:recursive\\s+)?${NAME}\\s*(?:\\([^)]*\\)\\s*)?as\\s*\\(`,
  `(?:create|alter|drop)\\s+(?:or\\s+(?:replace|alter)\\s+)?(?:(?:unique|clustered|nonclustered|temporary|temp)\\s+)*(?:${OBJECTS})\\b`,
  "truncate\\s+table\\b",
  // A procedure: qualified, with an underscore or bracketed, else followed by a parameter or `;`.
  "(?:exec|execute)\\s*\\(",
  `(?:exec|execute)\\s+(?:@\\w+\\s*=\\s*)?(?:[\\w\\[\\]"]+\\.[\\w.\\[\\]"]+|\\w*_\\w*\\b|\\[[^\\]]+\\]|\\w+\\s*[;@])`,
  "declare\\s+@\\w",
];
/**
 * The ids of SQL after `language=`: the SQL ones the editor completes there and IntelliJ's own
 * (`GenericSQL`, `SQLServer`, `Oracle`), its dialect left to the file's data source.
 */
export const SQL_IDS = "sql|genericsql|postgresql|mysql|mariadb|sqlite|tsql|sqlserver|plsql|oracle";
