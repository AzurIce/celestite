// Local captures and LSP token types share the same, closed theme vocabulary.
// Class names never come directly from a grammar, a fence or an LSP response.
const kinds = {
  conditional: "keyword",
  exception: "keyword",
  repeat: "keyword",
  include: "keyword",
  storageclass: "keyword",
  preproc: "keyword",
  custom_directive: "keyword",
  "meta.import": "keyword",
  "storage.type": "type",
  "local.function": "function",
  "identifier.constant": "number",
  "identifier.parameter": "parameter",
  "source.glsl": "literal",
  union: "type",
  field: "property",
  module: "namespace",
  character: "string",
  "character.escape": "escape",
  char: "string",
  float: "number",
  array: "plain",
  assignvalue: "string",
  error: "error",
  warning: "warning",
  "diff.plus": "added",
  "diff.minus": "removed",
  "diff.delta": "modified",
  "markup.heading": "title",
  "markup.italic": "emphasis",
  "markup.strong": "strong",
  "markup.raw": "literal",
  "markup.math": "string",
  "markup.underline": "reference",
  "markup.link": "reference",
  "markup.link.url": "url",
  "text.underline": "reference",
  text: "plain",
  keyword: "keyword",
  modifier: "keyword",
  "variable.builtin": "keyword",
  function: "function",
  method: "function",
  macro: "function",
  constructor: "type",
  type: "type",
  typeParameter: "type",
  class: "type",
  enum: "type",
  struct: "type",
  interface: "type",
  tag: "type",
  namespace: "namespace",
  label: "namespace",
  parameter: "parameter",
  "variable.parameter": "parameter",
  attribute: "parameter",
  decorator: "parameter",
  property: "property",
  "string.special.key": "property",
  enumMember: "number",
  boolean: "number",
  constant: "number",
  number: "number",
  string: "string",
  regexp: "string",
  path: "path",
  "string.special.path": "path",
  "string.special.uri": "url",
  "string.escape": "escape",
  "character.special": "escape",
  escape: "escape",
  operator: "operator",
  comment: "comment",
  punctuation: "punctuation",
  delimiter: "punctuation",
  "punctuation.special": "marker",
  "text.emphasis": "emphasis",
  "text.strong": "strong",
  "text.strike": "strike",
  "text.literal": "literal",
  "text.title": "title",
  "text.uri": "url",
  "text.reference": "reference",
  none: "plain",
  embedded: "plain",
  variable: "variable",
} as const;

export type TokenKind = (typeof kinds)[keyof typeof kinds];
export interface Highlight {
  from: number;
  to: number;
  kind: TokenKind;
}

// Resolve progressively less specific captures, e.g. function.method → function.
export function tokenKind(name: string): TokenKind | undefined {
  while (name) {
    if (Object.hasOwn(kinds, name)) return kinds[name as keyof typeof kinds];
    const dot = name.lastIndexOf(".");
    if (dot < 0) break;
    name = name.slice(0, dot);
  }
  return undefined;
}
