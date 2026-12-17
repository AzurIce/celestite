import type { Node } from "web-tree-sitter";
import { loadGrammar } from "./grammars";

function stringValue(node: Node | null) {
  if (node?.type !== "string") return null;
  const raw = /^r(#+)"(.*)"\1$/s.exec(node.text);
  if (raw) return raw[2];
  try {
    return JSON.parse(node.text) as string;
  } catch {
    return null;
  }
}

// Match the explicit IDs exported by Notist's IDE. Only a direct string
// field of an element's Data dictionary can be a navigation target.
function hasId(annotation: Node, anchor: string) {
  if (annotation.type !== "annotation" || annotation.firstChild?.text !== "@")
    return false;
  let body = annotation.childForFieldName("value");
  if (body?.type === "struct_literal") {
    if (body.childForFieldName("type")?.text !== "Data") return false;
    body = body.childForFieldName("body");
  }
  if (body?.type !== "struct_body") return false;
  return body.namedChildren.some((field) => {
    if (field?.type !== "dict_entry") return false;
    const key = field.childForFieldName("key");
    const name = key?.type === "identifier" ? key.text : stringValue(key);
    return (
      name === "id" && stringValue(field.childForFieldName("value")) === anchor
    );
  });
}

export async function notistAnchorLine(content: string, anchor: string) {
  const [markdown, inline] = await Promise.all([
    loadGrammar("notist_markdown"),
    loadGrammar("notist_markdown_inline"),
  ]);
  const tree = markdown.parser.parse(content);
  if (!tree) return null;
  try {
    let last: Node | undefined;
    for (const block of tree.rootNode.descendantsOfType("notist_block")) {
      if (last && content.slice(last.endIndex, block.startIndex).trim()) break;
      const text = block.text;
      if (!text.trimStart().startsWith("@")) {
        if (last) break;
        continue;
      }
      if (!last && !text.includes("id")) continue;
      const part = inline.parser.parse(text);
      if (!part) continue;
      try {
        const nodes = part.rootNode.namedChildren;
        if (!last && !nodes.some((n) => n && hasId(n, anchor))) continue;
        // An attributed call starts on this line. Otherwise advance over
        // stacked annotations and blank lines to the block they describe.
        const target = nodes.find((n) => n && n.type !== "annotation");
        if (target) return block.startPosition.row + target.startPosition.row;
        last = block;
      } finally {
        part.delete();
      }
    }
    if (!last) return null;
    const gap = /^\s*(?=\S)/.exec(content.slice(last.endIndex));
    return gap ? last.endPosition.row + gap[0].split("\n").length - 1 : null;
  } finally {
    tree.delete();
  }
}
