(comment) @comment

[(double_quote_string) (single_quote_string)] @string
(escape_sequence) @escape

[(integer) (float)] @number

[
  "&&"
  "||"
  "|"
  "&|"
  "2>|"
  "&"
  ".."
  (direction)
  (stream_redirect)
] @operator

(command name: (word) @function.command)
(command
  name: (word) @function.builtin
  (#any-of? @function.builtin
    "." ":" "[" "_" "abbr" "argparse" "bg" "bind" "block" "breakpoint" "builtin" "cd" "command"
    "commandline" "complete" "contains" "count" "disown" "echo" "emit" "eval" "exec" "exit" "false" "fg"
    "fish_indent" "fish_key_reader" "functions" "history" "jobs" "math" "path" "printf" "pwd" "random"
    "read" "realpath" "set" "set_color" "source" "status" "string" "test" "time" "true" "type" "ulimit"
    "wait"))
(function_definition name: (word) @function.definition)

(for_statement variable: (variable_name) @variable)
(variable_expansion) @variable

[
  "switch"
  "case"
  "in"
  "begin"
  "function"
  "if"
  "else"
  "end"
  "while"
  "for"
  "not"
  "!"
  "and"
  "or"
  "return"
  (break)
  (continue)
] @keyword
