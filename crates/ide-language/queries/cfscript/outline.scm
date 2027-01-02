(component
  (component_attribute (identifier) @_key (string (string_fragment) @name))
  (#eq? @_key "name")) @def.class
(component
  (component_attribute (identifier) @_key (string (string_fragment) @name))
  (#eq? @_key "displayname")) @def.class
(component "component" @name) @def.class
(property_declaration
  (component_attribute (identifier) @_key (string (string_fragment) @name))
  (#eq? @_key "name")) @def.property
(property_declaration name: (_) @name) @def.property
(function_declaration name: (identifier) @name parameters: (formal_parameters) @detail) @def.function
(function_expression name: (identifier) @name parameters: (formal_parameters) @detail) @def.function
(method_definition name: (property_identifier) @name parameters: (formal_parameters) @detail) @def.method
