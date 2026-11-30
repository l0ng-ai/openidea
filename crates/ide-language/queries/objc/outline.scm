(class_interface . (identifier) @name category: (identifier) @detail) @def.extension
(class_implementation . (identifier) @name category: (identifier) @detail) @def.extension
(class_interface . (identifier) @name) @def.class
(class_implementation . (identifier) @name) @def.class
(protocol_declaration . (identifier) @name) @def.interface

(method_declaration ["+" "-"] @detail [(identifier) @name (method_parameter)]+) @def.method
(method_definition ["+" "-"] @detail [(identifier) @name (method_parameter)]+) @def.method
(property_declaration (struct_declaration (struct_declarator [
  (identifier) @name
  (pointer_declarator declarator: (identifier) @name)
  (function_declarator declarator: (parenthesized_declarator (block_pointer_declarator declarator: (identifier) @name)))
]))) @def.property
(instance_variable (struct_declaration (struct_declarator [
  (identifier) @name
  (pointer_declarator declarator: (identifier) @name)
]))) @def.field

(preproc_call directive: (preproc_directive) @_d argument: (preproc_arg) @name
  (#eq? @_d "#pragma") (#match? @name "^mark\\s")) @outline.heading

(function_definition
  declarator: [
    (function_declarator declarator: (identifier) @name parameters: (parameter_list) @detail)
    (pointer_declarator declarator: (function_declarator declarator: (identifier) @name parameters: (parameter_list) @detail))
    (pointer_declarator declarator: (pointer_declarator declarator: (function_declarator declarator: (identifier) @name parameters: (parameter_list) @detail)))
  ]) @def.function
(translation_unit (declaration
  declarator: [
    (function_declarator declarator: (identifier) @name parameters: (parameter_list) @detail)
    (pointer_declarator declarator: (function_declarator declarator: (identifier) @name parameters: (parameter_list) @detail))
  ]) @def.function)

(struct_specifier name: (type_identifier) @name body: (field_declaration_list)) @def.struct
(union_specifier name: (type_identifier) @name body: (field_declaration_list)) @def.struct
(enum_specifier name: (type_identifier) @name body: (enumerator_list)) @def.enum
(enumerator name: (identifier) @name) @def.enum_member
(field_declaration_list (field_declaration declarator: [
  (field_identifier) @name
  (pointer_declarator declarator: (field_identifier) @name)
  (array_declarator declarator: (field_identifier) @name)
]) @def.field)
(type_definition declarator: (type_identifier) @name) @def.type
(preproc_def name: (identifier) @name) @def.macro
(preproc_function_def name: (identifier) @name parameters: (preproc_params) @detail) @def.macro
(translation_unit (declaration declarator: [
  (identifier) @name
  (init_declarator declarator: (identifier) @name)
  (init_declarator declarator: (pointer_declarator declarator: (identifier) @name))
]) @def.variable)
