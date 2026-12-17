import { expect, test } from "bun:test";
import { pastedImageExtension } from "../../../../shared/pastedImage";
import { buildWorkspaceFileUrl, resolveMarkdownAssetUrl } from "../media";
import { imageMarkup } from "./imagePaste";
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
