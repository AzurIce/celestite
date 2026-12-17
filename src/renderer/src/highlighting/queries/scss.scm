; Extends the CSS query.
(js_comment) @comment
[
  "@at-root" "@debug" "@error" "@extend" "@forward" "@mixin" "@use" "@warn"
  "@include" "@function" "@return" "@while" "@each" "@for" "from" "through" "in"
] @keyword
(variable) @variable.parameter
((property_name) @variable.parameter (#match? @variable.parameter "^[$]"))
(mixin_statement name: (identifier) @function)
(function_statement name: (identifier) @function)
(include_statement (identifier) @function)
[">=" "<="] @operator
