#!/usr/bin/env bash
# Refresh the grammars, queries and licenses together from tree-sitter-notist.
set -euo pipefail
repo=${1:?Pass the path to tree-sitter-notist}
out="$(dirname "$0")/../src/renderer/src/highlighting/notist"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

for grammar in notist notist-markdown notist-markdown-inline; do
  source_dir="$repo"
  if [[ $grammar != notist ]]; then source_dir="$repo/$grammar"; fi
  mkdir -p "$tmp/$grammar"
  tree-sitter build --wasm -o "$tmp/$grammar/parser.wasm" "$source_dir"
  chmod 644 "$tmp/$grammar/parser.wasm"
  cp "$source_dir/queries/"{highlights,injections}.scm "$tmp/$grammar/"
done

cp "$repo/LICENSE-MIT" "$tmp/"
cp "$repo/vendor/tree-sitter-markdown/LICENSE" "$tmp/LICENSE-markdown"
git -C "$repo" describe --always --abbrev=40 --dirty > "$tmp/REVISION"
mkdir -p "$out"
cp -R "$tmp/." "$out/"
