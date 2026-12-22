import { expect, test } from "bun:test";
import { pastedImageExtension } from "../../../../shared/pastedImage";
import { buildWorkspaceFileUrl, resolveMarkdownAssetUrl } from "../media";
import {
  droppedFileMarkup,
  formatDroppedFilesMarkup,
  imageMarkup,
  resolveAttachmentTargetFolder,
} from "./imagePaste";
import { parseEditorLink } from "./linkNavigation";
import { extractMarkdownImages } from "./tableModel";

test("pasted images use paths relative to the note", () => {
  expect(imageMarkup("notes/topic.md", "notes/a.png")).toBe("![](a.png)");
  expect(imageMarkup("notes/sub/topic.md", "notes/images/a.png")).toBe(
    "![](../images/a.png)",
  );
  expect(imageMarkup("notes/sub/topic.md", ".celestite/assets/a.png")).toBe(
    "![](../../.celestite/assets/a.png)",
  );
  expect(imageMarkup("topic.md", ".celestite/assets/a.png")).toBe(
    "![](.celestite/assets/a.png)",
  );
});

test("special characters survive Markdown parsing and preview resolution", () => {
  const doc = "notes/topic.md";
  const file = "my pics/图(#)%?/a.png";
  const markup = imageMarkup(doc, file);
  expect(markup).toContain("%28%23%29");
  const [image] = extractMarkdownImages(markup);
  expect(resolveMarkdownAssetUrl(doc, image.src)).toBe(
    buildWorkspaceFileUrl(file),
  );
});

test("only supported clipboard MIME types determine the saved extension", () => {
  expect(pastedImageExtension("image/png")).toBe("png");
  expect(pastedImageExtension("image/jpeg")).toBe("jpg");
  expect(pastedImageExtension("text/plain")).toBeUndefined();
  expect(pastedImageExtension("image/../../file")).toBeUndefined();
});

test("dropped images and non-image documents format with shared relative Markdown links", () => {
  expect(
    droppedFileMarkup("notes/topic.md", ".celestite/assets/photo.PNG"),
  ).toBe("![](../.celestite/assets/photo.PNG)");
  expect(droppedFileMarkup("notes/topic.md", "notes/diagram.svg")).toBe(
    "![](diagram.svg)",
  );

  const docLink = droppedFileMarkup(
    "notes/sub/topic.md",
    ".celestite/assets/report [Q1] (final).pdf",
  );
  expect(docLink).toBe(
    "[report \\[Q1\\] (final).pdf](../../.celestite/assets/report%20%5BQ1%5D%20%28final%29.pdf)",
  );
  const hrefMatch = /\]\(([^)]+)\)$/.exec(docLink);
  expect(hrefMatch?.[1]).toBeDefined();
  const parsed = parseEditorLink(hrefMatch![1], "notes/sub/topic.md");
  expect(parsed).toMatchObject({
    kind: "local",
    path: ".celestite/assets/report [Q1] (final).pdf",
  });
});

test("multiple dropped files join cleanly by newline and reuse attachment folder setting", () => {
  expect(
    formatDroppedFilesMarkup("notes/topic.md", [
      ".celestite/assets/cover.webp",
      ".celestite/assets/spec.pdf",
      ".celestite/assets/notes.md",
    ]),
  ).toBe(
    [
      "![](../.celestite/assets/cover.webp)",
      "[spec.pdf](../.celestite/assets/spec.pdf)",
      "[notes.md](../.celestite/assets/notes.md)",
    ].join("\n"),
  );

  expect(
    resolveAttachmentTargetFolder(".celestite/assets", "notes/topic.md"),
  ).toBe(".celestite/assets");
  expect(resolveAttachmentTargetFolder("", "notes/sub/topic.md")).toBe(
    "notes/sub",
  );
  expect(resolveAttachmentTargetFolder("", "topic.md")).toBe("");
});
