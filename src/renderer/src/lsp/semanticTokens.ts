import type { LspSemanticTokensLegend } from "@shared/lsp";

export interface DecodedSemanticToken {
  /** 0-based line number */
  line: number;
  /** 0-based UTF-16 character offset within the line */
  startChar: number;
  /** UTF-16 length on the same line */
  length: number;
  /** Resolved token type name from the server legend (e.g. "keyword", "function") */
  type: string;
  /** Resolved token modifier names from the server legend */
  modifiers: string[];
}

/**
 * Decodes LSP 3.17 delta-encoded `semanticTokens.data` (5 integers per token:
 * `[deltaLine, deltaStartChar, length, tokenType, tokenModifiersBitset]`)
 * using the server's `SemanticTokensLegend`.
 */
export function decodeSemanticTokens(
  data: readonly number[],
  legend: LspSemanticTokensLegend,
): DecodedSemanticToken[] {
  const result: DecodedSemanticToken[] = [];
  const tokenTypes = legend.tokenTypes ?? [];
  const tokenModifiers = legend.tokenModifiers ?? [];

  let line = 0;
  let startChar = 0;

  for (let i = 0; i + 4 < data.length; i += 5) {
    const deltaLine = data[i];
    const deltaStart = data[i + 1];
    const length = data[i + 2];
    const typeIdx = data[i + 3];
    const modBits = data[i + 4];

    if (
      !Number.isSafeInteger(deltaLine) ||
      !Number.isSafeInteger(deltaStart) ||
      deltaLine < 0 ||
      deltaStart < 0
    )
      continue;

    if (deltaLine > 0) {
      line += deltaLine;
      startChar = deltaStart;
    } else {
      startChar += deltaStart;
    }

    if (
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      !Number.isSafeInteger(typeIdx)
    )
      continue;
    const type = tokenTypes[typeIdx];
    if (typeof type !== "string" || !type) continue;

    const modifiers: string[] = [];
    if (Number.isSafeInteger(modBits) && modBits > 0) {
      for (let bit = 0; bit < Math.min(32, tokenModifiers.length); bit++) {
        if ((modBits & (1 << bit)) !== 0) {
          modifiers.push(tokenModifiers[bit]);
        }
      }
    }

    result.push({ line, startChar, length, type, modifiers });
  }

  return result;
}
