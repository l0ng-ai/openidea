# Rainbow Brackets

Colours `()`, `[]` and `{}` by nesting depth. The plugin is a semantic-tokens
provider: each bracket gets a token kind chosen by its depth, so the editor
paints the characters themselves and the colour scheme decides the colours.

- Brackets inside strings and comments are skipped (small per-language lexer).
- Unmatched brackets get a struck-through style.
- Depth cycles through type, function, macro, property, enum member and parameter,
  the kinds the editor has styles for.
- Files over 2 MiB are left alone.
