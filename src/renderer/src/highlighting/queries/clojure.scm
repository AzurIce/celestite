; Supplement the literal and comment queries shipped with tree-sitter-clojure.
(sym_lit) @variable
(list_lit . (sym_lit) @function.call)
(list_lit
  . (sym_lit) @keyword
  (#any-of? @keyword "def" "defn" "defn-" "defmacro" "fn" "let" "letfn"
    "ns" "if" "when" "cond" "case" "do" "loop" "recur" "try" "catch" "throw"))
(list_lit
  . (sym_lit) @_def
  . (sym_lit) @function
  (#any-of? @_def "defn" "defn-" "defmacro"))
