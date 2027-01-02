; A custom type is a sum type: its constructors are the enum's members.
(type_definition (type_name name: (_) @name)) @def.enum
(data_constructor name: (constructor_name) @name) @def.enum_member
(data_constructor_argument label: (label) @name) @def.field
(type_alias (type_name name: (_) @name)) @def.type
(external_type (type_name name: (_) @name)) @def.type
(function name: (identifier) @name parameters: (function_parameters) @detail) @def.function
(external_function name: (identifier) @name parameters: (function_parameters) @detail) @def.function
(constant name: (identifier) @name) @def.constant
