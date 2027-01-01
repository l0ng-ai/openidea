; Scala highlighting for OpenIDEA, based on tree-sitter-scala's highlights.scm
; with role-specific captures (classes, traits, objects, enums, vals, vars and
; pattern variables) for an IntelliJ-style colour scheme.
; CREDITS @stumash (stuart.mashaal@gmail.com)

; Uppercase identifiers are types unless a more specific pattern below paints them.
((identifier) @type
 (#match? @type "^[A-Z]"))

(field_expression field: (identifier) @property)
(field_expression value: (identifier) @type
 (#match? @type "^[A-Z]"))

(type_identifier) @type

; declarations

(class_definition
  name: (identifier) @type.class)

(trait_definition
  name: (identifier) @type.trait)

(object_definition
  name: (identifier) @type.object)

(enum_definition
  name: (identifier) @type.enum)

(full_enum_case
  name: (identifier) @type.enum.entry)

(simple_enum_case
  name: (identifier) @type.enum.entry)

(type_definition
  name: (type_identifier) @type.alias)

(type_parameters
  name: (identifier) @type.parameter)

(covariant_type_parameter
  name: (identifier) @type.parameter)

(contravariant_type_parameter
  name: (identifier) @type.parameter)

; parameters

(parameter
  name: (identifier) @parameter)

(class_parameter
  name: (identifier) @parameter)

(self_type (identifier) @parameter)

(parameters
  "implicit"
  (parameter name: (identifier) @parameter.implicit))

(binding
  name: (identifier) @variable.local)

; val/var definitions and declarations

(val_definition
  pattern: (identifier) @variable.val)

(var_definition
  pattern: (identifier) @variable.var)

(val_declaration
  name: (identifier) @variable.val)

(var_declaration
  name: (identifier) @variable.var)

; Locals defined in a block override the field colours above.
(indented_block
  (val_definition pattern: (identifier) @variable.local))

(block
  (val_definition pattern: (identifier) @variable.local))

(indented_block
  (var_definition pattern: (identifier) @variable.local))

(block
  (var_definition pattern: (identifier) @variable.local))

(given_definition
  name: (identifier) @variable.val)

; patterns

((case_clause pattern: (identifier) @variable.pattern)
 (#match? @variable.pattern "^[a-z_]"))

((case_class_pattern pattern: (identifier) @variable.pattern)
 (#match? @variable.pattern "^[a-z_]"))

((typed_pattern pattern: (identifier) @variable.pattern)
 (#match? @variable.pattern "^[a-z_]"))

((infix_pattern left: (identifier) @variable.pattern)
 (#match? @variable.pattern "^[a-z_]"))

((infix_pattern right: (identifier) @variable.pattern)
 (#match? @variable.pattern "^[a-z_]"))

((tuple_pattern (identifier) @variable.pattern)
 (#match? @variable.pattern "^[a-z_]"))

(capture_pattern
  name: (identifier) @variable.pattern)

(wildcard) @variable.pattern

; packages and imports

(package_clause
  name: (package_identifier) @namespace)

(import_declaration
  path: (identifier) @namespace)
((stable_identifier (identifier) @namespace))

((import_declaration
  path: (identifier) @type) (#match? @type "^[A-Z]"))
((stable_identifier (identifier) @type) (#match? @type "^[A-Z]"))

(export_declaration
  path: (identifier) @namespace)
((stable_identifier (identifier) @namespace))

((export_declaration
  path: (identifier) @type) (#match? @type "^[A-Z]"))

((namespace_selectors (identifier) @type) (#match? @type "^[A-Z]"))

; method invocation

(call_expression
  function: (identifier) @function.call)

(call_expression
  function: (operator_identifier) @function.call)

(call_expression
  function: (field_expression
    field: (identifier) @method.call))

((call_expression
   function: (identifier) @constructor)
 (#match? @constructor "^[A-Z]"))

(generic_function
  function: (identifier) @function.call)

(interpolated_string_expression
  interpolator: (identifier) @function.call)

; function definitions

(function_definition
  name: (identifier) @function.definition)

(function_declaration
  name: (identifier) @function.definition)

; expressions

(infix_expression operator: (identifier) @operator)
(infix_expression operator: (operator_identifier) @operator)
; An operator taking a colon argument parses as a postfix expression call.
(call_expression
  function: (postfix_expression (identifier) @operator .)
  arguments: (colon_argument))
(infix_type operator: (operator_identifier) @operator)
(infix_type operator: (operator_identifier) @operator)

; literals

(boolean_literal) @boolean
(integer_literal) @number
(floating_point_literal) @float

[
  (string)
  (character_literal)
  (interpolated_string_expression)
] @string

(escape_sequence) @string.escape

(interpolation "$" @punctuation.special)

; Interpolated expressions are code: clear the string paint; the identifiers get
; the variable colour from the Scala pass and the captures below paint the rest.
(interpolation (identifier) @none)
(interpolation (block) @none)
(interpolation (block (identifier) @variable))

;; keywords

(opaque_modifier) @keyword
(infix_modifier) @keyword
(transparent_modifier) @keyword
(open_modifier) @keyword
(inline_modifier) @keyword

[
  "case"
  "class"
  "enum"
  "extends"
  "derives"
  "finally"
  "forSome"
;; `macro` not implemented yet
  "object"
  "override"
  "package"
  "trait"
  "type"
  "val"
  "var"
  "with"
  "given"
  "using"
  "implicit"
] @keyword

; `end` is scanner-lexed, so the marker node is the only thing to match.
(end_marker) @keyword

; `extension` is a soft keyword. Highlight it only where it starts an
; extension definition, not when used as a plain identifier.
(extension_definition "extension" @keyword)

[
  "abstract"
  "final"
  "lazy"
  "sealed"
  "private"
  "protected"
] @keyword

(null_literal) @constant.builtin

;; special keywords

"new" @keyword.operator

[
  "else"
  "if"
  "match"
  "then"
] @conditional

[
 "("
 ")"
 "["
 "]"
 "{"
 "}"
]  @punctuation.bracket

[
 "."
 ","
] @punctuation.delimiter

[
 "do"
 "for"
 "while"
 "yield"
] @repeat

"def" @keyword.function

[
 "=>"
 "<-"
 "@"
] @operator

["import" "export"] @include

[
  "try"
  "catch"
  "throw"
] @exception

"return" @keyword.return

(comment) @spell @comment
(block_comment) @spell @comment
((block_comment) @comment.documentation (#match? @comment.documentation "^/\\*\\*"))

;; `case` is a conditional keyword in case_block

(case_block
  (case_clause ("case") @conditional))
(indented_cases
  (case_clause ("case") @conditional))

(operator_identifier) @operator

((identifier) @variable.builtin
 (#match? @variable.builtin "^this$"))

(
  (identifier) @function.builtin
  (#match? @function.builtin "^super$")
)

;; Scala CLI using directives
(using_directive_key) @parameter
(using_directive_value) @string

;; XML literals
(xml_name) @tag
(xml_attribute key: (xml_name) @tag.attribute)
(xml_string) @string
(xml_text) @spell
(xml_comment) @spell @comment
(xml_cdata) @string
(xml_processing_instruction) @keyword.directive
