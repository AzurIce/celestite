import { createMemo, For, Show } from "solid-js";

interface PlainTextBodyProps {
  text: string;
  zoom: number;
}

interface TextSegment {
  kind: "text" | "link";
  label: string;
  href?: string;
}

interface TextBlock {
  depth: number;
  lines: string[];
}

const LINK_PATTERN =
  /(https?:\/\/[^\s<>()[\]"']+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;

function trimTrailingPunctuation(raw: string): { core: string; trail: string } {
  let core = raw;
  let trail = "";
  while (core.length > 0 && /[.,;:!?'"\])]/.test(core[core.length - 1]!)) {
    const ch = core[core.length - 1]!;
    // Keep balanced closing parens/brackets in URLs (e.g. Wikipedia links)
    if (
      ch === ")" &&
      (core.match(/\(/g)?.length ?? 0) >= (core.match(/\)/g)?.length ?? 0)
    ) {
      break;
    }
    if (
      ch === "]" &&
      (core.match(/\[/g)?.length ?? 0) >= (core.match(/\]/g)?.length ?? 0)
    ) {
      break;
    }
    trail = ch + trail;
    core = core.slice(0, -1);
  }
  return { core, trail };
}

function linkifyLine(line: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let lastIndex = 0;
  LINK_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = LINK_PATTERN.exec(line)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        kind: "text",
        label: line.slice(lastIndex, match.index),
      });
    }
    const raw = match[0];
    const { core, trail } = trimTrailingPunctuation(raw);
    if (core) {
      const isUrl = /^https?:\/\//i.test(core);
      segments.push({
        kind: "link",
        label: core,
        href: isUrl ? core : `mailto:${core}`,
      });
    }
    if (trail) {
      segments.push({ kind: "text", label: trail });
    }
    lastIndex = match.index + raw.length;
  }

  if (lastIndex < line.length) {
    segments.push({ kind: "text", label: line.slice(lastIndex) });
  }
  if (segments.length === 0) {
    segments.push({ kind: "text", label: "" });
  }
  return segments;
}

function parseQuoteLine(line: string): { depth: number; content: string } {
  let i = 0;
  let depth = 0;
  while (i < line.length) {
    if (line[i] === ">") {
      depth++;
      i++;
      if (line[i] === " ") i++;
    } else if (line[i] === " " && depth === 0) {
      // Allow leading spaces before the first '>' only if followed by '>'
      let j = i;
      while (j < line.length && line[j] === " ") j++;
      if (line[j] === ">") {
        i = j;
      } else {
        break;
      }
    } else {
      break;
    }
  }
  return { depth, content: depth > 0 ? line.slice(i) : line };
}

function groupTextBlocks(raw: string): TextBlock[] {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = normalized.split("\n");
  const blocks: TextBlock[] = [];

  for (const rawLine of rawLines) {
    const { depth, content } = parseQuoteLine(rawLine);
    const prev = blocks[blocks.length - 1];
    if (prev && prev.depth === depth) {
      prev.lines.push(content);
    } else {
      blocks.push({ depth, lines: [content] });
    }
  }

  return blocks;
}

export function PlainTextBody(props: PlainTextBodyProps) {
  const blocks = createMemo(() => groupTextBlocks(props.text));

  const fontSizeStyle = () => ({
    "font-size": `${Math.round(14 * props.zoom * 10) / 10}px`,
  });

  return (
    <div class="eml-plaintext-body" style={fontSizeStyle()}>
      <For each={blocks()}>
        {(block) => {
          const depthClass = () =>
            block.depth > 0
              ? `eml-quote-block eml-quote-depth-${Math.min(block.depth, 4)}`
              : "eml-text-block";

          return (
            <div
              class={depthClass()}
              style={
                block.depth > 1
                  ? { "margin-left": `${Math.min(block.depth - 1, 5) * 12}px` }
                  : undefined
              }
            >
              <For each={block.lines}>
                {(line, idx) => (
                  <>
                    <Show when={idx() > 0}>{"\n"}</Show>
                    <For each={linkifyLine(line)}>
                      {(seg) => (
                        <Show
                          when={seg.kind === "link" && seg.href}
                          fallback={<>{seg.label}</>}
                        >
                          <a
                            class="eml-text-link"
                            href={seg.href}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => {
                              e.preventDefault();
                              if (seg.href) {
                                window.open(
                                  seg.href,
                                  "_blank",
                                  "noopener,noreferrer",
                                );
                              }
                            }}
                          >
                            {seg.label}
                          </a>
                        </Show>
                      )}
                    </For>
                  </>
                )}
              </For>
            </div>
          );
        }}
      </For>
    </div>
  );
}
