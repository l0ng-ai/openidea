(class_definition name: (identifier) @name) @def.class
(function_definition name: (identifier) @name parameters: (parameters) @detail) @def.function

(module (expression_statement (assignment left: (identifier) @name) @def.variable))
(class_definition body: (block (expression_statement (assignment left: (identifier) @name) @def.field)))

; PEP 695 type aliases (Python 3.12): `type Point = ...`, `type Pair[T] = ...`.
(type_alias_statement left: (type (identifier) @name)) @def.type
(type_alias_statement left: (type (generic_type (identifier) @name))) @def.type
(type_alias_statement left: (type (subscript value: (identifier) @name))) @def.type
